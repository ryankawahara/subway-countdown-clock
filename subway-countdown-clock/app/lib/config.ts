// The settings a clock gets from the server (set on /setup, read on /).

export type DisplayMode = "portrait" | "compact" | "normal";

/** A bus stop on the clock. Name and direction come from the stop list, so the clock can label it even with no buses due. */
export type BusStop = { id: string; name: string; toward: string };

export type ClockConfig = {
  stations: string[]; // stop ids with direction, in display order, e.g. ["A40N", "A40S"]
  buses: BusStop[]; // shown after the stations, in this order
  displayMode: DisplayMode;
  zoom: number; // percent, 50-200
};

export const DISPLAY_MODES: { id: DisplayMode; label: string; hint: string }[] = [
  { id: "portrait", label: "Portrait", hint: "Tall screen, 480×800" },
  { id: "compact", label: "Compact", hint: "Wide screen, 800×480" },
  { id: "normal", label: "Normal", hint: "Big text, one column" },
];

export const DEFAULT_CONFIG: ClockConfig = { stations: [], buses: [], displayMode: "portrait", zoom: 100 };

const STOP_ID_RE = /^[A-Z0-9]{2,4}[NS]$/;
const BUS_STOP_RE = /^\d{3,7}$/; // same as worker/bus.js
export const MAX_BUS_STOPS = 6; // same as worker/bus.js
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
    buses.push({ id, name: shortText(r.name) || `Stop ${id}`, toward: shortText(r.toward) });
    if (buses.length === MAX_BUS_STOPS) break;
  }
  return { stations, buses, displayMode, zoom };
}

/** Groups ["A40N","A40S","231S"] into [{ base: "A40", dirs: ["N","S"] }, { base: "231", dirs: ["S"] }], keeping order. */
export function groupStations(stations: string[]): { base: string; dirs: ("N" | "S")[] }[] {
  const groups: { base: string; dirs: ("N" | "S")[] }[] = [];
  for (const id of stations) {
    const base = id.slice(0, -1);
    const dir = id.slice(-1) as "N" | "S";
    let g = groups.find((x) => x.base === base);
    if (!g) groups.push((g = { base, dirs: [] }));
    if (!g.dirs.includes(dir)) g.dirs.push(dir);
  }
  for (const g of groups) g.dirs.sort(); // N before S
  return groups;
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
