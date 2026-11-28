// TTC real-time predictions, matched to the rides Google plans.
//
// Google gives each ride as a line name, stop coordinates and scheduled
// times, from its own copy of the schedule, so a planned ride can't be pinned
// to one TTC trip. Instead: find the TTC stops at each end of the ride, and
// collect every tracked vehicle on that line that serves both, in order.
// retimeRoute then picks the latest one that still works.
//
// The feed's stop and trip ids are those of the TTC's BusTime schedule
// ("Surface Routes and Schedules for BusTime"), not the main TTC schedule
// ("TTC Routes and Schedules"), whose ids are unrelated.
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
import { parseStaticGtfs, parseStopTimes } from "./gtfs-static.js";

const STOP_RADIUS_M = 60; // Google's stop position vs the TTC's
const FEED_REFRESH_MS = 20 * 1000;
const FEED_MAX_AGE_MS = 3 * 60 * 1000; // older predictions aren't live
const FEED_TIMEOUT_MS = 4000;
const GTFS_REFRESH_MS = 24 * 60 * 60 * 1000;
const GTFS_RETRY_MS = 10 * 60 * 1000;
const GTFS_TIMEOUT_MS = 120 * 1000;
const CKAN_PACKAGE =
  "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=surface-routes-and-schedules-for-bustime";
// Google's vehicle types the feed covers. The subway isn't in it, and the
// BusTime schedule numbers its subway shuttle buses 1, 2, 4, 5 and 6, so a
// subway ride on "2" must not match the Line 2 shuttle.
const SURFACE = new Set(["BUS", "TROLLEYBUS", "TRAM"]);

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
  // Google names branches ("63B", "504C"); the schedule lists the route
  // ("63") and keeps the branch per trip. The stop checks below are what
  // keep a vehicle on another branch from matching.
  const routeIdsFor = (line) =>
    gtfs.routeIds.get(line) ??
    gtfs.routeIds.get(/^(\d+)[a-z]+$/i.exec(line)?.[1]);

  // The feed lists only the next half hour or so of each trip, and never its
  // last stop, so the alighting stop is often missing: always when the ride
  // ends where the trip does, as many do at subway stations. The schedule for
  // the same trip says whether the vehicle goes on to it, and how long that
  // takes from the last stop the feed does predict.
  // -> estimated arrival (ms) at the first stop in toIds after the predicted
  //    ones, or null when the schedule can't vouch for it.
  const scheduledArrival = (trip, i, departMs, toIds) => {
    const sched = gtfs.trips?.get(trip.tripId);
    if (!sched) return null;
    let k = sched.stops.indexOf(trip.stops[i].stopId);
    if (k < 0) return null;
    let fromK = k;
    let fromMs = departMs;
    for (const s of trip.stops.slice(i + 1)) {
      k = sched.stops.indexOf(s.stopId, k + 1);
      if (k < 0) return null; // off the scheduled stops, e.g. a detour
      const t = s.arrivalMs ?? s.departureMs;
      if (t != null && s.status !== STOP_SKIPPED) (fromK = k), (fromMs = t);
    }
    const a = sched.stops.findIndex((id, n) => n > k && toIds.has(id));
    if (a < 0 || sched.arr[a] < 0 || sched.dep[fromK] < 0) return null;
    return fromMs + (sched.arr[a] - sched.dep[fromK]) * 1000;
  };

  // Live [{ departMs, arriveMs }] for a ride, or null when the feed can't
  // vouch for it: not a TTC bus or streetcar, too far out, or not covered.
  const options = (ride, now) => {
    if (!SURFACE.has(ride.vehicle)) return null;
    const routeIds = routeIdsFor(ride.line);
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
        if (board.status === STOP_SKIPPED || board.status === STOP_NO_DATA) continue;
        const departMs = board.departureMs ?? board.arrivalMs;
        if (departMs == null || departMs < now) continue;
        const alight = trip.stops.slice(i + 1).find((s) => toIds.has(s.stopId));
        if (alight?.status === STOP_SKIPPED) continue;
        const arriveMs = alight
          ? (alight.arrivalMs ??
            alight.departureMs ??
            departMs + (ride.arriveMs - ride.departMs))
          : scheduledArrival(trip, i, departMs, toIds);
        if (arriveMs == null || arriveMs < departMs) continue;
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
        const zip = await download(fetchFn, url, GTFS_TIMEOUT_MS);
        gtfs = { ...parseStaticGtfs(zip), trips: await parseStopTimes(zip) };
        index = null;
        gtfsNextAt = Date.now() + GTFS_REFRESH_MS;
        console.log(
          `TTC schedule loaded: ${gtfs.stops.length} stops, ${gtfs.trips.size} trips`,
        );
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
    // Starts the schedule download (~65 MB) ahead of the first request.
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
