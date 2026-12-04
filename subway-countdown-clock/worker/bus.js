// Bus arrivals from MTA Bus Time (SIRI StopMonitoring), one call per stop.
// Needs the MTA_BUS_API_KEY secret. Used by /api/mta when the BUS flag is on.
//
// Each stop's answer is kept for 30 s and shared by every request this Worker
// instance handles, so many clocks watching one stop make one Bus Time call,
// and the key stays within the MTA's request-rate guidance.

const SIRI = "https://bustime.mta.info/api/siri/stop-monitoring.json";
export const BUS_STOP_RE = /^\d{3,7}$/; // Bus Time stop id without "MTA_"
export const MAX_BUS_STOPS = 6;
const BUS_TTL_MS = 30 * 1000;
const VISITS_PER_STOP = 8;

// SIRI JSON gives some fields as a string, some versions as a one-item array.
const text = (v) => (Array.isArray(v) ? v[0] : v) ?? null;

// "EAST HARLEM 125 ST via 1 AV" -> "East Harlem 125 St via 1 Av"
const titleCase = (s) =>
  s.replace(/[A-Za-z][A-Za-z']*/g, (w) =>
    w === "via" || /^(SBS|LTD|JFK|LGA)$/.test(w) ? w : w[0] + w.slice(1).toLowerCase()
  );

/** Arrivals at one stop, or null if Bus Time couldn't answer. */
async function fetchStop(stopId, key) {
  const url =
    `${SIRI}?key=${encodeURIComponent(key)}&MonitoringRef=MTA_${stopId}` +
    `&MaximumStopVisits=${VISITS_PER_STOP}&StopMonitoringDetailLevel=minimum`;
  const res = await fetch(url);
  if (!res.ok) {
    console.error(`Bus Time ${stopId}: HTTP ${res.status}`);
    return null;
  }
  const data = await res.json();
  const delivery = data?.Siri?.ServiceDelivery?.StopMonitoringDelivery?.[0];
  if (!delivery) return null;
  const problem = delivery.ErrorCondition?.Description;
  if (problem) {
    console.error(`Bus Time ${stopId}: ${problem}`);
    return null;
  }

  let name = null;
  const arrivals = [];
  for (const visit of delivery.MonitoredStopVisit || []) {
    const journey = visit.MonitoredVehicleJourney || {};
    const call = journey.MonitoredCall || {};
    name ??= titleCase(text(call.StopPointName) || "") || null;
    const when = call.ExpectedArrivalTime || call.ExpectedDepartureTime || null;
    const distances = call.Extensions?.Distances || {};
    arrivals.push({
      route: text(journey.PublishedLineName) || "?",
      destination: titleCase(text(journey.DestinationName) || ""),
      eta: when ? Math.round(Date.parse(when) / 1000) : null, // null: no prediction yet
      stopsAway: typeof distances.StopsFromCall === "number" ? distances.StopsFromCall : null,
      distance: distances.PresentableDistance || null, // e.g. "2 stops away", "at stop"
    });
  }
  return { name, arrivals };
}

/**
 * Upcoming buses for each stop id.
 * @param {string[]} stopIds   validated with BUS_STOP_RE
 * @param {string} key         MTA_BUS_API_KEY
 * @param {(key: string, ttl: number, load: () => Promise<any>) => Promise<any>} cached
 * @returns {Promise<Record<string, {name: string|null, buses: object[]}>>}
 */
export async function getBusStops(stopIds, key, cached) {
  const now = Math.round(Date.now() / 1000);
  const results = await Promise.all(
    stopIds.map((id) =>
      cached(`bus:${id}`, BUS_TTL_MS, () => fetchStop(id, key)).catch((err) => {
        console.error(`Bus Time ${id} failed:`, String(err));
        return null;
      })
    )
  );

  const stops = {};
  stopIds.forEach((id, i) => {
    const r = results[i];
    const buses = (r?.arrivals || [])
      .map((a) => ({ ...a, rawEta: a.eta === null ? null : a.eta - now }))
      .filter((a) => a.rawEta === null || a.rawEta > -30) // drop buses that already left
      .sort(
        (a, b) =>
          (a.rawEta ?? Infinity) - (b.rawEta ?? Infinity) ||
          (a.stopsAway ?? Infinity) - (b.stopsAway ?? Infinity)
      );
    stops[id] = { name: r?.name ?? null, ok: r !== null, buses };
  });
  return stops;
}
