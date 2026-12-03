// The settings a clock gets from the server (set on /setup, read on /).

export type DisplayMode = "portrait" | "compact" | "normal";

export type ClockConfig = {
  stations: string[]; // stop ids with direction, in display order, e.g. ["A40N", "A40S"]
  displayMode: DisplayMode;
  zoom: number; // percent, 50-200
};

export const DISPLAY_MODES: { id: DisplayMode; label: string; hint: string }[] = [
  { id: "portrait", label: "Portrait", hint: "Tall screen, 480×800" },
  { id: "compact", label: "Compact", hint: "Wide screen, 800×480" },
  { id: "normal", label: "Normal", hint: "Big text, one column" },
];

export const DEFAULT_CONFIG: ClockConfig = { stations: [], displayMode: "portrait", zoom: 100 };

const STOP_ID_RE = /^[A-Z0-9]{2,4}[NS]$/;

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
  return { stations, displayMode, zoom };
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
