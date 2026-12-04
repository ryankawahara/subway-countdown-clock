// Writes app/lib/stations.json, the station list the /setup page searches:
//   [{ id, name, borough, lines: ["A","C"], north: "Uptown", south: "Downtown", complex, lat, lon }, ...]
// complex: the MTA's station complex id, shared by stations you can transfer
// between inside (Times Sq: 1/2/3, N/Q/R/W, 7, S and the A/C/E at Port Authority).
//
// Source: the MTA's public "MTA Subway Stations" dataset on data.ny.gov.
// Run with `npm run stations:data` to refresh it (only needed when stations change).
import { writeFileSync } from "node:fs";

const URL_CSV = "https://data.ny.gov/resource/39hk-dx4f.csv?$limit=5000";
const BOROUGHS = { M: "Manhattan", Bk: "Brooklyn", Q: "Queens", Bx: "Bronx", SI: "Staten Island" };

// Minimal CSV parser (quoted fields, "" escapes).
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else if (c !== "\r") field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const res = await fetch(URL_CSV);
if (!res.ok) throw new Error(`Download failed: ${res.status}`);
const [header, ...rows] = parseCsv(await res.text());
const col = (name) => {
  const i = header.indexOf(name);
  if (i < 0) throw new Error(`Missing column ${name}`);
  return i;
};
const c = {
  id: col("gtfs_stop_id"), name: col("stop_name"), borough: col("borough"), complex: col("complex_id"),
  lat: col("gtfs_latitude"), lon: col("gtfs_longitude"),
  routes: col("daytime_routes"), north: col("north_direction_label"), south: col("south_direction_label"),
};

const stations = rows
  .filter((r) => r[c.id])
  .map((r) => ({
    id: r[c.id],
    name: r[c.name],
    borough: BOROUGHS[r[c.borough]] || r[c.borough],
    lines: r[c.routes].split(" ").filter(Boolean).map((l) => (l === "SIR" ? "SI" : l)),
    north: r[c.north] || "",
    south: r[c.south] || "",
    complex: r[c.complex],
    lat: Math.round(Number(r[c.lat]) * 1e4) / 1e4, // for weather; ~10 m is plenty
    lon: Math.round(Number(r[c.lon]) * 1e4) / 1e4,
  }))
  .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }) || a.id.localeCompare(b.id));

writeFileSync(new URL("../app/lib/stations.json", import.meta.url), JSON.stringify(stations) + "\n");

// app/lib/complexes.json: { stationId: complexId } for complexes with more
// than one station, small enough for the clock page to load.
const members = {};
for (const st of stations) (members[st.complex] ??= []).push(st.id);
const complexes = {};
for (const [cx, ids] of Object.entries(members)) if (ids.length > 1) for (const id of ids) complexes[id] = cx;
writeFileSync(new URL("../app/lib/complexes.json", import.meta.url), JSON.stringify(complexes) + "\n");
console.log(`Wrote app/lib/stations.json (${stations.length} stations)`);
