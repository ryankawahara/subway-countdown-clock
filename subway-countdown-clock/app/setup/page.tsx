"use client";
// Setup, on a phone or laptop: enter the code the clock shows, then choose
// stations and display settings. Saving sends them to the clock, which picks
// them up within about 15 seconds.

import { useEffect, useMemo, useState } from "react";
import stationList from "../lib/stations.json";
import { Bullet, BusBadge } from "../lib/lines";
import {
  type BikeDock,
  type BikeRole,
  type BusStop,
  type ClockConfig,
  DEFAULT_CONFIG,
  DISPLAY_MODES,
  MAX_BIKE_ALTS,
  MAX_BIKE_DOCKS,
  MAX_BUS_STOPS,
  complexOfStation,
  flattenGroups,
  groupBuses,
  groupStations,
  normalizeConfig,
} from "../lib/config";

type Station = {
  id: string;
  name: string;
  borough: string;
  lines: string[];
  north: string;
  south: string;
  complex: string;
  lat: number;
  lon: number;
};
const STATIONS = stationList as Station[];
const BY_ID = new Map(STATIONS.map((s) => [s.id, s]));
// Complexes with more than one station: complex id -> its stations.
const COMPLEX_MEMBERS = new Map<string, Station[]>();
for (const s of STATIONS) {
  if (!complexOfStation(s.id)) continue;
  const list = COMPLEX_MEMBERS.get(s.complex) ?? [];
  list.push(s);
  COMPLEX_MEMBERS.set(s.complex, list);
}
const unique = <T,>(xs: T[]) => [...new Set(xs)];
/** "Times Sq-42 St / 42 St-Port Authority Bus Terminal" */
const namesOf = (stations: Station[]) => unique(stations.map((s) => s.name)).join(" / ");
/** Every line at these stations, each once, in the usual order. */
const linesOf = (stations: Station[]) => LINES.filter((l) => stations.some((s) => s.lines.includes(l)));
/** "Uptown / Queens", or null if no train leaves these stations that way. */
function directionsOf(stations: Station[], dir: "N" | "S") {
  const labels = unique(stations.map((s) => directionLabel(s, dir)).filter((x): x is string => !!x));
  return labels.length ? labels.join(" / ") : null;
}
const LINES = ["1", "2", "3", "4", "5", "6", "7", "A", "C", "E", "B", "D", "F", "M", "G", "J", "Z", "L", "N", "Q", "R", "W", "S", "SI"];
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const EDIT_KEY = "clockEditKey";
const MAX_RESULTS = 60;

async function post(path: string, body?: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Something went wrong (${res.status})`), { status: res.status });
  return data;
}

/** "Uptown", "Manhattan"... or null for a direction no train leaves in (the last stop). */
function directionLabel(station: Station | undefined, dir: "N" | "S"): string | null {
  const label = station ? (dir === "N" ? station.north : station.south) : "";
  if (/^last stop$/i.test(label)) return null;
  return label || (dir === "N" ? "Northbound" : "Southbound");
}

// Search words: "times sq 42" matches "Times Sq-42 St"; "ave"/"street" work too.
function words(s: string) {
  return s
    .toLowerCase()
    .replace(/\bavenue\b|\bave\b/g, "av")
    .replace(/\bstreet\b/g, "st")
    .replace(/\bsquare\b/g, "sq")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
const SEARCH_INDEX = STATIONS.map((s) => words(`${s.name} ${s.borough}`).join(" "));

export default function SetupPage() {
  const [phase, setPhase] = useState<"loading" | "link" | "edit">("loading");
  const [linkError, setLinkError] = useState("");
  const [initialCode, setInitialCode] = useState("");
  const [saved, setSaved] = useState<ClockConfig | null>(null); // what the clock has now

  async function claim(code: string) {
    try {
      const data = await post(`/api/pair/${encodeURIComponent(code.trim().toUpperCase())}`);
      localStorage.setItem(EDIT_KEY, data.editKey);
      window.history.replaceState(null, "", window.location.pathname); // so a reload doesn't reuse the code
      setSaved(data.config ? normalizeConfig(data.config) : null);
      setLinkError("");
      setPhase("edit");
    } catch (err) {
      setLinkError((err as Error).message);
      setPhase("link");
    }
  }

  // On open: a ?code= from the clock's QR code, else this browser's saved link.
  async function start() {
    const code = new URLSearchParams(window.location.search).get("code");
    if (code) {
      setInitialCode(code.toUpperCase());
      claim(code);
    } else if (localStorage.getItem(EDIT_KEY)) {
      post("/api/edit", { editKey: localStorage.getItem(EDIT_KEY) })
        .then((data) => {
          setSaved(data.config ? normalizeConfig(data.config) : null);
          setPhase("edit");
        })
        .catch((err) => {
          if (err.status === 403) {
            localStorage.removeItem(EDIT_KEY);
            setLinkError("This browser isn't linked to a clock any more. Enter a new code.");
          } else setLinkError(err.message);
          setPhase("link");
        });
    } else setPhase("link");
  }
  useEffect(() => {
    start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function unlink() {
    if (!window.confirm("Unlink this browser from the clock? You'll need a new code from the clock to change it again.")) return;
    localStorage.removeItem(EDIT_KEY);
    setSaved(null);
    setLinkError("");
    setInitialCode("");
    setPhase("link");
  }

  return (
    <div className="min-h-screen bg-gray-900 text-white">
      {phase === "loading" && <p className="p-8 text-center text-gray-400">Loading…</p>}
      {phase === "link" && <LinkScreen initialCode={initialCode} error={linkError} onSubmit={claim} />}
      {phase === "edit" && <Editor saved={saved} onSaved={setSaved} onUnlink={unlink} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 1: enter the clock's code

function LinkScreen({ initialCode, error, onSubmit }: { initialCode: string; error: string; onSubmit: (code: string) => Promise<void> }) {
  const [code, setCode] = useState(initialCode);
  const [busy, setBusy] = useState(false);

  async function submit(value: string) {
    if (value.length !== 4 || busy) return;
    setBusy(true);
    await onSubmit(value);
    setBusy(false);
  }

  return (
    <div className="max-w-md mx-auto px-6 py-12">
      <h1 className="text-3xl font-bold mb-2">Set up your clock</h1>
      <p className="text-gray-400 mb-8">
        Enter the 4-character code shown on the clock. No code showing? Tap the clock, then tap ⚙️.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(code);
        }}
      >
        <input
          value={code}
          onChange={(e) => {
            const v = [...e.target.value.toUpperCase()].filter((c) => CODE_ALPHABET.includes(c)).join("").slice(0, 4);
            setCode(v);
            if (v.length === 4) submit(v);
          }}
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          inputMode="text"
          aria-label="Code from the clock"
          placeholder="7K3P"
          className="w-full bg-black border-2 border-gray-600 focus:border-blue-500 outline-none rounded-xl text-center font-mono font-bold text-5xl tracking-[0.3em] py-5 placeholder:text-gray-700"
        />
        <button
          type="submit"
          disabled={code.length !== 4 || busy}
          className="mt-4 w-full bg-blue-600 enabled:hover:bg-blue-700 disabled:opacity-40 rounded-xl py-4 text-lg font-semibold"
        >
          {busy ? "Linking…" : "Link to clock"}
        </button>
      </form>
      {error && <p className="mt-4 text-red-400">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 2: choose stations and display settings

function Editor({ saved, onSaved, onUnlink }: { saved: ClockConfig | null; onSaved: (c: ClockConfig) => void; onUnlink: () => void }) {
  const [draft, setDraft] = useState<ClockConfig>(saved ?? DEFAULT_CONFIG);
  const [status, setStatus] = useState<{ kind: "ok" | "err" | "busy"; text: string } | null>(null);
  // Citi Bike's dock list (~800 KB), loaded only when the Citi Bike settings are used.
  const [bikeInfo, setBikeInfo] = useState<BikeInfo[] | null>(null);
  const [bikeInfoError, setBikeInfoError] = useState(false);
  const [bikeInfoLoading, setBikeInfoLoading] = useState(false);

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved ?? DEFAULT_CONFIG) || !saved;
  const groups = groupStations(draft.stations, draft.combine);
  // Changes are functions of the latest draft, so quick taps don't undo each other.
  const update = (change: (d: ClockConfig) => Partial<ClockConfig>) => {
    setDraft((d) => {
      const next = { ...d, ...change(d) };
      // Weather follows the first station.
      if (next.weather) next.weather = weatherPlace(next.stations);
      // Citi Bike docks follow the closest station or bus stop, unless placed by hand.
      next.bikes = placeBikes(next);
      return next;
    });
    setStatus(null);
  };

  /** Add or remove stops; `combine` also shows that complex as one station. */
  function setStops(ids: string[], on: boolean, combine?: string) {
    update((d) => {
      const stations = on ? [...d.stations, ...ids.filter((id) => !d.stations.includes(id))] : d.stations.filter((s) => !ids.includes(s));
      let cx = combine && on && !d.combine.includes(combine) ? [...d.combine, combine] : d.combine;
      // A complex with none of its stations left is no longer combined.
      cx = cx.filter((c) => stations.some((id) => complexOfStation(id.slice(0, -1)) === c));
      return { stations, combine: cx };
    });
  }

  function toggle(id: string) {
    setStops([id], !draft.stations.includes(id));
  }

  function toggleBus(stop: BusStop) {
    update((d) => ({
      buses: d.buses.some((b) => b.id === stop.id)
        ? d.buses.filter((b) => b.id !== stop.id)
        : d.buses.length < MAX_BUS_STOPS
          ? [...d.buses, stop]
          : d.buses,
    }));
  }

  function moveBus(index: number, by: -1 | 1) {
    update((d) => {
      const b = [...d.buses];
      const j = index + by;
      if (j < 0 || j >= b.length) return {};
      [b[index], b[j]] = [b[j], b[index]];
      return { buses: b };
    });
  }

  function toggleBike(dock: BikeDock) {
    update((d) => ({
      bikes: d.bikes.some((b) => b.id === dock.id)
        ? d.bikes.filter((b) => b.id !== dock.id)
        : d.bikes.length < MAX_BIKE_DOCKS
          ? [...d.bikes, dock]
          : d.bikes,
    }));
  }

  function loadBikeInfo() {
    if (bikeInfo || bikeInfoLoading) return;
    setBikeInfoLoading(true);
    setBikeInfoError(false);
    fetch(BIKE_INFO_URL)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data: { data: { stations: BikeInfo[] } }) => {
        const list = data.data.stations.filter((d) => d.capacity > 0);
        setBikeInfo(list);
        // Docks saved before backups existed get theirs now.
        if (draft.bikes.some((b) => b.alts.length === 0)) {
          update((d) => ({ bikes: d.bikes.map((b) => (b.alts.length ? b : { ...b, alts: altsFor(b, list) })) }));
        }
      })
      .catch(() => setBikeInfoError(true))
      .finally(() => setBikeInfoLoading(false));
  }

  function setBikeRole(id: string, role: BikeRole) {
    update((d) => ({ bikes: d.bikes.map((b) => (b.id === id ? { ...b, role } : b)) }));
    loadBikeInfo();
  }

  /** Where a dock shows: "" = with the closest, else a spot key. */
  function setBikeSpot(id: string, spot: string) {
    update((d) => ({ bikes: d.bikes.map((b) => (b.id === id ? { ...b, near: spot || null, pinned: spot !== "" } : b)) }));
  }

  function moveGroup(index: number, by: -1 | 1) {
    update((d) => {
      const g = groupStations(d.stations, d.combine);
      const j = index + by;
      if (j < 0 || j >= g.length) return {};
      [g[index], g[j]] = [g[j], g[index]];
      return { stations: flattenGroups(g) };
    });
  }

  async function save() {
    setStatus({ kind: "busy", text: "Saving…" });
    try {
      const data = await post("/api/edit", { editKey: localStorage.getItem(EDIT_KEY), config: draft });
      const c = normalizeConfig(data.config);
      onSaved(c);
      setDraft(c);
      setStatus({ kind: "ok", text: "Saved ✓ Your clock will update within 15 seconds." });
    } catch (err) {
      setStatus({ kind: "err", text: (err as Error).message });
    }
  }

  return (
    <div className="max-w-xl mx-auto px-4 pt-6 pb-36">
      <header className="flex items-baseline justify-between mb-6">
        <h1 className="text-2xl font-bold">Your clock</h1>
        <span className="text-sm text-green-400">● Linked</span>
      </header>

      {/* What's on the clock */}
      <section className="mb-8">
        <h2 className="text-lg font-semibold mb-3">Stations on the clock</h2>
        {groups.length === 0 ? (
          <p className="text-gray-400 bg-gray-800 rounded-lg p-4">None yet. Add one below.</p>
        ) : (
          <ol className="space-y-2">
            {groups.map((g, i) => {
              const members = g.bases.map((b) => BY_ID.get(b)).filter((x): x is Station => !!x);
              return (
                <li key={g.key} className="bg-gray-800 rounded-lg p-3 flex items-center gap-3">
                  <div className="flex flex-col">
                    <button
                      onClick={() => moveGroup(i, -1)}
                      disabled={i === 0}
                      aria-label="Move up"
                      className="px-2 text-lg leading-none text-gray-300 disabled:text-gray-700"
                    >
                      ▲
                    </button>
                    <button
                      onClick={() => moveGroup(i, 1)}
                      disabled={i === groups.length - 1}
                      aria-label="Move down"
                      className="px-2 text-lg leading-none text-gray-300 disabled:text-gray-700"
                    >
                      ▼
                    </button>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold">{namesOf(members) || g.key}</span>
                      <span className="flex gap-1 flex-wrap">
                        {linesOf(members).map((l) => <Bullet key={l} line={l} size="1.25rem" />)}
                      </span>
                    </div>
                    {g.key.startsWith("c") && <div className="text-xs text-gray-400 mt-0.5">All lines, shown as one station</div>}
                    <div className="flex flex-wrap gap-2 mt-2">
                      {g.dirs.map((d) => {
                        const label = directionsOf(members, d) ?? (d === "N" ? "Northbound" : "Southbound");
                        return (
                          <button
                            key={d}
                            onClick={() => setStops(g.ids[d], false)}
                            className="text-sm bg-gray-700 hover:bg-gray-600 rounded-full pl-3 pr-2 py-1"
                            aria-label={`Remove ${label}`}
                          >
                            {label} <span className="text-gray-400 ml-1">✕</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <StationPicker selected={draft.stations} combine={draft.combine} onToggle={toggle} onSetStops={setStops} />

      {/* Bus stops */}
      <section className="mt-10 mb-8">
        <h2 className="text-lg font-semibold mb-3">Bus stops on the clock</h2>
        {draft.buses.length === 0 ? (
          <p className="text-gray-400 bg-gray-800 rounded-lg p-4">None. Add one below if you like.</p>
        ) : (
          <ol className="space-y-2">
            {draft.buses.map((b, i) => (
              <li key={b.id} className="bg-gray-800 rounded-lg p-3 flex items-center gap-3">
                <div className="flex flex-col">
                  <button onClick={() => moveBus(i, -1)} disabled={i === 0} aria-label="Move up" className="px-2 text-lg leading-none text-gray-300 disabled:text-gray-700">
                    ▲
                  </button>
                  <button
                    onClick={() => moveBus(i, 1)}
                    disabled={i === draft.buses.length - 1}
                    aria-label="Move down"
                    className="px-2 text-lg leading-none text-gray-300 disabled:text-gray-700"
                  >
                    ▼
                  </button>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-semibold">{b.name}</div>
                  <div className="text-sm text-gray-400 truncate">{b.toward ? `Toward ${b.toward}` : `Stop ${b.id}`}</div>
                </div>
                <button onClick={() => toggleBus(b)} aria-label={`Remove ${b.name}`} className="text-gray-400 hover:text-white px-2 text-xl">
                  ✕
                </button>
              </li>
            ))}
          </ol>
        )}
        {draft.displayMode === "portrait" && groups.length + draft.buses.length > 3 && (
          <p className="text-sm text-yellow-300 mt-2">Portrait mode fits about 3 stations and bus stops in all; more will be cramped.</p>
        )}
      </section>

      <BusPicker selected={draft.buses} onToggle={toggleBus} />

      {/* Citi Bike */}
      <section className="mt-10 mb-8">
        <h2 className="text-lg font-semibold mb-1">Citi Bike docks</h2>
        <p className="text-sm text-gray-400 mb-3">
          Bikes, e-bikes and open docks, shown as a tag next to a station&apos;s name: the closest one unless you choose. Mark
          where you pick up and where you drop off, and the clock suggests the nearest other dock when there are no bikes or no
          room.
        </p>
        {draft.bikes.length === 0 ? (
          <p className="text-gray-400 bg-gray-800 rounded-lg p-4">None. Add one below if you like.</p>
        ) : (
          <ol className="space-y-2">
            {draft.bikes.map((b) => {
              const spots = spotsOf(draft);
              const autoLabel = spots.find((x) => x.key === nearestSpot(b, spots))?.label;
              return (
                <li key={b.id} className="bg-gray-800 rounded-lg p-3 flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold">{b.name}</div>
                    <div className="grid grid-cols-3 gap-1 mt-2" role="group" aria-label={`What ${b.name} is for`}>
                      {BIKE_ROLES.map((r) => (
                        <button
                          key={r.id}
                          onClick={() => setBikeRole(b.id, r.id)}
                          aria-pressed={b.role === r.id}
                          className={`rounded-lg px-1 py-1.5 text-sm leading-tight ${b.role === r.id ? "bg-blue-600" : "bg-gray-700 hover:bg-gray-600"}`}
                        >
                          {r.label}
                        </button>
                      ))}
                    </div>
                    <p className="text-xs text-gray-400 mt-1">
                      {BIKE_ROLES.find((r) => r.id === b.role)?.hint}
                      {b.role !== "both" && b.alts.length > 0 && ` Backup: ${b.alts.map((a) => a.name).join(", ")}.`}
                    </p>
                    <label className="flex items-center gap-2 mt-1.5 text-sm text-gray-400">
                      Show with
                      <select
                        value={b.pinned && b.near ? b.near : ""}
                        onChange={(e) => setBikeSpot(b.id, e.target.value)}
                        className="flex-1 min-w-0 bg-gray-700 text-white rounded-lg px-2 py-1.5"
                      >
                        <option value="">{autoLabel ? `Closest: ${autoLabel}` : "Closest (under the time for now)"}</option>
                        {spots.map((x) => (
                          <option key={x.key} value={x.key}>
                            {x.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <button onClick={() => toggleBike(b)} aria-label={`Remove ${b.name}`} className="text-gray-400 hover:text-white px-2 text-xl">
                    ✕
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <BikePicker
        selected={draft.bikes}
        spots={spotsOf(draft)}
        docks={bikeInfo}
        loadError={bikeInfoError}
        onLoad={loadBikeInfo}
        onToggle={toggleBike}
      />

      {/* Display settings */}
      <section className="mt-10">
        <h2 className="text-lg font-semibold mb-3">Display</h2>
        <div className="grid grid-cols-3 gap-2 mb-6">
          {DISPLAY_MODES.map((m) => (
            <button
              key={m.id}
              onClick={() => update(() => ({ displayMode: m.id }))}
              className={`rounded-lg p-3 text-left ${draft.displayMode === m.id ? "bg-blue-600" : "bg-gray-800 hover:bg-gray-700"}`}
            >
              <div className="font-semibold">{m.label}</div>
              <div className="text-xs opacity-75 mt-1">{m.hint}</div>
            </button>
          ))}
        </div>

        <label className="block font-semibold mb-2" htmlFor="zoom">
          Text size: {draft.zoom}%
        </label>
        <div className="flex items-center gap-3">
          <button onClick={() => update((d) => ({ zoom: Math.max(50, d.zoom - 10) }))} className="bg-gray-800 hover:bg-gray-700 rounded-lg w-12 h-12 text-xl" aria-label="Smaller">
            −
          </button>
          <input
            id="zoom"
            type="range"
            min={50}
            max={200}
            step={10}
            value={draft.zoom}
            onChange={(e) => { const zoom = Number(e.target.value); update(() => ({ zoom })); }}
            className="flex-1 accent-blue-500"
          />
          <button onClick={() => update((d) => ({ zoom: Math.min(200, d.zoom + 10) }))} className="bg-gray-800 hover:bg-gray-700 rounded-lg w-12 h-12 text-xl" aria-label="Bigger">
            +
          </button>
        </div>
        {draft.zoom !== 100 && (
          <button onClick={() => update(() => ({ zoom: 100 }))} className="text-sm text-blue-400 mt-2">
            Reset to 100%
          </button>
        )}
      </section>

      <WeatherSettings
        on={draft.weather !== null}
        place={weatherPlace(draft.stations).label}
        onChange={(on) => update((d) => ({ weather: on ? weatherPlace(d.stations) : null }))}
      />

      <section className="mt-12 border-t border-gray-800 pt-6 text-sm text-gray-400">
        <p className="mb-3">To change a different clock, or if this browser shouldn&apos;t control this one any more:</p>
        <button onClick={onUnlink} className="bg-gray-800 hover:bg-gray-700 text-gray-200 rounded-lg px-4 py-2">
          Unlink this browser
        </button>
      </section>

      {/* Save bar */}
      <div className="fixed bottom-0 inset-x-0 bg-gray-950/95 border-t border-gray-800 backdrop-blur">
        <div className="max-w-xl mx-auto px-4 py-3 flex items-center gap-3">
          <p
            className={`flex-1 text-sm ${status?.kind === "err" ? "text-red-400" : status?.kind === "ok" ? "text-green-400" : "text-gray-400"}`}
            role="status"
          >
            {status?.text ?? (dirty ? "Changes not saved yet" : "The clock is up to date")}
          </p>
          <button
            onClick={save}
            disabled={!dirty || status?.kind === "busy"}
            className="bg-green-600 enabled:hover:bg-green-700 disabled:opacity-40 rounded-lg px-6 py-3 font-semibold"
          >
            Save to clock
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Find stations by name and/or line

function StationPicker({
  selected,
  combine,
  onToggle,
  onSetStops,
}: {
  selected: string[];
  combine: string[];
  onToggle: (id: string) => void;
  onSetStops: (ids: string[], on: boolean, combine?: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [line, setLine] = useState<string | null>(null);

  // Matching stations; stations of one complex come back together as one result.
  const results = useMemo(() => {
    const q = words(query);
    if (q.length === 0 && !line) return [];
    const out: { key: string; stations: Station[]; complex?: string }[] = [];
    const seen = new Set<string>();
    STATIONS.forEach((s, i) => {
      if (line && !s.lines.includes(line)) return;
      if (!q.every((w) => SEARCH_INDEX[i].split(" ").some((x) => x.startsWith(w)))) return;
      const members = complexOfStation(s.id) ? COMPLEX_MEMBERS.get(s.complex) : undefined;
      const key = members ? `c${s.complex}` : s.id;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(members ? { key, stations: members, complex: s.complex } : { key, stations: [s] });
    });
    return out;
  }, [query, line]);

  // Two direction buttons for one station (or "All lines" of a complex).
  function directionButtons(stations: Station[], complex?: string) {
    return (
      <div className="grid grid-cols-2 gap-2">
        {(["N", "S"] as const).map((d) => {
          const label = directionsOf(stations, d);
          if (!label) {
            return (
              <div key={d} className="rounded-lg py-3 text-center text-sm text-gray-500 bg-gray-900/50">
                Last stop
              </div>
            );
          }
          const ids = stations.filter((s) => directionLabel(s, d)).map((s) => s.id + d);
          const on = ids.every((id) => selected.includes(id)) && (!complex || combine.includes(complex));
          return (
            <button
              key={d}
              onClick={() => (complex ? onSetStops(ids, !on, complex) : onToggle(ids[0]))}
              aria-pressed={on}
              className={`rounded-lg py-3 px-2 font-semibold ${on ? "bg-green-600 hover:bg-green-700" : "bg-gray-700 hover:bg-gray-600"}`}
            >
              {on ? "✓ " : ""}
              {label}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <section>
      <h2 className="text-lg font-semibold mb-3">Add a station</h2>
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search, e.g. Bedford Av or 42 St"
        className="w-full bg-black border-2 border-gray-700 focus:border-blue-500 outline-none rounded-lg px-4 py-3 text-lg"
      />
      <div className="flex flex-wrap gap-1.5 mt-3" role="group" aria-label="Filter by line">
        {LINES.map((l) => (
          <button
            key={l}
            onClick={() => setLine(line === l ? null : l)}
            aria-pressed={line === l}
            className={`rounded-full p-0.5 ${line === l ? "ring-2 ring-white" : line ? "opacity-40" : ""}`}
          >
            <Bullet line={l} size="2rem" />
          </button>
        ))}
      </div>

      <div className="mt-4 space-y-2">
        {query === "" && !line && <p className="text-gray-500 text-sm">Type a station name or tap a line.</p>}
        {(query !== "" || line) && results.length === 0 && <p className="text-gray-400">No stations found.</p>}
        {results.slice(0, MAX_RESULTS).map(({ key, stations, complex }) => (
          <div key={key} className="bg-gray-800 rounded-lg p-3">
            <div className="flex items-center gap-2 flex-wrap mb-2">
              <span className="font-semibold">{namesOf(stations)}</span>
              <span className="flex gap-1 flex-wrap">
                {linesOf(stations).map((l) => <Bullet key={l} line={l} size="1.25rem" />)}
              </span>
              <span className="text-xs text-gray-400 ml-auto">{stations[0].borough}</span>
            </div>
            {complex ? (
              <>
                <p className="text-sm text-gray-300 mb-1.5">All lines here, shown as one station</p>
                {directionButtons(stations, complex)}
                <p className="text-sm text-gray-400 mt-3 mb-1.5">Or just some lines:</p>
                <div className="space-y-2">
                  {stations.map((s) => (
                    <div key={s.id} className="flex items-center gap-2">
                      <span className="flex gap-0.5 w-24 flex-shrink-0 flex-wrap">
                        {s.lines.map((l) => <Bullet key={l} line={l} size="1.25rem" />)}
                      </span>
                      <div className="flex-1">{directionButtons([s])}</div>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              directionButtons(stations)
            )}
          </div>
        ))}
        {results.length > MAX_RESULTS && (
          <p className="text-gray-400 text-sm">
            Showing {MAX_RESULTS} of {results.length}. Keep typing to narrow it down.
          </p>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Find bus stops by name, route, stop code, or nearby

// [stopId, name, lat, lon, "Q58 Q59", "Flushing Via Corona Av|..."] (scripts/make-bus-stops.mjs)
type BusStopRow = [string, string, number, number, string, string];
type BusResult = { row: BusStopRow; feet?: number };

function feetBetween(lat1: number, lon1: number, lat2: number, lon2: number) {
  const dy = (lat2 - lat1) * 364000; // feet per degree of latitude
  const dx = (lon2 - lon1) * 364000 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dx, dy);
}
const howFar = (feet: number) => (feet < 1000 ? `${Math.round(feet / 10) * 10} ft` : `${(feet / 5280).toFixed(1)} mi`);

function BusPicker({ selected, onToggle }: { selected: BusStop[]; onToggle: (stop: BusStop) => void }) {
  const [stops, setStops] = useState<BusStopRow[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [query, setQuery] = useState("");
  const [near, setNear] = useState<{ lat: number; lon: number } | null>(null);
  const [nearStatus, setNearStatus] = useState("");

  // The stop list (~300 KB) loads only when this section is used.
  const load = () => {
    if (stops || loadError) return;
    fetch("/bus-stops.json")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((rows: BusStopRow[]) => setStops(rows))
      .catch(() => setLoadError(true));
  };

  const index = useMemo(() => stops?.map((r) => words(`${r[1]} ${r[4]} ${r[0]}`)) ?? [], [stops]);

  const results: BusResult[] = useMemo(() => {
    if (!stops) return [];
    const q = words(query);
    if (near && q.length === 0) {
      return stops
        .map((row) => ({ row, feet: feetBetween(near.lat, near.lon, row[2], row[3]) }))
        .sort((a, b) => a.feet - b.feet)
        .slice(0, 20);
    }
    if (q.length === 0) return [];
    const found: BusResult[] = [];
    stops.forEach((row, i) => {
      if (q.every((w) => index[i].some((x) => x.startsWith(w)))) {
        found.push({ row, feet: near ? feetBetween(near.lat, near.lon, row[2], row[3]) : undefined });
      }
    });
    if (near) found.sort((a, b) => (a.feet ?? 0) - (b.feet ?? 0));
    return found;
  }, [stops, index, query, near]);

  function findNearby() {
    load();
    if (!navigator.geolocation) {
      setNearStatus("This browser can't share its location.");
      return;
    }
    setNearStatus("Finding your location…");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setNear({ lat: pos.coords.latitude, lon: pos.coords.longitude });
        setNearStatus("");
      },
      () => setNearStatus("Couldn't get your location. Search by name instead."),
      { enableHighAccuracy: true, timeout: 15000 }
    );
  }

  const full = selected.length >= MAX_BUS_STOPS;

  return (
    <section>
      <h2 className="text-lg font-semibold mb-3">Add a bus stop</h2>
      <input
        type="search"
        value={query}
        onFocus={load}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Stop name, route or stop code"
        className="w-full bg-black border-2 border-gray-700 focus:border-blue-500 outline-none rounded-lg px-4 py-3 text-lg"
      />
      <div className="flex items-center gap-3 mt-3">
        <button onClick={findNearby} className="bg-gray-800 hover:bg-gray-700 rounded-lg px-4 py-2">
          📍 {near ? "Nearest first" : "Stops near me"}
        </button>
        {near && (
          <button onClick={() => setNear(null)} className="text-sm text-gray-400">
            Clear
          </button>
        )}
        <span className="text-sm text-gray-400">{nearStatus}</span>
      </div>

      <div className="mt-4 space-y-2">
        {loadError && <p className="text-red-400">Couldn&apos;t load the bus stop list. Check your connection and reload.</p>}
        {!loadError && query === "" && !near && (
          <p className="text-gray-500 text-sm">
            e.g. &ldquo;Grand Av 74 St&rdquo;, &ldquo;Q47&rdquo;, or the 6-digit code on the bus stop sign.
          </p>
        )}
        {!stops && !loadError && (query !== "" || near) && <p className="text-gray-400">Loading bus stops…</p>}
        {stops && (query !== "" || near) && results.length === 0 && <p className="text-gray-400">No bus stops found.</p>}
        {results.slice(0, MAX_RESULTS).map(({ row, feet }) => {
          const [id, name, , , routes, toward] = row;
          const firstToward = toward.split("|")[0] || "";
          const on = selected.some((b) => b.id === id);
          return (
            <div key={id} className="bg-gray-800 rounded-lg p-3">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-semibold">{name}</span>
                <span className="flex gap-1 flex-wrap">
                  {routes.split(" ").map((r) => (
                    <BusBadge key={r} route={r} height="1.4rem" />
                  ))}
                </span>
                <span className="text-xs text-gray-400 ml-auto">{feet !== undefined ? howFar(feet) : `#${id}`}</span>
              </div>
              {firstToward && <p className="text-sm text-gray-300 mt-1">Toward {firstToward}</p>}
              <button
                onClick={() => onToggle({ id, name, toward: firstToward, lat: row[2], lon: row[3] })}
                disabled={!on && full}
                aria-pressed={on}
                className={`w-full mt-2 rounded-lg py-2.5 font-semibold disabled:opacity-40 ${on ? "bg-green-600 hover:bg-green-700" : "bg-gray-700 hover:bg-gray-600"}`}
              >
                {on ? "✓ On the clock" : full ? `Up to ${MAX_BUS_STOPS} bus stops` : "Add to clock"}
              </button>
            </div>
          );
        })}
        {results.length > MAX_RESULTS && (
          <p className="text-gray-400 text-sm">
            Showing {MAX_RESULTS} of {results.length}. Keep typing to narrow it down.
          </p>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Citi Bike docks

/** A station or bus stop heading on the clock that a dock's tag can sit in. */
type Spot = { key: string; label: string; lat?: number; lon?: number };

/** Every heading on the clock, in order: station groups, then bus stops by name. */
function spotsOf(c: ClockConfig): Spot[] {
  const spots: Spot[] = groupStations(c.stations, c.combine).map((g) => {
    const members = g.bases.map((b) => BY_ID.get(b)).filter((x): x is Station => !!x);
    const at = members.length ? members : undefined;
    return {
      key: g.key,
      label: namesOf(members) || g.key,
      lat: at && at.reduce((t, s) => t + s.lat, 0) / at.length,
      lon: at && at.reduce((t, s) => t + s.lon, 0) / at.length,
    };
  });
  for (const { name, stops } of groupBuses(c.buses)) {
    const at = stops.find((s) => s.lat !== undefined && s.lon !== undefined);
    spots.push({ key: `bus:${name}`, label: `${name} (bus)`, lat: at?.lat, lon: at?.lon });
  }
  return spots;
}

/** The key of the heading closest to a dock, or null if none has a location. */
function nearestSpot(dock: { lat: number; lon: number }, spots: Spot[]): string | null {
  let best: string | null = null;
  let bestFeet = Infinity;
  for (const s of spots) {
    if (s.lat === undefined || s.lon === undefined) continue;
    const feet = feetBetween(dock.lat, dock.lon, s.lat, s.lon);
    if (feet < bestFeet) [best, bestFeet] = [s.key, feet];
  }
  return best;
}

/** Each dock's heading: its own choice while that heading is still on the clock, else the closest. */
function placeBikes(c: ClockConfig): BikeDock[] {
  const spots = spotsOf(c);
  return c.bikes.map((b) =>
    b.pinned && b.near && spots.some((s) => s.key === b.near) ? b : { ...b, pinned: false, near: nearestSpot(b, spots) }
  );
}

// station_information.json fields used here (GBFS)
type BikeInfo = { station_id: string; name: string; lat: number; lon: number; capacity: number };
const BIKE_INFO_URL = "https://gbfs.lyft.com/gbfs/2.3/bkn/en/station_information.json";
const BIKE_ALT_MAX_FEET = 3000; // backups within about 10 minutes' walk

const BIKE_ROLES: { id: BikeRole; label: string; hint: string }[] = [
  { id: "both", label: "Bikes & docks", hint: "Shows bikes, e-bikes and open docks." },
  { id: "pickup", label: "Picking up", hint: "Shows bikes and e-bikes; if there are none, the nearest dock that has some." },
  { id: "dropoff", label: "Dropping off", hint: "Shows open docks; if it's full, the nearest dock with room." },
];

/** The nearest other docks, closest first: offered on the clock when this one is empty or full. */
function altsFor(dock: { id: string; lat: number; lon: number }, docks: BikeInfo[]) {
  return docks
    .filter((d) => d.station_id !== dock.id)
    .map((d) => ({ id: d.station_id, name: d.name, feet: Math.round(feetBetween(dock.lat, dock.lon, d.lat, d.lon)) }))
    .filter((a) => a.feet <= BIKE_ALT_MAX_FEET)
    .sort((a, b) => a.feet - b.feet)
    .slice(0, MAX_BIKE_ALTS);
}

function BikePicker({
  selected,
  spots,
  docks,
  loadError,
  onLoad,
  onToggle,
}: {
  selected: BikeDock[];
  spots: Spot[];
  docks: BikeInfo[] | null;
  loadError: boolean;
  onLoad: () => void;
  onToggle: (dock: BikeDock) => void;
}) {
  const [query, setQuery] = useState("");
  const [near, setNear] = useState<{ lat: number; lon: number } | null>(null);
  const [nearStatus, setNearStatus] = useState("");
  const [open, setOpen] = useState(false); // the list (~800 KB) loads only when asked for

  const load = () => {
    setOpen(true);
    onLoad();
  };

  const index = useMemo(() => docks?.map((d) => words(d.name)) ?? [], [docks]);

  // Places to measure from: your location, else the stations and bus stops on the clock.
  const from = useMemo(
    () => (near ? [near] : spots.filter((s) => s.lat !== undefined && s.lon !== undefined).map((s) => ({ lat: s.lat!, lon: s.lon! }))),
    [near, spots]
  );

  const results = useMemo(() => {
    if (!docks) return [];
    const q = words(query);
    const feetTo = (d: BikeInfo) => (from.length ? Math.min(...from.map((p) => feetBetween(p.lat, p.lon, d.lat, d.lon))) : undefined);
    if (q.length === 0) {
      if (!from.length) return [];
      return docks
        .map((d) => ({ d, feet: feetTo(d) }))
        .sort((a, b) => (a.feet ?? 0) - (b.feet ?? 0))
        .slice(0, 15);
    }
    const found = docks.filter((_, i) => q.every((w) => index[i].some((x) => x.startsWith(w)))).map((d) => ({ d, feet: feetTo(d) }));
    found.sort((a, b) => (a.feet ?? 0) - (b.feet ?? 0));
    return found;
  }, [docks, index, query, from]);

  function findNearby() {
    load();
    if (!navigator.geolocation) {
      setNearStatus("This browser can't share its location.");
      return;
    }
    setNearStatus("Finding your location…");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setNear({ lat: pos.coords.latitude, lon: pos.coords.longitude });
        setNearStatus("");
      },
      () => setNearStatus("Couldn't get your location. Search by name instead."),
      { enableHighAccuracy: true, timeout: 15000 }
    );
  }

  const full = selected.length >= MAX_BIKE_DOCKS;

  return (
    <section>
      <h2 className="text-lg font-semibold mb-3">Add a Citi Bike dock</h2>
      <input
        type="search"
        value={query}
        onFocus={load}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Dock name, e.g. Broadway & W 41"
        className="w-full bg-black border-2 border-gray-700 focus:border-blue-500 outline-none rounded-lg px-4 py-3 text-lg"
      />
      <div className="flex items-center gap-3 mt-3 flex-wrap">
        {spots.length > 0 && !near && (
          <button onClick={load} className="bg-gray-800 hover:bg-gray-700 rounded-lg px-4 py-2">
            Docks near my stations
          </button>
        )}
        <button onClick={findNearby} className="bg-gray-800 hover:bg-gray-700 rounded-lg px-4 py-2">
          📍 {near ? "Nearest to me first" : "Docks near me"}
        </button>
        {near && (
          <button onClick={() => setNear(null)} className="text-sm text-gray-400">
            Clear
          </button>
        )}
        <span className="text-sm text-gray-400">{nearStatus}</span>
      </div>

      <div className="mt-4 space-y-2">
        {loadError && <p className="text-red-400">Couldn&apos;t load the Citi Bike dock list. Check your connection and try again.</p>}
        {open && !docks && !loadError && <p className="text-gray-400">Loading Citi Bike docks…</p>}
        {docks && query !== "" && results.length === 0 && <p className="text-gray-400">No docks found.</p>}
        {open &&
          results.slice(0, MAX_RESULTS).map(({ d, feet }) => {
            const on = selected.some((b) => b.id === d.station_id);
            return (
              <div key={d.station_id} className="bg-gray-800 rounded-lg p-3">
                <div className="flex items-center gap-2">
                  <span className="font-semibold">{d.name}</span>
                  <span className="text-xs text-gray-400 ml-auto whitespace-nowrap">
                    {feet !== undefined ? howFar(feet) : ""} · {d.capacity} docks
                  </span>
                </div>
                <button
                  onClick={() =>
                    onToggle({
                      id: d.station_id,
                      name: d.name,
                      lat: Math.round(d.lat * 1e5) / 1e5,
                      lon: Math.round(d.lon * 1e5) / 1e5,
                      near: null,
                      pinned: false,
                      role: "both",
                      alts: altsFor({ id: d.station_id, lat: d.lat, lon: d.lon }, docks ?? []),
                    })
                  }
                  disabled={!on && full}
                  aria-pressed={on}
                  className={`w-full mt-2 rounded-lg py-2.5 font-semibold disabled:opacity-40 ${on ? "bg-green-600 hover:bg-green-700" : "bg-gray-700 hover:bg-gray-600"}`}
                >
                  {on ? "✓ On the clock" : full ? `Up to ${MAX_BIKE_DOCKS} docks` : "Add to clock"}
                </button>
              </div>
            );
          })}
        {results.length > MAX_RESULTS && (
          <p className="text-gray-400 text-sm">
            Showing {MAX_RESULTS} of {results.length}. Keep typing to narrow it down.
          </p>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Weather next to the time, for the first station on the clock

const NYC = { lat: 40.7128, lon: -74.006, label: "New York City" };

/** Where the weather is for: the first station (City Hall area if there's none). */
function weatherPlace(stations: string[]) {
  const first = BY_ID.get(stations[0]?.slice(0, -1) ?? "");
  // Rounded like normalizeConfig, so an unchanged place doesn't look like an unsaved change.
  const r = (x: number) => Math.round(x * 1e3) / 1e3;
  return first ? { lat: r(first.lat), lon: r(first.lon), label: first.name } : { ...NYC, lat: r(NYC.lat), lon: r(NYC.lon) };
}

function WeatherSettings({ on, place, onChange }: { on: boolean; place: string; onChange: (on: boolean) => void }) {
  return (
    <section className="mt-10">
      <h2 className="text-lg font-semibold mb-1">Weather</h2>
      <p className="text-sm text-gray-400 mb-3">
        Temperature, today&apos;s high and low, and the chance of rain, next to the time. For {place}.
      </p>
      <div className="grid grid-cols-2 gap-2">
        {[false, true].map((value) => (
          <button
            key={String(value)}
            onClick={() => onChange(value)}
            className={`rounded-lg p-3 font-semibold ${on === value ? "bg-blue-600" : "bg-gray-800 hover:bg-gray-700"}`}
          >
            {value ? "On" : "Off"}
          </button>
        ))}
      </div>
    </section>
  );
}
