// Pure functions over Routes API step lists. No I/O.
import {
  DOOR_CUSHION_MIN,
  MIN_TRANSFER_MIN,
  WALK_TIME_FACTOR,
} from "./config.js";

export const toMs = (iso) => new Date(iso).getTime();
export const iso = (ms) => new Date(ms).toISOString();
// Only used on the walking steps around and between vehicles. "300s" -> 300000
const walkMs = (step) =>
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
export const summarizeRoute = (steps) => {
  const firstIdx = steps.findIndex((s) => s.transitDetails);
  if (firstIdx === -1) return null;
  const lastIdx = steps.map((s) => !!s.transitDetails).lastIndexOf(true);

  let initialWalkMs = 0;
  for (let i = 0; i < firstIdx; i++) initialWalkMs += walkMs(steps[i]);
  let finalWalkMs = 0;
  for (let i = lastIdx + 1; i < steps.length; i++)
    finalWalkMs += walkMs(steps[i]);

  const firstDepartMs = toMs(
    steps[firstIdx].transitDetails.stopDetails.departureTime,
  );
  const leaveHouseMs = firstDepartMs - initialWalkMs - DOOR_CUSHION_MIN * 60000;
  const arriveWorkMs =
    toMs(steps[lastIdx].transitDetails.stopDetails.arrivalTime) + finalWalkMs;

  const legs = steps
    .filter((s) => s.transitDetails)
    .map((s) => {
      const td = s.transitDetails;
      const sd = td.stopDetails;
      return {
        line: td.transitLine?.nameShort || td.transitLine?.name || "?",
        vehicle: td.transitLine?.vehicle?.type,
        headsign: td.headsign,
        from: sd.departureStop?.name,
        departISO: sd.departureTime,
        to: sd.arrivalStop?.name,
        arriveISO: sd.arrivalTime,
      };
    });

  return {
    leaveHouseMs,
    firstDepartMs,
    arriveWorkMs,
    legs,
    lineNames: legs.map((l) => l.line).join(" → "),
  };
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
