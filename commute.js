"use strict";

// ---- Config (env vars, with defaults) -------------------------------------
const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const num = (key, fallback) => {
  const v = parseFloat(process.env[key]);
  return Number.isFinite(v) ? v : fallback;
};
const TZ = process.env.TZ || "America/Toronto";
const MIN_TRANSFER_MIN = num("MIN_TRANSFER_MIN", 4); // minimum gap at every transfer
const DOOR_CUSHION_MIN = num("DOOR_CUSHION_MIN", 2); // buffer before the first walk
const ARRIVAL_BUFFER_MIN = num("ARRIVAL_BUFFER_MIN", 3); // arrive at least this early
const MAX_FIX_ITERATIONS = Math.trunc(num("MAX_FIX_ITERATIONS", 3)); // re-queries per tight route
const REQUEST_TIMEOUT_MS = num("REQUEST_TIMEOUT_MS", 10000); // per Google API call

const FIELD_MASK = [
  "routes.legs.steps.travelMode",
  "routes.legs.steps.staticDuration",
  "routes.legs.steps.transitDetails", // stopDetails, transitLine, headsign
].join(",");

// "43.64,-79.41" -> lat/lng waypoint; anything else -> address waypoint
function parseWaypoint(s) {
  s = typeof s === "string" ? s.trim() : "";
  if (!s) return null;
  const m = s.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  return m
    ? { location: { latLng: { latitude: +m[1], longitude: +m[2] } } }
    : { address: s };
}

function resolveConfig({ origin, destination } = {}) {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_API_KEY is not set");
  // Request values win; HOME_ADDRESS / WORK_ADDRESS env vars are optional defaults.
  const home = parseWaypoint(origin) || parseWaypoint(process.env.HOME_ADDRESS);
  const work =
    parseWaypoint(destination) || parseWaypoint(process.env.WORK_ADDRESS);
  if (!home || !work) {
    throw new Error(
      "origin and destination are required (?origin=&destination=, or HOME_ADDRESS/WORK_ADDRESS env vars)",
    );
  }
  return { apiKey, home, work };
}

// ---- Helpers --------------------------------------------------------------
const toMs = (iso) => new Date(iso).getTime();
const iso = (ms) => new Date(ms).toISOString();
const stepMs = (step) => parseFloat(step?.staticDuration ?? "0") * 1000; // "300s" -> 300000
const fmtTime = (ms) =>
  new Date(ms).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: TZ,
  });

// ---- API call -------------------------------------------------------------
async function fetchTransitRoutes(origin, destination, arrivalTimeISO, apiKey) {
  const res = await fetch(ROUTES_URL, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": FIELD_MASK,
    },
    body: JSON.stringify({
      origin,
      destination,
      travelMode: "TRANSIT",
      arrivalTime: arrivalTimeISO,
      computeAlternativeRoutes: true,
    }),
  });
  // Gateways can return HTML error pages, so don't assume the body is JSON.
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      `Routes API ${res.status}: ${data.error?.message ?? "unknown error"}`,
    );
  return data.routes ?? [];
}

// ---- Route analysis -------------------------------------------------------
// Each navigation instruction is its own step, so a "walk" can be many steps.
function getTightestTransfer(steps) {
  let minGap = Infinity;
  let stepIndex = -1;
  let prevTransit = -1;
  for (let i = 0; i < steps.length; i++) {
    const td = steps[i].transitDetails;
    if (!td) continue;
    if (prevTransit >= 0) {
      let walkMs = 0;
      for (let j = prevTransit + 1; j < i; j++) walkMs += stepMs(steps[j]);
      const arriveAtStop =
        toMs(steps[prevTransit].transitDetails.stopDetails.arrivalTime) +
        walkMs;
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
}

// Returns null for routes with no transit (e.g. walking-only).
function summarizeRoute(steps) {
  const firstIdx = steps.findIndex((s) => s.transitDetails);
  if (firstIdx === -1) return null;
  const lastIdx = steps.map((s) => !!s.transitDetails).lastIndexOf(true);

  let initialWalkMs = 0;
  for (let i = 0; i < firstIdx; i++) initialWalkMs += stepMs(steps[i]);
  let finalWalkMs = 0;
  for (let i = lastIdx + 1; i < steps.length; i++)
    finalWalkMs += stepMs(steps[i]);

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
}

// Fix the tightest transfer repeatedly (max MAX_FIX_ITERATIONS) until all are OK.
async function enforceTransferBuffer(route, home, apiKey) {
  let steps = route.legs?.[0]?.steps ?? [];
  for (let attempt = 0; attempt <= MAX_FIX_ITERATIONS; attempt++) {
    const { minGap, stepIndex } = getTightestTransfer(steps);
    if (minGap >= MIN_TRANSFER_MIN) return { steps, ok: true };
    if (attempt === MAX_FIX_ITERATIONS) break;

    const { departureStop, departureTime } =
      steps[stepIndex].transitDetails.stopDetails;
    const safeArrivalISO = iso(toMs(departureTime) - MIN_TRANSFER_MIN * 60000);
    const alts = await fetchTransitRoutes(
      home,
      { location: departureStop.location },
      safeArrivalISO,
      apiKey,
    );
    const best = pickBestPrefix(alts, steps.slice(stepIndex));
    if (!best) return { steps, ok: false };
    steps = best;
  }
  return { steps, ok: false };
}

// Google's first alternative isn't necessarily the one that leaves latest, so
// splice each onto the remaining route and keep the best: transfer-clean
// first (a tight one would only get earlier once repaired), then latest leave.
function pickBestPrefix(alts, tail) {
  let best = null;
  for (const alt of alts) {
    const prefix = alt?.legs?.[0]?.steps;
    if (!prefix?.length) continue;
    const steps = [...prefix, ...tail];
    const clean = getTightestTransfer(steps).minGap >= MIN_TRANSFER_MIN;
    const leave = summarizeRoute(steps).leaveHouseMs; // tail has transit, never null
    if (
      !best ||
      clean > best.clean ||
      (clean === best.clean && leave > best.leave)
    ) {
      best = { steps, clean, leave };
    }
  }
  return best?.steps ?? null;
}

// Same line departing at the same time = same vehicle trip.
const tripKey = (s) => s.legs.map((l) => `${l.line}@${l.departISO}`).join("|");
function dedupe(summaries) {
  const seen = new Set();
  return summaries.filter((s) => {
    const k = tripKey(s);
    return !seen.has(k) && seen.add(k);
  });
}

// ---- Main -----------------------------------------------------------------
// Returns { ok: true, ... } or { ok: false, error }. Throws on config/API errors.
async function getBestCommuteOption(
  workArrivalISO,
  locations = {},
  now = Date.now(),
) {
  const { apiKey, home, work } = resolveConfig(locations);
  const routes = await fetchTransitRoutes(home, work, workArrivalISO, apiKey);
  const workArrivalMs = toMs(workArrivalISO);
  const meetsBuffer = (s) =>
    s.arriveWorkMs <= workArrivalMs - ARRIVAL_BUFFER_MIN * 60000;
  const notMissed = (s) => s.leaveHouseMs >= now;

  const withTransit = routes
    .map((route) => {
      const steps = route.legs?.[0]?.steps ?? [];
      const summary = summarizeRoute(steps);
      return (
        summary && {
          route,
          summary,
          tight: getTightestTransfer(steps).minGap < MIN_TRANSFER_MIN,
        }
      );
    })
    .filter(Boolean);
  // Repairs only move departure earlier, so a missed route stays missed.
  const analyzed = withTransit.filter((a) => notMissed(a.summary));

  const clean = analyzed.filter((a) => !a.tight).map((a) => a.summary);
  const bestCleanLeave = Math.max(
    -Infinity,
    ...clean.filter(meetsBuffer).map((s) => s.leaveHouseMs),
  );
  // A repair keeps the arrival and moves departure earlier, so a tight route
  // can only win if it already leaves later than the best clean route and,
  // when some clean route meets the arrival buffer, meets it too.
  const worthRepairing = (s) =>
    s.leaveHouseMs > bestCleanLeave &&
    (bestCleanLeave === -Infinity || meetsBuffer(s));

  const repaired = await Promise.all(
    analyzed
      .filter((a) => a.tight && worthRepairing(a.summary))
      .map(async (a) => {
        try {
          const { steps, ok } = await enforceTransferBuffer(
            a.route,
            home,
            apiKey,
          );
          return ok ? summarizeRoute(steps) : null;
        } catch (err) {
          console.warn("Skipping route:", err.message);
          return null;
        }
      }),
  );

  const repairedOk = repaired.filter(Boolean);
  const repairedLive = repairedOk.filter(notMissed);
  const candidates = dedupe([...clean, ...repairedLive]);
  if (!candidates.length) {
    const missed =
      analyzed.length < withTransit.length ||
      repairedLive.length < repairedOk.length;
    return {
      ok: false,
      error: missed
        ? "too late: every viable route leaves before now"
        : "no viable route found",
    };
  }

  const buffered = candidates.filter(meetsBuffer);
  const pool = buffered.length ? buffered : candidates;
  // Leave as late as possible; on a tie, prefer the route that arrives earlier.
  pool.sort(
    (a, b) =>
      b.leaveHouseMs - a.leaveHouseMs || a.arriveWorkMs - b.arriveWorkMs,
  );

  const w = pool[0];
  const legText = w.legs
    .map((l) => `${l.line} from ${l.from} at ${fmtTime(toMs(l.departISO))}`)
    .join(", then ");

  return {
    ok: true,
    leaveAtISO: iso(w.leaveHouseMs),
    firstBoardISO: iso(w.firstDepartMs),
    arriveAtISO: iso(w.arriveWorkMs),
    route: w.lineNames,
    legs: w.legs,
    summary: `Take ${legText}. Arrive ${fmtTime(w.arriveWorkMs)}.`,
    arrivalBufferMet: buffered.length > 0,
    alternatives: pool.slice(1, 4).map((r) => ({
      route: r.lineNames,
      leaveAtISO: iso(r.leaveHouseMs),
      arriveAtISO: iso(r.arriveWorkMs),
    })),
  };
}

module.exports = {
  getBestCommuteOption,
  getTightestTransfer,
  summarizeRoute,
  parseWaypoint,
  pickBestPrefix,
};
