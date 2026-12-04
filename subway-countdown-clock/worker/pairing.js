// Pairing API: a clock shows a short code, a phone/laptop enters it and gets an
// edit key, then uses that key to change the clock's config.
//
//   POST /api/device/:deviceId/pair   clock asks for a code       -> { code, expiresAt, expiresIn }
//   DELETE /api/device/:deviceId/pair clock cancels its code      -> { ok }
//   GET  /api/device/:deviceId/config clock reads its config      -> { config, updatedAt, codeActive }
//   POST /api/pair/:code              browser claims a code       -> { editKey, config }
//   POST /api/edit  { editKey, config? }  browser reads or saves -> { config, updatedAt }
//
// The device id is long and random, known only to the clock, so only the clock
// can read its config by id. The short code only lets someone *link* to a clock,
// for 10 minutes, once.
//
// Not yet: limiting wrong code guesses per IP, and expiring/revoking edit keys.

const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
const CODE_LENGTH = 4;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CONFIG_BYTES = 8192; // stations, bus stops and Citi Bike docks fit well under this

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function randomCode() {
  // Rejection sampling so every character is equally likely.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < CODE_LENGTH) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    for (const b of bytes) {
      if (b < limit && code.length < CODE_LENGTH) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return code;
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function parseConfig(row) {
  if (!row || row.config == null) return null;
  try {
    return JSON.parse(row.config);
  } catch {
    return null;
  }
}

// --- clock side --------------------------------------------------------------

async function startPairing(env, deviceId) {
  const now = Date.now();
  // Housekeeping: drop expired codes and any code this clock had before.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pair_codes WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM pair_codes WHERE device_id = ?").bind(deviceId),
    env.DB.prepare(
      "INSERT INTO devices (device_id, config, updated_at) VALUES (?, NULL, ?) ON CONFLICT (device_id) DO NOTHING"
    ).bind(deviceId, now),
  ]);

  const expiresAt = now + CODE_TTL_MS;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    const result = await env.DB.prepare(
      "INSERT INTO pair_codes (code, device_id, expires_at) VALUES (?, ?, ?) ON CONFLICT (code) DO NOTHING"
    )
      .bind(code, deviceId, expiresAt)
      .run();
    // expiresIn lets the clock count down without trusting its own clock
    // (a Pi has no clock battery, so its time can be off right after boot).
    if (result.meta.changes === 1) return json({ code, expiresAt, expiresIn: CODE_TTL_MS });
  }
  return json({ error: "Could not create a code, try again" }, 503);
}

async function cancelPairing(env, deviceId) {
  await env.DB.prepare("DELETE FROM pair_codes WHERE device_id = ?").bind(deviceId).run();
  return json({ ok: true });
}

// Config for a device. With includeCode, also whether its pairing code is still
// waiting to be claimed (so the clock can tell "claimed" from "still waiting").
async function getDeviceConfig(env, deviceId, { includeCode = false } = {}) {
  const [deviceRes, codeRes] = await env.DB.batch([
    env.DB.prepare("SELECT config, updated_at FROM devices WHERE device_id = ?").bind(deviceId),
    env.DB.prepare("SELECT 1 FROM pair_codes WHERE device_id = ? AND expires_at >= ? LIMIT 1").bind(
      deviceId,
      Date.now()
    ),
  ]);
  const row = deviceRes.results[0];
  const body = { config: parseConfig(row), updatedAt: row?.updated_at ?? null };
  if (includeCode) body.codeActive = codeRes.results.length > 0;
  return json(body);
}

// --- browser side ------------------------------------------------------------

async function claimCode(env, rawCode) {
  const code = rawCode.toUpperCase();
  if (code.length !== CODE_LENGTH || [...code].some((c) => !CODE_ALPHABET.includes(c))) {
    return json({ error: "That code doesn't look right" }, 400);
  }
  const now = Date.now();
  // Delete-and-return in one statement, so a code can only ever be claimed once.
  const claimed = await env.DB.prepare(
    "DELETE FROM pair_codes WHERE code = ? AND expires_at >= ? RETURNING device_id"
  )
    .bind(code, now)
    .first();
  if (!claimed) return json({ error: "Code not found or expired" }, 404);

  const editKey = randomKey();
  const [, row] = await env.DB.batch([
    env.DB.prepare("INSERT INTO edit_keys (edit_key, device_id, created_at) VALUES (?, ?, ?)").bind(
      editKey,
      claimed.device_id,
      now
    ),
    env.DB.prepare("SELECT config, updated_at FROM devices WHERE device_id = ?").bind(claimed.device_id),
  ]);
  const device = row.results[0];
  return json({ editKey, config: parseConfig(device), updatedAt: device?.updated_at ?? null });
}

async function editConfig(env, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Expected JSON" }, 400);
  }
  if (typeof body?.editKey !== "string") return json({ error: "Missing editKey" }, 400);

  const key = await env.DB.prepare("SELECT device_id FROM edit_keys WHERE edit_key = ?")
    .bind(body.editKey)
    .first();
  if (!key) return json({ error: "This browser is no longer linked to that clock" }, 403);

  if (body.config !== undefined) {
    const text = JSON.stringify(body.config);
    if (text.length > MAX_CONFIG_BYTES) return json({ error: "Config too large" }, 413);
    await env.DB.prepare("UPDATE devices SET config = ?, updated_at = ? WHERE device_id = ?")
      .bind(text, Date.now(), key.device_id)
      .run();
  }
  return getDeviceConfig(env, key.device_id);
}

// --- router ------------------------------------------------------------------

/** Returns a Response for pairing routes, or null if the path isn't one. */
export async function handlePairing(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  let m = path.match(/^\/api\/device\/([^/]+)\/(pair|config)$/);
  if (m) {
    const deviceId = decodeURIComponent(m[1]);
    if (!DEVICE_ID_RE.test(deviceId)) return json({ error: "Invalid device id" }, 400);
    if (m[2] === "pair" && method === "POST") return startPairing(env, deviceId);
    if (m[2] === "pair" && method === "DELETE") return cancelPairing(env, deviceId);
    if (m[2] === "config" && method === "GET") return getDeviceConfig(env, deviceId, { includeCode: true });
    return json({ error: "Method not allowed" }, 405);
  }

  m = path.match(/^\/api\/pair\/([^/]+)$/);
  if (m) {
    if (method !== "POST") return json({ error: "Method not allowed" }, 405);
    return claimCode(env, decodeURIComponent(m[1]));
  }

  if (path === "/api/edit") {
    if (method !== "POST") return json({ error: "Method not allowed" }, 405);
    return editConfig(env, request);
  }

  return null;
}
