"use client";
// Setup, on a phone or laptop: enter the code the clock shows, then choose
// stations and display settings. Saving sends them to the clock, which picks
// them up within about 15 seconds.

import { useEffect, useMemo, useState } from "react";
import stationList from "../lib/stations.json";
import { Bullet } from "../lib/lines";
import {
  type ClockConfig,
  DEFAULT_CONFIG,
  DISPLAY_MODES,
  groupStations,
  normalizeConfig,
} from "../lib/config";

type Station = { id: string; name: string; borough: string; lines: string[]; north: string; south: string };
const STATIONS = stationList as Station[];
const BY_ID = new Map(STATIONS.map((s) => [s.id, s]));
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

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved ?? DEFAULT_CONFIG) || !saved;
  const groups = groupStations(draft.stations);
  // Changes are functions of the latest draft, so quick taps don't undo each other.
  const update = (change: (d: ClockConfig) => Partial<ClockConfig>) => {
    setDraft((d) => ({ ...d, ...change(d) }));
    setStatus(null);
  };

  function toggle(id: string) {
    update((d) => ({
      stations: d.stations.includes(id) ? d.stations.filter((s) => s !== id) : [...d.stations, id],
    }));
  }

  function moveGroup(index: number, by: -1 | 1) {
    update((d) => {
      const g = groupStations(d.stations);
      const j = index + by;
      if (j < 0 || j >= g.length) return {};
      [g[index], g[j]] = [g[j], g[index]];
      return { stations: g.flatMap(({ base, dirs }) => dirs.map((dir) => base + dir)) };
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
            {groups.map(({ base, dirs }, i) => {
              const st = BY_ID.get(base);
              return (
                <li key={base} className="bg-gray-800 rounded-lg p-3 flex items-center gap-3">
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
                      <span className="font-semibold">{st?.name || base}</span>
                      <span className="flex gap-1">
                        {st?.lines.map((l) => <Bullet key={l} line={l} size="1.25rem" />)}
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2 mt-2">
                      {dirs.map((d) => (
                        <button
                          key={d}
                          onClick={() => toggle(base + d)}
                          className="text-sm bg-gray-700 hover:bg-gray-600 rounded-full pl-3 pr-2 py-1"
                          aria-label={`Remove ${directionLabel(st, d) ?? d}`}
                        >
                          {directionLabel(st, d) ?? (d === "N" ? "Northbound" : "Southbound")} <span className="text-gray-400 ml-1">✕</span>
                        </button>
                      ))}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        {draft.displayMode === "portrait" && groups.length > 3 && (
          <p className="text-sm text-yellow-300 mt-2">Portrait mode fits about 3 stations; more will be cramped.</p>
        )}
      </section>

      <StationPicker selected={draft.stations} onToggle={toggle} />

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

function StationPicker({ selected, onToggle }: { selected: string[]; onToggle: (id: string) => void }) {
  const [query, setQuery] = useState("");
  const [line, setLine] = useState<string | null>(null);

  const results = useMemo(() => {
    const q = words(query);
    if (q.length === 0 && !line) return [];
    return STATIONS.filter(
      (s, i) => (!line || s.lines.includes(line)) && q.every((w) => SEARCH_INDEX[i].split(" ").some((x) => x.startsWith(w)))
    );
  }, [query, line]);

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
        {results.slice(0, MAX_RESULTS).map((s) => (
          <div key={s.id} className="bg-gray-800 rounded-lg p-3">
            <div className="flex items-center gap-2 flex-wrap mb-2">
              <span className="font-semibold">{s.name}</span>
              <span className="flex gap-1">
                {s.lines.map((l) => <Bullet key={l} line={l} size="1.25rem" />)}
              </span>
              <span className="text-xs text-gray-400 ml-auto">{s.borough}</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {(["N", "S"] as const).map((d) => {
                const label = directionLabel(s, d);
                if (!label) {
                  return (
                    <div key={d} className="rounded-lg py-3 text-center text-sm text-gray-500 bg-gray-900/50">
                      Last stop
                    </div>
                  );
                }
                const on = selected.includes(s.id + d);
                return (
                  <button
                    key={d}
                    onClick={() => onToggle(s.id + d)}
                    aria-pressed={on}
                    className={`rounded-lg py-3 px-2 font-semibold ${on ? "bg-green-600 hover:bg-green-700" : "bg-gray-700 hover:bg-gray-600"}`}
                  >
                    {on ? "✓ " : ""}
                    {label}
                  </button>
                );
              })}
            </div>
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
