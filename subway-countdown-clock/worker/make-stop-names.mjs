// Writes worker/stop-names.json: { stopId: stop_name } from pages/api/station-data.json.
// The Worker only needs station names, and the full file (~300 KB) costs CPU to
// load every time Cloudflare starts a fresh Worker instance.
// Run with `npm run worker:data` after changing station-data.json.
import { readFileSync, writeFileSync } from "node:fs";

const stations = JSON.parse(readFileSync(new URL("../pages/api/station-data.json", import.meta.url)));
const names = {};
for (const [id, s] of Object.entries(stations)) names[id] = s.stop_name;
writeFileSync(new URL("./stop-names.json", import.meta.url), JSON.stringify(names) + "\n");
console.log(`Wrote ${Object.keys(names).length} station names`);
