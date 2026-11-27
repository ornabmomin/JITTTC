import {
  TZ,
  MIN_TRANSFER_MIN,
  ARRIVAL_BUFFER_MIN,
  MAX_FIX_ITERATIONS,
  resolveConfig,
} from "./config.js";
import { fetchTransitRoutes } from "./google.js";
import {
  toMs,
  iso,
  getTightestTransfer,
  summarizeRoute,
  pickBestPrefix,
  dedupe,
} from "./route-analysis.js";

const fmtTime = (ms) =>
  new Date(ms).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: TZ,
  });

// Fix the tightest transfer repeatedly (max MAX_FIX_ITERATIONS) until all are OK.
const enforceTransferBuffer = async (route, home, apiKey) => {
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
};

// Returns { ok: true, ... } or { ok: false, error }. Throws on config/API errors.
export const getBestCommuteOption = async (
  workArrivalISO,
  locations = {},
  now = Date.now(),
) => {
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
};
