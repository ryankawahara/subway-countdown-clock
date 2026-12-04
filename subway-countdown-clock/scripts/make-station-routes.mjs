// Writes pages/api/station-routes.json: { stationId: ["A", "C", ...] }, every
// route the MTA's published schedule stops there at any time (late nights and
// weekends included). The Worker uses it, via `npm run worker:data`, to fetch
// only the feeds a request needs when LOW_CPU is on.
//
// Run with `npm run stations:routes` when the schedule changes (a few times a year).
import { writeFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

const GTFS_URL = "https://rrgtfsfeeds.s3.amazonaws.com/gtfs_subway.zip";

// Minimal zip reader: enough for the MTA's file (stored or deflated entries).
function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("Not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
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
    files[name] = () => (method === 0 ? data : inflateRawSync(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// Rows of a simple CSV (the GTFS files here have no quoted commas in these columns).
function* rows(text) {
  const lines = text.split(/\r?\n/);
  const header = lines[0].split(",");
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const cols = lines[i].split(",");
    const row = {};
    header.forEach((h, j) => (row[h] = cols[j]));
    yield row;
  }
}

const res = await fetch(GTFS_URL);
if (!res.ok) throw new Error(`Download failed: ${res.status}`);
const files = unzip(Buffer.from(await res.arrayBuffer()));

const routeOfTrip = new Map();
for (const t of rows(files["trips.txt"]().toString())) routeOfTrip.set(t.trip_id, t.route_id);

const routes = {};
for (const st of rows(files["stop_times.txt"]().toString())) {
  const route = routeOfTrip.get(st.trip_id);
  if (!route) continue;
  const station = /[NS]$/.test(st.stop_id) ? st.stop_id.slice(0, -1) : st.stop_id;
  // Express variants (6X, 7X, FX) share their line's feed.
  (routes[station] ??= new Set()).add(route.replace(/X$/, ""));
}

const out = {};
for (const id of Object.keys(routes).sort()) out[id] = [...routes[id]].sort();
writeFileSync(
  new URL("../pages/api/station-routes.json", import.meta.url),
  JSON.stringify(out) + "\n"
);
console.log(`Wrote pages/api/station-routes.json (${Object.keys(out).length} stations)`);
