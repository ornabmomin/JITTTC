// Run: node test.js   (or `node --test`). No network or API key needed;
// Google's Routes API is mocked and the clock is controlled.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";

// Must be set before the app modules load: src/config.js reads tuning values
// at import time, so those modules are imported dynamically further down.
Object.assign(process.env, {
  GOOGLE_API_KEY: "test",
  HOME_ADDRESS: "home",
  WORK_ADDRESS: "work",
  TZ: "UTC",
  MIN_TRANSFER_MIN: "4",
  DOOR_CUSHION_MIN: "2",
  ARRIVAL_BUFFER_MIN: "3",
  MAX_FIX_ITERATIONS: "3",
});

// ---- Clock ------------------------------------------------------------------
// Fixtures are all on one fixed day, so "now" must be pinned to make
// leave-time filtering and cache expiry deterministic.
const realNow = Date.now;
let clock = null;
Date.now = () => clock ?? realNow();

// ---- Fixture builders -------------------------------------------------------
const D = "2026-11-25T";
const at = (hms) => `${D}${hms}Z`;
const ms = (hms) => Date.parse(at(hms));
const isoAt = (hms) => new Date(ms(hms)).toISOString();
const DEADLINE = at("09:00:00");
const BUFFERED = isoAt("08:57:00"); // DEADLINE − ARRIVAL_BUFFER_MIN

// Stops get stable, unique coordinates so the mock can tell repair queries apart.
const stops = new Map();
const stop = (name) => {
  if (!stops.has(name)) {
    const latitude = 43 + stops.size / 1000;
    stops.set(name, { name, location: { latLng: { latitude, longitude: -79 } } });
  }
  return stops.get(name);
};
const stopAt = (waypoint) =>
  [...stops.values()].find(
    (s) => s.location.latLng.latitude === waypoint.location?.latLng?.latitude,
  )?.name;

const W = (s) => ({ travelMode: "WALK", staticDuration: `${s}s` });
const T = (dep, arr, line, from, to) => ({
  travelMode: "TRANSIT",
  transitDetails: {
    stopDetails: {
      departureTime: at(dep),
      arrivalTime: at(arr),
      departureStop: stop(from),
      arrivalStop: stop(to),
    },
    transitLine: { nameShort: line, vehicle: { type: "BUS" } },
    headsign: `To ${to}`,
  },
});
const route = (...steps) => ({ legs: [{ steps: steps.flat() }] });
const stepsOf = (r) => r.legs[0].steps;

// ---- Scenario routes (deadline 09:00, buffer => arrive by 08:57) -------------
// Clean, leaves 07:57, arrives 08:46.
const Z = route(W(60), T("08:00:00", "08:45:00", "Z", "Home Stop", "Office Stop"), W(60));
// Clean, leaves 08:12, arrives 08:51.
const N = route(W(60), T("08:15:00", "08:50:00", "N", "Home Stop", "Office Stop"), W(60));
// Tight: A lands at X 08:40, 1-min walk, B leaves X2 08:42 => 1-min gap.
// Leaves 08:16, arrives 08:53.
const R = route(
  W(120),
  T("08:20:00", "08:40:00", "A", "Home Stop", "X"),
  W(60),
  T("08:42:00", "08:50:00", "B", "X2", "Office Stop"),
  W(180),
);
// Same tail as R but a different first bus.
const R2 = route(
  W(60),
  T("08:22:00", "08:40:00", "A2", "Home Stop", "X"),
  W(60),
  T("08:42:00", "08:50:00", "B", "X2", "Office Stop"),
  W(180),
);
// Like R but arrives 08:59: misses the 3-min arrival buffer.
const R_LATE = route(
  W(120),
  T("08:20:00", "08:40:00", "A", "Home Stop", "X"),
  W(60),
  T("08:42:00", "08:56:00", "B", "X2", "Office Stop"),
  W(180),
);

// Candidate first halves for repairing R (must reach X2 by 08:38).
// C: clean junction, but leaves earliest (08:01). Google lists it first.
const ALT_C = route(W(120), T("08:05:00", "08:30:00", "C", "Home Stop", "X2"), W(30));
// E→F: leaves 08:14 but has its own 0.5-min transfer.
const ALT_EF = route(
  W(60),
  T("08:17:00", "08:30:00", "E", "Home Stop", "Y"),
  W(30),
  T("08:31:00", "08:36:00", "F", "Y2", "X2"),
  W(30),
);
// D: clean and leaves 08:12. The right answer.
const ALT_D = route(W(60), T("08:15:00", "08:35:00", "D", "Home Stop", "X2"), W(30));

// ---- Google mock ------------------------------------------------------------
const google = { calls: [], handler: () => [] };
const httpError = (status, json) => ({ httpStatus: status, json });
// main: routes for home->work.
// repairs: { stopName: routes } for backward repairs (home -> boarding stop).
// forwards: { stopName: routes } for forward repairs (alighting stop -> work).
const scenario =
  (main, repairs = {}, forwards = {}) =>
  (body) =>
    stopAt(body.origin)
      ? forwards[stopAt(body.origin)] ?? []
      : stopAt(body.destination)
        ? repairs[stopAt(body.destination)] ?? []
        : main;
const mockGoogle = (handler) => {
  google.calls = [];
  google.handler = typeof handler === "function" ? handler : scenario(handler);
};
const repairCalls = () => google.calls.filter((c) => stopAt(c.body.destination));
const forwardCalls = () => google.calls.filter((c) => stopAt(c.body.origin));
const mainCalls = () => google.calls.filter((c) => !stopAt(c.body.origin) && !stopAt(c.body.destination));

globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  google.calls.push({ url, headers: opts.headers, body, signal: opts.signal });
  const out = await google.handler(body);
  if (out?.httpStatus) {
    return {
      ok: false,
      status: out.httpStatus,
      json: async () => {
        if (out.json === undefined) throw new SyntaxError("Unexpected token <");
        return out.json;
      },
    };
  }
  return { ok: true, status: 200, json: async () => ({ routes: out }) };
};

const { parseWaypoint } = await import("./src/config.js");
const { getTightestTransfer, summarizeRoute, pickBestPrefix, pickBestSuffix } = await import("./src/route-analysis.js");
const { getBestCommuteOption } = await import("./src/commute.js");
const { createServer, CACHE_TTL_MS, ERROR_CACHE_TTL_MS } = await import("./src/server.js");

const best = (main, { now = ms("07:30:00"), arrive = DEADLINE, locations } = {}) => {
  if (main !== undefined) mockGoogle(main);
  return getBestCommuteOption(arrive, locations, now);
};

// =============================================================================
describe("parseWaypoint", () => {
  it("parses lat,lng (with whitespace and negatives) into a latLng waypoint", () => {
    assert.deepEqual(parseWaypoint("10.5, -20.5"), {
      location: { latLng: { latitude: 10.5, longitude: -20.5 } },
    });
    assert.deepEqual(parseWaypoint("  -43 ,79  "), {
      location: { latLng: { latitude: -43, longitude: 79 } },
    });
  });

  it("treats anything else as an address", () => {
    assert.deepEqual(parseWaypoint("1 Main St"), { address: "1 Main St" });
    assert.deepEqual(parseWaypoint("Unit 5, 10 King St"), { address: "Unit 5, 10 King St" });
    assert.deepEqual(parseWaypoint("1,2,3"), { address: "1,2,3" });
  });

  it("returns null for empty or non-string input", () => {
    for (const v of ["", "   ", undefined, null, 42, {}]) assert.equal(parseWaypoint(v), null);
  });
});

describe("getTightestTransfer", () => {
  it("reports no transfer for empty, walk-only and single-vehicle routes", () => {
    const none = { minGap: Infinity, stepIndex: -1 };
    assert.deepEqual(getTightestTransfer([]), none);
    assert.deepEqual(getTightestTransfer([W(600)]), none);
    assert.deepEqual(getTightestTransfer(stepsOf(Z)), none);
  });

  it("measures the gap including the walk between vehicles", () => {
    // A arrives 08:40, 60s walk, B departs 08:42
    assert.deepEqual(getTightestTransfer(stepsOf(R)), { minGap: 1, stepIndex: 3 });
  });

  it("sums a walk split across many navigation steps", () => {
    const steps = [
      T("08:00:00", "08:10:00", "A", "s1", "s2"),
      W(60), W(60), W(60),
      T("08:15:00", "08:20:00", "B", "s3", "s4"),
    ];
    assert.deepEqual(getTightestTransfer(steps), { minGap: 2, stepIndex: 4 });
  });

  it("picks the tightest of several transfers", () => {
    const steps = [
      T("08:00:00", "08:10:00", "A", "s1", "s2"),
      T("08:15:00", "08:20:00", "B", "s2", "s3"), // 5-min gap
      W(120),
      T("08:24:00", "08:30:00", "C", "s4", "s5"), // 2-min gap
      T("08:40:00", "08:50:00", "D", "s5", "s6"), // 10-min gap
    ];
    assert.deepEqual(getTightestTransfer(steps), { minGap: 2, stepIndex: 3 });
  });

  it("reports impossible connections as negative gaps", () => {
    const steps = [T("08:00:00", "08:10:00", "A", "s1", "s2"), W(300), T("08:12:00", "08:20:00", "B", "s3", "s4")];
    assert.equal(getTightestTransfer(steps).minGap, -3);
  });

  it("treats a step with no staticDuration as zero time", () => {
    const steps = [T("08:00:00", "08:10:00", "A", "s1", "s2"), { travelMode: "WALK" }, T("08:15:00", "08:20:00", "B", "s3", "s4")];
    assert.equal(getTightestTransfer(steps).minGap, 5);
  });
});

describe("summarizeRoute", () => {
  it("returns null for routes without transit", () => {
    assert.equal(summarizeRoute([W(900)]), null);
    assert.equal(summarizeRoute([]), null);
  });

  it("computes leave (first departure − walk − door cushion) and arrival (last arrival + walk)", () => {
    const s = summarizeRoute(stepsOf(R));
    assert.equal(s.leaveHouseMs, ms("08:16:00")); // 08:20 − 2 min walk − 2 min cushion
    assert.equal(s.firstDepartMs, ms("08:20:00"));
    assert.equal(s.arriveWorkMs, ms("08:53:00")); // 08:50 + 3 min walk
    assert.equal(s.lineNames, "A → B");
    assert.deepEqual(s.legs[1], {
      line: "B",
      vehicle: "BUS",
      headsign: "To Office Stop",
      from: "X2",
      departISO: at("08:42:00"),
      to: "Office Stop",
      arriveISO: at("08:50:00"),
    });
  });

  it("falls back to the long line name, then '?'", () => {
    const named = T("08:00:00", "08:10:00", "x", "a", "b");
    named.transitDetails.transitLine = { name: "Lakeshore West" };
    const anon = T("08:15:00", "08:20:00", "x", "b", "c");
    delete anon.transitDetails.transitLine;
    assert.equal(summarizeRoute([named, anon]).lineNames, "Lakeshore West → ?");
  });
});

describe("pickBestPrefix", () => {
  const tail = stepsOf(R).slice(3); // from bus B onward

  it("prefers a clean splice over a later-leaving tight one, and the latest clean one over Google's first", () => {
    const steps = pickBestPrefix([ALT_C, ALT_EF, ALT_D], tail);
    assert.equal(summarizeRoute(steps).lineNames, "D → B");
    assert.equal(summarizeRoute(steps).leaveHouseMs, ms("08:12:00"));
  });

  it("falls back to the latest-leaving tight splice when none are clean", () => {
    const tightLater = route(W(60), T("08:18:00", "08:31:00", "E2", "Home Stop", "Y"), W(30), T("08:32:00", "08:36:00", "F2", "Y2", "X2"), W(30));
    const steps = pickBestPrefix([ALT_EF, tightLater], tail);
    assert.equal(summarizeRoute(steps).lineNames, "E2 → F2 → B");
  });

  it("returns null when there is nothing usable", () => {
    assert.equal(pickBestPrefix([], tail), null);
    assert.equal(pickBestPrefix([{}, { legs: [] }, route()], tail), null);
  });
});

describe("pickBestSuffix", () => {
  const head = stepsOf(R).slice(0, 2); // walk + bus A, landing at X 08:40

  it("prefers a clean splice, then the earliest arrival", () => {
    const tightEarly = route(W(60), T("08:41:30", "08:48:00", "B1", "X2", "Office Stop")); // 0.5-min gap
    const cleanLate = route(W(60), T("08:52:00", "08:58:00", "B3", "X2", "Office Stop"));
    const cleanEarly = route(W(60), T("08:47:00", "08:54:00", "B2", "X2", "Office Stop"));
    const steps = pickBestSuffix([tightEarly, cleanLate, cleanEarly], head);
    assert.equal(summarizeRoute(steps).lineNames, "A → B2");
    assert.equal(summarizeRoute(steps).leaveHouseMs, ms("08:16:00")); // unchanged
  });

  it("accepts walking the rest of the way", () => {
    const steps = pickBestSuffix([route(W(600))], head);
    assert.equal(summarizeRoute(steps).lineNames, "A");
    assert.equal(summarizeRoute(steps).arriveWorkMs, ms("08:50:00"));
  });

  it("returns null when there is nothing usable", () => {
    assert.equal(pickBestSuffix([{}, route()], head), null);
  });
});

describe("WALK_TIME_FACTOR", () => {
  it("scales every walk: to the first stop, between vehicles, and to the door", () => {
    // Fresh process: config is read at import.
    const script = `
      const { summarizeRoute, getTightestTransfer } = await import("./src/route-analysis.js");
      const steps = ${JSON.stringify(stepsOf(R))};
      console.log(JSON.stringify({ ...summarizeRoute(steps), gap: getTightestTransfer(steps).minGap }));
    `;
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, WALK_TIME_FACTOR: "1.5" },
      encoding: "utf8",
    });
    assert.equal(out.status, 0, out.stderr);
    const r = JSON.parse(out.stdout);
    assert.equal(r.leaveHouseMs, ms("08:15:00")); // 08:20 − 3 min walk − 2 min cushion
    assert.equal(r.arriveWorkMs, ms("08:54:30")); // 08:50 + 4.5 min walk
    assert.equal(r.gap, 0.5); // 08:42 − (08:40 + 1.5 min walk)
  });
});

// =============================================================================
describe("getBestCommuteOption: requests", () => {
  it("sends a well-formed Routes API request, asking to arrive by the buffered time", async () => {
    await best([Z], { locations: { origin: "43.65,-79.38", destination: "1 Main St" } });
    const [call] = google.calls;
    assert.equal(call.url, "https://routes.googleapis.com/directions/v2:computeRoutes");
    assert.equal(call.headers["X-Goog-Api-Key"], "test");
    assert.match(call.headers["X-Goog-FieldMask"], /transitDetails/);
    assert.doesNotMatch(call.headers["X-Goog-FieldMask"], /startLocation/);
    assert.ok(call.signal instanceof AbortSignal, "requests must have a timeout");
    assert.deepEqual(call.body, {
      origin: { location: { latLng: { latitude: 43.65, longitude: -79.38 } } },
      destination: { address: "1 Main St" },
      travelMode: "TRANSIT",
      arrivalTime: BUFFERED,
      computeAlternativeRoutes: true,
    });
  });

  it("falls back to the hard deadline when nothing arrives by the buffered time", async () => {
    // Google only knows a trip landing at 08:58, inside the buffer.
    const late = route(W(60), T("08:40:00", "08:56:00", "Late", "Home Stop", "Office Stop"), W(120));
    const r = await best((body) => (body.arrivalTime === BUFFERED ? [] : [late]));
    assert.equal(r.route, "Late");
    assert.equal(r.arrivalBufferMet, false);
    assert.deepEqual(google.calls.map((c) => c.body.arrivalTime), [BUFFERED, isoAt("09:00:00")]);
  });

  it("doesn't fall back when the buffered query finds a route", async () => {
    await best([Z]);
    assert.equal(google.calls.length, 1);
  });

  it("defaults origin/destination to HOME_ADDRESS / WORK_ADDRESS", async () => {
    await best([Z]);
    assert.deepEqual(google.calls[0].body.origin, { address: "home" });
    assert.deepEqual(google.calls[0].body.destination, { address: "work" });
  });

  it("fails fast without an API key or locations", async (t) => {
    t.after(() => Object.assign(process.env, { GOOGLE_API_KEY: "test", HOME_ADDRESS: "home" }));
    mockGoogle([Z]);
    delete process.env.GOOGLE_API_KEY;
    await assert.rejects(best(), /GOOGLE_API_KEY is not set/);
    process.env.GOOGLE_API_KEY = "test";
    delete process.env.HOME_ADDRESS;
    await assert.rejects(best(), /origin and destination are required/);
    assert.equal(google.calls.length, 0);
  });

  it("surfaces Google's error message, even when the body isn't JSON", async () => {
    await assert.rejects(best(() => httpError(403, { error: { message: "API key not valid" } })), {
      message: "Routes API 403: API key not valid",
    });
    await assert.rejects(best(() => httpError(502)), { message: "Routes API 502: unknown error" });
  });

  it("retries transient failures (5xx, 429, network) once", async () => {
    for (const fail of [() => httpError(503), () => httpError(429), () => { throw new TypeError("fetch failed"); }]) {
      let n = 0;
      const r = await best(() => (n++ === 0 ? fail() : [Z]));
      assert.equal(r.route, "Z");
      assert.equal(google.calls.length, 2);
    }
  });

  it("doesn't retry client errors or timeouts", async () => {
    await assert.rejects(best(() => httpError(400, { error: { message: "bad" } })), /400/);
    assert.equal(google.calls.length, 1);
    const timeout = () => { throw new DOMException("timed out", "TimeoutError"); };
    await assert.rejects(best(timeout), { name: "TimeoutError" });
    assert.equal(google.calls.length, 1);
  });
});

describe("getBestCommuteOption: choosing a route", () => {
  it("picks the route that leaves latest and formats the result", async () => {
    const r = await best([Z, N]);
    assert.equal(r.ok, true);
    assert.equal(r.route, "N");
    assert.equal(r.leaveAtISO, isoAt("08:12:00"));
    assert.equal(r.firstBoardISO, isoAt("08:15:00"));
    assert.equal(r.arriveAtISO, isoAt("08:51:00"));
    assert.equal(r.summary, "Take N from Home Stop at 8:15 AM. Arrive 8:51 AM.");
    assert.equal(r.arrivalBufferMet, true);
    assert.deepEqual(r.alternatives, [
      { route: "Z", leaveAtISO: isoAt("07:57:00"), arriveAtISO: isoAt("08:46:00") },
    ]);
  });

  it("breaks leave-time ties by earlier arrival", async () => {
    const slow = route(W(60), T("08:23:00", "08:49:00", "Slow", "Home Stop", "Office Stop"), W(60)); // leave 08:20, arrive 08:50
    const fast = route(W(120), T("08:24:00", "08:44:00", "Fast", "Home Stop", "Office Stop"), W(60)); // leave 08:20, arrive 08:45
    assert.equal((await best([slow, fast])).route, "Fast");
    assert.equal((await best([fast, slow])).route, "Fast");
  });

  it("prefers routes that meet the arrival buffer", async () => {
    const late = route(W(60), T("08:40:00", "08:56:00", "Late", "Home Stop", "Office Stop"), W(120)); // arrives 08:58
    const r = await best([late, Z]);
    assert.equal(r.route, "Z");
    assert.equal(r.arrivalBufferMet, true);
  });

  it("counts arriving exactly at the buffer as meeting it", async () => {
    const onTheDot = route(W(60), T("08:40:00", "08:55:00", "Dot", "Home Stop", "Office Stop"), W(120)); // arrives 08:57:00
    const r = await best([onTheDot, Z]);
    assert.equal(r.route, "Dot");
    assert.equal(r.arrivalBufferMet, true);
  });

  it("falls back to buffer-missing routes, and says so", async () => {
    const late = route(W(60), T("08:40:00", "08:56:00", "Late", "Home Stop", "Office Stop"), W(120));
    const r = await best([late]);
    assert.equal(r.route, "Late");
    assert.equal(r.arrivalBufferMet, false);
  });

  it("ignores walk-only routes", async () => {
    assert.equal((await best([route(W(1800)), Z])).route, "Z");
    assert.deepEqual(await best([route(W(1800))]), { ok: false, error: "no viable route found" });
    assert.deepEqual(await best([]), { ok: false, error: "no viable route found" });
  });

  it("lists at most three alternatives, latest-leaving first", async () => {
    const routes = ["08:10", "08:15", "08:20", "08:25", "08:30"].map((t, i) =>
      route(W(60), T(`${t}:00`, "08:50:00", `L${i + 1}`, "Home Stop", "Office Stop"), W(60)),
    );
    const r = await best(routes);
    assert.equal(r.route, "L5");
    assert.deepEqual(r.alternatives.map((a) => a.route), ["L4", "L3", "L2"]);
  });

  it("removes duplicate trips from the alternatives", async () => {
    const r = await best([Z, N, Z, N]);
    assert.equal(r.route, "N");
    assert.deepEqual(r.alternatives.map((a) => a.route), ["Z"]);
  });
});

describe("getBestCommuteOption: repairing tight transfers", () => {
  it("re-plans the first half to reach the transfer stop in time, using the best alternative", async () => {
    const r = await best(scenario([Z, R], { X2: [ALT_C, ALT_EF, ALT_D] }));
    assert.equal(r.route, "D → B");
    assert.equal(r.leaveAtISO, isoAt("08:12:00"));
    assert.equal(r.arriveAtISO, isoAt("08:53:00")); // the tail is unchanged
    assert.equal(r.summary, "Take D from Home Stop at 8:15 AM, then B from X2 at 8:42 AM. Arrive 8:53 AM.");
    assert.deepEqual(r.alternatives.map((a) => a.route), ["Z"]);

    const [repair, ...rest] = repairCalls();
    assert.equal(rest.length, 0);
    assert.deepEqual(repair.body.origin, { address: "home" });
    assert.deepEqual(repair.body.destination, { location: stop("X2").location });
    assert.equal(repair.body.arrivalTime, isoAt("08:38:00")); // B's departure − MIN_TRANSFER_MIN
  });

  it("keeps repairing until every transfer is clean", async () => {
    // First repair introduces its own tight G→H transfer, which the second fixes.
    const viaQ = route(W(60), T("08:10:00", "08:30:00", "G", "Home Stop", "Q"), W(30), T("08:31:00", "08:36:00", "H", "Q2", "X2"), W(30));
    const toQ2 = route(W(60), T("08:05:00", "08:25:00", "K", "Home Stop", "Q2"), W(30));
    const r = await best(scenario([R], { X2: [viaQ], Q2: [toQ2] }));
    assert.equal(r.route, "K → H → B");
    assert.equal(r.leaveAtISO, isoAt("08:02:00"));
    assert.deepEqual(repairCalls().map((c) => c.body.arrivalTime), [isoAt("08:38:00"), isoAt("08:27:00")]);
  });

  it("gives up after MAX_FIX_ITERATIONS and drops the route", async () => {
    // Every repair arrives in time but brings its own tight transfer further back.
    const repairs = {};
    let target = "X2";
    let by = ms("08:38:00"); // B's departure − MIN_TRANSFER_MIN
    for (let k = 1; k <= 5; k++) {
      const t = (min) => new Date(by - min * 60000).toISOString().slice(11, 19);
      repairs[target] = [route(W(60), T(t(15), t(3), `H${k}`, "Home Stop", `P${k}`), W(30), T(t(2), t(1), `J${k}`, `P${k}b`, target), W(30))];
      target = `P${k}b`;
      by -= 6 * 60000; // J departs at by − 2 min, so the next repair must arrive by − 6 min
    }
    const r = await best(scenario([R], repairs));
    assert.deepEqual(r, { ok: false, error: "no viable route found" });
    assert.equal(new Set(repairCalls().map((c) => stopAt(c.body.destination))).size, 3);
  });

  it("asks Google the same repair question only once per lookup", async () => {
    const stillTight = route(W(60), T("08:20:00", "08:40:30", "M", "Home Stop", "X2")); // 1.5-min gap
    const r = await best(scenario([R], { X2: [stillTight] }));
    assert.deepEqual(r, { ok: false, error: "no viable route found" });
    assert.equal(repairCalls().length, 1);
  });

  it("stops repairing once the route can no longer beat the best clean one", async () => {
    const clean = route(W(60), T("08:11:00", "08:50:00", "Clean", "Home Stop", "Office Stop"), W(60)); // leaves 08:08
    // First repair leaves 08:07 (already behind 08:08) and is itself tight.
    const viaQ = route(W(60), T("08:10:00", "08:30:00", "G", "Home Stop", "Q"), W(30), T("08:31:00", "08:36:00", "H", "Q2", "X2"), W(30));
    const r = await best(scenario([clean, R], { X2: [viaQ], Q2: [ALT_D] }));
    assert.equal(r.route, "Clean");
    assert.equal(repairCalls().length, 1, "no second repair for a route that can't win");
  });

  it("drops the route when the repair query finds nothing", async () => {
    assert.equal((await best(scenario([Z, R], { X2: [] }))).route, "Z");
    assert.equal(repairCalls().length, 1);
  });

  it("skips a route whose repair query fails, keeping the others", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const r = await best((body) => {
      if (body.origin.location || body.destination.location) throw new Error("socket hang up");
      return [Z, R];
    });
    assert.equal(r.route, "Z");
    assert.deepEqual(warn.mock.calls[0].arguments, ["Skipping route:", "socket hang up"]);
  });

  it("doesn't repair a tight route that can't beat the best clean one", async () => {
    const cleanLater = route(W(60), T("08:30:00", "08:50:00", "Later", "Home Stop", "Office Stop"), W(60)); // leaves 08:27
    assert.equal((await best([cleanLater, R])).route, "Later");
    assert.equal(repairCalls().length, 0);
  });

  it("doesn't repair a tight route that misses the buffer when a clean one meets it", async () => {
    const r = await best(scenario([Z, R_LATE], { X2: [ALT_D] }));
    assert.equal(r.route, "Z");
    assert.equal(repairCalls().length, 0);
  });

  it("still repairs a buffer-missing tight route when nothing meets the buffer", async () => {
    const r = await best(scenario([R_LATE], { X2: [ALT_D] }));
    assert.equal(r.route, "D → B");
    assert.equal(r.arrivalBufferMet, false);
    assert.equal(repairCalls().length, 1);
  });

  it("dedupes tight routes that repair into the same trip, with one shared query", async () => {
    const r = await best(scenario([Z, R, R2], { X2: [ALT_D] }));
    assert.equal(r.route, "D → B");
    assert.deepEqual(r.alternatives.map((a) => a.route), ["Z"]);
    assert.equal(repairCalls().length, 1);
  });
});

describe("getBestCommuteOption: catching a later connection", () => {
  // From X (where bus A lands at 08:40), a B that leaves 4+ min later.
  const LATER_B = route(W(60), T("08:46:00", "08:53:00", "B", "X2", "Office Stop"), W(180)); // arrive 08:56

  it("keeps the leave time and takes a later connection when it still arrives in time", async () => {
    const r = await best(scenario([Z, R], { X2: [ALT_D] }, { X: [LATER_B] }));
    assert.equal(r.route, "A → B");
    assert.equal(r.leaveAtISO, isoAt("08:16:00")); // R's own leave time, not D's 08:12
    assert.equal(r.arriveAtISO, isoAt("08:56:00"));
    assert.equal(r.arrivalBufferMet, true);
    assert.deepEqual(r.alternatives.map((a) => a.route), ["D → B", "Z"]);

    const [fwd, ...rest] = forwardCalls();
    assert.equal(rest.length, 0);
    assert.deepEqual(fwd.body.origin, { location: stop("X").location });
    assert.deepEqual(fwd.body.destination, { address: "work" });
    assert.equal(fwd.body.departureTime, isoAt("08:44:00")); // A's arrival + MIN_TRANSFER_MIN
    assert.equal(fwd.body.arrivalTime, undefined);
  });

  it("can finish on foot", async () => {
    const r = await best(scenario([R], {}, { X: [route(W(900))] })); // 08:40 + 15 min
    assert.equal(r.route, "A");
    assert.equal(r.arriveAtISO, isoAt("08:55:00"));
  });

  it("loses to re-planning the start when the later connection misses the buffer", async () => {
    const tooLate = route(W(60), T("08:50:00", "08:56:00", "B", "X2", "Office Stop"), W(120)); // arrive 08:58
    const r = await best(scenario([Z, R], { X2: [ALT_D] }, { X: [tooLate] }));
    assert.equal(r.route, "D → B");
  });

  it("is dropped when it would arrive after the deadline", async () => {
    const afterDeadline = route(W(60), T("08:55:00", "09:05:00", "B", "X2", "Office Stop"));
    const r = await best(scenario([R], {}, { X: [afterDeadline] }));
    assert.deepEqual(r, { ok: false, error: "no viable route found" });
  });
});

describe("getBestCommuteOption: leave times in the past", () => {
  it("never suggests a route that has already left, even as an alternative", async () => {
    // At 08:10: Z (07:57) has gone; R's only repair (C, leaves 08:01) has gone too.
    const r = await best(scenario([Z, R, N], { X2: [ALT_C] }), { now: ms("08:10:00") });
    assert.equal(r.route, "N");
    assert.deepEqual(r.alternatives, []);
  });

  it("doesn't spend a repair query on a route that has already left", async () => {
    const r = await best(scenario([R], { X2: [ALT_D] }), { now: ms("08:17:00") });
    assert.equal(repairCalls().length, 0);
    assert.match(r.error, /too late/);
  });

  it("explains when it's too late rather than reporting no route", async () => {
    assert.deepEqual(await best([Z], { now: ms("09:30:00") }), {
      ok: false,
      error: "too late: every viable route leaves before now",
    });
    // ...including when the only fix for a tight route leaves in the past
    const r = await best(scenario([R], { X2: [ALT_C] }), { now: ms("08:10:00") });
    assert.match(r.error, /too late/);
  });

  it("allows leaving exactly now", async () => {
    assert.equal((await best([N], { now: ms("08:12:00") })).route, "N");
  });
});

describe("getBestCommuteOption: realistic multi-route response", () => {
  // Real response shape with anonymised stops; timings preserved.
  const endA = [8, 30, 387, 57, 15, 9, 11, 72, 77].map(W);
  const endC = [4, 88, 9, 11, 72, 77].map(W);
  const transferWalk = [47, 18, 15, 46, 39, 22].map(W);
  const ROUTES = [
    route(W(52), W(64), T("12:45:22", "13:08:52", "10A", "Maple & 1st", "Oak & 5th"), W(15), W(42), T("13:14:11", "13:28:13", "20", "5th & Oak", "5th & Pine"), endA),
    route(W(52), W(64), T("12:45:22", "12:55:00", "10A", "Maple & 1st", "Maple Stn"), W(15), W(53), T("13:01:21", "13:09:03", "2", "Maple", "Central"), W(44), W(133), W(36), T("13:20:15", "13:31:06", "30", "Pine & 2nd", "Hillside"), endC),
    route(W(84), T("12:41:55", "12:59:19", "40", "1st & Maple", "Westgate"), W(16), W(73), T("13:04:35", "13:09:35", "1", "Westgate", "Library"), transferWalk, T("13:19:09", "13:31:06", "30", "Library Stn", "Hillside"), endC),
    route(W(52), W(64), T("12:36:22", "12:59:52", "10A", "Maple & 1st", "Oak & 5th"), W(15), W(42), T("13:08:11", "13:22:13", "20", "5th & Oak", "5th & Pine"), endA),
    route(W(84), T("12:38:54", "12:58:54", "50", "1st & Maple", "Southgate"), W(33), W(8), W(9), W(27), T("13:05:48", "13:12:06", "1", "Southgate", "Library"), transferWalk, T("13:19:09", "13:31:06", "30", "Library Stn", "Hillside"), endC),
    route(W(122), W(311), W(25), T("12:48:41", "12:59:51", "60", "Market & Cedar", "Southgate"), W(33), W(8), W(9), W(27), T("13:05:48", "13:12:06", "1", "Southgate", "Library"), transferWalk, T("13:19:09", "13:31:06", "30", "Library Stn", "Hillside"), endC),
  ];

  it("picks 10A → 2 → 30 without any repair queries", async () => {
    const r = await best(ROUTES, { arrive: at("13:40:00"), now: ms("12:00:00") });
    assert.equal(r.route, "10A → 2 → 30");
    assert.equal(r.leaveAtISO, "2026-11-25T12:41:26.000Z");
    assert.equal(r.legs[0].from, "Maple & 1st");
    assert.equal(r.summary, "Take 10A from Maple & 1st at 12:45 PM, then 2 from Maple at 1:01 PM, then 30 from Pine & 2nd at 1:20 PM. Arrive 1:35 PM.");
    assert.equal(google.calls.length, 1, "tight routes that can't win should not trigger re-queries");
  });
});

// =============================================================================
describe("HTTP server", () => {
  let server, base;
  const EPOCH = ms("09:00:00") / 1000;
  const get = (path) =>
    new Promise((resolve, reject) =>
      http
        .get(base + path, (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], body: JSON.parse(b) }));
        })
        .on("error", reject),
    );
  const commute = async (qs = `arrive=${EPOCH}`) => (await get(`/commute?${qs}`)).body;
  const advance = (msDelta) => (clock += msDelta);

  beforeEach(async () => {
    clock = ms("08:00:00");
    mockGoogle([Z, N]); // best: N, leaves 08:12
    server = createServer().listen(0);
    await once(server, "listening");
    base = `http://localhost:${server.address().port}`;
  });
  afterEach(() => {
    server.close();
    clock = null;
  });

  it("serves /health and JSON 404s", async () => {
    assert.deepEqual(await get("/health"), { status: 200, type: "application/json", body: { status: "ok" } });
    assert.deepEqual(await get("/nope"), { status: 404, type: "application/json", body: { ok: false, error: "not found" } });
  });

  it("rejects a missing or invalid ?arrive= with HTTP 200 and ok:false, without calling Google", async () => {
    for (const qs of ["", "arrive=", "arrive=garbage", "arrive=123"]) {
      const { status, body } = await get(`/commute?${qs}`);
      assert.equal(status, 200);
      assert.equal(body.ok, false);
      assert.match(body.error, /arrive/);
    }
    assert.equal(google.calls.length, 0);
  });

  it("accepts epoch seconds, epoch ms and ISO 8601 (with offsets) as the same arrival", async () => {
    for (const arrive of [EPOCH, EPOCH * 1000, encodeURIComponent(DEADLINE), encodeURIComponent("2026-11-25T04:00:00-05:00")]) {
      const r = await commute(`arrive=${arrive}`);
      assert.equal(r.ok, true, `arrive=${arrive}`);
    }
    assert.equal(google.calls.length, 1, "all formats should share one cache entry");
    assert.equal(google.calls[0].body.arrivalTime, BUFFERED);
  });

  it("adds a live leaveInMin countdown, even to cached responses", async () => {
    assert.equal((await commute()).leaveInMin, 12);
    advance(2 * 60000);
    assert.equal((await commute()).leaveInMin, 10);
    advance(30000);
    assert.equal((await commute()).leaveInMin, 9, "rounds down: 9.5 min means leave in 9");
    assert.equal(google.calls.length, 1);
  });

  it("caches successes for CACHE_TTL_MS", async () => {
    await commute();
    advance(CACHE_TTL_MS - 1);
    await commute();
    assert.equal(google.calls.length, 1);
    advance(1);
    await commute();
    assert.equal(google.calls.length, 2);
  });

  it("re-fetches early once the cached leave time has passed", async () => {
    clock = ms("08:11:00");
    assert.equal((await commute()).route, "N");
    advance(61000); // 08:12:01: N has left, though the TTL hasn't expired
    const r = await commute();
    assert.equal(mainCalls().filter((c) => c.body.arrivalTime === BUFFERED).length, 2);
    assert.match(r.error, /too late/); // the mock still only offers Z and N
  });

  it("bypasses (and refreshes) the cache with ?refresh=1", async () => {
    await commute();
    await commute(`arrive=${EPOCH}&refresh=1`);
    assert.equal(google.calls.length, 2);
    await commute();
    assert.equal(google.calls.length, 2);
  });

  it("passes origin/destination through and caches them separately", async () => {
    await commute();
    await commute(`arrive=${EPOCH}&origin=${encodeURIComponent("123 Example Ave")}&destination=12.34,-56.78`);
    assert.equal(google.calls.length, 2);
    assert.deepEqual(google.calls[1].body.origin, { address: "123 Example Ave" });
    assert.deepEqual(google.calls[1].body.destination, { location: { latLng: { latitude: 12.34, longitude: -56.78 } } });
    await commute();
    assert.equal(google.calls.length, 2, "default locations still cached");
  });

  it("shares one upstream lookup between concurrent identical requests", async () => {
    mockGoogle(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return [Z, N];
    });
    const results = await Promise.all([commute(), commute(), commute()]);
    assert.equal(google.calls.length, 1);
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(results[0], results[2]);
  });

  it("caches upstream failures briefly, then retries", async (t) => {
    t.mock.method(console, "error", () => {});
    mockGoogle(() => httpError(502)); // non-JSON gateway page
    const failed = await commute();
    assert.equal(failed.ok, false);
    assert.match(failed.error, /Routes API 502/);
    const calls = google.calls.length;

    advance(ERROR_CACHE_TTL_MS - 1);
    assert.equal((await commute()).ok, false);
    assert.equal(google.calls.length, calls, "failure should be served from cache");

    google.handler = scenario([Z, N]); // Google recovers
    advance(1);
    assert.equal((await commute()).ok, true);
    assert.equal(google.calls.length, calls + 1);
  });

  it("caches 'no viable route' answers briefly too", async () => {
    mockGoogle([]);
    assert.equal((await commute()).error, "no viable route found");
    const calls = google.calls.length;
    await commute();
    assert.equal(google.calls.length, calls);
  });

  it("drops alternatives that have left from cached responses", async () => {
    // Best N leaves 08:12, alternative Z leaves 07:57.
    clock = ms("07:56:00");
    assert.deepEqual((await commute()).alternatives.map((a) => a.route), ["Z"]);
    advance(2 * 60000); // 07:58, still cached
    assert.deepEqual((await commute()).alternatives, []);
    assert.equal(google.calls.length, 1);
  });
});
