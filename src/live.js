// TTC real-time predictions, matched to the rides Google plans.
//
// Google gives each ride as a line name, stop coordinates and scheduled
// times. The TTC feed uses its own route/stop/trip ids, and its trip ids
// don't match the published schedule, so a planned ride can't be pinned to
// one predicted trip. Instead: find the TTC stops at each end of the ride,
// and collect every tracked vehicle on that line that serves both, in order.
// retimeRoute then picks the latest one that still works.
import {
  LIVE_HORIZON_MIN,
  TTC_TRIP_UPDATES_URL,
  TTC_GTFS_URL,
} from "./config.js";
import {
  decodeTripUpdates,
  TRIP_CANCELED,
  STOP_SKIPPED,
  STOP_NO_DATA,
} from "./gtfs-rt.js";
import { parseStaticGtfs } from "./gtfs-static.js";

const STOP_RADIUS_M = 60; // Google's stop position vs the TTC's
const FEED_REFRESH_MS = 20 * 1000;
const FEED_MAX_AGE_MS = 3 * 60 * 1000; // older predictions aren't live
const FEED_TIMEOUT_MS = 4000;
const GTFS_REFRESH_MS = 24 * 60 * 60 * 1000;
const GTFS_RETRY_MS = 10 * 60 * 1000;
const GTFS_TIMEOUT_MS = 120 * 1000;
const CKAN_PACKAGE =
  "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=ttc-routes-and-schedules";

const metres = (a, b) => {
  const rad = Math.PI / 180;
  const x =
    (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
};
const point = (latLng) =>
  latLng && { lat: latLng.latitude, lng: latLng.longitude };

// gtfs: from parseStaticGtfs. feed: from decodeTripUpdates.
// -> { feedTimestampMs, options(ride, now) }
export const createLiveIndex = (gtfs, feed) => {
  const tripsByRoute = new Map();
  for (const trip of feed.trips) {
    if (trip.status === TRIP_CANCELED) continue;
    if (!tripsByRoute.has(trip.routeId)) tripsByRoute.set(trip.routeId, []);
    tripsByRoute.get(trip.routeId).push(trip);
  }
  const stopsNear = (p) =>
    new Set(
      gtfs.stops.filter((s) => metres(s, p) <= STOP_RADIUS_M).map((s) => s.id),
    );

  // Live [{ departMs, arriveMs }] for a ride, or null when the feed can't
  // vouch for it: not a TTC surface route, too far out, or not covered.
  const options = (ride, now) => {
    const routeIds = gtfs.routeIds.get(ride.line);
    const from = point(ride.from);
    const to = point(ride.to);
    if (!routeIds || !from || !to) return null;
    if (ride.departMs - now > LIVE_HORIZON_MIN * 60000) return null;
    const fromIds = stopsNear(from);
    const toIds = stopsNear(to);
    if (!fromIds.size || !toIds.size) return null;

    const found = [];
    for (const routeId of routeIds) {
      for (const trip of tripsByRoute.get(routeId) ?? []) {
        // A trip lists its remaining stops in order, so requiring the
        // alighting stop after the boarding stop rules out the opposite
        // direction across the street and short turns.
        const i = trip.stops.findIndex((s) => fromIds.has(s.stopId));
        if (i < 0) continue;
        const board = trip.stops[i];
        const alight = trip.stops.slice(i + 1).find((s) => toIds.has(s.stopId));
        if (!alight || board.status === STOP_SKIPPED) continue;
        if (alight.status === STOP_SKIPPED) continue;
        if (board.status === STOP_NO_DATA) continue;
        const departMs = board.departureMs ?? board.arrivalMs;
        if (departMs == null || departMs < now) continue;
        const arriveMs =
          alight.arrivalMs ??
          alight.departureMs ??
          departMs + (ride.arriveMs - ride.departMs);
        if (arriveMs < departMs) continue;
        found.push({ departMs, arriveMs });
      }
    }
    // Vehicles that haven't started their run aren't in the feed yet. If a
    // tracked vehicle is due at or after the scheduled one, everything before
    // it is in the feed too; otherwise the gap may be a bus not yet out.
    return found.some((o) => o.departMs >= ride.departMs) ? found : null;
  };

  return { feedTimestampMs: feed.timestampMs, options };
};

const download = async (fetchFn, url, timeoutMs) => {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};

const findGtfsZip = async (fetchFn) => {
  if (TTC_GTFS_URL) return TTC_GTFS_URL;
  const body = JSON.parse(await download(fetchFn, CKAN_PACKAGE, 15000));
  const zip = body.result?.resources?.find(
    (r) => String(r.format).toUpperCase() === "ZIP",
  );
  if (!zip?.url) throw new Error("no GTFS zip in the Toronto Open Data catalogue");
  return zip.url;
};

// Keeps the static schedule (daily) and the predictions feed (every 20 s)
// fresh. Failures are logged and leave the last good data in place; with no
// usable data, snapshot() returns null and plans use the schedule.
export const createLiveSource = ({ fetch: fetchFn = (...a) => fetch(...a) } = {}) => {
  let gtfs = null;
  let gtfsNextAt = 0;
  let gtfsLoading = null;
  let feed = null;
  let feedNextAt = 0;
  let feedLoading = null;
  let index = null;

  const loadGtfs = () =>
    (gtfsLoading ??= (async () => {
      try {
        const url = await findGtfsZip(fetchFn);
        gtfs = parseStaticGtfs(await download(fetchFn, url, GTFS_TIMEOUT_MS));
        index = null;
        gtfsNextAt = Date.now() + GTFS_REFRESH_MS;
        console.log(`TTC schedule loaded: ${gtfs.stops.length} stops`);
      } catch (err) {
        gtfsNextAt = Date.now() + GTFS_RETRY_MS;
        console.warn("TTC schedule unavailable:", err.message);
      } finally {
        gtfsLoading = null;
      }
    })());

  const loadFeed = () =>
    (feedLoading ??= (async () => {
      feedNextAt = Date.now() + FEED_REFRESH_MS;
      try {
        const buf = await download(fetchFn, TTC_TRIP_UPDATES_URL, FEED_TIMEOUT_MS);
        feed = decodeTripUpdates(buf);
        feed.receivedMs = Date.now();
        index = null;
      } catch (err) {
        console.warn("TTC live feed unavailable:", err.message);
      } finally {
        feedLoading = null;
      }
    })());

  return {
    // Starts the schedule download (~30 MB) ahead of the first request.
    warm: () => loadGtfs(),

    // -> index or null. Never throws. Doesn't wait on the schedule download,
    // which can take a while; requests until then use the schedule.
    snapshot: async (now = Date.now()) => {
      if (now >= gtfsNextAt) loadGtfs();
      if (!gtfs) return null;
      if (now >= feedNextAt) await loadFeed();
      if (!feed) return null;
      const asOf = feed.timestampMs ?? feed.receivedMs;
      if (now - asOf > FEED_MAX_AGE_MS) return null;
      return (index ??= createLiveIndex(gtfs, feed));
    },
  };
};
