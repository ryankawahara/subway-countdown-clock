// Citi Bike dock counts from the public GBFS feed (Lyft; no key). Used by
// /api/mta when the BIKES flag is on.
//
// The live feed is one ~1 MB uncompressed file for the whole city. Parsing it
// all would cost more CPU than the free plan allows per request, so it's kept
// as text (fetched at most once a minute per Worker instance, shared by every
// clock). Once per download, one pass of native string searches notes where
// each dock's object starts; after that each wanted dock is a map lookup and
// only its own small object is parsed.

const STATUS_URL = "https://gbfs.lyft.com/gbfs/2.3/bkn/en/station_status.json";
const STATUS_TTL_MS = 60 * 1000; // the feed's own ttl
export const BIKE_DOCK_RE = /^[A-Za-z0-9._-]{1,64}$/; // UUIDs and long numeric ids
// Up to 6 favorites, each with up to 3 nearby backups (offered when it's empty or full).
export const MAX_BIKE_DOCKS = 24;

let indexed = { text: null, at: new Map() }; // dock id -> offset of its object in text

function indexOf(text) {
  if (indexed.text === text) return indexed.at;
  const at = new Map();
  const key = '"station_id": "';
  for (let i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {
    const start = i + key.length;
    at.set(text.slice(start, text.indexOf('"', start)), i);
  }
  indexed = { text, at };
  return at;
}

async function fetchStatusText() {
  const res = await fetch(STATUS_URL);
  if (!res.ok) {
    console.error(`Citi Bike: HTTP ${res.status}`);
    return null;
  }
  return res.text();
}

// The JSON object containing position `at` in `text` (a dock's own object;
// its only nested values are a small array of objects).
function objectAround(text, at) {
  const start = text.lastIndexOf("{", at);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 123) depth++; // {
    else if (c === 125 && --depth === 0) return text.slice(start, i + 1); // }
  }
  return null;
}

/**
 * Counts for each dock id: { classic, ebikes, docks, renting, returning },
 * or null for a dock that isn't in the feed (or if the feed is down).
 * @param {string[]} ids  validated with BIKE_DOCK_RE
 * @param {(key: string, ttl: number, load: () => Promise<any>) => Promise<any>} cached
 */
export async function getBikeDocks(ids, cached) {
  let text = null;
  try {
    text = await cached("bikes:status", STATUS_TTL_MS, fetchStatusText);
  } catch (err) {
    console.error("Citi Bike failed:", String(err));
  }
  const docks = {};
  const index = text ? indexOf(text) : null;
  for (const id of ids) {
    docks[id] = null;
    const at = index?.get(id);
    if (at === undefined) continue;
    try {
      const s = JSON.parse(objectAround(text, at));
      if (s.station_id !== id) continue;
      const bikes = s.num_bikes_available ?? 0;
      const ebikes = s.num_ebikes_available ?? 0;
      docks[id] = {
        classic: Math.max(0, bikes - ebikes),
        ebikes,
        docks: s.num_docks_available ?? 0,
        renting: s.is_renting === 1 && s.is_installed === 1,
        returning: s.is_returning === 1 && s.is_installed === 1,
      };
    } catch {
      // leave it null
    }
  }
  return docks;
}
