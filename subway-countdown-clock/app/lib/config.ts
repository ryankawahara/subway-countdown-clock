// The settings a clock gets from the server (set on /setup, read on /).
import complexOf from "./complexes.json";

const COMPLEX = complexOf as Record<string, string>;

export type DisplayMode = "portrait" | "compact" | "normal";

/** A bus stop on the clock. Name and direction come from the stop list, so the clock can label it even with no buses due. */
export type BusStop = { id: string; name: string; toward: string; lat?: number; lon?: number };

/**
 * A favorite Citi Bike dock. Its counts show as a tag in the heading of the
 * station or bus stop in `near` (a StationGroup key, or "bus:<stop name>"):
 * the closest one, worked out on /setup, unless `pinned` (the user chose).
 * With no such heading on the clock, it shows under the time.
 * `role` says what it's for: "pickup" shows bikes only, "dropoff" open docks
 * only. `alts` are the nearest other docks (closest first), offered on the
 * clock when this one has no bikes (pickup) or no room (dropoff).
 */
export type BikeRole = "both" | "pickup" | "dropoff";
export type BikeAlt = { id: string; name: string; feet: number };
export type BikeDock = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  near: string | null;
  pinned: boolean;
  role: BikeRole;
  alts: BikeAlt[];
};
export const MAX_BIKE_ALTS = 3;

/** Where to get the weather for (the clock asks Open-Meteo directly). */
export type Weather = { lat: number; lon: number; label: string };

export type ClockConfig = {
  stations: string[]; // stop ids with direction, in display order, e.g. ["A40N", "A40S"]
  buses: BusStop[]; // shown after the stations, in this order
  combine: string[]; // station complexes shown as one station with all their lines (MTA complex ids)
  weather: Weather | null; // shown next to the time; null = off
  bikes: BikeDock[]; // Citi Bike docks, in order
  displayMode: DisplayMode;
  zoom: number; // percent, 50-200
};

export const DISPLAY_MODES: { id: DisplayMode; label: string; hint: string }[] = [
  { id: "portrait", label: "Portrait", hint: "Tall screen, 480×800" },
  { id: "compact", label: "Compact", hint: "Wide screen, 800×480" },
  { id: "normal", label: "Normal", hint: "Big text, one column" },
];

export const DEFAULT_CONFIG: ClockConfig = { stations: [], buses: [], combine: [], weather: null, bikes: [], displayMode: "portrait", zoom: 100 };

const STOP_ID_RE = /^[A-Z0-9]{2,4}[NS]$/;
const BUS_STOP_RE = /^\d{3,7}$/; // same as worker/bus.js
export const MAX_BUS_STOPS = 6; // same as worker/bus.js
const BIKE_DOCK_RE = /^[A-Za-z0-9._-]{1,64}$/; // same as worker/bikes.js
export const MAX_BIKE_DOCKS = 6; // same as worker/bikes.js
const coord = (v: unknown, max: number) => (typeof v === "number" && Math.abs(v) <= max ? Math.round(v * 1e5) / 1e5 : undefined);
const shortText = (v: unknown) => (typeof v === "string" ? v.slice(0, 80) : "");

/** Turns whatever the server holds into a valid config (fills gaps with defaults). */
export function normalizeConfig(raw: unknown): ClockConfig {
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const stations = Array.isArray(c.stations)
    ? [...new Set(c.stations.filter((s): s is string => typeof s === "string" && STOP_ID_RE.test(s)))]
    : [];
  const displayMode = DISPLAY_MODES.some((m) => m.id === c.displayMode)
    ? (c.displayMode as DisplayMode)
    : DEFAULT_CONFIG.displayMode;
  const zoomNum = typeof c.zoom === "number" ? c.zoom : DEFAULT_CONFIG.zoom;
  const zoom = Math.min(200, Math.max(50, Math.round(zoomNum / 10) * 10));
  const buses: BusStop[] = [];
  for (const b of Array.isArray(c.buses) ? c.buses : []) {
    const id = b && typeof b === "object" ? (b as Record<string, unknown>).id : null;
    if (typeof id !== "string" || !BUS_STOP_RE.test(id) || buses.some((x) => x.id === id)) continue;
    const r = b as Record<string, unknown>;
    const lat = coord(r.lat, 90);
    const lon = coord(r.lon, 180);
    buses.push({ id, name: shortText(r.name) || `Stop ${id}`, toward: shortText(r.toward), ...(lat !== undefined && lon !== undefined ? { lat, lon } : {}) });
    if (buses.length === MAX_BUS_STOPS) break;
  }
  const combine = Array.isArray(c.combine)
    ? [...new Set(c.combine.filter((x): x is string => typeof x === "string" && /^\d{1,4}$/.test(x)))]
    : [];
  let weather: Weather | null = null;
  const w = c.weather as Record<string, unknown> | null | undefined;
  if (w && typeof w === "object" && typeof w.lat === "number" && typeof w.lon === "number" && Math.abs(w.lat) <= 90 && Math.abs(w.lon) <= 180) {
    weather = { lat: Math.round(w.lat * 1e3) / 1e3, lon: Math.round(w.lon * 1e3) / 1e3, label: shortText(w.label) || "Here" };
  }
  const bikes: BikeDock[] = [];
  for (const b of Array.isArray(c.bikes) ? c.bikes : []) {
    const r = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
    const id = r.id;
    const lat = coord(r.lat, 90);
    const lon = coord(r.lon, 180);
    if (typeof id !== "string" || !BIKE_DOCK_RE.test(id) || lat === undefined || lon === undefined || bikes.some((x) => x.id === id)) continue;
    const near = typeof r.near === "string" && /^(bus:.{1,80}|c?\d{1,4}|[A-Z0-9]{2,4})$/.test(r.near) ? r.near : null;
    const role: BikeRole = r.role === "pickup" || r.role === "dropoff" ? r.role : "both";
    const alts: BikeAlt[] = [];
    for (const a of Array.isArray(r.alts) ? r.alts : []) {
      const x = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
      if (typeof x.id !== "string" || !BIKE_DOCK_RE.test(x.id) || x.id === id || alts.some((y) => y.id === x.id)) continue;
      alts.push({ id: x.id, name: shortText(x.name) || "Citi Bike", feet: typeof x.feet === "number" && x.feet >= 0 ? Math.round(x.feet) : 0 });
      if (alts.length === MAX_BIKE_ALTS) break;
    }
    bikes.push({ id, name: shortText(r.name) || "Citi Bike", lat, lon, near, pinned: r.pinned === true && near !== null, role, alts });
    if (bikes.length === MAX_BIKE_DOCKS) break;
  }
  return { stations, buses, combine, weather, bikes, displayMode, zoom };
}

export type StationGroup = {
  key: string; // the station id, or "c<complex id>" for a combined complex
  bases: string[]; // station ids (without direction), in order
  dirs: ("N" | "S")[]; // N before S
  ids: { N: string[]; S: string[] }; // chosen stop ids per direction
};

/** The MTA complex a station belongs to, if it shares one with other stations. */
export function complexOfStation(base: string): string | undefined {
  return COMPLEX[base];
}

/**
 * Groups ["A40N","A40S","231S"] into one entry per station, keeping order.
 * Stations of a complex in `combine` share one entry (Times Sq with all its lines).
 */
export function groupStations(stations: string[], combine: string[] = []): StationGroup[] {
  const groups: StationGroup[] = [];
  for (const id of stations) {
    const base = id.slice(0, -1);
    const dir = id.slice(-1) as "N" | "S";
    const cx = COMPLEX[base];
    const key = cx && combine.includes(cx) ? `c${cx}` : base;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, bases: [], dirs: [], ids: { N: [], S: [] } }));
    if (!g.bases.includes(base)) g.bases.push(base);
    if (!g.dirs.includes(dir)) g.dirs.push(dir);
    if (!g.ids[dir].includes(id)) g.ids[dir].push(id);
  }
  for (const g of groups) g.dirs.sort(); // N before S
  return groups;
}

/** The stop ids in group order (to save after reordering groups). */
export function flattenGroups(groups: StationGroup[]): string[] {
  return groups.flatMap((g) => g.bases.flatMap((b) => (["N", "S"] as const).filter((d) => g.ids[d].includes(b + d)).map((d) => b + d)));
}

/** Bus stops with the same name (the two sides of one street) grouped together, keeping order. */
export function groupBuses(buses: BusStop[]): { name: string; stops: BusStop[] }[] {
  const groups: { name: string; stops: BusStop[] }[] = [];
  for (const b of buses) {
    const g = groups.find((x) => x.name === b.name);
    if (g) g.stops.push(b);
    else groups.push({ name: b.name, stops: [b] });
  }
  return groups;
}
