"use client";
// The clock. Runs on the Pi (or in any browser).
//
// Its settings live on the server under a long random device id (kept in the
// URL as ?device=... and in localStorage). With no settings yet it shows a
// short code: entering that code on /setup (phone or laptop) links that
// device, which can then choose stations. The ⚙️ button shows a new code, to
// link another phone.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Bullet, BusBadge, alertLines } from "./lib/lines";
import { type BikeAlt, type BikeDock, type BikeRole, type ClockConfig, type StationGroup, type Weather, groupBuses, groupStations, normalizeConfig } from "./lib/config";

/** Bus Time's distance text, short enough for a row: "2 stops away" -> "2 stops". */
function shortDistance(distance: string | null) {
  if (!distance) return "—";
  return distance.replace(/\s+away$/i, "").replace(/^approaching$/i, "Near").replace(/^at stop$/i, "Here");
}

/** How many trains each direction shows, by layout. Alerts follow what's on screen. */
function trainsShown(mode: ClockConfig["displayMode"], groupCount: number) {
  if (mode === "portrait") return groupCount <= 2 ? 4 : 3;
  if (mode === "compact") return 2;
  return 3;
}
const SLOW_POLL_MS = 15_000; // settings check once set up
const FAST_POLL_MS = 3_000; // while a code is showing, or just after a phone links
const FAST_AFTER_LINK_MS = 5 * 60_000;
const BUTTON_HIDE_MS = 10_000;
const DEVICE_KEY = "clockDeviceId";
const CACHE_KEY = "clockConfig";
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

type Train = { trainId: string; rawEta: number; destination: string | null; delay?: number };
type StationData = { name: string; direction: string; trains: Train[] };
type BusArrival = {
  route: string;
  destination: string;
  rawEta: number | null; // seconds; null when Bus Time has no prediction yet
  distance: string | null; // e.g. "2 stops away", "approaching"
};
type BusStopData = { name: string | null; ok: boolean; buses: BusArrival[] };
/** A Citi Bike dock's counts from /api/mta; null if the feed doesn't have it. */
type BikeCounts = { classic: number; ebikes: number; docks: number; renting: boolean; returning: boolean };
type MtaData = { stations: Record<string, StationData>; buses?: Record<string, BusStopData>; bikes?: Record<string, BikeCounts | null> };
type ServiceAlert = {
  id: string;
  headerText: string;
  descriptionText: string;
  affectedLines: string[];
  activePeriod: { start: number | null; end: number | null } | null;
  isPlanned?: boolean;
  cause: number;
  effect: number;
};
type Pairing = { code: string; expiresAt: number }; // expiresAt in this browser's clock

// ---------------------------------------------------------------------------
// Device id and settings

function newDeviceId() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_");
}

let deviceIdCache: string | null = null;

/** This clock's id: from ?device=, else saved in this browser, else a new one (then kept in both). */
function readDeviceId() {
  if (deviceIdCache) return deviceIdCache;
  const params = new URLSearchParams(window.location.search);
  let id = params.get("device");
  if (!id || !DEVICE_ID_RE.test(id)) id = localStorage.getItem(DEVICE_KEY);
  if (!id || !DEVICE_ID_RE.test(id)) id = newDeviceId();
  localStorage.setItem(DEVICE_KEY, id);
  if (params.get("device") !== id) {
    params.set("device", id);
    window.history.replaceState(null, "", `${window.location.pathname}?${params}`);
  }
  return (deviceIdCache = id);
}

const noSubscribe = () => () => {};

/** null while prerendering, then the id. */
function useDeviceId() {
  return useSyncExternalStore(noSubscribe, readDeviceId, () => null);
}

/** The settings this browser last got for `deviceId`, if any. */
function readCachedSettings(deviceId: string): { config: ClockConfig; updatedAt: number | null } | null {
  try {
    const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    if (cached?.deviceId === deviceId && cached.config) {
      return { config: normalizeConfig(cached.config), updatedAt: cached.updatedAt ?? null };
    }
  } catch {
    /* ignore a bad saved copy */
  }
  return null;
}

type Settings = {
  ready: boolean; // false until the server (or the saved copy) has answered
  config: ClockConfig | null; // null = not set up yet
  pairing: Pairing | null; // a code is showing
  linkedWaiting: boolean; // a phone linked but hasn't saved settings yet
  offline: boolean;
  startPairing: () => void;
  cancelPairing: () => void;
};

/** Keeps the clock's settings in step with the server, and runs pairing. */
function useClockSettings(deviceId: string | null): Settings {
  // Show the last settings straight away (also covers starting up offline).
  const cached = useMemo(() => (deviceId ? readCachedSettings(deviceId) : null), [deviceId]);
  const [answered, setAnswered] = useState(false);
  const [fetchedConfig, setConfig] = useState<ClockConfig | null | undefined>(undefined); // undefined = not fetched yet
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [linkedWaiting, setLinkedWaiting] = useState(false);
  const [offline, setOffline] = useState(false);
  const actions = useRef({ start: () => {}, cancel: () => {} });

  useEffect(() => {
    if (!deviceId) return;
    const base = `/api/device/${encodeURIComponent(deviceId)}`;
    // Loop state; the React state above is copied from it.
    const saved = readCachedSettings(deviceId);
    const s = {
      // undefined: the first answer from the server is always applied. The
      // saved copy only fills the screen until then (it may have been written
      // by an older version of this page that didn't know every setting).
      updatedAt: undefined as number | null | undefined,
      hasConfig: saved !== null,
      pairing: null as Pairing | null,
      linkedWaiting: false,
      wantPairing: false,
      fastUntil: 0,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    let stopped = false;

    async function requestCode() {
      const res = await fetch(`${base}/pair`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data.code) throw new Error(data.error || `pair ${res.status}`);
      s.pairing = { code: data.code, expiresAt: Date.now() + (data.expiresIn ?? data.expiresAt - Date.now()) };
      s.linkedWaiting = false;
    }

    async function check() {
      if (s.wantPairing) {
        s.wantPairing = false;
        await requestCode();
      }
      const res = await fetch(`${base}/config`, { cache: "no-store" });
      if (!res.ok) throw new Error(`config ${res.status}`);
      const data = await res.json();

      const hasConfig = data.config != null;
      if (data.updatedAt !== s.updatedAt || hasConfig !== s.hasConfig) {
        s.updatedAt = data.updatedAt;
        s.hasConfig = hasConfig;
        if (hasConfig) {
          const c = normalizeConfig(data.config);
          s.linkedWaiting = false;
          setConfig(c);
          localStorage.setItem(CACHE_KEY, JSON.stringify({ deviceId, config: c, updatedAt: s.updatedAt }));
        } else {
          setConfig(null);
          localStorage.removeItem(CACHE_KEY);
        }
      }

      if (s.pairing && !data.codeActive) {
        // The code is gone: a phone claimed it, or it ran out. 30 s of slack
        // so one isn't mistaken for the other.
        const ranOut = s.pairing.expiresAt - Date.now() < 30_000;
        s.pairing = null;
        if (!ranOut) {
          s.fastUntil = Date.now() + FAST_AFTER_LINK_MS;
          s.linkedWaiting = !s.hasConfig;
        }
      }
      // Not set up: always show a code (a new one when the old runs out).
      if (!s.hasConfig && !s.pairing && !s.linkedWaiting) await requestCode();
    }

    function schedule(ms: number) {
      clearTimeout(timer);
      timer = setTimeout(run, ms);
    }

    async function run() {
      if (busy) return schedule(300);
      busy = true;
      try {
        await check();
        setOffline(false);
      } catch (err) {
        console.error(err);
        setOffline(true);
      }
      busy = false;
      if (stopped) return;
      setAnswered(true);
      setPairing(s.pairing);
      setLinkedWaiting(s.linkedWaiting);
      const fast = s.pairing || s.linkedWaiting || Date.now() < s.fastUntil;
      schedule(fast ? FAST_POLL_MS : SLOW_POLL_MS);
    }

    actions.current = {
      start: () => {
        s.wantPairing = true;
        schedule(0);
      },
      cancel: () => {
        s.pairing = null;
        s.linkedWaiting = false;
        setPairing(null);
        setLinkedWaiting(false);
        fetch(`${base}/pair`, { method: "DELETE" }).catch(() => {});
      },
    };

    run();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [deviceId]);

  return {
    ready: answered || cached !== null,
    config: fetchedConfig === undefined ? (cached?.config ?? null) : fetchedConfig,
    pairing,
    linkedWaiting,
    offline,
    startPairing: () => actions.current.start(),
    cancelPairing: () => actions.current.cancel(),
  };
}

// ---------------------------------------------------------------------------
// Page

// The clock runs for days without anyone reloading it, so it checks every few
// minutes whether a new version of the page has been published and reloads if
// so. (The page is a static file: checking is free and doesn't run the Worker.)
const UPDATE_CHECK_MS = 5 * 60 * 1000;

function useReloadOnNewVersion() {
  useEffect(() => {
    let first: string | null = null;
    const check = async () => {
      try {
        const res = await fetch(window.location.pathname, { cache: "no-store" });
        if (!res.ok) return;
        const html = await res.text();
        if (first === null) first = html;
        else if (html !== first) window.location.reload();
      } catch {
        // offline: try again next time
      }
    };
    check();
    const id = setInterval(check, UPDATE_CHECK_MS);
    return () => clearInterval(id);
  }, []);
}

export default function Home() {
  useReloadOnNewVersion();
  const deviceId = useDeviceId();
  const settings = useClockSettings(deviceId);
  const { ready, config, pairing, linkedWaiting, offline } = settings;

  if (!ready) {
    return <FullScreenMessage>{offline ? "Can't reach the server. Retrying…" : "Loading…"}</FullScreenMessage>;
  }
  if (pairing) {
    return <PairingScreen pairing={pairing} onCancel={config ? settings.cancelPairing : undefined} />;
  }
  if (!config) {
    if (linkedWaiting) {
      return (
        <FullScreenMessage>
          <p className="text-3xl font-bold mb-3">Linked!</p>
          <p className="text-xl text-gray-300 mb-8">Choose your stations on your phone.</p>
          <button onClick={settings.startPairing} className="bg-gray-700 active:bg-gray-500 px-6 py-4 rounded-lg text-lg">
            Show a new code
          </button>
        </FullScreenMessage>
      );
    }
    return <FullScreenMessage>Can&apos;t reach the server. Retrying…</FullScreenMessage>;
  }
  return <ClockView config={config} offline={offline} onLinkPhone={settings.startPairing} />;
}

function FullScreenMessage({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-screen flex flex-col items-center justify-center text-center p-6 text-gray-400 text-lg">
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pairing screen: code, QR code, and where to enter it

function PairingScreen({ pairing, onCancel }: { pairing: Pairing; onCancel?: () => void }) {
  const [origin, setOrigin] = useState("");
  const [qr, setQr] = useState<{ size: number; path: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => setOrigin(window.location.origin), []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  // The QR code opens /setup with the code filled in. The library loads only here.
  useEffect(() => {
    if (!origin) return;
    let alive = true;
    import("qrcode-generator").then(({ default: qrcode }) => {
      const q = qrcode(0, "M");
      q.addData(`${origin}/setup/?code=${pairing.code}`);
      q.make();
      const n = q.getModuleCount();
      let path = "";
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`;
      if (alive) setQr({ size: n, path });
    });
    return () => {
      alive = false;
    };
  }, [origin, pairing.code]);

  const minutes = Math.max(1, Math.ceil((pairing.expiresAt - now) / 60_000));
  const host = origin.replace(/^https?:\/\//, "");

  return (
    <div className="h-screen flex flex-col landscape:flex-row items-center justify-center gap-6 landscape:gap-10 p-6 text-center">
      <div className="bg-white p-3 rounded-xl flex-shrink-0" style={{ width: "min(38vh, 60vw)", height: "min(38vh, 60vw)" }}>
        {qr && (
          <svg viewBox={`0 0 ${qr.size} ${qr.size}`} className="w-full h-full" shapeRendering="crispEdges">
            <path d={qr.path} fill="#000" />
          </svg>
        )}
      </div>
      <div className="flex flex-col items-center">
        <h1 className="text-2xl font-bold mb-2">{onCancel ? "Change settings from your phone" : "Set up this clock"}</h1>
        <p className="text-gray-400">Scan the code with your phone, or go to</p>
        <p className="font-mono text-lg my-1 break-all">{host}/setup</p>
        <p className="text-gray-400">and enter</p>
        <p className="font-mono font-bold tracking-[0.2em] my-2" style={{ fontSize: "clamp(3rem, 12vh, 7rem)" }}>
          {pairing.code}
        </p>
        <p className="text-gray-500 text-sm">Code expires in about {minutes} min</p>
        {onCancel && (
          <button onClick={onCancel} className="mt-6 bg-gray-700 active:bg-gray-500 px-8 py-4 rounded-lg text-lg">
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The clock display

function ClockView({ config, offline, onLinkPhone }: { config: ClockConfig; offline: boolean; onLinkPhone: () => void }) {
  const { displayMode } = config;
  const [mtaData, setMtaData] = useState<MtaData | null>(null);
  const [serviceAlerts, setServiceAlerts] = useState<ServiceAlert[]>([]);
  const [currentTime, setCurrentTime] = useState(new Date());
  const [showTimeFormat, setShowTimeFormat] = useState<Set<string>>(new Set());
  const [expandedAlert, setExpandedAlert] = useState<ServiceAlert | null>(null);
  const [showButton, setShowButton] = useState(true);
  const [showDebug, setShowDebug] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const stationsKey = config.stations.join(",");
  const busKey = config.buses.map((b) => b.id).join(",");
  // Favorite docks, plus the backups of pickup and drop-off docks (to suggest one when they're empty or full).
  const bikeKey = [
    ...new Set(config.bikes.flatMap((b) => [b.id, ...(b.role === "both" ? [] : b.alts.map((a) => a.id))])),
  ].join(",");
  const groups = groupStations(config.stations, config.combine);

  // ⚙️ button: shown for a few seconds at start and after each tap.
  const revealButton = () => {
    setShowButton(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setShowButton(false), BUTTON_HIDE_MS);
  };
  useEffect(() => {
    revealButton();
    return () => clearTimeout(hideTimer.current);
  }, []);

  // ?debug=true shows the viewport overlay
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("debug") !== "true") return;
    setShowDebug(true);
    const updateSize = () => setViewportSize({ width: window.innerWidth, height: window.innerHeight });
    updateSize();
    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, []);

  // Trains, every 30 seconds
  useEffect(() => {
    setMtaData(null);
    if (!stationsKey && !busKey && !bikeKey) return;
    async function fetchMTA() {
      try {
        const response = await fetch(
          `/api/mta?stations=${stationsKey}${busKey ? `&buses=${busKey}` : ""}${bikeKey ? `&bikes=${encodeURIComponent(bikeKey)}` : ""}`
        );
        if (!response.ok) throw new Error(`mta ${response.status}`);
        setMtaData(await response.json());
      } catch (error) {
        console.error("Failed to fetch MTA data:", error); // keep showing the last data
      }
    }
    fetchMTA();
    const interval = setInterval(fetchMTA, 30 * 1000);
    return () => clearInterval(interval);
  }, [stationsKey, busKey, bikeKey]);

  // Service alerts for the lines actually serving these stations, every 5 minutes
  const linesKey = mtaData
    ? [...new Set(Object.values(mtaData.stations).flatMap((s) => s.trains.flatMap((t) => alertLines(t.trainId))))]
        .sort()
        .join(",")
    : "";
  useEffect(() => {
    if (!linesKey) {
      setServiceAlerts([]);
      return;
    }
    async function fetchAlerts() {
      try {
        const response = await fetch(`/api/service-alerts?lines=${linesKey}`);
        const data = await response.json();
        setServiceAlerts(data.alerts || []);
      } catch (error) {
        console.error("Failed to fetch service alerts:", error);
      }
    }
    fetchAlerts();
    const interval = setInterval(fetchAlerts, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [linesKey]);

  // Clock, every second
  useEffect(() => {
    const clockInterval = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(clockInterval);
  }, []);

  // Keep the screen awake
  useEffect(() => {
    type WakeLock = { release: () => Promise<void> };
    let wakeLock: WakeLock | null = null;
    async function requestWakeLock() {
      try {
        if ("wakeLock" in navigator) {
          wakeLock = await (navigator as unknown as { wakeLock: { request: (t: string) => Promise<WakeLock> } }).wakeLock.request("screen");
        }
      } catch (err) {
        console.error("Wake Lock error:", err);
      }
    }
    requestWakeLock();
    const handleVisibilityChange = () => {
      if (wakeLock !== null && document.visibilityState === "visible") requestWakeLock();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      wakeLock?.release();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const timeString = currentTime.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });

  const toggleTimeFormat = (stationId: string) => {
    setShowTimeFormat((prev) => {
      const next = new Set(prev);
      if (next.has(stationId)) next.delete(stationId);
      else next.add(stationId);
      return next;
    });
  };

  const formatArrivalTime = (rawEta: number) =>
    new Date(Date.now() + rawEta * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });

  const minutesAway = (rawEta: number) => (rawEta < 60 ? "0" : String(Math.floor(rawEta / 60)));
  const stationName = (base: string) =>
    mtaData?.stations[`${base}N`]?.name || mtaData?.stations[`${base}S`]?.name || base;
  // A group's name; for a combined complex, the name most of its stations
  // share (Times Sq-42 St, not also 42 St-Port Authority Bus Terminal).
  const groupName = (g: StationGroup) => {
    const names = g.bases.map(stationName);
    const count = (n: string) => names.filter((x) => x === n).length;
    return names.reduce((best, n) => (count(n) > count(best) ? n : best), names[0]);
  };
  // One direction of a group; a combined complex merges its stations' trains by time.
  const groupStation = (g: StationGroup, dir: "N" | "S"): StationData | undefined => {
    const parts = g.ids[dir].map((id) => mtaData?.stations[id]).filter((x): x is StationData => !!x);
    if (parts.length <= 1) return parts[0];
    return {
      name: groupName(g),
      direction: [...new Set(parts.map((p) => p.direction))].join(" / "),
      trains: parts.flatMap((p) => p.trains).sort((a, b) => a.rawEta - b.rawEta),
    };
  };

  // Lines with a train on screen right now ("6X" counts as 6X and 6).
  const busGroups = groupBuses(config.buses); // both sides of a street together, like a station
  const groupCount = groups.length + busGroups.length; // stations and bus stops on screen
  const perDirection = trainsShown(displayMode, groupCount);
  const visibleLines = new Set<string>();
  for (const g of groups) {
    for (const dir of g.dirs) {
      for (const t of groupStation(g, dir)?.trains.slice(0, perDirection) ?? []) {
        for (const l of alertLines(t.trainId)) visibleLines.add(l);
      }
    }
  }

  // Currently active alerts about a line on screen, split into service changes
  // and planned work. (Alerts are fetched for every line in the train data, so
  // the list doesn't refetch each time a train comes or goes.)
  const nowSecs = Math.floor(Date.now() / 1000);
  const currentAlerts = serviceAlerts.filter((alert) => {
    if (!alert.affectedLines.some((l) => visibleLines.has(l))) return false;
    if (!alert.activePeriod) return true;
    const { start, end } = alert.activePeriod;
    return (!start || nowSecs >= start) && (end === null || nowSecs <= end);
  });
  const activeAlerts = currentAlerts.filter((a) => !a.isPlanned);
  const plannedAlerts = currentAlerts.filter((a) => a.isPlanned);

  const zoom = config.zoom / 100;

  // Citi Bike tags: each in its station's or bus stop's heading; docks whose
  // heading isn't on the clock (or every dock, in normal mode) go by the time.
  const headingKeys = new Set([...groups.map((g) => g.key), ...busGroups.map((b) => `bus:${b.name}`)]);
  const bikesAt = (key: string) => (displayMode === "normal" ? [] : config.bikes.filter((b) => b.near === key));
  const looseBikes = config.bikes.filter((b) => displayMode === "normal" || !b.near || !headingKeys.has(b.near));
  const bikeTags = (docks: BikeDock[], size: string) =>
    docks.map((b) => <BikeTag key={b.id} name={b.name} role={b.role} counts={mtaData?.bikes?.[b.id]} size={size} />);
  // "No bikes here, try ..." lines for pickup docks with no bikes and drop-off docks with no room.
  const bikeAdvice = (docks: BikeDock[], size: string) =>
    docks.flatMap((b) => {
      const advice = adviceFor(b, mtaData?.bikes);
      return advice ? [<BikeAdviceLine key={b.id} advice={advice} size={size} />] : [];
    });
  const adviceCount = (docks: BikeDock[]) => docks.filter((b) => adviceFor(b, mtaData?.bikes)).length;

  // Portrait sizing: big minutes shrink when needed so every row fits the
  // screen: ~88vh to share once the time is shown, ~6vh per station or bus
  // stop heading, ~5vh per alert bar, ~1.5vh padding per row.
  // Portrait: each station has its own alert bar, for the lines on screen there
  // (service changes first, then planned work, as the server sorts them).
  const linesAt = (g: StationGroup) => {
    const lines = new Set<string>();
    for (const dir of g.dirs) {
      for (const t of groupStation(g, dir)?.trains.slice(0, perDirection) ?? []) {
        for (const l of alertLines(t.trainId)) lines.add(l);
      }
    }
    return lines;
  };
  const stationAlerts = new Map(
    groups.map((g) => {
      const lines = linesAt(g);
      return [g.key, { lines, alerts: currentAlerts.filter((a) => a.affectedLines.some((l) => lines.has(l))) }];
    })
  );
  const tickers =
    displayMode === "portrait"
      ? [...stationAlerts.values()].filter((x) => x.alerts.length > 0).length
      : (activeAlerts.length > 0 ? 1 : 0) + (plannedAlerts.length > 0 ? 1 : 0);
  const adviceLines =
    adviceCount(looseBikes) +
    groups.reduce((n, g) => n + adviceCount(bikesAt(g.key)), 0) +
    busGroups.reduce((n, b) => n + adviceCount(bikesAt(`bus:${b.name}`)), 0);
  const rowVh = (88 - groupCount * 6 - tickers * 5 - adviceLines * 3.5) / (Math.max(1, groupCount) * perDirection) - 1.5;
  const minutesFont = `clamp(1.5rem, ${Math.min(8, rowVh).toFixed(2)}vh, 4rem)`;
  // Every column has the same number of equal rows, filling its station's share
  // of the screen (no gaps below short lists; rows line up across columns).
  const rowsStyle = { gridTemplateRows: `repeat(${perDirection}, minmax(0, 1fr))` };
  const headingFont = "clamp(1rem, 2.5vh, 1.5rem)";
  const subFont = "clamp(0.75rem, 2vh, 1rem)";

  return (
    <div
      className="font-sans relative overflow-hidden flex flex-col"
      style={{ height: `${100 / zoom}vh`, zoom: zoom === 1 ? undefined : zoom }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a, button")) return;
        if (showButton) setShowButton(false);
        else revealButton();
      }}
    >
      {showButton && (
        <button
          onClick={onLinkPhone}
          aria-label="Change settings from your phone"
          className="fixed top-4 right-4 bg-gray-700 hover:bg-gray-600 active:bg-gray-500 text-white p-4 rounded-lg text-xl font-bold z-10 min-w-[80px] min-h-[80px] flex items-center justify-center"
        >
          ⚙️
        </button>
      )}

      {expandedAlert && <AlertModal alert={expandedAlert} onClose={() => setExpandedAlert(null)} />}

      {(displayMode === "compact" || displayMode === "portrait") && (
        <div className="px-3 pt-2 flex-shrink-0">
          <div className="flex items-center justify-between gap-3 mb-1">
            <h1 className="text-lg font-bold flex-shrink-0">{timeString}</h1>
            <WeatherLine weather={config.weather} />
          </div>
          {looseBikes.length > 0 && <div className="flex flex-wrap gap-1.5 mb-1">{bikeTags(looseBikes, subFont)}</div>}
          {bikeAdvice(looseBikes, subFont)}
          {displayMode === "compact" && (
            <div className="space-y-1">
              <AlertTicker alerts={activeAlerts} visibleLines={visibleLines} onOpen={setExpandedAlert} />
              <AlertTicker alerts={plannedAlerts} visibleLines={visibleLines} onOpen={setExpandedAlert} />
            </div>
          )}
        </div>
      )}

      <div className={displayMode === "normal" ? "flex flex-1 items-center justify-center overflow-y-auto" : "flex-1 flex flex-col min-h-0"}>
        <main className={`flex flex-col flex-1 min-h-0 ${displayMode === "normal" ? "px-16 max-w-3xl w-full justify-center" : "px-3 w-full"}`}>
          {displayMode === "normal" && (
            <div className="flex items-baseline justify-between gap-4">
              <h1 className="text-2xl font-bold">{timeString}</h1>
              <WeatherLine weather={config.weather} />
            </div>
          )}
          {displayMode === "normal" && looseBikes.length > 0 && <div className="flex flex-wrap gap-2 mt-2">{bikeTags(looseBikes, "1.125rem")}</div>}
          {displayMode === "normal" && bikeAdvice(looseBikes, "1rem")}
          <div className={displayMode === "normal" ? "mt-4" : "flex-1 flex flex-col min-h-0"}>
            {groupCount === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center gap-4 py-8">
                <p className="text-xl">No stations or bus stops chosen yet.</p>
                <button onClick={onLinkPhone} className="bg-blue-600 active:bg-blue-500 px-6 py-4 rounded-lg text-lg">
                  Choose stations on your phone
                </button>
              </div>
            ) : !mtaData ? (
              <p>Loading data...</p>
            ) : displayMode === "portrait" ? (
              // Portrait: 480x800, fills the screen
              <div className="flex flex-col flex-1 justify-between gap-1">
                {groups.map((g) => {
                  const { key, dirs } = g;
                  const maxTrains = perDirection;
                  const here = stationAlerts.get(key);
                  return (
                    <div key={key} className="flex-1 flex flex-col min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <FitTitle text={groupName(g)} font={headingFont} />
                        {bikeTags(bikesAt(key), subFont)}
                      </div>
                      {bikeAdvice(bikesAt(key), subFont)}
                      {here && here.alerts.length > 0 && (
                        <AlertTicker alerts={here.alerts} visibleLines={here.lines} onOpen={setExpandedAlert} small />
                      )}
                      <div className={`grid ${dirs.length > 1 ? "grid-cols-2" : "grid-cols-1"} gap-2 flex-1`}>
                        {dirs.map((dir) => {
                          const station = groupStation(g, dir);
                          return (
                            <div key={dir} className="flex flex-col min-w-0">
                              <h3 className="text-gray-400 truncate" style={{ fontSize: subFont }}>
                                {station?.direction || (dir === "N" ? "Uptown" : "Downtown")}
                              </h3>
                              <div className="grid flex-1 gap-1" style={rowsStyle}>
                                {station?.trains.slice(0, maxTrains).map((train, index) => (
                                  <div key={index} className="px-1 rounded bg-gray-700 flex items-center gap-1">
                                    <Bullet line={train.trainId} size="5vh" fontSize="3vh" />
                                    <FitText text={train.destination || ""} />
                                    <div className="flex items-center flex-shrink-0">
                                      <span className="font-bold leading-none py-1" style={{ fontSize: minutesFont }}>
                                        {minutesAway(train.rawEta)}
                                        <span style={{ fontSize: "0.25em" }}>m</span>
                                      </span>
                                    </div>
                                  </div>
                                ))}
                                {(!station || station.trains.length === 0) && (
                                  <div className="text-gray-500 flex items-center" style={{ fontSize: subFont, gridRow: "1 / -1" }}>
                                    No trains
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
                {busGroups.map(({ name, stops }) => (
                  <div key={`bus-${stops[0].id}`} className="flex-1 flex flex-col">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <FitTitle text={name} font={headingFont} />
                      {bikeTags(bikesAt(`bus:${name}`), subFont)}
                    </div>
                    {bikeAdvice(bikesAt(`bus:${name}`), subFont)}
                    <div className={`grid ${stops.length > 1 ? "grid-cols-2" : "grid-cols-1"} gap-2 flex-1`}>
                      {stops.map((stop) => {
                        const data = mtaData.buses?.[stop.id];
                        const buses = data?.buses.slice(0, perDirection) ?? [];
                        return (
                          <div key={stop.id} className="flex flex-col min-w-0">
                            <h3 className="text-gray-400 truncate" style={{ fontSize: subFont }}>
                              {stop.toward ? `To ${stop.toward}` : "Bus stop"}
                            </h3>
                            <div className="grid flex-1 gap-1" style={rowsStyle}>
                              {buses.map((bus, index) => (
                                <div key={index} className="px-1 rounded bg-gray-700 flex items-center gap-1">
                                  <BusBadge route={bus.route} height="5vh" />
                                  <FitText text={bus.destination} />
                                  <div className="flex items-center flex-shrink-0">
                                    {bus.rawEta !== null ? (
                                      <span className="font-bold leading-none py-1" style={{ fontSize: minutesFont }}>
                                        {minutesAway(bus.rawEta)}
                                        <span style={{ fontSize: "0.25em" }}>m</span>
                                      </span>
                                    ) : (
                                      <span className="text-gray-300 leading-tight text-right py-1" style={{ fontSize: subFont, maxWidth: "5em" }}>
                                        {shortDistance(bus.distance)}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              ))}
                              {buses.length === 0 && (
                                <div className="text-gray-500 flex items-center" style={{ fontSize: subFont, gridRow: "1 / -1" }}>
                                  {data && !data.ok ? "Bus times unavailable" : "No buses"}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ) : displayMode === "compact" ? (
              // Compact: 2 columns, 800x480
              <div className="grid grid-cols-2 gap-3">
                {groups.map((g) => (
                  <div key={g.key} className="text-xs">
                    <div className="flex items-center gap-1 mb-1 min-w-0">
                      <FitTitle text={groupName(g)} font="0.875rem" className="font-semibold" />
                      {bikeTags(bikesAt(g.key), "0.7rem")}
                    </div>
                    {bikeAdvice(bikesAt(g.key), "0.7rem")}
                    {g.dirs.map((dir) => {
                      const id = g.key + dir;
                      const station = groupStation(g, dir);
                      if (!station) return null;
                      return (
                        <div key={dir} className="mb-2">
                          <h3 className="text-xs font-medium mb-1">{station.direction}</h3>
                          <ul
                            className="space-y-1 cursor-pointer"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleTimeFormat(id);
                            }}
                          >
                            {station.trains.slice(0, perDirection).map((train, index) => (
                              <li key={index} className="p-1 rounded bg-gray-600 flex items-center gap-1">
                                <Bullet line={train.trainId} size="1.25rem" fontSize="0.75rem" />
                                <div className="flex-1 min-w-0">
                                  <p className="text-xs truncate">{train.destination}</p>
                                </div>
                                <div className="text-center">
                                  <p className="text-sm font-bold">
                                    {showTimeFormat.has(id) ? formatArrivalTime(train.rawEta) : `${minutesAway(train.rawEta)}m`}
                                  </p>
                                </div>
                              </li>
                            ))}
                            {station.trains.length === 0 && <li className="text-gray-500">No trains</li>}
                          </ul>
                        </div>
                      );
                    })}
                  </div>
                ))}
                {busGroups.map(({ name, stops }) => (
                  <div key={`bus-${stops[0].id}`} className="text-xs">
                    <div className="flex items-center gap-1 mb-1 min-w-0">
                      <FitTitle text={name} font="0.875rem" className="font-semibold" />
                      {bikeTags(bikesAt(`bus:${name}`), "0.7rem")}
                    </div>
                    {bikeAdvice(bikesAt(`bus:${name}`), "0.7rem")}
                    {stops.map((stop) => {
                      const data = mtaData.buses?.[stop.id];
                      const buses = data?.buses.slice(0, perDirection) ?? [];
                      return (
                        <div key={stop.id} className="mb-2">
                          <h3 className="text-xs font-medium mb-1 truncate">{stop.toward ? `To ${stop.toward}` : "Bus stop"}</h3>
                          <ul className="space-y-1">
                            {buses.map((bus, index) => (
                              <li key={index} className="p-1 rounded bg-gray-600 flex items-center gap-1">
                                <BusBadge route={bus.route} height="1.25rem" />
                                <div className="flex-1 min-w-0">
                                  <p className="text-xs truncate">{bus.destination}</p>
                                </div>
                                <p className="text-sm font-bold">
                                  {bus.rawEta !== null ? `${minutesAway(bus.rawEta)}m` : shortDistance(bus.distance)}
                                </p>
                              </li>
                            ))}
                            {buses.length === 0 && <li className="text-gray-500">{data && !data.ok ? "Bus times unavailable" : "No buses"}</li>}
                          </ul>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            ) : (
              // Normal: one column, large text
              <div>
                {config.stations.map((stationId) => {
                  const station = mtaData.stations[stationId];
                  if (!station) return null;
                  return (
                    <div key={stationId} className="mb-8">
                      <h2 className="text-xl font-semibold mb-4">
                        {station.name} ({station.direction})
                      </h2>
                      <ul
                        className="space-y-2 cursor-pointer"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleTimeFormat(stationId);
                        }}
                      >
                        {station.trains.slice(0, perDirection).map((train, index) => (
                          <li key={index} className="p-2 rounded bg-gray-600 flex items-center gap-3">
                            <Bullet line={train.trainId} size="2rem" fontSize="0.875rem" />
                            <div className="flex-1">
                              <p className="text-lg">{train.destination}</p>
                            </div>
                            <div className="text-center">
                              {showTimeFormat.has(stationId) ? (
                                <p className="text-2xl font-bold">{formatArrivalTime(train.rawEta)}</p>
                              ) : (
                                <>
                                  <p className="text-2xl font-bold">{minutesAway(train.rawEta)}</p>
                                  <p className="text-xs">min</p>
                                </>
                              )}
                            </div>
                          </li>
                        ))}
                        {station.trains.length === 0 && <li className="text-gray-500">No trains</li>}
                      </ul>
                    </div>
                  );
                })}
                {busGroups.flatMap((g) => g.stops).map((stop) => {
                  const data = mtaData.buses?.[stop.id];
                  const buses = data?.buses.slice(0, perDirection) ?? [];
                  return (
                    <div key={`bus-${stop.id}`} className="mb-8">
                      <h2 className="text-xl font-semibold mb-4">
                        {stop.name}
                        {stop.toward && <span className="text-gray-400 font-normal"> (toward {stop.toward})</span>}
                      </h2>
                      <ul className="space-y-2">
                        {buses.map((bus, index) => (
                          <li key={index} className="p-2 rounded bg-gray-600 flex items-center gap-3">
                            <BusBadge route={bus.route} height="2rem" />
                            <div className="flex-1">
                              <p className="text-lg">{bus.destination}</p>
                            </div>
                            <div className="text-center">
                              {bus.rawEta !== null ? (
                                <>
                                  <p className="text-2xl font-bold">{minutesAway(bus.rawEta)}</p>
                                  <p className="text-xs">min</p>
                                </>
                              ) : (
                                <p className="text-sm text-gray-300">{shortDistance(bus.distance)}</p>
                              )}
                            </div>
                          </li>
                        ))}
                        {buses.length === 0 && <li className="text-gray-500">{data && !data.ok ? "Bus times unavailable" : "No buses"}</li>}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </main>
      </div>

      {offline && (
        <div className="fixed bottom-1 right-2 text-xs text-gray-500" title="Can't reach the server; showing the last settings">
          offline
        </div>
      )}

      {showDebug && (
        <div className="fixed bottom-0 left-0 right-0 bg-black/90 text-green-400 p-2 text-xs font-mono z-50">
          <div>Viewport: {viewportSize.width}x{viewportSize.height} | zoom {config.zoom}%</div>
          <div>Mode: {displayMode} | stations: {stationsKey}</div>
          <div>
            5vh = {Math.round(viewportSize.height * 0.05)}px | 8vh = {Math.round(viewportSize.height * 0.08)}px
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Text as large as its box allows

/**
 * Fills the space left in a train row: the largest font size (up to 60% of
 * the row's height) at which `text` fits, wrapping onto more lines if that
 * lets it be bigger. Doesn't change the row's height.
 */
function FitText({ text, maxRatio = 0.6, minPx = 9 }: { text: string; maxRatio?: number; minPx?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const b = box.current;
    const t = inner.current;
    if (!b || !t) return;
    const fit = () => {
      const h = b.clientHeight;
      if (!h || !b.clientWidth) return;
      // Binary search for the largest size that fits in height and width.
      let lo = minPx;
      let hi = Math.max(minPx, Math.floor(h * maxRatio));
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        t.style.fontSize = `${mid}px`;
        if (t.offsetHeight <= h && t.scrollWidth <= t.clientWidth) lo = mid;
        else hi = mid - 1;
      }
      t.style.fontSize = `${lo}px`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(b);
    return () => ro.disconnect();
  }, [text, maxRatio, minPx]);

  return (
    <div ref={box} className="relative flex-1 min-w-0 self-stretch overflow-hidden">
      <span ref={inner} className="absolute inset-x-0 top-1/2 -translate-y-1/2 block leading-tight">
        {text}
      </span>
    </div>
  );
}

/**
 * A one-line heading that shrinks its text (down to `minScale` of `font`) to
 * leave room for the tags beside it, then cuts off with "…" if still too long.
 */
function FitTitle({ text, font, minScale = 0.6, className = "font-bold" }: { text: string; font: string; minScale?: number; className?: string }) {
  const ref = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.fontSize = font;
      if (!el.clientWidth || el.scrollWidth <= el.clientWidth) return;
      const full = parseFloat(getComputedStyle(el).fontSize);
      const scale = Math.max(minScale, (el.clientWidth / el.scrollWidth) * 0.98);
      el.style.fontSize = `${Math.floor(full * scale * 10) / 10}px`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, font, minScale]);

  return (
    <h2 ref={ref} className={`${className} flex-1 min-w-0 whitespace-nowrap overflow-hidden text-ellipsis leading-tight`} style={{ fontSize: font }}>
      {text}
    </h2>
  );
}

/** A one-line row that shrinks its text (down to `minScale` of `size`) to fit its width. */
function FitRow({ size, fitKey, minScale = 0.6, children }: { size: string; fitKey: string; minScale?: number; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.fontSize = size;
      if (!el.clientWidth || el.scrollWidth <= el.clientWidth) return;
      const full = parseFloat(getComputedStyle(el).fontSize);
      el.style.fontSize = `${Math.floor(full * Math.max(minScale, (el.clientWidth / el.scrollWidth) * 0.98) * 10) / 10}px`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [size, fitKey, minScale]); // fitKey: the row's text, so it refits when that changes
  return (
    <div ref={ref} className="flex items-center gap-[0.4em] min-w-0 overflow-hidden whitespace-nowrap leading-tight py-[0.15em]" style={{ fontSize: size }}>
      {children}
    </div>
  );
}

const CITI_BLUE = "#0067B1";

function BikeIcon() {
  return (
    <svg viewBox="0 0 24 16" width="1.4em" height="0.95em" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="5" cy="11" r="4" />
      <circle cx="19" cy="11" r="4" />
      <path d="M5 11 9.5 3.5h6M8 3.5h3M19 11l-4-7.5-5.5 7.5H5" />
    </svg>
  );
}

function BoltIcon() {
  return (
    <svg viewBox="0 0 12 16" width="0.7em" height="0.95em" fill="currentColor" aria-hidden>
      <path d="M7.5 0 0 9h4.5L3 16l9-10H7z" />
    </svg>
  );
}

/**
 * A Citi Bike dock as a tag: classic bikes, e-bikes, and open docks to park in.
 * A count of 0 shows red and 1-2 amber, so a glance says whether to bother.
 */
function BikeTag({ name, role, counts, size }: { name: string; role: BikeRole; counts: BikeCounts | null | undefined; size: string }) {
  const tone = (n: number) => (n === 0 ? "#FCA5A5" : n <= 2 ? "#FDE68A" : "#FFFFFF");
  const seg = "flex items-center gap-[0.25em] px-[0.4em] py-[0.25em]";
  return (
    <span
      title={name}
      className="inline-flex items-stretch flex-shrink-0 rounded-[0.4em] overflow-hidden font-bold leading-none whitespace-nowrap tabular-nums"
      style={{ fontSize: size, background: CITI_BLUE, color: "white" }}
    >
      {!counts ? (
        <span className={seg}>
          <BikeIcon />
          <span className="opacity-70">{counts === null ? "n/a" : "…"}</span>
        </span>
      ) : !counts.renting ? (
        <span className={seg}>
          <BikeIcon />
          <span>Closed</span>
        </span>
      ) : (
        <>
          {role !== "dropoff" && (
            <>
              <span className={seg} style={{ color: tone(counts.classic) }} aria-label={`${counts.classic} bikes`}>
                <BikeIcon />
                {counts.classic}
              </span>
              <span className={seg} style={{ color: tone(counts.ebikes), paddingLeft: 0 }} aria-label={`${counts.ebikes} e-bikes`}>
                <BoltIcon />
                {counts.ebikes}
              </span>
            </>
          )}
          {role !== "pickup" && (
          <span
            className={seg}
            style={{ background: "rgba(255,255,255,0.18)", color: counts.returning ? tone(counts.docks) : tone(0) }}
            aria-label={`${counts.docks} open docks`}
          >
            <span className="rounded-[0.2em] px-[0.2em] text-[0.8em]" style={{ background: "white", color: CITI_BLUE }}>
              P
            </span>
            {counts.returning ? counts.docks : 0}
          </span>
          )}
        </>
      )}
    </span>
  );
}

type BikeAdvice = { dock: BikeDock; alt: BikeAlt | null; counts: BikeCounts | null };

/** Bikes you can take, or docks you can park in, right now. */
const usable = (c: BikeCounts | null | undefined, role: BikeRole) =>
  !c ? 0 : role === "dropoff" ? (c.returning ? c.docks : 0) : c.renting ? c.classic + c.ebikes : 0;

/**
 * For a pickup dock with no bikes (or a drop-off dock with no room): the
 * nearest backup with at least 2 (else at least 1), or alt null if none has
 * any. Null when there's nothing to say (fine, not a pickup/drop-off dock, or
 * no counts yet).
 */
function adviceFor(dock: BikeDock, bikes: Record<string, BikeCounts | null> | undefined): BikeAdvice | null {
  if (dock.role === "both" || !bikes || !bikes[dock.id] || usable(bikes[dock.id], dock.role) > 0) return null;
  const alt = dock.alts.find((a) => usable(bikes[a.id], dock.role) >= 2) ?? dock.alts.find((a) => usable(bikes[a.id], dock.role) >= 1);
  return { dock, alt: alt ?? null, counts: alt ? bikes[alt.id] : null };
}

/** "0.2 mi" walks as minutes, at about 3 mph. */
const walkTime = (feet: number) => `${Math.max(1, Math.round(feet / 264))} min`;

/** "Spring St & Hudson St" -> "Spring & Hudson" (street types dropped; names stay if that would empty them). */
const shortDock = (name: string) =>
  name
    .split(" & ")
    .map((part) => part.replace(/\s+(St|Ave|Av|Pl|Blvd|Rd|Dr|Ln|Ct|Sq|Pkwy|Ter)$/i, "") || part)
    .join(" & ");

/** "No bikes at Clark St [Henry St & Poplar St 🚲4 ⚡1] 2 min walk" */
function BikeAdviceLine({ advice, size }: { advice: BikeAdvice; size: string }) {
  const { dock, alt, counts } = advice;
  const what = dock.role === "pickup" ? "No bikes" : "No docks";
  return (
    <FitRow size={size} fitKey={`${dock.id} ${alt?.id} ${counts?.classic} ${counts?.ebikes} ${counts?.docks}`}>
      <span className="font-bold flex-shrink-0" style={{ color: "#FCA5A5" }}>
        {what}
      </span>
      {!alt ? (
        <span className="text-gray-300 flex-shrink-0">at {shortDock(dock.name)} or nearby</span>
      ) : (
        <>
          <span className="text-gray-300 flex-shrink-0">at {shortDock(dock.name)}</span>
          <span className="text-gray-300 flex-shrink-0">→</span>
          <span
            className="inline-flex items-center gap-[0.35em] flex-shrink-0 rounded-[0.4em] px-[0.4em] py-[0.15em] font-bold"
            style={{ background: CITI_BLUE, color: "white" }}
          >
            <span>{shortDock(alt.name)}</span>
            {counts && dock.role === "pickup" && (
              <span className="flex items-center gap-[0.25em] flex-shrink-0 tabular-nums">
                <BikeIcon />
                {counts.classic}
                <BoltIcon />
                {counts.ebikes}
              </span>
            )}
            {counts && dock.role === "dropoff" && (
              <span className="flex items-center gap-[0.25em] flex-shrink-0 tabular-nums">
                <span className="rounded-[0.2em] px-[0.2em] text-[0.8em]" style={{ background: "white", color: CITI_BLUE }}>
                  P
                </span>
                {counts.docks}
              </span>
            )}
          </span>
          <span className="text-gray-400 flex-shrink-0">{walkTime(alt.feet)}</span>
        </>
      )}
    </FitRow>
  );
}

// ---------------------------------------------------------------------------
// Weather: fetched by the clock itself from Open-Meteo (free, no key), so it
// costs the Worker nothing.

const WEATHER_EVERY_MS = 15 * 60 * 1000;

type WeatherNow = { temp: number; code: number; high: number; low: number; rain: number };

/** WMO weather code -> a word or two (text, not emoji: the Pi may lack an emoji font). */
function weatherWords(code: number) {
  if (code === 0) return "Clear";
  if (code === 1) return "Mostly clear";
  if (code === 2) return "Partly cloudy";
  if (code === 3) return "Cloudy";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Showers";
  if (code === 85 || code === 86) return "Snow showers";
  if (code >= 95) return "Thunderstorms";
  return "";
}

function WeatherLine({ weather }: { weather: Weather | null }) {
  const [now, setNow] = useState<WeatherNow | null>(null);
  const lat = weather?.lat;
  const lon = weather?.lon;

  useEffect(() => {
    if (lat === undefined || lon === undefined) return;
    let stopped = false;
    async function load() {
      try {
        const url =
          `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
          "&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
          "&temperature_unit=fahrenheit&timezone=America%2FNew_York&forecast_days=1";
        const d = await (await fetch(url)).json();
        if (stopped || !d.current) return;
        setNow({
          temp: Math.round(d.current.temperature_2m),
          code: d.current.weather_code,
          high: Math.round(d.daily.temperature_2m_max[0]),
          low: Math.round(d.daily.temperature_2m_min[0]),
          rain: d.daily.precipitation_probability_max[0] ?? 0,
        });
      } catch {
        // keep the last weather; try again next time
      }
    }
    load();
    const id = setInterval(load, WEATHER_EVERY_MS);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [lat, lon]);

  if (!weather || !now) return null;
  return (
    <div className="flex items-baseline gap-2 min-w-0 whitespace-nowrap overflow-hidden" title={`Weather for ${weather.label}`}>
      <span className="text-lg font-bold">{now.temp}°</span>
      <span className="truncate">{weatherWords(now.code)}</span>
      <span className="text-gray-400 text-sm">
        H {now.high}° L {now.low}°{now.rain >= 30 ? ` · ${now.rain}% rain` : ""}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Service alerts

const TICKER_PX_PER_SEC = 70;

/**
 * One alert at a time: the bullets of the lines it covers stay put on the
 * left, and the text scrolls in from the right and out behind them. Then the
 * next alert. Red for service changes, blue for planned work; "2/3" on the
 * right when there's more than one.
 */
function AlertTicker({
  alerts,
  visibleLines,
  onOpen,
  small = false,
}: {
  alerts: ServiceAlert[];
  visibleLines: Set<string>;
  onOpen: (alert: ServiceAlert) => void;
  small?: boolean;
}) {
  const [turn, setTurn] = useState(0);
  const lane = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const alert = alerts.length > 0 ? alerts[turn % alerts.length] : null;
  const headerText = alert?.headerText ?? "";

  useLayoutEffect(() => {
    const l = lane.current;
    const t = text.current;
    if (!l || !t || !headerText) return;
    const from = l.clientWidth;
    const to = -t.scrollWidth;
    const anim = t.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], {
      duration: ((from - to) / TICKER_PX_PER_SEC) * 1000,
      easing: "linear",
    });
    anim.onfinish = () => setTurn((n) => n + 1);
    return () => anim.cancel();
  }, [headerText, turn]);

  if (!alert) return null;

  // Every line the alert covers (it's shown because at least one is on screen),
  // the ones on screen first.
  const bullets = [...new Set(alert.affectedLines)].sort(
    (x, y) => Number(visibleLines.has(y)) - Number(visibleLines.has(x))
  );

  return (
    <div
      className={`${alert.isPlanned ? "bg-blue-600" : "bg-red-600"} text-white pl-1.5 rounded cursor-pointer flex items-center gap-2 ${small ? "py-0.5 my-0.5" : "py-1.5 text-base"}`}
      style={small ? { fontSize: "clamp(0.8rem, 2.1vh, 1.1rem)" } : undefined}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(alert);
      }}
    >
      <div className="flex gap-1 flex-shrink-0">
        {bullets.map((line) => (
          <Bullet key={line} line={line} size={small ? "1.3rem" : "1.6rem"} fontSize={small ? "0.75rem" : "0.9rem"} />
        ))}
      </div>
      <div ref={lane} className="flex-1 min-w-0 overflow-hidden">
        <div ref={text} className="whitespace-nowrap w-max" style={{ transform: "translateX(100vw)" }}>
          {headerText}
        </div>
      </div>
      {alerts.length > 1 && (
        <span className="flex-shrink-0 font-semibold tabular-nums bg-black/25 self-stretch flex items-center px-1.5 rounded-r" style={{ fontSize: "0.8em" }}>
          {(turn % alerts.length) + 1}/{alerts.length}
        </span>
      )}
      {alerts.length <= 1 && <span className="w-1" />}
    </div>
  );
}

function AlertModal({ alert, onClose }: { alert: ServiceAlert; onClose: () => void }) {
  const fmt = (secs: number) =>
    new Date(secs * 1000).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className={`${alert.isPlanned ? "bg-blue-600" : "bg-red-600"} text-white p-6 rounded-lg max-w-md w-full max-h-[80vh] overflow-y-auto`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 mb-4">
          <span className="text-2xl">{alert.isPlanned ? "🔧" : "⚠"}</span>
          <div>
            {alert.affectedLines.length > 0 && (
              <div className="flex gap-1 mb-2">
                {alert.affectedLines.map((line) => (
                  <Bullet key={line} line={line} size="1.5rem" fontSize="0.75rem" />
                ))}
              </div>
            )}
            <h3 className="text-lg font-bold">{alert.headerText}</h3>
          </div>
        </div>
        <p className="text-base leading-relaxed whitespace-pre-wrap">{alert.descriptionText}</p>
        {alert.activePeriod?.start && (
          <p className="mt-4 text-sm opacity-80">
            {fmt(alert.activePeriod.start)}
            {alert.activePeriod.end && <> - {fmt(alert.activePeriod.end)}</>}
          </p>
        )}
        <p className="mt-4 text-center text-sm opacity-60" onClick={onClose}>
          Tap anywhere to close
        </p>
      </div>
    </div>
  );
}
