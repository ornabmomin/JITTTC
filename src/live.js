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
//
// The vehicle positions feed vouches for the predictions: a trip predicted
// partway along its route with no bus reporting on it, or on the trip before
// it in the same block, is a "ghost" and isn't offered. Recent positions are
// also kept, so a location fix can be matched to the bus you're on.
import {
  LIVE_HORIZON_MIN,
  TTC_TRIP_UPDATES_URL,
  TTC_VEHICLES_URL,
  TTC_ALERTS_URL,
  TTC_GTFS_URL,
} from "./config.js";
import {
  decodeTripUpdates,
  decodeVehiclePositions,
  decodeAlerts,
  TRIP_CANCELED,
  STOP_SKIPPED,
  STOP_NO_DATA,
} from "./gtfs-rt.js";
import { parseStaticGtfs, parseStopTimes, parseTripBlocks } from "./gtfs-static.js";
import { activeAlerts, parseAlerts } from "./alerts.js";
import { createNtasSource } from "./ntas.js";
import { isRailRide } from "./subway.js";
import { metres } from "./geo.js";

const STOP_RADIUS_M = 60; // Google's stop position vs the TTC's
// Stepping off one bus onto another on the same route that's waiting where
// the first one's trip ends. The arrival there is estimated from the
// schedule, so this leaves a little slack.
const CHANGE_MIN = 2;
const FEED_REFRESH_MS = 20 * 1000;
const FEED_MAX_AGE_MS = 3 * 60 * 1000; // older predictions aren't live
const FEED_TIMEOUT_MS = 4000;
// A vehicle that hasn't reported for this long isn't vouching for its trip.
const VEHICLE_STALE_MS = 10 * 60 * 1000;
const TRACK_KEEP_MS = 15 * 60 * 1000; // recent positions kept per trip
const TRACK_GAP_MS = 3 * 60 * 1000; // positions further apart aren't interpolated
const TRACK_MATCH_MS = 60 * 1000; // a lone position this far from a fix's time can still place it
const VEHICLE_NEAR_M = 100; // plus the fix's accuracy and how far a bus goes in the gap
const BUS_MPS = 10;
const ALERTS_REFRESH_MS = 60 * 1000;
const ALERTS_MAX_AGE_MS = 10 * 60 * 1000;
const GTFS_REFRESH_MS = 24 * 60 * 60 * 1000;
const GTFS_RETRY_MS = 10 * 60 * 1000;
const GTFS_TIMEOUT_MS = 120 * 1000;
const CKAN_PACKAGE =
  "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=surface-routes-and-schedules-for-bustime";
// Google's vehicle types the feed covers. The subway isn't in it, and the
// BusTime schedule numbers its subway shuttle buses 1, 2, 4, 5 and 6, so a
// subway ride on "2" must not match the Line 2 shuttle.
const SURFACE = new Set(["BUS", "TROLLEYBUS", "TRAM"]);

const point = (latLng) =>
  latLng && { lat: latLng.latitude, lng: latLng.longitude };

// GTFS-RT OccupancyStatus.
const OCCUPANCY = [
  "empty",
  "many_seats_available",
  "few_seats_available",
  "standing_room_only",
  "crushed_standing_room_only",
  "full",
  "not_accepting_passengers",
];

// Where a vehicle was at time t, from its recent positions (oldest first):
// between two, along the line joining them; otherwise its nearest in time.
// -> { lat, lng, slackMs } (how far off in time the estimate may be) | null
const positionAt = (points, t) => {
  let i = points.findIndex((p) => p.ms > t);
  if (i < 0) i = points.length;
  const before = points[i - 1];
  const after = points[i];
  if (before && after && after.ms - before.ms <= TRACK_GAP_MS) {
    const f = (t - before.ms) / (after.ms - before.ms);
    return {
      lat: before.lat + f * (after.lat - before.lat),
      lng: before.lng + f * (after.lng - before.lng),
      slackMs: Math.min(t - before.ms, after.ms - t),
    };
  }
  const near = [before, after]
    .filter(Boolean)
    .sort((a, b) => Math.abs(a.ms - t) - Math.abs(b.ms - t))[0];
  if (!near || Math.abs(near.ms - t) > TRACK_MATCH_MS) return null;
  return { lat: near.lat, lng: near.lng, slackMs: Math.abs(near.ms - t) };
};

// gtfs: from parseStaticGtfs (with trips and blocks). feed: from
// decodeTripUpdates. vehicles: from decodeVehiclePositions, or null when
// there are no current positions, which turns ghost filtering off. tracks:
// Map<tripId, { routeId, points: [{ lat, lng, ms }] }> of recent positions.
// -> { feedTimestampMs, ghosts, options(ride, now), following(tripId, ride),
//      aboard(ride, fix) }
export const createLiveIndex = (gtfs, feed, { vehicles = null, tracks = null } = {}) => {
  const vehicleOn = new Map(); // tripId -> its vehicle
  const busyBlocks = new Set(); // blocks with a vehicle out on them
  for (const v of vehicles?.vehicles ?? []) {
    if (!v.tripId) continue;
    vehicleOn.set(v.tripId, v);
    const block = gtfs.blocks?.get(v.tripId);
    if (block) busyBlocks.add(block);
  }
  const vehiclesAsOf = vehicles?.timestampMs ?? feed.timestampMs;
  // Predicted as already partway along, yet no vehicle is on it or on the
  // block it belongs to; or its vehicle has gone quiet. A trip that hasn't
  // started has no vehicle yet when its bus is still coming from the garage.
  const isGhost = (trip) => {
    if (!vehicles) return false;
    const v = vehicleOn.get(trip.tripId);
    if (v) return v.timestampMs != null && vehiclesAsOf - v.timestampMs > VEHICLE_STALE_MS;
    const sched = gtfs.trips?.get(trip.tripId);
    const k = sched && trip.stops.length ? sched.stops.indexOf(trip.stops[0].stopId) : -1;
    if (k <= 0) return false;
    const block = gtfs.blocks?.get(trip.tripId);
    return !(block && busyBlocks.has(block));
  };

  const tripsByRoute = new Map();
  const tripById = new Map();
  let ghosts = 0;
  for (const trip of feed.trips) {
    tripById.set(trip.tripId, trip);
    if (trip.status === TRIP_CANCELED) continue;
    if (isGhost(trip)) {
      ghosts++;
      continue;
    }
    if (!tripsByRoute.has(trip.routeId)) tripsByRoute.set(trip.routeId, []);
    tripsByRoute.get(trip.routeId).push(trip);
  }
  const tripsOn = (routeIds) =>
    [...routeIds].flatMap((id) => tripsByRoute.get(id) ?? []);
  const stopsNear = (p) =>
    new Set(
      gtfs.stops.filter((s) => metres(s, p) <= STOP_RADIUS_M).map((s) => s.id),
    );
  const stopById = new Map(gtfs.stops.map((s) => [s.id, s]));
  const nearStop = new Map(); // stop id -> stopsNear(that stop), memoized
  const stopsNearStop = (id) => {
    if (!nearStop.has(id)) {
      const s = stopById.get(id);
      nearStop.set(id, s ? stopsNear(s) : new Set());
    }
    return nearStop.get(id);
  };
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
  // -> { sched, k, at(n) } where sched is the trip's schedule, k the index in
  //    it of the last stop the feed lists, and at(n) the estimated arrival
  //    (ms, or null) at scheduled stop n > k. null when the schedule can't
  //    vouch for the trip: not in it, or off its stops, e.g. on a detour.
  const followSchedule = (trip, i, departMs) => {
    const sched = gtfs.trips?.get(trip.tripId);
    if (!sched) return null;
    let k = sched.stops.indexOf(trip.stops[i].stopId);
    if (k < 0) return null;
    let fromK = k;
    let fromMs = departMs;
    for (const s of trip.stops.slice(i + 1)) {
      k = sched.stops.indexOf(s.stopId, k + 1);
      if (k < 0) return null;
      const t = s.arrivalMs ?? s.departureMs;
      if (t != null && s.status !== STOP_SKIPPED) (fromK = k), (fromMs = t);
    }
    const at = (n) =>
      n <= k || n >= sched.stops.length || sched.arr[n] < 0 || sched.dep[fromK] < 0
        ? null
        : fromMs + (sched.arr[n] - sched.dep[fromK]) * 1000;
    return { sched, k, at };
  };

  // A tracked vehicle due at a stop in fromIds -> { i, departMs } or null.
  const boarding = (trip, fromIds, notBefore) => {
    const i = trip.stops.findIndex((s) => fromIds.has(s.stopId));
    if (i < 0) return null;
    const s = trip.stops[i];
    if (s.status === STOP_SKIPPED || s.status === STOP_NO_DATA) return null;
    const departMs = s.departureMs ?? s.arrivalMs;
    return departMs == null || departMs < notBefore ? null : { i, departMs };
  };

  // When the vehicle leaving trip stop i at departMs reaches the first stop
  // in toIds, after it. A trip lists its remaining stops in order, so this
  // rules out the opposite direction across the street. `untimedMs` is the
  // ride time to assume when the feed lists that stop without a time.
  // -> { arriveMs } | { ends } (its schedule, which stops short of toIds:
  //    a short turn) | null (skips it, or neither feed nor schedule can say)
  const onward = (trip, i, departMs, toIds, untimedMs) => {
    const alight = trip.stops.slice(i + 1).find((s) => toIds.has(s.stopId));
    let arriveMs;
    if (alight) {
      if (alight.status === STOP_SKIPPED) return null;
      arriveMs =
        alight.arrivalMs ??
        alight.departureMs ??
        (untimedMs == null ? null : departMs + untimedMs);
    } else {
      const s = followSchedule(trip, i, departMs);
      if (!s) return null;
      const a = s.sched.stops.findIndex((id, n) => n > s.k && toIds.has(id));
      if (a < 0) return { ends: s };
      arriveMs = s.at(a);
    }
    return arriveMs == null || arriveMs < departMs ? null : { arriveMs };
  };

  // For a vehicle whose trip ends short of toIds: get off where it ends and
  // take the first tracked vehicle on the route that leaves there CHANGE_MIN
  // or more later and goes on to toIds. Most 63s from the south end at
  // Ossington Station, for example, where others wait to start north.
  // Whether a vehicle, from trip stop i on, comes back past a stop in
  // fromIds before reaching toIds: the way home from a bus boarded heading
  // away, around the far end of the line.
  const comesBack = (trip, i, fromIds, toIds) => {
    const sched = gtfs.trips?.get(trip.tripId);
    const k = sched ? sched.stops.indexOf(trip.stops[i].stopId) : -1;
    const ahead =
      k >= 0 ? sched.stops.slice(k + 1) : trip.stops.slice(i + 1).map((s) => s.stopId);
    for (const id of ahead) {
      if (toIds.has(id)) return false;
      if (fromIds.has(id)) return true;
    }
    return false;
  };

  // -> { arriveMs, change: { stop, departMs } } | null
  const changeAtEnd = (trip, s, fromIds, toIds, routeIds) => {
    const last = s.sched.stops.length - 1;
    const endMs = s.at(last);
    if (endMs == null) return null;
    const endIds = stopsNearStop(s.sched.stops[last]);
    let best = null;
    for (const next of tripsOn(routeIds)) {
      if (next === trip) continue;
      const b = boarding(next, endIds, endMs + CHANGE_MIN * 60000);
      if (!b || (best && b.departMs >= best.change.departMs)) continue;
      if (comesBack(next, b.i, fromIds, toIds)) continue;
      const o = onward(next, b.i, b.departMs, toIds, null);
      if (o?.arriveMs != null) {
        best = {
          arriveMs: o.arriveMs,
          change: {
            stop: stopById.get(s.sched.stops[last])?.name ?? s.sched.stops[last],
            departMs: b.departMs,
          },
        };
      }
    }
    return best;
  };

  // Live [{ departMs, arriveMs, change? }] for a ride, or null when the feed
  // can't vouch for it: not a TTC bus or streetcar, too far out, or not
  // covered. `change` is set when the vehicle you board doesn't go all the
  // way and you continue on another one (see changeAtEnd).
  const options = (ride, now) => {
    // Lines 5 and 6 may come as TRAM, but "5" and "6" here are shuttle buses.
    if (!SURFACE.has(ride.vehicle) || isRailRide(ride)) return null;
    const routeIds = routeIdsFor(ride.line);
    const from = point(ride.from);
    const to = point(ride.to);
    if (!routeIds || !from || !to) return null;
    if (ride.departMs - now > LIVE_HORIZON_MIN * 60000) return null;
    const fromIds = stopsNear(from);
    const toIds = stopsNear(to);
    if (!fromIds.size || !toIds.size) return null;

    const found = [];
    for (const trip of tripsOn(routeIds)) {
      const b = boarding(trip, fromIds, now);
      if (!b) continue;
      const o = onward(trip, b.i, b.departMs, toIds, ride.arriveMs - ride.departMs);
      const via = o?.ends && changeAtEnd(trip, o.ends, fromIds, toIds, routeIds);
      const { tripId } = trip;
      const occupancy = OCCUPANCY[vehicleOn.get(tripId)?.occupancy];
      const extra = occupancy ? { occupancy } : {};
      if (o?.arriveMs != null) found.push({ tripId, departMs: b.departMs, arriveMs: o.arriveMs, ...extra });
      else if (via) found.push({ tripId, departMs: b.departMs, ...via, ...extra });
    }
    // Vehicles that haven't started their run aren't in the feed yet. If a
    // tracked vehicle is due at or after the scheduled one, everything before
    // it is in the feed too; otherwise the gap may be a bus not yet out.
    return found.some((o) => o.departMs >= ride.departMs) ? found : null;
  };

  // For a vehicle already on its way (the one you're on): when trip `tripId`
  // reaches the ride's alighting stop.
  // -> { arriveMs, change? } | { passed: true } (it has already been there)
  //  | null (no longer tracked, or neither feed nor schedule can say)
  const following = (tripId, ride) => {
    const trip = tripById.get(tripId);
    if (!trip || trip.status === TRIP_CANCELED || !trip.stops.length) return null;
    const routeIds = routeIdsFor(ride.line);
    const from = point(ride.from);
    const to = point(ride.to);
    if (!routeIds || !from || !to) return null;
    const toIds = stopsNear(to);
    const next = trip.stops[0];
    const nextMs = next.arrivalMs ?? next.departureMs;
    if (nextMs == null) return null;
    if (toIds.has(next.stopId)) return { arriveMs: nextMs };
    const sched = gtfs.trips?.get(tripId);
    const k = sched ? sched.stops.indexOf(next.stopId) : -1;
    if (k > 0 && sched.stops.slice(0, k).some((id) => toIds.has(id)))
      return { passed: true };
    const o = onward(trip, 0, nextMs, toIds, null);
    if (o?.arriveMs != null) return { arriveMs: o.arriveMs };
    if (o?.ends) return changeAtEnd(trip, o.ends, stopsNear(from), toIds, routeIds);
    return null;
  };

  // For a location fix on a ride: the tracked vehicle on that line that was
  // where you were when the fix was taken, and still has your stop ahead.
  // -> { tripId, arriveMs, change? } | null (none placed there)
  const aboard = (ride, fix) => {
    if (!tracks || !SURFACE.has(ride.vehicle)) return null;
    const routeIds = routeIdsFor(ride.line);
    if (!routeIds) return null;
    let best = null;
    for (const [tripId, track] of tracks) {
      if (!routeIds.has(track.routeId)) continue;
      const p = positionAt(track.points, fix.atMs);
      if (!p) continue;
      const d = metres(p, fix);
      const reach = VEHICLE_NEAR_M + (fix.accuracyM ?? 0) + (BUS_MPS * p.slackMs) / 1000;
      if (d > reach || (best && d >= best.d)) continue;
      // Also rules out a bus going the other way along the same street.
      const f = following(tripId, ride);
      if (f?.arriveMs != null) best = { d, tripId, f };
    }
    return best && { tripId: best.tripId, arriveMs: best.f.arriveMs, ...(best.f.change && { change: best.f.change }) };
  };

  return { feedTimestampMs: feed.timestampMs, ghosts, options, following, aboard };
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

// One live view of both: subway rides go to the next-train times (`subway`,
// from the source's subway()), everything else to the bus and streetcar
// index (from snapshot()). Either may be null. -> the index's interface, or
// null when there's neither.
export const combineLive = (index, subway) =>
  index || subway
    ? {
        options: (ride, now) =>
          (isRailRide(ride) ? subway?.options(ride, now) : index?.options(ride, now)) ?? null,
        following: index?.following,
        aboard: index?.aboard,
      }
    : null;

// Keeps the static schedule (daily), the predictions and vehicle positions
// (every 20 s) and the service alerts (every minute) fresh. Failures are
// logged and leave the last good data in place; with no usable predictions,
// snapshot() returns null and plans use the schedule.
// ntas: false turns off subway next-train times.
export const createLiveSource = ({ fetch: fetchFn = (...a) => fetch(...a), ntas = true } = {}) => {
  const subway = ntas ? createNtasSource({ fetch: fetchFn }) : null;
  let gtfs = null;
  let gtfsNextAt = 0;
  let gtfsLoading = null;
  let feed = null;
  let vehicles = null;
  let feedNextAt = 0;
  let feedLoading = null;
  let index = null;
  let indexVehicles = null; // the vehicles `index` was built with
  const tracks = new Map(); // tripId -> { routeId, points }
  let alerts = null; // { list, receivedMs }
  let alertsNextAt = 0;
  let alertsLoading = null;

  const asOf = (f) => f.timestampMs ?? f.receivedMs;

  const loadGtfs = () =>
    (gtfsLoading ??= (async () => {
      try {
        const url = await findGtfsZip(fetchFn);
        const zip = await download(fetchFn, url, GTFS_TIMEOUT_MS);
        gtfs = {
          ...parseStaticGtfs(zip),
          trips: await parseStopTimes(zip),
          blocks: await parseTripBlocks(zip),
        };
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

  // Adds the latest positions to each trip's recent ones, dropping old ones.
  const record = (v) => {
    const now = Date.now();
    for (const x of v.vehicles) {
      if (!x.tripId) continue;
      const ms = x.timestampMs ?? asOf(v);
      let t = tracks.get(x.tripId);
      if (!t) tracks.set(x.tripId, (t = { routeId: x.routeId, points: [] }));
      if (!(t.points.at(-1)?.ms >= ms)) t.points.push({ lat: x.lat, lng: x.lng, ms });
    }
    for (const [id, t] of tracks) {
      t.points = t.points.filter((p) => now - p.ms <= TRACK_KEEP_MS);
      if (!t.points.length) tracks.delete(id);
    }
  };

  const loadFeed = () =>
    (feedLoading ??= (async () => {
      feedNextAt = Date.now() + FEED_REFRESH_MS;
      const [trips, positions] = await Promise.allSettled([
        download(fetchFn, TTC_TRIP_UPDATES_URL, FEED_TIMEOUT_MS).then(decodeTripUpdates),
        download(fetchFn, TTC_VEHICLES_URL, FEED_TIMEOUT_MS).then(decodeVehiclePositions),
      ]);
      if (trips.status === "fulfilled") {
        feed = { ...trips.value, receivedMs: Date.now() };
        index = null;
      } else console.warn("TTC live feed unavailable:", trips.reason?.message);
      if (positions.status === "fulfilled") {
        vehicles = { ...positions.value, receivedMs: Date.now() };
        record(vehicles);
        index = null;
      } else console.warn("TTC vehicle positions unavailable:", positions.reason?.message);
      feedLoading = null;
    })());

  const loadAlerts = () =>
    (alertsLoading ??= (async () => {
      alertsNextAt = Date.now() + ALERTS_REFRESH_MS;
      try {
        const buf = await download(fetchFn, TTC_ALERTS_URL, FEED_TIMEOUT_MS);
        alerts = { list: parseAlerts(decodeAlerts(buf)), receivedMs: Date.now() };
      } catch (err) {
        console.warn("TTC service alerts unavailable:", err.message);
      } finally {
        alertsLoading = null;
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
      if (!feed || now - asOf(feed) > FEED_MAX_AGE_MS) return null;
      const v = vehicles && now - asOf(vehicles) <= FEED_MAX_AGE_MS ? vehicles : null;
      if (!index || indexVehicles !== v) {
        index = createLiveIndex(gtfs, feed, { vehicles: v, tracks });
        indexVehicles = v;
      }
      return index;
    },

    // -> next-train times for the subway rides among `rides` ({ options },
    // see ntas.js), or null when turned off. Never throws. Doesn't need the
    // schedule.
    subway: async (rides, now = Date.now()) => (subway ? subway.lookup(rides, now) : null),

    // -> the service alerts in effect, parsed (see alerts.js); [] when there
    // are none or they can't be had. Never throws. Doesn't need the schedule.
    alerts: async (now = Date.now()) => {
      if (now >= alertsNextAt) await loadAlerts();
      if (!alerts || now - alerts.receivedMs > ALERTS_MAX_AGE_MS) return [];
      return activeAlerts(alerts.list, now);
    },
  };
};
