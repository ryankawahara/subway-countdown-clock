// Writes public/bus-stops.json: every NYC bus stop with the routes that stop
// there and where they head, for the phone setup page's bus stop search.
//
// It's a static file: served free by Cloudflare without running the Worker,
// and downloaded only by the setup page (never the clock), which searches it
// on the phone.
//
// Format (compact, one array per stop):
//   [stopId, name, lat, lon, "Q47 Q58", "LaGuardia Airport|Jackson Hts"]
// stopId is the Bus Time id without its "MTA_" prefix.
//
// Run with `npm run bus:data` when the schedules change (a few times a year).
// Downloads ~55 MB of MTA schedule data; takes a minute or two.
import { writeFileSync } from "node:fs";
import { createInflateRaw } from "node:zlib";
import { Readable } from "node:stream";

const FEEDS = ["b", "bx", "m", "q", "si", "busco"].map(
  (b) => `https://rrgtfsfeeds.s3.amazonaws.com/gtfs_${b}.zip`
);

// Zip entries by name (stored or deflated), as streams.
function zipEntries(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("Not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    entries[name] = () => {
      const raw = Readable.from([data]);
      return method === 0 ? raw : raw.pipe(createInflateRaw());
    };
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// One CSV line into fields (handles quoted fields with commas).
function splitCsv(line) {
  if (!line.includes('"')) return line.split(",");
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') (cur += '"'), i++;
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") out.push(cur), (cur = "");
    else cur += c;
  }
  out.push(cur);
  return out;
}

// Calls onRow(fields, column) for every row of a CSV stream.
async function eachRow(stream, onRow) {
  let rest = "";
  let col = null;
  const handle = (line) => {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line) return;
    const fields = splitCsv(line);
    if (!col) {
      col = Object.fromEntries(fields.map((h, i) => [h.replace(/^﻿/, ""), i]));
      return;
    }
    onRow(fields, col);
  };
  for await (const chunk of stream) {
    const lines = (rest + chunk.toString("utf8")).split("\n");
    rest = lines.pop();
    for (const line of lines) handle(line);
  }
  handle(rest);
}

// "GRAND AV/74 ST" -> "Grand Av/74 St"; "via" stays lower case, like Bus Time's destinations.
const titleCase = (s) =>
  s
    .toLowerCase()
    .replace(/(^|[\s/\-(&.])([a-z])/g, (_, sep, c) => sep + c.toUpperCase())
    .replace(/ Via /g, " via ")
    .replace(/(Sbs|Ltd|Jfk|Lga)/g, (w) => w.toUpperCase())
    .trim();

const stops = new Map(); // id -> { name, lat, lon, routes: Set, toward: Map(headsign -> count) }

for (const url of FEEDS) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const zip = zipEntries(Buffer.from(await res.arrayBuffer()));

  const routeName = new Map();
  await eachRow(zip["routes.txt"](), (f, c) => routeName.set(f[c.route_id], f[c.route_short_name] || f[c.route_id]));

  const tripInfo = new Map(); // trip_id -> [route, headsign]
  await eachRow(zip["trips.txt"](), (f, c) =>
    tripInfo.set(f[c.trip_id], [routeName.get(f[c.route_id]) || f[c.route_id], titleCase(f[c.trip_headsign] || "")])
  );

  await eachRow(zip["stops.txt"](), (f, c) => {
    const id = f[c.stop_id];
    if (!stops.has(id)) {
      stops.set(id, {
        name: titleCase(f[c.stop_name]),
        lat: Number(f[c.stop_lat]),
        lon: Number(f[c.stop_lon]),
        routes: new Set(),
        toward: new Map(),
      });
    }
  });

  // Which routes stop where, and where they head (counted once per trip).
  await eachRow(zip["stop_times.txt"](), (f, c) => {
    const trip = tripInfo.get(f[c.trip_id]);
    const stop = stops.get(f[c.stop_id]);
    if (!trip || !stop) return;
    stop.routes.add(trip[0]);
    if (trip[1]) stop.toward.set(trip[1], (stop.toward.get(trip[1]) || 0) + 1);
  });
  console.log(`${url.split("/").pop()}: ${stops.size} stops so far`);
}

const routeOrder = (a, b) => a.localeCompare(b, "en", { numeric: true });
const out = [];
for (const [id, s] of stops) {
  if (s.routes.size === 0) continue; // not served by any scheduled trip
  const toward = [...s.toward.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([h]) => h);
  out.push([id, s.name, +s.lat.toFixed(5), +s.lon.toFixed(5), [...s.routes].sort(routeOrder).join(" "), toward.join("|")]);
}
out.sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));

const json = JSON.stringify(out);
writeFileSync(new URL("../public/bus-stops.json", import.meta.url), json);
console.log(`Wrote public/bus-stops.json: ${out.length} stops, ${(json.length / 1024).toFixed(0)} KB`);
