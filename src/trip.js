// A trip in progress: where you are on the way, and when you'll get there.
//
// You don't say which route you're taking, so when the trip starts, Google
// is asked for every reasonable route from where you are, and each one is
// followed as a candidate. Each location fix is checked against every
// candidate's path. A route you're nowhere near is dropped; on the others the
// fix sets how far along you are. If the fix fits none of them (you took
// something Google didn't suggest), the trip is re-planned from there.
//
// iOS sends a location only every few minutes, so between fixes progress is
// assumed to follow the plan: walking at Google's pace, then catching the
// first vehicle once you're at the stop. Bus and streetcar times come from
// the TTC's live predictions. Each poll records the vehicles due at every
// stop you might board at, so after one leaves, its predictions can still be
// followed to your stop. That keeps the ETA moving between fixes. A fix on a
// bus or streetcar ride is matched to the vehicle that was there at the time,
// from the TTC's vehicle positions, when one was; otherwise to the one due
// there then by its predictions.
//
// The subway's next-train times (see ntas.js) say which train you'd catch
// until you board; after that the ride is assumed to take as long as
// scheduled.
//
// Service alerts about the rides still ahead are reported and announced, and
// a subway delay is added to a ride the next-train times don't cover (see
// alerts.js).
import { ANNOUNCE_SHIFT_MIN, ANNOUNCE_SOON_MIN } from "./config.js";
import { alertsFor } from "./alerts.js";
import { combineLive } from "./live.js";
import { fmtTime } from "./commute.js";
import { decodePolyline, metres, pathLength, project } from "./geo.js";
import { iso, summarizeRoute, walkMs } from "./route-analysis.js";

const MIN_MS = 60000;
const OFF_ROUTE_M = 200; // plus the fix's accuracy: further from a path rules it out
const MAX_ACCURACY_M = 1000; // vaguer fixes are ignored
const AT_STOP_M = 100; // this far past the boarding stop still counts as waiting there
const ARRIVED_M = 150;
const BOARD_MARGIN_MS = 30 * 1000; // at the stop this long before a vehicle to catch it
const MATCH_TIME_MS = 10 * MIN_MS; // a vehicle this far off where you were isn't yours
const LIKELY_M = 75; // routes this much further from the last fix are less likely
const REPLAN_EVERY_MS = 2 * MIN_MS;
const MAX_PLANS = 6;
const TRIP_MAX_MS = 4 * 60 * MIN_MS;
const ARRIVED_KEEP_MS = 15 * MIN_MS;

const point = (latLng) =>
  latLng && { lat: latLng.latitude, lng: latLng.longitude };

const stepPath = (step) => {
  const enc = step.polyline?.encodedPolyline;
  if (enc) return decodePolyline(enc);
  const sd = step.transitDetails?.stopDetails;
  return [
    point(step.startLocation?.latLng ?? sd?.departureStop?.location?.latLng),
    point(step.endLocation?.latLng ?? sd?.arrivalStop?.location?.latLng),
  ].filter(Boolean);
};

// A Routes API route -> a candidate: alternating walk and ride segments,
// starting and ending with a walk (possibly empty). null if it has no steps.
const buildCandidate = (route, startMs) => {
  const steps = route.legs?.[0]?.steps ?? [];
  if (!steps.length) return null;
  const summary = summarizeRoute(steps); // null when it's all walking
  const segs = [];
  const walk = () => ({ type: "walk", durationMs: 0, path: [] });
  let w = walk();
  let k = 0;
  for (const step of steps) {
    if (!step.transitDetails) {
      w.durationMs += walkMs(step);
      w.path.push(...stepPath(step));
      continue;
    }
    segs.push(w, {
      type: "ride",
      ride: summary.rides[k],
      leg: summary.legs[k],
      path: stepPath(step),
      seen: new Map(), // tripId -> vehicle, as last predicted at this stop
    });
    k++;
    w = walk();
  }
  segs.push(w);
  for (const s of segs) s.length = pathLength(s.path);
  const lastRide = summary?.rides.at(-1);
  return {
    segs,
    route: summary?.lineNames ?? "Walk",
    key: summary ? summary.legs.map((l) => `${l.line}@${l.from}`).join("|") : "walk",
    end: w.path.at(-1) ?? point(lastRide?.to),
    alive: true,
    lastDist: 0,
    // Where you were last known to be: at `frac` along segment `seg` at time
    // `at`, and on a ride segment, aboard `vehicle`.
    anchor: { seg: 0, frac: 0, at: startMs },
  };
};

const buildCandidates = (routes, startMs) => {
  const seen = new Set();
  return routes
    .map((r) => buildCandidate(r, startMs))
    .filter((c) => c && !seen.has(c.key) && seen.add(c.key));
};

// ---- Vehicles ----------------------------------------------------------------

// Records the vehicles now predicted at ride segment s's boarding stop: in
// s.seen, those that can be followed by trip id (buses and streetcars); in
// s.trains, the rest (subway trains, which can't).
const track = (s, readyAt, now, index) => {
  s.trains = [];
  if (!index) return;
  const dur = s.ride.arriveMs - s.ride.departMs;
  const opts = index.options({ ...s.ride, departMs: readyAt, arriveMs: readyAt + dur }, now);
  if (!opts) return;
  // Fresh predictions replace those for vehicles that haven't left yet.
  for (const [id, v] of s.seen) if (v.departMs >= now) s.seen.delete(id);
  for (const o of opts) {
    if (o.tripId) s.seen.set(o.tripId, { ...o, live: true });
    else s.trains.push({ ...o, live: true });
  }
};

// When vehicle v gets to the end of ride segment s. Once it has left the
// boarding stop, its own predictions take over. A scheduled one is held up
// by any delay the alerts report; a train from the next-train times
// already shows it.
const arrival = (s, v, now, index) => {
  if (!v.tripId) return v.arriveMs + (v.live ? 0 : (s.delayMs ?? 0));
  if (v.departMs < now && index?.following) {
    const f = index.following(v.tripId, s.ride);
    if (f?.passed) v.arriveMs = Math.min(v.arriveMs, now);
    else if (f?.arriveMs != null) {
      v.arriveMs = f.arriveMs;
      if (f.change) v.change = f.change;
    }
  }
  return v.arriveMs;
};

// The vehicle you'd catch on ride segment s, at its stop by readyAt.
const catchVehicle = (s, readyAt, now, index) => {
  track(s, readyAt, now, index);
  let pick = null;
  for (const v of s.seen.values())
    if (v.departMs >= readyAt && (!pick || v.departMs < pick.departMs)) pick = v;
  if (pick) return pick;
  const train = s.trains?.find((v) => v.departMs >= readyAt);
  if (train) return train;
  // Not tracked (the subway, or too far ahead): Google's scheduled vehicle
  // if you're in time for it, otherwise one as soon as you get there.
  const { departMs, arriveMs } = s.ride;
  const wait = Math.max(0, readyAt - departMs);
  return { departMs: departMs + wait, arriveMs: arriveMs + wait, live: false };
};

// You're `frac` along ride segment s at time `at`: which vehicle is it?
// The one whose reported position was where you were (`fix`), if any;
// otherwise the tracked one that left the stop when it would have to be
// there then.
const identify = (s, frac, at, now, index, fix) => {
  track(s, at, now, index);
  const hit = fix && index?.aboard?.(s.ride, fix);
  if (hit) {
    const seen = s.seen.get(hit.tripId);
    const dur = s.ride.arriveMs - s.ride.departMs;
    return {
      departMs: Math.min(seen?.departMs ?? at - frac * dur, at),
      arriveMs: hit.arriveMs,
      tripId: hit.tripId,
      live: true,
      ...(seen?.occupancy && { occupancy: seen.occupancy }),
      ...(hit.change && { change: hit.change }),
    };
  }
  let pick = null;
  let bestErr = MATCH_TIME_MS;
  for (const v of s.seen.values()) {
    if (v.departMs > at) continue;
    const arr = arrival(s, v, now, index);
    const err = Math.abs(v.departMs + frac * (arr - v.departMs) - at);
    if (err <= bestErr) (pick = v), (bestErr = err);
  }
  if (pick) return pick;
  const dur = s.ride.arriveMs - s.ride.departMs;
  return { departMs: at - frac * dur, arriveMs: at + (1 - frac) * dur, live: false };
};

// ---- Progress ----------------------------------------------------------------

// Plays the candidate forward from its anchor.
// -> { etaMs, timeline: [{ i, start, end, board?, vehicle? }] }
const simulate = (c, now, index) => {
  const { anchor } = c;
  let t = anchor.at;
  const timeline = [];
  for (let i = anchor.seg; i < c.segs.length; i++) {
    const s = c.segs[i];
    const start = t;
    if (s.type === "walk") {
      t += (i === anchor.seg ? 1 - anchor.frac : 1) * s.durationMs;
      timeline.push({ i, start, end: t });
    } else {
      const onBoard = i === anchor.seg;
      const v = onBoard ? anchor.vehicle : catchVehicle(s, t + BOARD_MARGIN_MS, now, index);
      t = Math.max(arrival(s, v, now, index), onBoard ? anchor.at : v.departMs);
      timeline.push({ i, start, board: v.departMs, end: t, vehicle: v });
    }
  }
  return { etaMs: t, timeline };
};

// Where along candidate c, from its anchor on, a fix falls.
// -> { i, dist, frac } | null when c has no geometry to compare with
const locate = (c, fix) => {
  let best = null;
  for (let i = c.anchor.seg; i < c.segs.length; i++) {
    const p = project(c.segs[i].path, fix);
    if (p && (!best || p.dist < best.dist)) best = { i, ...p };
  }
  return best;
};

const anchorAt = (c, m, at, now, index, fix) => {
  const s = c.segs[m.i];
  if (s.type === "walk") return { seg: m.i, frac: m.frac, at };
  const prev = c.anchor;
  const aboard = prev.seg === m.i && prev.vehicle;
  if (!aboard && m.frac * s.length < AT_STOP_M) return { seg: m.i - 1, frac: 1, at };
  return {
    seg: m.i,
    frac: m.frac,
    at,
    vehicle: aboard ? prev.vehicle : identify(s, m.frac, at, now, index, fix),
  };
};

// ---- Reporting ---------------------------------------------------------------

const RAIL = new Set(["SUBWAY", "HEAVY_RAIL", "METRO_RAIL", "RAIL", "COMMUTER_TRAIN"]);
const lineName = (leg) => (RAIL.has(leg.vehicle) ? `Line ${leg.line}` : `the ${leg.line}`);

// What you're doing at `now` on candidate c -> { stage, status }
const describe = (c, sim, now) => {
  const step =
    sim.timeline.find((e) => now < e.end) ?? sim.timeline.at(-1);
  const s = c.segs[step.i];
  if (s.type === "walk") {
    const next = c.segs[step.i + 1];
    return next
      ? { stage: "walking", status: `Walking to ${lineName(next.leg)} at ${next.leg.from}` }
      : { stage: "walking", status: "Walking to the destination" };
  }
  if (now < step.board)
    return { stage: "waiting", status: `Waiting for ${lineName(s.leg)} at ${s.leg.from}` };
  const change = step.vehicle.change;
  return {
    stage: "riding",
    status: change
      ? `On ${lineName(s.leg)}, changing at ${change.stop}`
      : `On ${lineName(s.leg)} to ${s.leg.to}`,
  };
};

const rideLegs = (c, sim) =>
  sim.timeline
    .filter((e) => e.vehicle)
    .map(({ i, board, end, vehicle: v }) => {
      const s = c.segs[i];
      return {
        ...s.leg,
        departISO: iso(board),
        arriveISO: iso(end),
        live: !!v.live,
        ...(v.change && { change: { at: v.change.stop, departISO: iso(v.change.departMs) } }),
        ...(v.occupancy && { occupancy: v.occupancy }),
        ...(s.alerts?.length && { alerts: s.alerts }),
        ...(!v.live && s.delayMs && { delayMin: Math.round(s.delayMs / MIN_MS) }),
      };
    });

// Each alert about the rides still ahead, once.
const alertsAhead = (c, sim, now) => [
  ...new Map(
    sim.timeline
      .filter((e) => e.vehicle && e.end > now)
      .flatMap((e) => (c.segs[e.i].alerts ?? []).map((a) => [a.id, { line: c.segs[e.i].leg.line, ...a }])),
  ).values(),
];

const arrivingText = (earliest, latest) =>
  latest - earliest < 2 * MIN_MS
    ? `Arriving about ${fmtTime(earliest)}.`
    : `Arriving between ${fmtTime(earliest)} and ${fmtTime(latest)}.`;

// Decides whether anything is worth announcing since the last announcement.
// An alert is announced once, with whatever else there is to say.
const announce = (trip, r) => {
  const a = trip.announced;
  const fresh = r.arrived ? [] : r.alerts.filter((x) => !trip.alertsSaid.has(x.id));
  const say = (text) => {
    trip.announcement = [text, ...fresh.map((x) => x.text)].join(" ");
    for (const x of fresh) trip.alertsSaid.add(x.id);
    trip.announcementId++;
    trip.announced = {
      etaMs: r.etaMs,
      resolved: a?.resolved || r.resolved,
      soon: a?.soon || r.etaInMin <= ANNOUNCE_SOON_MIN,
      arrived: r.arrived,
    };
  };
  if (r.arrived) {
    if (!a?.arrived) say("Arrived.");
  } else if (!a) {
    say(`On the way. ${r.resolved ? `${r.status}. ` : ""}${arrivingText(r.earliestMs, r.latestMs)}`);
  } else if (r.resolved && !a.resolved) {
    say(`${r.status}. Arriving about ${fmtTime(r.etaMs)}.`);
  } else if (!a.soon && r.etaInMin <= ANNOUNCE_SOON_MIN) {
    say(`About ${Math.max(1, r.etaInMin)} minutes away.`);
  } else if (!a.soon && Math.abs(r.etaMs - a.etaMs) >= ANNOUNCE_SHIFT_MIN * MIN_MS) {
    say(`${r.etaMs > a.etaMs ? "Running late" : "Running early"}. Now arriving about ${fmtTime(r.etaMs)}.`);
  } else if (fresh.length) {
    say(`Service alert. Arriving about ${fmtTime(r.etaMs)}.`);
  }
};

// ---- Tracker -----------------------------------------------------------------

// plan(origin, destination) -> Routes API routes, leaving now, with step
// paths. live: a createLiveSource() instance, or null for the schedule only.
export const createTripTracker = ({ plan, live = null }) => {
  const trips = new Map(); // id -> trip
  // Requests are handled one at a time, so polls can't interleave with a
  // re-plan.
  let chain = Promise.resolve();
  const serial = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  const snapshot = async (now) => {
    try {
      return live ? await live.snapshot(now) : null;
    } catch {
      return null;
    }
  };
  // Next-train times for the subway rides on the routes still possible.
  const subwayNow = async (trip, now) => {
    try {
      const rides = trip.candidates.filter((c) => c.alive).flatMap((c) => c.segs.filter((s) => s.ride).map((s) => s.ride));
      return (await live?.subway?.(rides, now)) ?? null;
    } catch {
      return null;
    }
  };
  const alertsNow = async (now) => {
    try {
      return (await live?.alerts?.(now)) ?? [];
    } catch {
      return [];
    }
  };

  // Attaches the alerts about each ride still possible to its segment.
  const noteAlerts = (trip, alerts) => {
    for (const c of trip.candidates)
      for (const s of c.segs) {
        if (s.type !== "ride") continue;
        const f = alertsFor(alerts, s.leg, s.ride);
        s.alerts = f.alerts;
        s.delayMs = f.delayMs;
      }
  };

  const expired = (trip, now) =>
    now - trip.startedMs > TRIP_MAX_MS ||
    (trip.arrivedMs != null && now - trip.arrivedMs > ARRIVED_KEEP_MS);

  const applyFix = async (trip, fix, now, index) => {
    if (trip.end && metres(fix, trip.end) <= ARRIVED_M + Math.min(fix.accuracyM, 100)) {
      trip.arrivedMs = fix.atMs;
      return;
    }
    const alive = trip.candidates.filter((c) => c.alive);
    const limit = OFF_ROUTE_M + fix.accuracyM;
    const matches = alive.map((c) => ({ c, m: locate(c, fix) }));
    if (matches.some(({ m }) => !m || m.dist <= limit)) {
      trip.offRoute = false;
      for (const { c, m } of matches) {
        if (!m) continue;
        if (m.dist > limit) c.alive = false;
        else {
          c.anchor = anchorAt(c, m, fix.atMs, now, index, fix);
          c.lastDist = m.dist;
        }
      }
      return;
    }
    // On none of them. Re-plan from here, within limits; otherwise keep the
    // routes as they were and wait for a better fix.
    trip.offRoute = true;
    if (trip.plans >= MAX_PLANS || now - trip.lastPlanMs < REPLAN_EVERY_MS) return;
    trip.plans++;
    trip.lastPlanMs = now;
    const here = { location: { latLng: { latitude: fix.lat, longitude: fix.lng } } };
    try {
      const fresh = buildCandidates(await plan(here, trip.destination), fix.atMs);
      if (fresh.length) {
        trip.candidates = fresh;
        trip.offRoute = false;
      }
    } catch (err) {
      console.warn("Trip re-plan failed:", err.message);
    }
  };

  const report = (trip, now, index) => {
    const base = {
      ok: true,
      active: true,
      id: trip.id,
      startedISO: iso(trip.startedMs),
      lastFixISO: trip.lastFixMs > 0 ? iso(trip.lastFixMs) : null,
    };
    let r;
    if (trip.arrivedMs != null) {
      r = {
        arrived: true,
        etaMs: trip.arrivedMs,
        earliestMs: trip.arrivedMs,
        latestMs: trip.arrivedMs,
        etaInMin: 0,
        resolved: true,
        route: trip.lastRoute ?? null,
        stage: "arrived",
        status: "Arrived",
        live: false,
        legs: [],
        alerts: [],
        routes: [],
      };
    } else {
      const runAll = (idx) =>
        trip.candidates
          .filter((c) => c.alive)
          .map((c) => {
            const sim = simulate(c, now, idx);
            return { c, sim, etaMs: Math.max(sim.etaMs, now) };
          });
      let sims;
      try {
        sims = runAll(index);
      } catch (err) {
        console.warn("Live trip timing failed, using the schedule:", err);
        sims = runAll(null);
      }
      sims.sort((a, b) => a.etaMs - b.etaMs);
      // The likeliest route fits the last fix best; among those that fit
      // about as well, the quickest.
      const closest = Math.min(...sims.map((x) => x.c.lastDist));
      const likely = sims.find((x) => x.c.lastDist <= closest + LIKELY_M);
      const { stage, status } = describe(likely.c, likely.sim, now);
      const legs = rideLegs(likely.c, likely.sim);
      trip.lastRoute = likely.c.route;
      r = {
        arrived: false,
        etaMs: likely.etaMs,
        earliestMs: sims[0].etaMs,
        latestMs: sims.at(-1).etaMs,
        etaInMin: Math.max(0, Math.round((likely.etaMs - now) / MIN_MS)),
        resolved: sims.length === 1,
        route: likely.c.route,
        stage,
        status,
        live: legs.some((l) => l.live),
        legs,
        alerts: alertsAhead(likely.c, likely.sim, now),
        routes: sims.map((x) => ({
          route: x.c.route,
          etaISO: iso(x.etaMs),
          ...describe(x.c, x.sim, now),
        })),
      };
    }
    announce(trip, r);
    const { etaMs, earliestMs, latestMs, ...rest } = r;
    return {
      ...base,
      ...rest,
      etaISO: iso(etaMs),
      etaEarliestISO: iso(earliestMs),
      etaLatestISO: iso(latestMs),
      offRoute: !!trip.offRoute,
      summary: r.arrived
        ? "Arrived."
        : r.resolved
          ? `${r.status}. Arriving about ${fmtTime(etaMs)}.`
          : arrivingText(earliestMs, latestMs),
      announcement: trip.announcement,
      announcementId: trip.announcementId,
    };
  };

  return {
    // Plans from `origin` (a Routes API waypoint) and starts following the
    // trip, replacing any trip with the same id.
    start: ({ id = "default", origin, destination, now = Date.now() }) =>
      serial(async () => {
        const candidates = buildCandidates(await plan(origin, destination), now);
        if (!candidates.length) return { ok: false, error: "no route found" };
        const trip = {
          id,
          startedMs: now,
          destination,
          candidates,
          end: candidates[0].end,
          plans: 1,
          lastPlanMs: now,
          lastFixMs: -Infinity,
          arrivedMs: null,
          announcementId: 0,
          announcement: null,
          announced: null,
          alertsSaid: new Set(),
        };
        trips.set(id, trip);
        const [index, alerts, subway] = await Promise.all([snapshot(now), alertsNow(now), subwayNow(trip, now)]);
        noteAlerts(trip, alerts);
        return report(trip, now, combineLive(index, subway));
      }),

    // fix: { lat, lng, accuracyM, atMs } or null -> the trip's progress.
    update: ({ id = "default", fix = null, now = Date.now() }) =>
      serial(async () => {
        const trip = trips.get(id);
        if (!trip || expired(trip, now)) {
          trips.delete(id);
          return { ok: true, active: false };
        }
        const [bus, alerts, subway] = await Promise.all([snapshot(now), alertsNow(now), subwayNow(trip, now)]);
        const index = combineLive(bus, subway);
        if (
          fix &&
          trip.arrivedMs == null &&
          fix.atMs > trip.lastFixMs &&
          fix.accuracyM <= MAX_ACCURACY_M
        ) {
          const f = { ...fix, atMs: Math.min(fix.atMs, now) };
          trip.lastFixMs = f.atMs;
          await applyFix(trip, f, now, index);
        }
        noteAlerts(trip, alerts); // after any re-plan
        return report(trip, now, index);
      }),

    end: ({ id = "default" } = {}) =>
      serial(async () => {
        trips.delete(id);
        return { ok: true, active: false };
      }),
  };
};
