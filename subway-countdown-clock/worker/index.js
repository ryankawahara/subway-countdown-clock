// Cloudflare Worker entry point.
// Static files (the Next.js `out/` build) are served by Workers static assets;
// only /api/* requests reach this code (see run_worker_first in wrangler.jsonc).
//
// Ported from server.js. To stay within the free plan's 10 ms CPU per request:
//  - feeds are decoded with a minimal hand-written decoder (fast-decode.js)
//    instead of protobufjs, about 5-10x less CPU;
//  - each feed is indexed once per download and kept in memory for a short
//    time, shared by every request this Worker instance handles; a request
//    then finds its stops with a native string search and decodes only the
//    trips that contain them.
//
// Flag LOW_CPU (wrangler.jsonc "vars"; "on" to enable) cuts CPU further:
//  - inside matching trips, only the matched stops are decoded
//    (tripsForStopsLean: same output, about 2.5x less work);
//  - only the feeds for lines that normally stop at the requested stations are
//    downloaded (stationFeeds). A train rerouted onto another line's tracks
//    whose own feed isn't fetched won't show. Unknown stations fetch every feed.
//
// Flag BUS ("on") adds bus arrivals to /api/mta (&buses=503472,...) from MTA
// Bus Time; needs the MTA_BUS_API_KEY secret. See bus.js.
//
// Flag BIKES ("on") adds Citi Bike dock counts to /api/mta (&bikes=<dock ids>).
// See bikes.js.

import {
  decodeTripUpdates,
  decodeAlerts,
  indexTripFeed,
  tripsForStops,
  tripsForStopsLean,
} from "./fast-decode.js";
import { handlePairing } from "./pairing.js";
import { getBusStops, BUS_STOP_RE, MAX_BUS_STOPS } from "./bus.js";
import { getBikeDocks, BIKE_DOCK_RE, MAX_BIKE_DOCKS } from "./bikes.js";
// Lookup data from pages/api/*.json, regenerated with `npm run worker:data`.
import {
  stopNames,
  directionsData,
  tripsData,
  destinationCodes,
  stationFeeds,
  stationNames,
} from "./data.generated.js";

const MTA_BASE = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/";

// All NYCT subway trip feeds. Without LOW_CPU every request uses all of them,
// so any station works and trains rerouted onto another line's tracks still show up.
const TRIP_FEEDS = {
  ace: "nyct%2Fgtfs-ace",
  "1234567": "nyct%2Fgtfs",
  bdfm: "nyct%2Fgtfs-bdfm",
  nqrw: "nyct%2Fgtfs-nqrw",
  g: "nyct%2Fgtfs-g",
  jz: "nyct%2Fgtfs-jz",
  l: "nyct%2Fgtfs-l",
  si: "nyct%2Fgtfs-si",
};
const ALERTS_FEED = "camsys%2Fsubway-alerts";

const TRIP_FEED_TTL_MS = 15 * 1000; // the MTA updates feeds about every 15-30 s
const ALERTS_TTL_MS = 60 * 1000; // the clock asks for alerts every 5 min

// ---------------------------------------------------------------------------
// In-memory cache (per Worker instance; lost when Cloudflare recycles it).
// Holds finished results only: Workers can't share an in-flight fetch between
// requests.

const memo = new Map(); // key -> { at, value }

async function cached(key, ttlMs, load) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await load();
  if (value !== null) memo.set(key, { at: Date.now(), value });
  return value;
}

async function fetchBytes(path) {
  const res = await fetch(MTA_BASE + path);
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  return buf.byteLength > 0 ? new Uint8Array(buf) : null;
}

// Indexed trip feed (see indexTripFeed), or null if it couldn't load.
function getTripFeedIndex(name) {
  return cached(`trips:${name}`, TRIP_FEED_TTL_MS, async () => {
    try {
      const bytes = await fetchBytes(TRIP_FEEDS[name]);
      return bytes ? indexTripFeed(bytes) : null;
    } catch (err) {
      console.error(`Feed ${name} failed:`, String(err));
      return null;
    }
  });
}

// Trip updates for one feed, keeping only `wantedStops` (null = every stop).
async function getTripFeed(name, wantedStops, lean = false) {
  const index = await getTripFeedIndex(name);
  if (!index) return null;
  try {
    if (!wantedStops) return decodeTripUpdates(index.bytes);
    return lean ? tripsForStopsLean(index, wantedStops) : tripsForStops(index, wantedStops);
  } catch (err) {
    console.error(`Feed ${name} could not be decoded:`, String(err));
    return null;
  }
}

function getAlerts() {
  return cached("alerts", ALERTS_TTL_MS, async () => {
    const bytes = await fetchBytes(ALERTS_FEED);
    return bytes ? decodeAlerts(bytes) : null;
  });
}

// ---------------------------------------------------------------------------
// Helpers (same as server.js)

function getDestinationFromTrainId(trainId) {
  if (!trainId) return null;
  // e.g. "02 0610  241/FLA" or, on the L, "0L 0709+105/8AV" (no space)
  const match = trainId.match(/\d{4}\+?\s*([A-Z0-9\-\/]+)$/);
  if (match) {
    const codes = match[1].split("/");
    const destCode = codes.length >= 2 ? codes[1] : codes[0];
    if (destinationCodes[destCode]) return destinationCodes[destCode];
  }
  return null;
}

const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Where a trip ends. The trip's own last stop is the truth (it follows
// reroutes and short turns); the destination code in the train id is only
// used for a more specific name of that same stop ("96 St-2 Av" for "96 St"),
// because codes mean different stops on different lines: 59S is 59 St-
// Columbus Circle on the A and D, but 59 St in Brooklyn on the R.
function destinationFor(trip) {
  const byCode = getDestinationFromTrainId(trip.trainId);
  const base = trip.lastStopId ? trip.lastStopId.replace(/[NS]$/, "") : null;
  const last = (base && stationNames[base]) || stopNames[trip.lastStopId];
  if (last) {
    if (byCode && byCode.length > last.length && squash(byCode).startsWith(squash(last))) return byCode;
    return last;
  }
  return byCode || tripsData[trip.tripId.split("_").pop()] || undefined;
}

function secsToMins(time) {
  const minutes = Math.floor(time / 60);
  const seconds = time % 60;
  return `${minutes}m, ${seconds}s`;
}

// Workers run in UTC; the Pi ran server.js in New York time. Intl is slow on a
// cold Worker, so it's called once per request to get New York's UTC offset
// (which handles daylight saving), and each time is then formatted by hand
// like toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).
const offsetFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  timeZoneName: "longOffset",
});

// Seconds to add to a UTC epoch to get New York wall-clock time.
function newYorkOffsetSeconds(epochSeconds) {
  const name = offsetFormat
    .formatToParts(new Date(epochSeconds * 1000))
    .find((p) => p.type === "timeZoneName")?.value; // e.g. "GMT-05:00"
  const m = name?.match(/GMT([+-])(\d{2}):(\d{2})/);
  if (!m) return -5 * 3600;
  const sign = m[1] === "-" ? -1 : 1;
  return sign * (Number(m[2]) * 3600 + Number(m[3]) * 60);
}

function convertEpoch(time, offsetSeconds) {
  const local = time + offsetSeconds;
  const minutesOfDay = Math.floor((((local % 86400) + 86400) % 86400) / 60);
  const h24 = Math.floor(minutesOfDay / 60);
  const minute = minutesOfDay % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${h24 < 12 ? "am" : "pm"}`;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// ---------------------------------------------------------------------------
// GET /api/mta?stations=127N,127S,...

function emptyStation(stopId) {
  const base = directionsData[stopId.slice(0, -1)];
  const lastChar = stopId.slice(-1);
  let direction = "Unknown";
  if (base) {
    if (lastChar === "S") direction = base.south_direction_label || "Unknown";
    else if (lastChar === "N") direction = base.north_direction_label || "Unknown";
  }
  return { name: stopNames[stopId] || stopId, direction, trains: [] };
}

const isOn = (value) => ["on", "1", "true"].includes(String(value ?? "").toLowerCase());

// Feeds needed for these stop ids, or every feed if any station is unknown.
function feedsFor(stationIds) {
  const names = new Set();
  for (const id of stationIds) {
    const base = /[NS]$/.test(id) ? id.slice(0, -1) : id;
    const feeds = stationFeeds[base];
    if (!feeds) return Object.keys(TRIP_FEEDS);
    for (const name of feeds.split(",")) names.add(name);
  }
  return [...names];
}

// GET /api/mta?stations=127N,127S&buses=503472,551557
// Trains and buses come back in one call, so a clock with buses makes no
// extra requests. `buses` is ignored unless the BUS flag is on.
async function handleMta(url, env) {
  const lowCpu = isOn(env.LOW_CPU);
  const stationIds = url.searchParams.get("stations")?.split(",").filter(Boolean) ?? [];
  const busIds = isOn(env.BUS) && env.MTA_BUS_API_KEY
    ? [...new Set(url.searchParams.get("buses")?.split(",").filter((id) => BUS_STOP_RE.test(id)) ?? [])].slice(0, MAX_BUS_STOPS)
    : [];
  const bikeIds = isOn(env.BIKES)
    ? [...new Set(url.searchParams.get("bikes")?.split(",").filter((id) => BIKE_DOCK_RE.test(id)) ?? [])].slice(0, MAX_BIKE_DOCKS)
    : [];
  if (stationIds.length === 0 && busIds.length === 0 && bikeIds.length === 0) {
    return json({ error: "Missing stations parameter" }, 400);
  }
  const wanted = new Set(stationIds);

  try {
    const busesPromise = busIds.length > 0 ? getBusStops(busIds, env.MTA_BUS_API_KEY, cached) : null;
    const bikesPromise = bikeIds.length > 0 ? getBikeDocks(bikeIds, cached) : null;
    const feedNames = stationIds.length === 0 ? [] : lowCpu ? feedsFor(stationIds) : Object.keys(TRIP_FEEDS);
    const feeds = await Promise.all(feedNames.map((name) => getTripFeed(name, wanted, lowCpu)));

    const currentTime = Math.round(Date.now() / 1000);
    // Trains shown are at most a couple of hours out, so one offset is fine
    // (a DST change mid-list would shift those few times by an hour).
    const nyOffset = newYorkOffsetSeconds(currentTime);
    const stations = {};
    const tripIds = new Set();

    for (const feed of feeds) {
      if (!feed) continue;
      for (const trip of feed.trips) {
        if (!trip.tripId || tripIds.has(trip.tripId)) continue;
        tripIds.add(trip.tripId);

        let destination = null; // worked out only if the trip stops at a wanted station

        for (const stop of trip.stops) {
          if (!wanted.has(stop.stopId) || !stop.departureTime) continue;
          const timeDiff = stop.departureTime - currentTime;
          if (timeDiff <= 0) continue;

          if (destination === null) destination = destinationFor(trip);

          const stopId = stop.stopId;
          if (!stations[stopId]) stations[stopId] = emptyStation(stopId);

          stations[stopId].trains.push({
            trainId: trip.routeId,
            destination: destination ?? null,
            eta: convertEpoch(stop.departureTime, nyOffset),
            minAway: secsToMins(timeDiff),
            rawEta: timeDiff,
            delay: Math.max(stop.departureDelay, stop.arrivalDelay),
          });
        }
      }
    }

    for (const station of Object.values(stations)) {
      station.trains.sort((a, b) => a.rawEta - b.rawEta);
    }
    // Requested stations with no upcoming trains still get an entry (empty list),
    // so the clock can show "No trains" rather than drop the station.
    for (const id of stationIds) {
      if (!stations[id] && stopNames[id] && /[NS]$/.test(id)) stations[id] = emptyStation(id);
    }

    const buses = busesPromise ? await busesPromise : undefined;
    const bikes = bikesPromise ? await bikesPromise : undefined;
    return json({ stations, buses, bikes });
  } catch (err) {
    console.error("MTA API Error:", String(err));
    return json({ error: "Failed to fetch MTA data" }, 500);
  }
}

// ---------------------------------------------------------------------------
// GET /api/service-alerts?lines=A,C,E

async function handleServiceAlerts(url) {
  const linesParam = url.searchParams.get("lines");
  if (!linesParam) return json({ alerts: [] });

  const requested = linesParam.split(",").filter((l) => l && /^[A-Z0-9]+$/.test(l));
  if (requested.length === 0) return json({ alerts: [] });

  try {
    const all = (await getAlerts()) || [];
    const now = Math.floor(Date.now() / 1000);
    // Only alerts in effect now, each with the time window it's in (an alert
    // with no windows is always in effect). Upcoming planned work is left out,
    // so it can't crowd today's alerts out of the list.
    const alerts = [];
    for (const { activePeriods, ...a } of all) {
      if (!a.affectedLines.some((l) => requested.includes(l))) continue;
      const current = activePeriods.find((p) => (!p.start || p.start <= now) && (!p.end || now <= p.end));
      if (activePeriods.length > 0 && !current) continue;
      alerts.push({ ...a, activePeriod: current ?? null });
    }
    alerts.sort((a, b) => {
      if (!a.isPlanned && b.isPlanned) return -1;
      if (a.isPlanned && !b.isPlanned) return 1;
      return (b.activePeriod?.start || 0) - (a.activePeriod?.start || 0);
    });
    return json({ alerts: alerts.slice(0, 20) });
  } catch (err) {
    console.error("Service alerts error:", String(err));
    return json({ alerts: [] });
  }
}

// ---------------------------------------------------------------------------
// GET /api/feed-test: checks every feed loads (kept for troubleshooting).

async function handleFeedTest() {
  const names = Object.keys(TRIP_FEEDS);
  const feeds = await Promise.all(names.map((name) => getTripFeed(name, null)));
  const results = names.map((name, i) => {
    const feed = feeds[i];
    if (!feed) return { feed: name, ok: false };
    return {
      feed: name,
      ok: true,
      tripUpdates: feed.trips.length,
      feedTimestamp: feed.timestamp,
      sampleTrainId: feed.trips.find((t) => t.trainId)?.trainId ?? null,
    };
  });
  return json({ allOk: results.every((r) => r.ok), feeds: results });
}

// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/device/") || url.pathname.startsWith("/api/pair/") || url.pathname === "/api/edit") {
      try {
        return (await handlePairing(request, env, url)) ?? json({ error: "Not found" }, 404);
      } catch (err) {
        console.error("Pairing error:", String(err));
        return json({ error: "Something went wrong" }, 500);
      }
    }

    switch (url.pathname) {
      case "/api/mta":
        return handleMta(url, env);
      case "/api/service-alerts":
        return handleServiceAlerts(url);
      case "/api/feed-test":
        return handleFeedTest();
      default:
        return json({ error: "Not found" }, 404);
    }
  },
};
