// Minimal GTFS-realtime trip-update decoder for the Workers free plan (10 ms CPU).
//
// protobufjs builds a full object tree for every field in the feed, which costs
// ~30 ms of CPU per request on Cloudflare for all 8 subway feeds. This reads the
// raw protobuf bytes and pulls out only what /api/mta uses, skipping vehicle
// positions entirely and dropping stop updates for stations nobody asked for.
//
// Field numbers come from pages/api/proto/gtfs-realtime.proto and nyct-subway.proto:
//   FeedMessage     header=1 entity=2
//   FeedHeader      timestamp=3
//   FeedEntity      trip_update=3 (vehicle=4, alert=5 are skipped)
//   TripUpdate      trip=1 stop_time_update=2
//   TripDescriptor  trip_id=1 route_id=5 nyct_trip_descriptor=1001 (train_id=1)
//   StopTimeUpdate  arrival=2 departure=3 stop_id=4
//   StopTimeEvent   delay=1 time=2
// Alerts (camsys/subway-alerts feed):
//   FeedEntity      id=1 alert=5
//   Alert           active_period=1 informed_entity=5 cause=6 effect=7
//                   header_text=10 description_text=11
//   TimeRange       start=1 end=2
//   EntitySelector  route_id=2
//   TranslatedString translation=1 -> Translation text=1

const utf8Decoder = new TextDecoder();

class Reader {
  constructor(buf, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  // Unsigned varint as a JS number (exact up to 2^53; timestamps fit easily).
  uvarint() {
    const buf = this.buf;
    let b = buf[this.pos++];
    if (b < 0x80) return b;
    let result = b & 0x7f;
    let mul = 0x80;
    do {
      b = buf[this.pos++];
      result += (b & 0x7f) * mul;
      mul *= 0x80;
    } while (b >= 0x80);
    return result;
  }

  // int32 varint (negative values are sign-extended to 10 bytes on the wire).
  int32() {
    const buf = this.buf;
    let result = 0;
    let shift = 0;
    let b;
    do {
      b = buf[this.pos++];
      if (shift < 32) result |= (b & 0x7f) << shift;
      shift += 7;
    } while (b >= 0x80);
    return result | 0;
  }

  // ASCII string (all GTFS ids used here are ASCII).
  ascii(len) {
    const buf = this.buf;
    const end = this.pos + len;
    let s = "";
    for (let i = this.pos; i < end; i++) s += String.fromCharCode(buf[i]);
    this.pos = end;
    return s;
  }

  utf8(start, end) {
    return utf8Decoder.decode(this.buf.subarray(start, end));
  }

  skip(wireType) {
    switch (wireType) {
      case 0:
        while (this.buf[this.pos++] >= 0x80);
        break;
      case 1:
        this.pos += 8;
        break;
      case 2: {
        // Read the length first: `this.pos += this.uvarint()` would use the
        // position from before the length prefix.
        const len = this.uvarint();
        this.pos += len;
        break;
      }
      case 5:
        this.pos += 4;
        break;
      default:
        throw new Error(`Unsupported wire type ${wireType}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Trip updates
//
// Most of the cost is per stop update (~5,500 across all feeds), and a request
// needs only a handful. So stop ids are compared as numbers packed from their
// bytes (no string is created for stops nobody asked for), and everything else
// in a stop or trip is located by byte offsets first and only decoded once we
// know it's wanted.

// Pack up to 6 ASCII bytes into one exact JS number (6 x 8 = 48 bits < 2^53).
// ASCII never contains a zero byte, so different ids can't collide.
const MAX_PACKED = 6;

export function packStopId(id) {
  if (id.length > MAX_PACKED) return -1;
  let key = 0;
  for (let i = 0; i < id.length; i++) key = key * 256 + id.charCodeAt(i);
  return key;
}

function asciiAt(buf, start, len) {
  let s = "";
  for (let i = start; i < start + len; i++) s += String.fromCharCode(buf[i]);
  return s;
}

function packBytes(buf, start, len) {
  if (len > MAX_PACKED) return -1;
  let key = 0;
  for (let i = start; i < start + len; i++) key = key * 256 + buf[i];
  return key;
}

// Parse a StopTimeEvent at [start, end); returns [delay, time].
function readStopTimeEvent(buf, start, end) {
  const r = new Reader(buf, start, end);
  let delay = 0;
  let time = 0;
  while (r.pos < end) {
    const tag = r.uvarint();
    const field = tag >>> 3;
    if (field === 1 && (tag & 7) === 0) delay = r.int32();
    else if (field === 2 && (tag & 7) === 0) time = r.uvarint();
    else r.skip(tag & 7);
  }
  return [delay, time];
}

// Reads one StopTimeUpdate at [r.pos, end). Pushes it onto `stops` if wanted.
// Returns where its stop id is (start * 256 + length), or -1 if it has none.
function readStopTimeUpdate(r, end, wanted, stops) {
  const buf = r.buf;
  let stopStart = -1;
  let stopLen = 0;
  let arrStart = -1;
  let arrEnd = 0;
  let depStart = -1;
  let depEnd = 0;

  while (r.pos < end) {
    const tag = r.uvarint();
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const field = tag >>> 3;
    const len = r.uvarint();
    if (field === 4) {
      stopStart = r.pos;
      stopLen = len;
    } else if (field === 2) {
      arrStart = r.pos;
      arrEnd = r.pos + len;
    } else if (field === 3) {
      depStart = r.pos;
      depEnd = r.pos + len;
    }
    r.pos += len;
  }
  r.pos = end;

  if (stopStart < 0) return -1;
  const where = stopStart * 256 + (stopLen & 255);
  if (wanted !== null) {
    const key = packBytes(buf, stopStart, stopLen);
    if (key < 0 || !wanted.has(key)) return where;
  }

  const [arrivalDelay] = arrStart >= 0 ? readStopTimeEvent(buf, arrStart, arrEnd) : [0];
  const [departureDelay, departureTime] =
    depStart >= 0 ? readStopTimeEvent(buf, depStart, depEnd) : [0, 0];

  stops.push({
    stopId: asciiAt(buf, stopStart, stopLen),
    departureTime,
    departureDelay,
    arrivalDelay,
  });
  return where;
}

// Reads TripDescriptor strings. Called only for trips with a wanted stop.
function readTripDescriptor(buf, start, end, trip) {
  const r = new Reader(buf, start, end);
  while (r.pos < end) {
    const tag = r.uvarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const len = r.uvarint();
    if (field === 1) trip.tripId = r.ascii(len);
    else if (field === 5) trip.routeId = r.ascii(len);
    else if (field === 1001) {
      // NyctTripDescriptor: train_id = 1
      const nEnd = r.pos + len;
      while (r.pos < nEnd) {
        const t = r.uvarint();
        if (t >>> 3 === 1 && (t & 7) === 2) trip.trainId = r.ascii(r.uvarint());
        else r.skip(t & 7);
      }
      r.pos = nEnd;
    } else r.pos += len;
  }
}

// Reads one TripUpdate at [r.pos, end); returns the trip, or null if it has
// no wanted stops.
function readTripUpdate(r, end, wanted) {
  let descStart = -1;
  let descEnd = 0;
  let lastStop = -1; // the trip's final stop (its terminal), wanted or not
  const stops = [];

  while (r.pos < end) {
    const tag = r.uvarint();
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const field = tag >>> 3;
    const len = r.uvarint();
    if (field === 1) {
      descStart = r.pos;
      descEnd = r.pos + len;
      r.pos += len;
    } else if (field === 2) {
      const where = readStopTimeUpdate(r, r.pos + len, wanted, stops);
      if (where >= 0) lastStop = where;
    } else r.pos += len;
  }
  r.pos = end;

  if (stops.length === 0) return null;
  const lastStopId =
    lastStop >= 0 ? asciiAt(r.buf, Math.floor(lastStop / 256), lastStop % 256) : null;
  const trip = { tripId: null, routeId: null, trainId: null, lastStopId, stops };
  if (descStart >= 0) readTripDescriptor(r.buf, descStart, descEnd, trip);
  return trip;
}

// ---------------------------------------------------------------------------
// Indexed lookup
//
// On Cloudflare, a lightly used Worker's JavaScript rarely gets fully optimized,
// so even a lean byte-by-byte scan of all ~230 KB of trip feeds costs several ms
// of CPU per request. Instead, once per feed download we:
//   1. note where each trip update starts and ends (cheap: stop updates are
//      skipped by length), and
//   2. turn the bytes into a one-char-per-byte string with the native TextDecoder,
// so a request can find its stops with the native String#indexOf and fully
// decode only the few trips that contain them.
//
// A stop_id field is always encoded as 0x22 (field 4, length-delimited), one
// length byte, then the ASCII id, so searching for that pattern never misses a
// real stop. A chance match elsewhere in the bytes is harmless: the trip it
// falls in is decoded normally and the stop id checked again.

const latin1 = (() => {
  try {
    return new TextDecoder("latin1"); // WHATWG maps this to windows-1252: still 1 char per byte
  } catch {
    return null;
  }
})();

function bytesToByteString(bytes) {
  if (latin1) return latin1.decode(bytes);
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return s;
}

/**
 * Build a reusable index for one trip feed. Cache the result with the feed.
 * @param {Uint8Array} bytes  raw feed
 */
export function indexTripFeed(bytes) {
  const r = new Reader(bytes);
  let timestamp = 0;
  const ranges = []; // [start0, end0, start1, end1, ...] of TripUpdate payloads, in feed order

  while (r.pos < r.end) {
    const tag = r.uvarint();
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const field = tag >>> 3;
    const len = r.uvarint();
    const end = r.pos + len;
    if (field === 1) {
      while (r.pos < end) {
        const t = r.uvarint();
        if (t >>> 3 === 3 && (t & 7) === 0) timestamp = r.uvarint();
        else r.skip(t & 7);
      }
    } else if (field === 2) {
      while (r.pos < end) {
        const t = r.uvarint();
        const w = t & 7;
        if (t >>> 3 === 3 && w === 2) {
          const tlen = r.uvarint();
          ranges.push(r.pos, r.pos + tlen);
          r.pos += tlen;
        } else r.skip(w);
      }
    }
    r.pos = end;
  }

  return { bytes, text: bytesToByteString(bytes), timestamp, ranges };
}

// Index of the trip range containing byte `pos`, or -1.
function findTrip(ranges, pos) {
  let lo = 0;
  let hi = ranges.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pos < ranges[mid * 2]) hi = mid - 1;
    else if (pos >= ranges[mid * 2 + 1]) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * Trips in an indexed feed that stop at any of `wantedStops`.
 * Same result as decodeTripUpdates(bytes, wantedStops).
 * @param {ReturnType<typeof indexTripFeed>} index
 * @param {Set<string>} wantedStops
 */
export function tripsForStops(index, wantedStops) {
  const { bytes, text, ranges } = index;
  const wanted = new Set();
  const hits = new Set();

  for (const id of wantedStops) {
    const key = packStopId(id);
    if (key < 0) continue;
    wanted.add(key);
    const pattern = "\x22" + String.fromCharCode(id.length) + id;
    for (let p = text.indexOf(pattern); p !== -1; p = text.indexOf(pattern, p + 1)) {
      const trip = findTrip(ranges, p);
      if (trip !== -1) hits.add(trip);
    }
  }

  const trips = [];
  for (const i of [...hits].sort((a, b) => a - b)) {
    const r = new Reader(bytes, ranges[i * 2], ranges[i * 2 + 1]);
    const trip = readTripUpdate(r, ranges[i * 2 + 1], wanted);
    if (trip) trips.push(trip);
  }
  return { timestamp: index.timestamp, trips };
}

// Stop id of the StopTimeUpdate at [start, end), or null.
function stopIdIn(buf, start, end) {
  const r = new Reader(buf, start, end);
  while (r.pos < end) {
    const tag = r.uvarint();
    if ((tag & 7) !== 2) {
      r.skip(tag & 7);
      continue;
    }
    const len = r.uvarint();
    if (tag >>> 3 === 4) return asciiAt(buf, r.pos, len);
    r.pos += len;
  }
  return null;
}

// Like readTripUpdate, but only the stop updates that contain a search hit
// (sorted byte positions in `hits`) and the trip's last stop are looked inside;
// every other stop update is skipped by its length.
function readTripUpdateAt(buf, start, end, wanted, hits) {
  const r = new Reader(buf, start, end);
  let descStart = -1;
  let descEnd = 0;
  let lastStart = -1;
  let lastEnd = 0;
  let h = 0; // next hit to place
  const stops = [];

  while (r.pos < end) {
    const tag = r.uvarint();
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const field = tag >>> 3;
    const len = r.uvarint();
    const fEnd = r.pos + len;
    if (field === 1) {
      descStart = r.pos;
      descEnd = fEnd;
    } else if (field === 2) {
      lastStart = r.pos;
      lastEnd = fEnd;
      while (h < hits.length && hits[h] < r.pos) h++;
      if (h < hits.length && hits[h] < fEnd) {
        readStopTimeUpdate(new Reader(buf, r.pos, fEnd), fEnd, wanted, stops);
      }
    }
    r.pos = fEnd;
  }

  if (stops.length === 0) return null;
  const lastStopId = lastStart >= 0 ? stopIdIn(buf, lastStart, lastEnd) : null;
  const trip = { tripId: null, routeId: null, trainId: null, lastStopId, stops };
  if (descStart >= 0) readTripDescriptor(buf, descStart, descEnd, trip);
  return trip;
}

/**
 * Same result as tripsForStops, with less CPU: inside each matching trip it
 * decodes only the matched stop updates and the last stop's id, instead of
 * walking every field of every stop update. (Worker flag LOW_CPU.)
 * @param {ReturnType<typeof indexTripFeed>} index
 * @param {Set<string>} wantedStops
 */
export function tripsForStopsLean(index, wantedStops) {
  const { bytes, text, ranges } = index;
  const wanted = new Set();
  const hits = new Map(); // trip index -> byte positions of matches inside it

  for (const id of wantedStops) {
    const key = packStopId(id);
    if (key < 0) continue;
    wanted.add(key);
    const pattern = "\x22" + String.fromCharCode(id.length) + id;
    for (let p = text.indexOf(pattern); p !== -1; p = text.indexOf(pattern, p + 1)) {
      const trip = findTrip(ranges, p);
      if (trip === -1) continue;
      const list = hits.get(trip);
      if (list) list.push(p);
      else hits.set(trip, [p]);
    }
  }

  const trips = [];
  for (const i of [...hits.keys()].sort((a, b) => a - b)) {
    const list = hits.get(i).sort((a, b) => a - b);
    const trip = readTripUpdateAt(bytes, ranges[i * 2], ranges[i * 2 + 1], wanted, list);
    if (trip) trips.push(trip);
  }
  return { timestamp: index.timestamp, trips };
}

/**
 * Decode one GTFS-realtime trip feed.
 * @param {Uint8Array} bytes  raw feed
 * @param {Set<string>|null} wantedStops  keep only these stop ids (null = keep all)
 * @returns {{ timestamp: number, trips: Array<{tripId, routeId, trainId, stops}> }}
 *          Trips with no wanted stops (or no stops at all) are left out.
 */
export function decodeTripUpdates(bytes, wantedStops = null) {
  let wanted = null;
  if (wantedStops) {
    wanted = new Set();
    for (const id of wantedStops) {
      const key = packStopId(id);
      if (key >= 0) wanted.add(key);
    }
  }

  const r = new Reader(bytes);
  let timestamp = 0;
  const trips = [];

  while (r.pos < r.end) {
    const tag = r.uvarint();
    const wire = tag & 7;
    if (wire !== 2) {
      r.skip(wire);
      continue;
    }
    const field = tag >>> 3;
    const len = r.uvarint();
    const end = r.pos + len;

    if (field === 1) {
      // FeedHeader: just the timestamp.
      while (r.pos < end) {
        const t = r.uvarint();
        if (t >>> 3 === 3 && (t & 7) === 0) timestamp = r.uvarint();
        else r.skip(t & 7);
      }
    } else if (field === 2) {
      // FeedEntity: only trip_update (field 3) matters.
      while (r.pos < end) {
        const t = r.uvarint();
        const w = t & 7;
        if (t >>> 3 === 3 && w === 2) {
          const tlen = r.uvarint();
          const trip = readTripUpdate(r, r.pos + tlen, wanted);
          if (trip) trips.push(trip);
        } else r.skip(w);
      }
    }
    r.pos = end;
  }

  return { timestamp, trips };
}

// ---------------------------------------------------------------------------
// Service alerts

// Byte range of the first Translation.text in a TranslatedString, or null.
// Text is decoded later, and only for alerts that are kept.
function firstTranslationRange(r, end) {
  let range = null;
  while (r.pos < end) {
    const tag = r.uvarint();
    if (tag >>> 3 === 1 && (tag & 7) === 2 && range === null) {
      const len = r.uvarint();
      const tEnd = r.pos + len;
      while (r.pos < tEnd) {
        const t = r.uvarint();
        if (t >>> 3 === 1 && (t & 7) === 2) {
          const textLen = r.uvarint();
          range = [r.pos, r.pos + textLen];
          r.pos += textLen;
        } else r.skip(t & 7);
      }
      r.pos = tEnd;
    } else r.skip(tag & 7);
  }
  r.pos = end;
  return range;
}

function readAlert(r, end) {
  const alert = {
    activePeriod: null, // first TimeRange only, like server.js
    routes: [],
    cause: 1, // UNKNOWN_CAUSE (proto default)
    effect: 8, // UNKNOWN_EFFECT (proto default)
    headerRange: null,
    descriptionRange: null,
  };
  while (r.pos < end) {
    const tag = r.uvarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 6 && wire === 0) alert.cause = r.uvarint();
    else if (field === 7 && wire === 0) alert.effect = r.uvarint();
    else if (wire !== 2) r.skip(wire);
    else {
      const len = r.uvarint();
      const fEnd = r.pos + len;
      if (field === 1) {
        if (alert.activePeriod === null) {
          let start = 0;
          let stop = 0;
          while (r.pos < fEnd) {
            const t = r.uvarint();
            if (t >>> 3 === 1 && (t & 7) === 0) start = r.uvarint();
            else if (t >>> 3 === 2 && (t & 7) === 0) stop = r.uvarint();
            else r.skip(t & 7);
          }
          alert.activePeriod = { start: start || null, end: stop || null };
        }
      } else if (field === 5) {
        while (r.pos < fEnd) {
          const t = r.uvarint();
          if (t >>> 3 === 2 && (t & 7) === 2) {
            const route = r.ascii(r.uvarint());
            if (route && !alert.routes.includes(route)) alert.routes.push(route);
          } else r.skip(t & 7);
        }
      } else if (field === 10) alert.headerRange = firstTranslationRange(r, fEnd);
      else if (field === 11) alert.descriptionRange = firstTranslationRange(r, fEnd);
      r.pos = fEnd;
    }
  }
  r.pos = end;
  return alert;
}

/**
 * Decode the subway alerts feed into the shape /api/service-alerts returns
 * (before filtering by line, sorting and the top-10 cut).
 * @param {Uint8Array} bytes  raw camsys/subway-alerts feed
 */
export function decodeAlerts(bytes) {
  const r = new Reader(bytes);
  const alerts = [];

  while (r.pos < r.end) {
    const tag = r.uvarint();
    const wire = tag & 7;
    if (tag >>> 3 !== 2 || wire !== 2) {
      r.skip(wire);
      continue;
    }
    const len = r.uvarint();
    const end = r.pos + len;
    let id = null;
    let alert = null;
    while (r.pos < end) {
      const t = r.uvarint();
      const w = t & 7;
      if (t >>> 3 === 1 && w === 2) {
        const idLen = r.uvarint();
        id = r.utf8(r.pos, r.pos + idLen);
        r.pos += idLen;
      } else if (t >>> 3 === 5 && w === 2) {
        const alen = r.uvarint();
        alert = readAlert(r, r.pos + alen);
      } else r.skip(w);
    }
    r.pos = end;

    if (alert && alert.routes.length > 0) {
      const hr = alert.headerRange;
      const dr = alert.descriptionRange;
      alerts.push({
        id,
        headerText: (hr && r.utf8(hr[0], hr[1])) || "Service Alert",
        descriptionText: dr ? r.utf8(dr[0], dr[1]) : "",
        affectedLines: alert.routes,
        activePeriod: alert.activePeriod,
        isPlanned:
          alert.cause === 9 || alert.cause === 10 || (id !== null && id.includes("planned_work")),
        cause: alert.cause || 1,
        effect: alert.effect || 8,
      });
    }
  }

  return alerts;
}
