// Cloudflare Worker entry point.
// Static files (the Next.js `out/` build) are served by Workers static assets;
// only /api/* requests reach this code (see run_worker_first in wrangler.jsonc).

import { transit_realtime } from "./gtfs-realtime.js";

const FeedMessage = transit_realtime.FeedMessage;

const MTA_BASE = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2F";

// All NYCT subway GTFS-realtime feeds.
const FEEDS = {
  ace: "gtfs-ace",
  "1234567": "gtfs",
  bdfm: "gtfs-bdfm",
  nqrw: "gtfs-nqrw",
  g: "gtfs-g",
  jz: "gtfs-jz",
  l: "gtfs-l",
  si: "gtfs-si",
};

// uint64 fields decode as a plain number, or as a Long object if the
// "long" package gets picked up. Normalize to a number either way.
function toNumber(value) {
  if (value == null) return null;
  return typeof value === "object" ? value.toNumber() : Number(value);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// Test route: fetch and decode every feed, report what came back.
// Checks that the MTA answers requests from Cloudflare and that decoding
// fits within the Workers CPU limit (watch `wrangler tail` for CPU time).
async function feedTest() {
  const results = await Promise.all(
    Object.entries(FEEDS).map(async ([name, path]) => {
      try {
        const res = await fetch(MTA_BASE + path);
        if (!res.ok) return { feed: name, ok: false, status: res.status };
        const bytes = new Uint8Array(await res.arrayBuffer());
        const feed = FeedMessage.decode(bytes);
        const trips = feed.entity.filter((e) => e.tripUpdate);
        const sample = trips.find(
          (e) => e.tripUpdate.trip?.[".transit_realtime.nyctTripDescriptor"]?.trainId
        );
        return {
          feed: name,
          ok: true,
          kb: Math.round(bytes.length / 1024),
          entities: feed.entity.length,
          tripUpdates: trips.length,
          feedTimestamp: toNumber(feed.header?.timestamp),
          sampleTrainId:
            sample?.tripUpdate.trip[".transit_realtime.nyctTripDescriptor"].trainId ?? null,
        };
      } catch (err) {
        return { feed: name, ok: false, error: String(err) };
      }
    })
  );
  return json({ allOk: results.every((r) => r.ok), feeds: results });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/api/feed-test") return feedTest();

    return json({ error: "Not found" }, 404);
  },
};
