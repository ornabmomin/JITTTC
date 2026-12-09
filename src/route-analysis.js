// Pure functions over Routes API step lists. No I/O.
import {
  DOOR_CUSHION_MIN,
  MIN_TRANSFER_MIN,
  WALK_TIME_FACTOR,
} from "./config.js";

export const toMs = (iso) => new Date(iso).getTime();
export const iso = (ms) => new Date(ms).toISOString();
// Only used on the walking steps around and between vehicles. "300s" -> 300000
export const walkMs = (step) =>
  parseFloat(step?.staticDuration ?? "0") * 1000 * WALK_TIME_FACTOR;

// Each navigation instruction is its own step, so a "walk" can be many steps.
export const getTightestTransfer = (steps) => {
  let minGap = Infinity;
  let stepIndex = -1;
  let prevTransit = -1;
  for (let i = 0; i < steps.length; i++) {
    const td = steps[i].transitDetails;
    if (!td) continue;
    if (prevTransit >= 0) {
      let walk = 0;
      for (let j = prevTransit + 1; j < i; j++) walk += walkMs(steps[j]);
      const arriveAtStop =
        toMs(steps[prevTransit].transitDetails.stopDetails.arrivalTime) + walk;
      const gapMin =
        (toMs(td.stopDetails.departureTime) - arriveAtStop) / 60000;
      if (gapMin < minGap) {
        minGap = gapMin;
        stepIndex = i;
      }
    }
    prevTransit = i;
  }
  return { minGap, stepIndex };
};

// Returns null for routes with no transit (e.g. walking-only).
// `legs` is the public description of each ride; `rides` holds the matching
// timing and stop positions that live re-timing (retimeRoute) works from.
export const summarizeRoute = (steps) => {
  const legs = [];
  const rides = [];
  let walk = 0;
  for (const step of steps) {
    const td = step.transitDetails;
    if (!td) {
      walk += walkMs(step);
      continue;
    }
    const sd = td.stopDetails;
    const line = td.transitLine?.nameShort || td.transitLine?.name || "?";
    const vehicle = td.transitLine?.vehicle?.type;
    legs.push({
      line,
      vehicle,
      headsign: td.headsign,
      from: sd.departureStop?.name,
      departISO: sd.departureTime,
      to: sd.arrivalStop?.name,
      arriveISO: sd.arrivalTime,
    });
    rides.push({
      line,
      vehicle,
      from: sd.departureStop?.location?.latLng,
      to: sd.arrivalStop?.location?.latLng,
      fromName: sd.departureStop?.name,
      toName: sd.arrivalStop?.name,
      departMs: toMs(sd.departureTime),
      arriveMs: toMs(sd.arrivalTime),
      walkBeforeMs: walk,
    });
    walk = 0;
  }
  if (!rides.length) return null;
  return timed({ legs, rides, finalWalkMs: walk });
};

// Derives the route-level times from its rides.
export const timed = (route) => {
  const first = route.rides[0];
  const last = route.rides.at(-1);
  return {
    ...route,
    leaveHouseMs: first.departMs - first.walkBeforeMs - DOOR_CUSHION_MIN * 60000,
    firstDepartMs: first.departMs,
    arriveWorkMs: last.arriveMs + route.finalWalkMs,
    lineNames: route.legs.map((l) => l.line).join(" → "),
  };
};

// Re-times a route against live predictions. `liveOptions(ride)` returns
// [{ departMs, arriveMs }] for the tracked vehicles that could carry that ride,
// or null when live data can't vouch for it (the schedule stands). Works
// backward from `arriveByMs`, taking on each ride the latest vehicle that still
// makes the next connection with MIN_TRANSFER_MIN to spare. Returns null when
// the live data shows the route no longer works.
export const retimeRoute = (route, liveOptions, arriveByMs) => {
  const rides = route.rides.map((r) => ({ ...r }));
  const legs = route.legs.map((l) => ({ ...l }));
  let reachBy = arriveByMs - route.finalWalkMs; // at the alighting stop
  for (let k = rides.length - 1; k >= 0; k--) {
    const ride = rides[k];
    const options = liveOptions(ride);
    if (options) {
      let pick = null;
      for (const o of options)
        if (o.arriveMs <= reachBy && (!pick || o.departMs > pick.departMs))
          pick = o;
      if (!pick) return null;
      legs[k] = {
        ...legs[k],
        departISO: iso(pick.departMs),
        arriveISO: iso(pick.arriveMs),
        live: true,
        // Already set when an alert moved the leg (applyAlerts).
        scheduledDepartISO: legs[k].scheduledDepartISO ?? legs[k].departISO,
        ...(pick.change && {
          change: { at: pick.change.stop, departISO: iso(pick.change.departMs) },
        }),
        ...(pick.occupancy && { occupancy: pick.occupancy }),
      };
      ride.departMs = pick.departMs;
      ride.arriveMs = pick.arriveMs;
    } else if (ride.arriveMs > reachBy) {
      return null; // a live vehicle later on now leaves too soon to catch
    }
    reachBy = ride.departMs - ride.walkBeforeMs - MIN_TRANSFER_MIN * 60000;
  }
  return timed({ ...route, legs, rides });
};

// Google's first alternative isn't necessarily the best, so splice each onto
// the part of the route being kept and pick: transfer-clean first (a tight one
// only gets worse once repaired), then the highest score.
const pickBestSplice = (alts, splice, score) => {
  let best = null;
  for (const alt of alts) {
    const part = alt?.legs?.[0]?.steps;
    if (!part?.length) continue;
    const steps = splice(part);
    const clean = getTightestTransfer(steps).minGap >= MIN_TRANSFER_MIN;
    const value = score(summarizeRoute(steps)); // kept part has transit, never null
    if (
      !best ||
      clean > best.clean ||
      (clean === best.clean && value > best.value)
    ) {
      best = { steps, clean, value };
    }
  }
  return best?.steps ?? null;
};

// New start before `tail`: the arrival is fixed, so the latest leave wins.
export const pickBestPrefix = (alts, tail) =>
  pickBestSplice(alts, (p) => [...p, ...tail], (s) => s.leaveHouseMs);

// New finish after `head`: the leave is fixed, so the earliest arrival wins.
export const pickBestSuffix = (alts, head) =>
  pickBestSplice(alts, (t) => [...head, ...t], (s) => -s.arriveWorkMs);

// Same line departing at the same time = same vehicle trip.
const tripKey = (s) => s.legs.map((l) => `${l.line}@${l.departISO}`).join("|");

export const dedupe = (summaries) => {
  const seen = new Set();
  return summaries.filter((s) => {
    const k = tripKey(s);
    return !seen.has(k) && seen.add(k);
  });
};
