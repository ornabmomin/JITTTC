import {
  TZ,
  MIN_TRANSFER_MIN,
  ARRIVAL_BUFFER_MIN,
  MAX_FIX_ITERATIONS,
  resolveConfig,
} from "./config.js";
import { fetchTransitRoutes } from "./google.js";
import { applyAlerts } from "./alerts.js";
import {
  toMs,
  iso,
  getTightestTransfer,
  summarizeRoute,
  pickBestPrefix,
  pickBestSuffix,
  retimeRoute,
  dedupe,
} from "./route-analysis.js";

const MIN_MS = 60000;
const TRANSFER_MS = MIN_TRANSFER_MIN * MIN_MS;

export const fmtTime = (ms) =>
  new Date(ms).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: TZ,
  });

// A tight transfer at step i can be fixed from either side:
// - backward: re-plan home -> the boarding stop to get there earlier. Keeps
//   the arrival, moves the leave time earlier.
// - forward: keep everything up to the previous vehicle and catch a later
//   connection. Keeps the leave time, moves the arrival later. Google never
//   offers this itinerary itself, since it leaves no later and arrives later
//   than the tight one.
const fixBackward = (query, home) => async (steps, i) => {
  const { departureStop, departureTime } = steps[i].transitDetails.stopDetails;
  const alts = await query(
    home,
    { location: departureStop.location },
    { arrivalTime: iso(toMs(departureTime) - TRANSFER_MS) },
  );
  return pickBestPrefix(alts, steps.slice(i));
};

const fixForward = (query, work) => async (steps, i) => {
  const prev = steps.findLastIndex((s, j) => j < i && s.transitDetails);
  const { arrivalStop, arrivalTime } = steps[prev].transitDetails.stopDetails;
  const alts = await query(
    { location: arrivalStop.location },
    work,
    { departureTime: iso(toMs(arrivalTime) + TRANSFER_MS) },
  );
  return pickBestSuffix(alts, steps.slice(0, prev + 1));
};

// Applies `fix` to the tightest transfer until every transfer is clean.
// Returns { summary } on success, { missed: true } if the repaired route
// leaves before now, or null if it fails or can no longer win. Each fix only
// moves the leave earlier or the arrival later, so a route that has fallen
// out of contention never recovers and is dropped without more queries.
const enforceTransferBuffer = async (steps, fix, { now, canWin }) => {
  for (let attempt = 0; ; attempt++) {
    const { minGap, stepIndex } = getTightestTransfer(steps);
    if (minGap >= MIN_TRANSFER_MIN) return { summary: summarizeRoute(steps) };
    if (attempt === MAX_FIX_ITERATIONS) return null;
    steps = await fix(steps, stepIndex);
    if (!steps) return null;
    const summary = summarizeRoute(steps);
    if (summary.leaveHouseMs < now) return { missed: true };
    if (!canWin(summary)) return null;
  }
};

// The Google half: finds every route worth considering. Slow and billed, so
// the server caches the result and re-runs chooseCommute on it per request.
// -> { ok: true, deadlineMs, bufferedMs, candidates, latestLeaveMs }
//  | { ok: false, error }. Throws on config/API errors.
export const planCommute = async (
  workArrivalISO,
  locations = {},
  now = Date.now(),
) => {
  const { apiKey, home, work } = resolveConfig(locations);
  const deadlineMs = toMs(workArrivalISO);
  const bufferedMs = deadlineMs - ARRIVAL_BUFFER_MIN * MIN_MS;
  const meetsBuffer = (s) => s.arriveWorkMs <= bufferedMs;
  const notMissed = (s) => s.leaveHouseMs >= now;

  // Different tight routes often share a transfer, and so the same repair
  // query, so identical queries within one lookup are sent once.
  const memo = new Map();
  const query = (origin, destination, time) => {
    const key = JSON.stringify([origin, destination, time]);
    if (!memo.has(key))
      memo.set(key, fetchTransitRoutes(origin, destination, time, apiKey));
    return memo.get(key);
  };
  const fixes = [fixBackward(query, home), fixForward(query, work)];

  const evaluate = async (arrivalISO) => {
    const routes = await query(home, work, { arrivalTime: arrivalISO });
    const withTransit = routes
      .map((route) => {
        const steps = route.legs?.[0]?.steps ?? [];
        const summary = summarizeRoute(steps);
        return (
          summary && {
            steps,
            summary,
            tight: getTightestTransfer(steps).minGap < MIN_TRANSFER_MIN,
          }
        );
      })
      .filter(Boolean);
    // Repairs never make a route leave later, so a missed route stays missed.
    const live = withTransit.filter((a) => notMissed(a.summary));

    const clean = live.filter((a) => !a.tight).map((a) => a.summary);
    const bestCleanLeave = Math.max(
      -Infinity,
      ...clean.filter(meetsBuffer).map((s) => s.leaveHouseMs),
    );
    // A repaired route can only win if it still arrives by the deadline and,
    // when some clean route meets the arrival buffer, meets it too and leaves
    // later than the best of them.
    const canWin = (s) =>
      s.arriveWorkMs <= deadlineMs &&
      (bestCleanLeave === -Infinity ||
        (meetsBuffer(s) && s.leaveHouseMs > bestCleanLeave));

    const outcomes = await Promise.all(
      live
        .filter((a) => a.tight && canWin(a.summary))
        .flatMap((a) =>
          fixes.map((fix) =>
            enforceTransferBuffer(a.steps, fix, { now, canWin }).catch(
              (err) => {
                console.warn("Skipping route:", err.message);
                return null;
              },
            ),
          ),
        ),
    );

    return {
      candidates: dedupe([
        ...clean,
        ...outcomes.map((o) => o?.summary).filter(Boolean),
      ]),
      missed:
        live.length < withTransit.length || outcomes.some((o) => o?.missed),
    };
  };

  // Google returns the latest trip on each line arriving by the requested
  // time, so ask for the buffered time: a line whose last trip lands inside
  // the buffer then shows up as its previous trip rather than not at all.
  // If nothing works, fall back to the hard deadline.
  let { candidates, missed } = await evaluate(iso(bufferedMs));
  if (!candidates.length && bufferedMs !== deadlineMs) {
    const fallback = await evaluate(iso(deadlineMs));
    candidates = fallback.candidates;
    missed ||= fallback.missed;
  }
  if (!candidates.length) {
    return {
      ok: false,
      error: missed
        ? "too late: every viable route leaves before now"
        : "no viable route found",
    };
  }
  return {
    ok: true,
    deadlineMs,
    bufferedMs,
    candidates,
    latestLeaveMs: Math.max(...candidates.map((s) => s.leaveHouseMs)),
  };
};

// The cheap half: applies service alerts (when `alerts` is given: parsed,
// in effect now), re-times the planned routes with live predictions (when
// `live` is given) and picks the one that lets you leave latest as of `now`.
// -> { ok: true, ... } | { ok: false, error }
export const chooseCommute = (plan, { now = Date.now(), live = null, alerts = null } = {}) => {
  if (!plan.ok) return plan;
  const meetsBuffer = (s) => s.arriveWorkMs <= plan.bufferedMs;

  // Before re-timing: a delayed subway ride moves the rides before it
  // earlier, and live re-timing then finds vehicles for those. A ride with
  // live times (the subway's next trains) already shows the delay.
  const isLive = (ride) => !!live?.options(ride, now);
  let routes = alerts?.length
    ? plan.candidates.map((s) => applyAlerts(s, alerts, isLive))
    : plan.candidates;
  if (live) {
    // Keep each route at least as punctual as planned: one that met the
    // buffer must still meet it.
    routes = routes
      .map((s) =>
        retimeRoute(
          s,
          (ride) => live.options(ride, now),
          Math.max(s.arriveWorkMs, plan.bufferedMs),
        ),
      )
      .filter(Boolean);
    if (!routes.length) {
      return {
        ok: false,
        error: "no viable route found: live data shows every connection missed",
      };
    }
  }
  const candidates = dedupe(routes).filter((s) => s.leaveHouseMs >= now);
  if (!candidates.length) {
    return { ok: false, error: "too late: every viable route leaves before now" };
  }

  // A route through a closed stretch of subway is a last resort.
  const clear = candidates.filter((s) => !s.disrupted);
  const usable = clear.length ? clear : candidates;
  const buffered = usable.filter(meetsBuffer);
  const pool = buffered.length ? buffered : usable;
  // Leave as late as possible; on a tie, prefer the route that arrives earlier.
  pool.sort(
    (a, b) =>
      b.leaveHouseMs - a.leaveHouseMs || a.arriveWorkMs - b.arriveWorkMs,
  );

  const w = pool[0];
  const legs = w.legs.map((l) => ({ live: false, ...l }));
  const legText = legs
    .map(
      (l) =>
        `${l.line} from ${l.from} at ${fmtTime(toMs(l.departISO))}` +
        (l.change
          ? ` (change at ${l.change.at} to the next one, at ${fmtTime(toMs(l.change.departISO))})`
          : ""),
    )
    .join(", then ");
  // Each alert on the route once, with the line it was found on.
  const alertsOn = [
    ...new Map(legs.flatMap((l) => (l.alerts ?? []).map((a) => [a.id, { line: l.line, ...a }]))).values(),
  ];

  return {
    ok: true,
    leaveAtISO: iso(w.leaveHouseMs),
    firstBoardISO: iso(w.firstDepartMs),
    arriveAtISO: iso(w.arriveWorkMs),
    route: w.lineNames,
    legs,
    live: legs.some((l) => l.live),
    summary: [`Take ${legText}. Arrive ${fmtTime(w.arriveWorkMs)}.`, ...alertsOn.map((a) => a.text)].join(" "),
    arrivalBufferMet: buffered.length > 0,
    disrupted: !!w.disrupted,
    alerts: alertsOn,
    alternatives: pool.slice(1, 4).map((r) => ({
      route: r.lineNames,
      leaveAtISO: iso(r.leaveHouseMs),
      arriveAtISO: iso(r.arriveWorkMs),
    })),
  };
};

// Plan and choose in one go, on the schedule alone.
export const getBestCommuteOption = async (
  workArrivalISO,
  locations = {},
  now = Date.now(),
) => chooseCommute(await planCommute(workArrivalISO, locations, now), { now });
