// Run: node test.js   (or `node --test`). No network or API key needed;
// Google's Routes API is mocked and the clock is controlled.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";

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
const { getTightestTransfer, summarizeRoute, pickBestPrefix, pickBestSuffix, retimeRoute } = await import("./src/route-analysis.js");
const { getBestCommuteOption, planCommute, chooseCommute } = await import("./src/commute.js");
const { decodeTripUpdates, decodeVehiclePositions, decodeAlerts } = await import("./src/gtfs-rt.js");
const { readZipEntries, parseCsv, parseStaticGtfs, parseStopTimes, parseTripBlocks } = await import("./src/gtfs-static.js");
const { parseAlert, parseAlerts, alertsFor, applyAlerts, stationKey } = await import("./src/alerts.js");
const { parsePlatform, createNtasSource } = await import("./src/ntas.js");
const { createLiveIndex, createLiveSource, combineLive } = await import("./src/live.js");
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
// ---- Live-data fixtures -------------------------------------------------------
// Minimal protobuf and zip encoders, so the TTC feeds can be faked offline.
const varint = (n) => {
  const out = [];
  let v = BigInt.asUintN(64, BigInt(n));
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
};
const pbInt = (field, n) => [...varint(field * 8), ...varint(n)];
const pbBytes = (field, x) => {
  const bytes = typeof x === "string" ? [...Buffer.from(x)] : x;
  return [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
};
const pbFixed32 = (field) => [...varint(field * 8 + 5), 1, 2, 3, 4];
const pbFloat = (field, x) => {
  const b = Buffer.alloc(4);
  b.writeFloatLE(x);
  return [...varint(field * 8 + 5), ...b];
};
const sec = (hms) => ms(hms) / 1000;
const pbHeader = (timestamp) => pbBytes(1, [...pbBytes(1, "2.0"), ...pbInt(3, sec(timestamp))]);
// vehicles: [{ tripId?, routeId, lat?, lng?, at?: "HH:MM:SS", id?, occupancy?, deleted? }]
const encodeVehicles = (vehicles, timestamp = "08:10:00") =>
  Buffer.from([
    ...pbHeader(timestamp),
    ...vehicles.flatMap((v, i) =>
      pbBytes(2, [
        ...pbBytes(1, `v${i}`),
        ...(v.deleted ? pbInt(2, 1) : []),
        ...pbBytes(4, [
          ...pbBytes(1, [...(v.tripId ? pbBytes(1, v.tripId) : []), ...pbBytes(5, v.routeId)]),
          ...(v.lat != null ? pbBytes(2, [...pbFloat(1, v.lat), ...pbFloat(2, v.lng), ...pbFloat(3, 90)]) : []),
          ...pbInt(5, sec(v.at ?? timestamp)),
          ...pbBytes(8, pbBytes(1, v.id ?? `bus${i}`)),
          ...(v.occupancy != null ? pbInt(9, v.occupancy) : []),
        ]),
      ]),
    ),
  ]);
const translatedString = (pairs) => pairs.flatMap(([text, lang]) => pbBytes(1, [...pbBytes(1, text), ...(lang ? pbBytes(2, lang) : [])]));
// alerts: [{ id, text, header?, routes?, stops?, periods?: [[start?, end?]], fr? }]
const encodeAlerts = (alerts, timestamp = "08:10:00") =>
  Buffer.from([
    ...pbHeader(timestamp),
    ...alerts.flatMap((a) =>
      pbBytes(2, [
        ...pbBytes(1, a.id),
        ...pbBytes(5, [
          ...(a.periods ?? []).flatMap(([st, en]) => pbBytes(1, [...(st ? pbInt(1, sec(st)) : []), ...(en ? pbInt(2, sec(en)) : [])])),
          ...(a.routes ?? []).flatMap((r) => pbBytes(5, [...pbBytes(1, "1"), ...pbBytes(2, r)])),
          ...(a.stops ?? []).flatMap((st) => pbBytes(5, pbBytes(5, st))),
          ...pbInt(6, 1),
          ...pbInt(7, 8),
          ...pbBytes(10, translatedString([[a.header ?? a.text.slice(0, 32), "en"]])),
          ...pbBytes(11, translatedString([...(a.fr ? [[a.fr, "fr"]] : []), [a.text, "en"]])),
        ]),
      ]),
    ),
  ]);
// trips: [{ routeId, tripId?, status?, deleted?, stops: [{ stopId, arr?, dep?, status? }] }], times as "HH:MM:SS"
const encodeFeed = (trips, timestamp = "08:10:00") =>
  Buffer.from([
    ...pbBytes(1, [...pbBytes(1, "2.0"), ...pbInt(3, sec(timestamp))]),
    ...trips.flatMap((t, i) =>
      pbBytes(2, [
        ...pbBytes(1, `e${i}`),
        ...(t.deleted ? pbInt(2, 1) : []),
        ...pbBytes(3, [
          ...pbBytes(1, [...pbBytes(1, t.tripId ?? `t${i}`), ...pbBytes(5, t.routeId), ...(t.status ? pbInt(4, t.status) : [])]),
          ...pbFixed32(99), // unknown fields must be skipped
          ...t.stops.flatMap((s) =>
            pbBytes(2, [
              ...pbBytes(4, s.stopId),
              ...(s.arr ? pbBytes(2, [...pbInt(1, -30), ...pbInt(2, sec(s.arr))]) : []), // negative delay: 10-byte varint
              ...(s.dep ? pbBytes(3, pbInt(2, sec(s.dep))) : []),
              ...(s.status ? pbInt(5, s.status) : []),
            ]),
          ),
        ]),
      ]),
    ),
  ]);

const makeZip = (files, method = 8) => {
  const parts = [];
  const dir = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = method === 8 ? deflateRawSync(raw) : raw;
    const nm = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(nm.length, 26); // sizes left 0, as in streamed zips
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nm.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, nm, data);
    dir.push(central, nm);
    offset += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(dir);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(dir.length / 2, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
};

// A north-south street served by line "L". Southbound stops sit across the
// street (~25 m) from the northbound ones.
const GTFS_FILES = {
  "routes.txt": "route_id,route_short_name,route_long_name\r\nL1,L,\"Long St, the line\"\r\nM1,M,Other\r\n",
  "stops.txt": [
    "﻿stop_id,stop_name,stop_lat,stop_lon",
    "N1,\"Long St at 1st, NB\",43.7000,-79.4000",
    "N2,Long St at 2nd,43.7100,-79.4000",
    "N3,Long St at 3rd,43.7200,-79.4000",
    "S1,Long St at 1st SB,43.7001,-79.4003",
    "S3,Long St at 3rd SB,43.7201,-79.4003",
    "BAD,No position,,",
  ].join("\n"),
  // Trip SCHED runs 1st -> 2nd -> 3rd and ends there; SHORT turns back at 2nd.
  "stop_times.txt": [
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign",
    'SCHED,08:20:00,08:20:00,N1,1,"North, to 3rd"',
    'SCHED,08:25:00,08:25:00,N2,2,"North, to 3rd"',
    'SCHED,08:30:00,08:30:00,N3,3,"North, to 3rd"',
    "SHORT,08:20:00,08:20:00,N1,1,",
    "SHORT,08:25:00,08:25:00,N2,2,",
  ].join("\n"),
};
const loadGtfs = async (files) => {
  const zip = makeZip(files);
  return { ...parseStaticGtfs(zip), trips: await parseStopTimes(zip) };
};
const GTFS = await loadGtfs(GTFS_FILES);
const LL = (lat, lng) => ({ latitude: lat, longitude: lng });
// Google's view: board line L at 1st, ride to 3rd, scheduled 08:20 -> 08:30.
const RIDE = { line: "L", vehicle: "BUS", from: LL(43.70001, -79.40001), to: LL(43.72001, -79.40001), departMs: ms("08:20:00"), arriveMs: ms("08:30:00") };
const FEED_TRIPS = [
  { routeId: "L1", stops: [{ stopId: "N1", arr: "08:15:00" }, { stopId: "N2", arr: "08:20:00" }, { stopId: "N3", arr: "08:25:00" }] },
  { routeId: "L1", stops: [{ stopId: "S3", arr: "08:10:00" }, { stopId: "S1", arr: "08:21:00" }] }, // southbound
  { routeId: "L1", stops: [{ stopId: "N1", dep: "08:24:00" }, { stopId: "N3", arr: "08:34:00" }] },
  { routeId: "L1", status: 3, stops: [{ stopId: "N1", arr: "08:22:00" }, { stopId: "N3", arr: "08:32:00" }] }, // cancelled
  { routeId: "L1", stops: [{ stopId: "N1", arr: "08:05:00" }, { stopId: "N3", arr: "08:15:00" }] }, // gone
  { routeId: "L1", stops: [{ stopId: "N1", arr: "08:21:00" }, { stopId: "N2", arr: "08:26:00" }] }, // short turn
  { routeId: "L1", deleted: true, stops: [{ stopId: "N1", arr: "08:23:00" }, { stopId: "N3", arr: "08:33:00" }] },
  { routeId: "M1", stops: [{ stopId: "N1", arr: "08:19:00" }, { stopId: "N3", arr: "08:29:00" }] }, // other line
];
const liveIndex = (trips = FEED_TRIPS, gtfs = GTFS) => createLiveIndex(gtfs, decodeTripUpdates(encodeFeed(trips)));
const fmt = (opts) => opts?.map((o) => `${new Date(o.departMs).toISOString().slice(11, 16)}-${new Date(o.arriveMs).toISOString().slice(11, 16)}`);

describe("decodeTripUpdates", () => {
  it("reads the header, trips and stop times, skipping deleted entities and unknown fields", () => {
    const feed = decodeTripUpdates(encodeFeed(FEED_TRIPS));
    assert.equal(feed.timestampMs, ms("08:10:00"));
    assert.equal(feed.trips.length, FEED_TRIPS.length - 1);
    assert.deepEqual(feed.trips[2], {
      tripId: "t2",
      routeId: "L1",
      status: 0,
      stops: [
        { stopId: "N1", arrivalMs: null, departureMs: ms("08:24:00"), status: 0 },
        { stopId: "N3", arrivalMs: ms("08:34:00"), departureMs: null, status: 0 },
      ],
    });
    assert.equal(feed.trips[3].status, 3);
  });

  it("rejects corrupt input instead of returning garbage", () => {
    const buf = encodeFeed(FEED_TRIPS);
    assert.throws(() => decodeTripUpdates(buf.subarray(0, buf.length - 3)));
    assert.throws(() => decodeTripUpdates(Buffer.from([0x0a, 0xff])));
  });
});

describe("static GTFS", () => {
  it("parses quoted CSV fields, CRLF line ends and a BOM", () => {
    assert.deepEqual(parseCsv('﻿a,b\r\n"x, ""y""",2\r\n\r\n3,\n'), [
      { a: 'x, "y"', b: "2" },
      { a: "3", b: "" },
    ]);
  });

  it("reads deflated and stored zip entries by name", () => {
    for (const method of [0, 8]) {
      const out = readZipEntries(makeZip({ "a.txt": "hello", "b.txt": "skip me" }, method), ["a.txt"]);
      assert.deepEqual(Object.keys(out), ["a.txt"]);
      assert.equal(out["a.txt"].toString(), "hello");
    }
    assert.throws(() => readZipEntries(Buffer.from("not a zip at all, sorry"), ["a.txt"]), /not a zip/);
  });

  it("maps line names to route ids and keeps stops with positions", () => {
    assert.deepEqual([...GTFS.routeIds.get("L")], ["L1"]);
    assert.deepEqual(GTFS.stops.map((s) => s.id), ["N1", "N2", "N3", "S1", "S3"]);
    assert.deepEqual(GTFS.stops[0], { id: "N1", name: "Long St at 1st, NB", lat: 43.7, lng: -79.4 });
    assert.throws(() => parseStaticGtfs(makeZip({ "routes.txt": "route_id\n" })), /missing/);
  });

  it("reads each trip's stops in order with scheduled times, sharing identical stop lists", async () => {
    const trips = await parseStopTimes(makeZip({
      "stop_times.txt": [
        "\uFEFFtrip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign",
        'A,23:58:00,23:59:00,X,1,"Night, east"',
        'A,25:01:30,25:01:30,Z,3,"Night, east"', // out of order, past midnight
        "A,,,Y,2,", // untimed stop
        "B,08:00:00,08:00:00,X,1,",
        "B,08:02:00,08:02:00,Y,2,",
        "C,09:00:00,09:00:00,X,1,",
        "B,08:05:00,08:05:00,Z,3,", // B again: merged
        "C,09:02:00,09:02:00,Y,2,",
        "C,09:05:00,09:05:00,Z,3,",
      ].join("\r\n"),
    }));
    const a = trips.get("A");
    assert.deepEqual(a.stops, ["X", "Y", "Z"]);
    assert.deepEqual([...a.arr], [86280, -1, 90090]);
    assert.deepEqual([...a.dep], [86340, -1, 90090]);
    assert.deepEqual([...trips.get("B").arr], [28800, 28920, 29100]);
    assert.equal(trips.get("B").stops, trips.get("C").stops, "one shared stop list");
    assert.equal(trips.get("A").stops, trips.get("B").stops);
    assert.equal((await parseStopTimes(makeZip({ "stops.txt": "stop_id\n" }))).size, 0);
    await assert.rejects(parseStopTimes(makeZip({ "stop_times.txt": "trip_id,stop_id\nA,X\n" })), /stop_sequence/);
  });
});

describe("live index: matching rides to tracked vehicles", () => {
  const now = ms("08:10:00");

  it("finds vehicles on the line heading the right way, skipping cancelled, departed and short-turning ones", () => {
    assert.deepEqual(fmt(liveIndex().options(RIDE, now)), ["08:15-08:25", "08:24-08:34"]);
  });

  it("only vouches for a ride when a tracked vehicle is due at or after the scheduled one", () => {
    // Nothing tracked at or after 08:40: the scheduled bus may simply not be out yet.
    assert.equal(liveIndex().options({ ...RIDE, departMs: ms("08:40:00") }, now), null);
  });

  it("ignores rides beyond LIVE_HORIZON_MIN, unknown lines and stops it can't place", () => {
    assert.equal(liveIndex().options(RIDE, ms("07:45:00")), null); // 35 min out
    assert.equal(liveIndex().options({ ...RIDE, line: "1" }, now), null); // e.g. the subway
    assert.equal(liveIndex().options({ ...RIDE, to: LL(43.8, -79.4) }, now), null);
    assert.equal(liveIndex().options({ ...RIDE, from: undefined }, now), null);
  });

  it("estimates the arrival from the scheduled ride time when the feed has none", () => {
    const trips = [{ routeId: "L1", stops: [{ stopId: "N1", arr: "08:21:00" }, { stopId: "N3", status: 2 }] }];
    assert.deepEqual(fmt(liveIndex(trips).options(RIDE, now)), ["08:21-08:31"]);
  });

  it("only matches buses and streetcars: the subway's line numbers are shuttle buses in the schedule", () => {
    assert.deepEqual(fmt(liveIndex().options({ ...RIDE, vehicle: "TRAM" }, now)), ["08:15-08:25", "08:24-08:34"]);
    assert.equal(liveIndex().options({ ...RIDE, vehicle: "SUBWAY" }, now), null);
    assert.equal(liveIndex().options({ ...RIDE, vehicle: undefined }, now), null);
  });

  it("matches a branch Google names (63B) to the route the schedule lists (63)", async () => {
    const gtfs = await loadGtfs({ ...GTFS_FILES, "routes.txt": "route_id,route_short_name\nL1,63\n" });
    const opts = (line) => fmt(liveIndex(FEED_TRIPS, gtfs).options({ ...RIDE, line }, now));
    assert.deepEqual(opts("63B"), ["08:15-08:25", "08:24-08:34"]);
    assert.deepEqual(opts("63"), opts("63B"));
    assert.equal(opts("6"), undefined);
    assert.equal(opts("B63"), undefined);
  });

  it("when the feed stops short of the alighting stop, estimates the arrival from the trip's schedule", () => {
    // The feed never lists a trip's last stop. SCHED is due at 2nd at 08:28,
    // 3 min late; the schedule allows 5 min from 2nd to 3rd.
    const trips = [{ routeId: "L1", tripId: "SCHED", stops: [{ stopId: "N1", arr: "08:21:00" }, { stopId: "N2", arr: "08:28:00" }] }];
    assert.deepEqual(fmt(liveIndex(trips).options(RIDE, now)), ["08:21-08:33"]);
  });

  it("measures from the boarding stop when it is the only one predicted", () => {
    const trips = [{ routeId: "L1", tripId: "SCHED", stops: [{ stopId: "N1", dep: "08:22:00" }] }];
    assert.deepEqual(fmt(liveIndex(trips).options(RIDE, now)), ["08:22-08:32"]);
  });

  it("doesn't estimate when the schedule can't vouch for the trip reaching the alighting stop", () => {
    const only = (trip) => liveIndex([trip]).options(RIDE, now);
    // Scheduled to turn back at 2nd.
    assert.equal(only({ routeId: "L1", tripId: "SHORT", stops: [{ stopId: "N1", arr: "08:21:00" }, { stopId: "N2", arr: "08:26:00" }] }), null);
    // Not in the schedule.
    assert.equal(only({ routeId: "L1", tripId: "NEW", stops: [{ stopId: "N1", arr: "08:21:00" }, { stopId: "N2", arr: "08:26:00" }] }), null);
    // On a detour through a stop the trip doesn't normally serve.
    assert.equal(only({ routeId: "L1", tripId: "SCHED", stops: [{ stopId: "N1", arr: "08:21:00" }, { stopId: "DETOUR", arr: "08:26:00" }] }), null);
  });

  it("skips vehicles that will skip either stop", () => {
    const trips = [
      { routeId: "L1", stops: [{ stopId: "N1", arr: "08:21:00", status: 1 }, { stopId: "N3", arr: "08:31:00" }] },
      { routeId: "L1", stops: [{ stopId: "N1", arr: "08:22:00" }, { stopId: "N3", arr: "08:32:00", status: 1 }] },
    ];
    assert.equal(liveIndex(trips).options(RIDE, now), null);
  });
});

// The 63 as the BusTime schedule runs it: most trips from Queen end at
// Ossington Station, others start there and run north to Eglinton, and a
// few run straight through without entering the station.
const OSS_FILES = {
  "routes.txt": "route_id,route_short_name\nR63,63\nR29,29\n",
  "stops.txt": [
    "stop_id,stop_name,stop_lat,stop_lon",
    "Q,Ossington Ave at Queen St West North Side,43.6448,-79.4190",
    "M,Ossington Ave at Dundas St West,43.6540,-79.4220",
    "STN,Ossington Station at Bus Bay 2,43.6623,-79.4265",
    "STN2,Ossington Station at Bus Bay 3,43.6625,-79.4268", // ~35 m away
    "E,Oakwood Ave at Eglinton Ave West,43.6969,-79.4427",
    "QS,Ossington Ave at Queen St West South Side,43.6446,-79.4192", // across the street from Q
    "K,Atlantic Ave at King St West,43.6390,-79.4180", // the south end of the line
  ].join("\n"),
  "stop_times.txt": [
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
    "SOUTH,08:20:00,08:20:00,Q,1", "SOUTH,08:25:00,08:25:00,M,2", "SOUTH,08:30:00,08:30:00,STN,3",
    "NORTH,08:35:00,08:35:00,STN,1", "NORTH,08:50:00,08:50:00,E,2",
    "NORTH3,08:35:00,08:35:00,STN2,1", "NORTH3,08:50:00,08:50:00,E,2",
    "NORTHX,08:35:00,08:35:00,STN,1", "NORTHX,08:36:00,08:36:00,M,2", // heads back south
    "THRU,08:20:00,08:20:00,Q,1", "THRU,08:25:00,08:25:00,M,2", "THRU,08:45:00,08:45:00,E,3",
    "SB,08:20:00,08:20:00,QS,1", "SB,08:26:00,08:26:00,K,2",
    "NB,08:30:00,08:30:00,K,1", "NB,08:36:00,08:36:00,Q,2", "NB,08:41:00,08:41:00,M,3", "NB,09:01:00,09:01:00,E,4",
  ].join("\n"),
};
const OSS = await loadGtfs(OSS_FILES);
describe("live index: changing buses where a short turn ends", () => {
  const now = ms("08:10:00");
  const RIDE63 = { line: "63B", vehicle: "BUS", from: LL(43.6448, -79.419), to: LL(43.6969, -79.4427), departMs: ms("08:20:00"), arriveMs: ms("08:50:00") };
  // Due at Dundas 08:27, 2 min late, so at the station about 08:32.
  const SHORT_TURN = { routeId: "R63", tripId: "SOUTH", stops: [{ stopId: "Q", dep: "08:21:00" }, { stopId: "M", arr: "08:27:00" }] };
  const waiting = (dep, tripId = "NORTH", stopId = "STN", routeId = "R63") => ({ routeId, tripId, stops: [{ stopId, dep }] });
  const opts = (trips) => liveIndex(trips, OSS).options(RIDE63, now);

  it("continues on the first bus leaving the station at least CHANGE_MIN after the short turn gets there", () => {
    const o = opts([SHORT_TURN, waiting("08:33:00"), waiting("08:40:00"), waiting("08:36:00")]);
    // 08:33 is too tight; 08:36 + 15 scheduled min to Eglinton.
    assert.deepEqual(fmt(o), ["08:21-08:51"]);
    assert.deepEqual(o[0].change, { stop: "Ossington Station at Bus Bay 2", departMs: ms("08:36:00") });
  });

  it("finds the waiting bus at a neighbouring bay", () => {
    assert.deepEqual(fmt(opts([SHORT_TURN, waiting("08:37:00", "NORTH3", "STN2")])), ["08:21-08:52"]);
  });

  it("keeps a through bus as a single ride, alongside the change", () => {
    const thru = { routeId: "R63", tripId: "THRU", stops: [{ stopId: "Q", dep: "08:24:00" }, { stopId: "M", arr: "08:29:00" }] };
    const o = opts([SHORT_TURN, waiting("08:36:00"), thru]);
    assert.deepEqual(fmt(o), ["08:21-08:51", "08:24-08:49"]);
    assert.equal(o[1].change, undefined);
  });

  it("doesn't vouch for the short turn when no bus that goes on is tracked", () => {
    assert.equal(opts([SHORT_TURN]), null);
    assert.equal(opts([SHORT_TURN, waiting("08:33:00")]), null); // leaves too soon
    assert.equal(opts([SHORT_TURN, waiting("08:36:00", "NORTHX")]), null); // not going north
    assert.equal(opts([SHORT_TURN, waiting("08:36:00", "NORTH", "STN", "R29")]), null); // another route
  });

  it("doesn't send you the wrong way, to the end of the line and back past where you got on", () => {
    const southbound = { routeId: "R63", tripId: "SB", stops: [{ stopId: "QS", dep: "08:21:00" }] };
    assert.equal(opts([southbound, waiting("08:31:00", "NB", "K")]), null);
  });
});

describe("retimeRoute", () => {
  // Walk 2 min, bus A 08:20-08:40, walk 1 min, bus B 08:46-08:50, walk 3 min.
  const R_OK = summarizeRoute(stepsOf(route(W(120), T("08:20:00", "08:40:00", "A", "Home Stop", "X"), W(60), T("08:46:00", "08:50:00", "B", "X2", "Office Stop"), W(180))));
  const opts = (byLine) => (ride) => byLine[ride.line]?.map(([d, a]) => ({ departMs: ms(d), arriveMs: ms(a) })) ?? null;

  it("leaves the route alone when nothing is live", () => {
    const r = retimeRoute(R_OK, () => null, ms("08:57:00"));
    assert.equal(r.leaveHouseMs, R_OK.leaveHouseMs);
    assert.equal(r.legs.some((l) => l.live), false);
  });

  it("follows a late first bus, keeping the connection", () => {
    const r = retimeRoute(R_OK, opts({ A: [["08:23:00", "08:41:00"]] }), ms("08:57:00"));
    assert.equal(r.leaveHouseMs, ms("08:19:00")); // 08:23 − 2 walk − 2 cushion
    assert.equal(r.arriveWorkMs, R_OK.arriveWorkMs);
    assert.deepEqual(
      { live: r.legs[0].live, departISO: r.legs[0].departISO, scheduledDepartISO: r.legs[0].scheduledDepartISO },
      { live: true, departISO: isoAt("08:23:00"), scheduledDepartISO: at("08:20:00") },
    );
  });

  it("takes the latest vehicle that still makes the connection with MIN_TRANSFER_MIN to spare", () => {
    // Must reach X by 08:46 − 1 walk − 4 = 08:41.
    const r = retimeRoute(R_OK, opts({ A: [["08:12:00", "08:32:00"], ["08:21:00", "08:41:00"], ["08:24:00", "08:44:00"]] }), ms("08:57:00"));
    assert.equal(r.legs[0].departISO, isoAt("08:21:00"));
  });

  it("re-plans the first bus when the connecting bus is early", () => {
    const r = retimeRoute(R_OK, opts({ B: [["08:44:00", "08:48:00"]], A: [["08:10:00", "08:30:00"], ["08:20:00", "08:40:00"]] }), ms("08:57:00"));
    assert.equal(r.legs[0].departISO, isoAt("08:10:00")); // must reach X by 08:39
    assert.equal(r.arriveWorkMs, ms("08:51:00"));
  });

  it("says where to change when the vehicle boarded doesn't go all the way", () => {
    const change = { stop: "Ossington Station", departMs: ms("08:30:00") };
    const r = retimeRoute(R_OK, (ride) => (ride.line === "A" ? [{ departMs: ms("08:21:00"), arriveMs: ms("08:41:00"), change }] : null), ms("08:57:00"));
    assert.deepEqual(r.legs[0].change, { at: "Ossington Station", departISO: isoAt("08:30:00") });
    assert.equal(r.legs[1].change, undefined);
  });

  it("drops the route when live data shows a connection can't be made", () => {
    // B leaves early and A isn't tracked, so the scheduled A is too late.
    assert.equal(retimeRoute(R_OK, opts({ B: [["08:44:00", "08:48:00"]] }), ms("08:57:00")), null);
    // The last bus now arrives too late for the target.
    assert.equal(retimeRoute(R_OK, opts({ B: [["08:52:00", "08:56:00"]] }), ms("08:57:00")), null);
  });
});

describe("chooseCommute with live data", () => {
  const plan = () => planCommute(DEADLINE, {}, ms("07:30:00"));
  const fakeLive = (byLine) => ({ options: (ride) => byLine[ride.line]?.map(([d, a]) => ({ departMs: ms(d), arriveMs: ms(a) })) ?? null });

  it("re-times the winner and says so", async () => {
    mockGoogle([Z, N]);
    const r = chooseCommute(await plan(), { now: ms("08:00:00"), live: fakeLive({ N: [["08:18:00", "08:53:00"]] }) });
    assert.equal(r.route, "N");
    assert.equal(r.leaveAtISO, isoAt("08:15:00"));
    assert.equal(r.arriveAtISO, isoAt("08:54:00"));
    assert.equal(r.live, true);
    assert.equal(r.legs[0].scheduledDepartISO, at("08:15:00"));
  });

  it("tells you to change buses in the summary", async () => {
    mockGoogle([N]);
    const live = { options: (ride) => [{ departMs: ms("08:18:00"), arriveMs: ms("08:53:00"), change: { stop: "Ossington Station", departMs: ms("08:30:00") } }] };
    const r = chooseCommute(await plan(), { now: ms("08:00:00"), live });
    assert.deepEqual(r.legs[0].change, { at: "Ossington Station", departISO: isoAt("08:30:00") });
    assert.match(r.summary, /^Take N from Home Stop at \S+ \S+ \(change at Ossington Station to the next one, at \S+ \S+\)\. Arrive/);
  });

  it("switches routes when the planned favourite's bus would miss the buffer", async () => {
    mockGoogle([Z, N]);
    const r = chooseCommute(await plan(), { now: ms("07:50:00"), live: fakeLive({ N: [["08:30:00", "08:58:00"]] }) });
    assert.equal(r.route, "Z");
    assert.equal(r.live, false);
  });

  it("reports when live data rules out every route", async () => {
    mockGoogle([N]);
    const r = chooseCommute(await plan(), { now: ms("08:00:00"), live: fakeLive({ N: [["08:30:00", "08:58:00"]] }) });
    assert.deepEqual(r, { ok: false, error: "no viable route found: live data shows every connection missed" });
  });

  it("drops routes that have left by the time of the response", async () => {
    mockGoogle([Z, N]);
    const p = await plan();
    assert.equal(chooseCommute(p, { now: ms("08:12:00") }).route, "N");
    assert.match(chooseCommute(p, { now: ms("08:12:01") }).error, /too late/);
  });
});

describe("createLiveSource", () => {
  const CKAN = /package_show\?id=surface-routes-and-schedules-for-bustime/;
  let net;
  const fakeFetch = async (url) => {
    net.calls.push(url);
    const body = net.routes.find(([re]) => re.test(url))?.[1];
    const value = typeof body === "function" ? body() : body;
    if (value === undefined) return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
    return { ok: true, status: 200, arrayBuffer: async () => buf };
  };
  const feedCalls = () => net.calls.filter((u) => u.includes("gtfsrt/trips")).length;

  beforeEach((t) => {
    t.mock.method(console, "log", () => {});
    t.mock.method(console, "warn", () => {});
    clock = ms("08:10:00");
    net = {
      calls: [],
      routes: [
        [CKAN, { result: { resources: [{ format: "CSV", url: "x" }, { format: "ZIP", url: "https://example.test/gtfs.zip" }] } }],
        [/gtfs\.zip/, makeZip(GTFS_FILES)],
        [/gtfsrt\/trips/, () => encodeFeed(FEED_TRIPS, new Date(clock).toISOString().slice(11, 19))],
        [/gtfsrt\/vehicles/, () => encodeVehicles([{ tripId: "t0", routeId: "L1", lat: 43.69, lng: -79.4, occupancy: 5 }], new Date(clock).toISOString().slice(11, 19))],
        [/gtfsrt\/alerts/, () => encodeAlerts([
          { id: "now", text: BYPASS },
          { id: "over", text: SUB_DELAY, periods: [["07:00:00", "08:00:00"]] },
          { id: "lift", text: "Leaside: Elevator out of service." },
        ])],
      ],
    };
  });
  afterEach(() => (clock = null));

  it("returns null until the schedule has loaded, without waiting for it", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    assert.equal(await src.snapshot(), null);
    await src.warm();
    assert.ok(net.calls.some((u) => /gtfs\.zip/.test(u)), "found the zip through the catalogue");
    const index = await src.snapshot();
    assert.deepEqual(fmt(index.options(RIDE, clock)), ["08:15-08:25", "08:24-08:34"]);
  });

  it("refreshes the feed at most every 20 seconds", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    await src.warm();
    await src.snapshot();
    await src.snapshot();
    assert.equal(feedCalls(), 1);
    clock += 20000;
    await src.snapshot();
    assert.equal(feedCalls(), 2);
  });

  it("rides out feed failures on the last good data, until it is too old", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    await src.warm();
    assert.ok(await src.snapshot());
    net.routes[2][1] = undefined; // feed down
    clock += 60000;
    assert.ok(await src.snapshot(), "one-minute-old predictions still count");
    clock += 3 * 60000;
    assert.equal(await src.snapshot(), null);
  });

  it("fetches vehicle positions with the predictions, and does without them", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    await src.warm();
    assert.equal((await src.snapshot()).options(RIDE, clock)[0].occupancy, "full");
    assert.equal(net.calls.filter((u) => /gtfsrt\/vehicles/.test(u)).length, 1);
    net.routes[3][1] = undefined; // positions down
    clock += 4 * 60000;
    const index = await src.snapshot();
    assert.deepEqual(fmt(index.options(RIDE, clock)), ["08:15-08:25", "08:24-08:34"], "predictions still served");
    assert.equal(index.options(RIDE, clock)[0].occupancy, undefined, "positions too old to vouch for anything");
  });

  it("keeps recent positions, to place a fix taken a minute ago", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    await src.warm();
    await src.snapshot();
    clock += 20000;
    net.routes[3][1] = () => encodeVehicles([{ tripId: "t0", routeId: "L1", lat: 43.699, lng: -79.4 }], new Date(clock).toISOString().slice(11, 19));
    const index = await src.snapshot();
    const fix = { lat: 43.6945, lng: -79.4, accuracyM: 10, atMs: ms("08:10:10") }; // halfway between
    assert.equal(index.aboard(RIDE, fix)?.tripId, "t0");
  });

  it("serves the alerts in effect, parsed, refreshing them every minute", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    assert.deepEqual((await src.alerts()).map((a) => [a.id, a.effect]), [["now", "closure"]], "no schedule needed");
    await src.alerts();
    clock += 59000;
    await src.alerts();
    assert.equal(net.calls.filter((u) => /gtfsrt\/alerts/.test(u)).length, 1);
    clock += 1000;
    await src.alerts();
    assert.equal(net.calls.filter((u) => /gtfsrt\/alerts/.test(u)).length, 2);
  });

  it("rides out alert feed failures for a while, then reports none", async () => {
    const src = createLiveSource({ fetch: fakeFetch });
    await src.alerts();
    net.routes[4][1] = undefined;
    clock += 5 * 60000;
    assert.equal((await src.alerts()).length, 1);
    clock += 6 * 60000;
    assert.deepEqual(await src.alerts(), []);
  });

  it("retries a failed schedule download later, not on every request", async () => {
    net.routes[1][1] = undefined;
    const src = createLiveSource({ fetch: fakeFetch });
    await src.warm();
    await src.snapshot();
    await src.snapshot();
    assert.equal(net.calls.filter((u) => /gtfs\.zip/.test(u)).length, 1);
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

  it("applies fresh live data to every response, without re-asking Google", async (t) => {
    server.close();
    let byLine = { N: [["08:18:00", "08:53:00"]] };
    const live = { snapshot: async () => ({ options: (ride) => byLine[ride.line]?.map(([d, a]) => ({ departMs: ms(d), arriveMs: ms(a) })) ?? null }) };
    server = createServer({ live }).listen(0);
    await once(server, "listening");
    base = `http://localhost:${server.address().port}`;

    let r = await commute();
    assert.equal(r.leaveAtISO, isoAt("08:15:00"));
    assert.equal(r.leaveInMin, 15);
    assert.equal(r.live, true);
    byLine = { N: [["08:20:00", "08:55:00"]] }; // bus fell further behind
    r = await commute();
    assert.equal(r.leaveAtISO, isoAt("08:17:00"));
    assert.equal(google.calls.length, 1);

    // Broken or missing live data falls back to the schedule.
    t.mock.method(console, "warn", () => {});
    live.snapshot = async () => ({ options: () => { throw new Error("boom"); } });
    assert.equal((await commute()).leaveAtISO, isoAt("08:12:00"));
    live.snapshot = async () => null;
    assert.equal((await commute()).live, false);
  });

  it("asks for next-train times on the planned routes, and applies service alerts, on every response", async () => {
    server.close();
    let asked = null;
    let alerts = [];
    const live = {
      snapshot: async () => null,
      alerts: async () => alerts,
      subway: async (rides) => {
        asked = rides.map((r) => r.line).sort();
        return { options: (ride) => (ride.line === "2" ? [{ departMs: ms("08:37:00"), arriveMs: ms("08:52:00") }] : null) };
      },
    };
    server = createServer({ live }).listen(0);
    await once(server, "listening");
    base = `http://localhost:${server.address().port}`;
    mockGoogle([N, SUB]);

    let r = await commute();
    assert.deepEqual(asked, ["2", "29", "N"]);
    assert.equal(r.route, "29 → 2");
    assert.deepEqual([r.legs[1].departISO, r.legs[1].live], [isoAt("08:37:00"), true]);
    alerts = [alertOf(SUB_CLOSED)];
    r = await commute();
    assert.equal(r.route, "N", "around the closure");
    assert.equal(google.calls.length, 1);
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

// =============================================================================
// Trips in progress
// =============================================================================
const { decodePolyline, project } = await import("./src/geo.js");
const { createTripTracker } = await import("./src/trip.js");

const encodePolyline = (pts) => {
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = "";
    while (v >= 0x20) {
      s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    return s + String.fromCharCode(v + 63);
  };
  let out = "";
  let plat = 0;
  let plng = 0;
  for (const [lat, lng] of pts) {
    const a = Math.round(lat * 1e5);
    const b = Math.round(lng * 1e5);
    out += enc(a - plat) + enc(b - plng);
    plat = a;
    plng = b;
  }
  return out;
};

describe("geo", () => {
  it("decodes Google's encoded polylines", () => {
    // Google's documented example.
    assert.deepEqual(decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@"), [
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
      { lat: 43.252, lng: -126.453 },
    ]);
    assert.deepEqual(decodePolyline(encodePolyline([[43.65, -79.4], [43.6512, -79.38]])), [
      { lat: 43.65, lng: -79.4 },
      { lat: 43.6512, lng: -79.38 },
    ]);
  });

  it("projects a point onto a path: distance from it, and how far along", () => {
    const path = [{ lat: 43.65, lng: -79.4 }, { lat: 43.65, lng: -79.38 }, { lat: 43.67, lng: -79.38 }];
    const p = project(path, { lat: 43.6509, lng: -79.39 }); // ~100 m north of the first half
    assert.ok(Math.abs(p.dist - 100) < 2, `dist ${p.dist}`);
    assert.ok(Math.abs(p.frac - 0.215) < 0.01, `frac ${p.frac}`);
    assert.equal(project([], { lat: 0, lng: 0 }), null);
  });
});

describe("live index: following a vehicle you're on", () => {
  it("tags each option with its trip id", () => {
    assert.deepEqual(liveIndex().options(RIDE, ms("08:10:00")).map((o) => o.tripId), ["t0", "t2"]);
  });

  it("estimates the arrival from the trip's own predictions and schedule", () => {
    const idx = liveIndex([{ routeId: "L1", tripId: "SCHED", stops: [{ stopId: "N2", arr: "08:26:00" }] }]);
    assert.deepEqual(idx.following("SCHED", RIDE), { arriveMs: ms("08:31:00") });
    const listed = liveIndex([{ routeId: "L1", tripId: "X", stops: [{ stopId: "N2", arr: "08:26:00" }, { stopId: "N3", arr: "08:33:00" }] }]);
    assert.deepEqual(listed.following("X", RIDE), { arriveMs: ms("08:33:00") });
  });

  it("says when the vehicle has already passed the stop, and null when it can't say", () => {
    const idx = liveIndex([{ routeId: "L1", tripId: "SCHED", stops: [{ stopId: "N3", arr: "08:30:00" }] }]);
    assert.deepEqual(idx.following("SCHED", { ...RIDE, to: LL(43.71001, -79.40001) }), { passed: true });
    assert.equal(idx.following("NOPE", RIDE), null);
  });
});

// Two ways from O to DEST. A: walk east to a bus that runs east, then north.
// B: walk north to a streetcar that runs north, then east. Their paths are
// ~800 m apart in the middle.
const O = [43.65, -79.4];
const DEST = [43.67, -79.38];
const A1 = [43.65, -79.399];
const A2 = [43.669, -79.38];
const B1 = [43.651, -79.4];
const B2 = [43.67, -79.381];
const PW = (secs, pts) => ({ travelMode: "WALK", staticDuration: `${secs}s`, polyline: { encodedPolyline: encodePolyline(pts) } });
const PT = (dep, arr, line, from, to, pts, type = "BUS") => ({
  travelMode: "TRANSIT",
  polyline: { encodedPolyline: encodePolyline(pts) },
  transitDetails: {
    stopDetails: {
      departureTime: at(dep),
      arrivalTime: at(arr),
      departureStop: { name: from, location: { latLng: LL(...pts[0]) } },
      arrivalStop: { name: to, location: { latLng: LL(...pts.at(-1)) } },
    },
    transitLine: { nameShort: line, vehicle: { type } },
    headsign: `To ${to}`,
  },
});
// Scheduled: A arrives 08:17, B 08:21.
const TRIP_A = route(PW(60, [O, A1]), PT("08:05:00", "08:15:00", "A", "A First", "A Last", [A1, [43.65, -79.38], A2]), PW(120, [A2, DEST]));
const TRIP_B = route(PW(60, [O, B1]), PT("08:03:00", "08:20:00", "B", "B First", "B Last", [B1, [43.67, -79.4], B2], "TRAM"), PW(60, [B2, DEST]));
const ON_A = { lat: 43.65, lng: -79.39 }; // on bus A's path, ~800 m from B's
const fixAt = (p, hms, accuracyM = 10) => ({ ...p, accuracyM, atMs: ms(hms) });
// Positions along a path are estimates, so times from them are off by a little.
const near = (isoStr, hms, label) =>
  assert.ok(Math.abs(Date.parse(isoStr) - ms(hms)) <= 5000, `${label ?? ""} ${isoStr} vs ${hms}`);

describe("trip tracker", () => {
  let planned;
  const tracker = (routes = [TRIP_A, TRIP_B], live = null) => {
    planned = [];
    return createTripTracker({
      plan: async (origin, destination) => {
        planned.push({ origin, destination });
        return typeof routes === "function" ? routes(origin) : routes;
      },
      live,
    });
  };
  const start = (t, hms = "08:00:00") =>
    t.start({ origin: { location: { latLng: LL(...O) } }, destination: { address: "home" }, now: ms(hms) });
  const poll = (t, hms, fix = null) => t.update({ fix, now: ms(hms) });

  // A tracks two buses; B (a streetcar here) has no live data.
  const fakeLive = () => {
    const state = {
      buses: [
        { tripId: "T1", departMs: ms("08:06:00"), arriveMs: ms("08:18:00") },
        { tripId: "T2", departMs: ms("08:16:00"), arriveMs: ms("08:28:00") },
      ],
      following: { T1: { arriveMs: ms("08:19:00") } },
    };
    const index = {
      options: (ride, now) => (ride.line === "A" ? state.buses.filter((b) => b.departMs >= now).map((b) => ({ ...b })) : null),
      following: (tripId) => state.following[tripId] ?? null,
    };
    return { state, live: { snapshot: async () => index } };
  };

  it("starts with every route Google suggests, reporting the range until it knows which", async () => {
    const t = tracker();
    const r = await start(t);
    assert.equal(r.ok, true);
    assert.equal(r.active, true);
    assert.equal(r.resolved, false);
    assert.deepEqual(r.routes.map((x) => [x.route, x.etaISO]), [["A", isoAt("08:17:00")], ["B", isoAt("08:21:00")]]);
    assert.equal(r.etaISO, isoAt("08:17:00"), "the quickest is the likeliest");
    assert.equal(r.etaEarliestISO, isoAt("08:17:00"));
    assert.equal(r.etaLatestISO, isoAt("08:21:00"));
    assert.equal(r.etaInMin, 17);
    assert.equal(r.stage, "walking");
    assert.equal(r.status, "Walking to the A at A First");
    assert.equal(r.summary, "Arriving between 8:17 AM and 8:21 AM.");
    assert.equal(r.announcement, "On the way. Arriving between 8:17 AM and 8:21 AM.");
    assert.equal(r.announcementId, 1);
    assert.deepEqual(planned, [{ origin: { location: { latLng: LL(...O) } }, destination: { address: "home" } }]);
  });

  it("drops routes a location fix is nowhere near, and works out where you are on the rest", async () => {
    const t = tracker();
    await start(t);
    const r = await poll(t, "08:07:00", fixAt(ON_A, "08:07:00"));
    assert.equal(r.resolved, true);
    assert.equal(r.route, "A");
    assert.equal(r.stage, "riding");
    assert.equal(r.status, "On the A to A Last");
    near(r.etaISO, "08:17:00");
    assert.equal(r.lastFixISO, isoAt("08:07:00"));
    assert.equal(r.announcement, "On the A to A Last. Arriving about 8:17 AM.");
    assert.equal(r.announcementId, 2);
    assert.equal((await poll(t, "08:08:00")).announcementId, 2, "nothing new to say");
  });

  it("keeps routes a vague fix can't rule out, and ignores fixes that are too vague or not new", async () => {
    const t = tracker();
    await start(t);
    assert.equal((await poll(t, "08:07:00", fixAt(ON_A, "08:07:00", 900))).resolved, false); // 800 m < 200 + 900
    assert.equal((await poll(t, "08:08:00", fixAt(ON_A, "08:08:00", 5000))).resolved, false);
    assert.equal((await poll(t, "08:08:00", fixAt(ON_A, "08:07:00"))).resolved, false, "same fix again");
  });

  it("treats a fix at the boarding stop as waiting there", async () => {
    const t = tracker();
    await start(t);
    const r = await poll(t, "08:02:00", fixAt({ lat: 43.65, lng: -79.3985 }, "08:02:00")); // 40 m past A1
    assert.equal(r.stage, "waiting");
    assert.equal(r.status, "Waiting for the A at A First");
  });

  it("times a ride by the tracked vehicle you'd catch, and follows it once you're aboard", async () => {
    const { state, live } = fakeLive();
    const t = tracker([TRIP_A, TRIP_B], live);
    let r = await start(t);
    // Ready at A First 08:01:30; T1 leaves 08:06, due 08:18, +2 min walk.
    assert.equal(r.routes[0].etaISO, isoAt("08:20:00"));
    assert.equal(r.live, true);
    // No fix since: you're assumed to be on T1, which is now running late.
    r = await poll(t, "08:10:00");
    assert.equal(r.etaISO, isoAt("08:21:00"));
    assert.equal(r.status, "On the A to A Last");
    // A fix aboard confirms it, and T1 is what's followed from then on.
    r = await poll(t, "08:11:00", fixAt(ON_A, "08:08:30"));
    assert.equal(r.resolved, true);
    state.following.T1 = { arriveMs: ms("08:20:00") };
    r = await poll(t, "08:12:00");
    assert.equal(r.etaISO, isoAt("08:22:00"));
    assert.deepEqual(r.legs.map((l) => [l.line, l.departISO, l.arriveISO, l.live]), [["A", isoAt("08:06:00"), isoAt("08:20:00"), true]]);
  });

  it("assumes the next vehicle when a fix shows you still at the stop after yours left", async () => {
    const { live } = fakeLive();
    const t = tracker([TRIP_A], live);
    await start(t);
    await poll(t, "08:05:00");
    const r = await poll(t, "08:07:00", fixAt({ lat: 43.65, lng: -79.3985 }, "08:07:00"));
    assert.equal(r.stage, "waiting");
    assert.equal(r.etaISO, isoAt("08:30:00")); // T2: 08:16 -> 08:28, +2 min walk
  });

  it("re-plans from where you are when a fix fits none of the routes", async () => {
    const t = tracker((origin) => (origin.location.latLng.latitude === 43.6 ? [TRIP_B] : [TRIP_A, TRIP_B]));
    await start(t);
    let r = await poll(t, "08:01:00", fixAt({ lat: 43.6, lng: -79.5 }, "08:01:00"));
    assert.equal(planned.length, 1, "too soon after the last plan");
    assert.equal(r.offRoute, true);
    assert.equal(r.resolved, false);
    r = await poll(t, "08:02:00", fixAt({ lat: 43.6, lng: -79.5 }, "08:02:00"));
    assert.equal(planned.length, 2);
    assert.deepEqual(planned[1].origin, { location: { latLng: LL(43.6, -79.5) } });
    assert.equal(r.offRoute, false);
    assert.equal(r.resolved, true);
    assert.equal(r.route, "B");
  });

  it("announces when the ETA moves, when you're nearly there, and when you've arrived", async () => {
    const { state, live } = fakeLive();
    const t = tracker([TRIP_A], live);
    let r = await start(t);
    assert.equal(r.announcement, "On the way. Walking to the A at A First. Arriving about 8:20 AM.");
    await poll(t, "08:05:00");
    state.following.T1 = { arriveMs: ms("08:22:00") }; // 4 min later than announced: not yet
    assert.equal((await poll(t, "08:08:00")).announcementId, 1);
    state.following.T1 = { arriveMs: ms("08:24:00") };
    r = await poll(t, "08:09:00");
    assert.equal(r.announcement, "Running late. Now arriving about 8:26 AM.");
    r = await poll(t, "08:21:00");
    assert.equal(r.announcement, "About 5 minutes away.");
    r = await poll(t, "08:25:00", fixAt({ lat: 43.6695, lng: -79.3801 }, "08:25:00"));
    assert.equal(r.arrived, true);
    assert.equal(r.stage, "arrived");
    assert.equal(r.etaISO, isoAt("08:25:00"));
    assert.equal(r.announcement, "Arrived.");
    assert.equal(r.announcementId, 4);
  });

  it("ends on request, and on its own some time after arriving", async () => {
    const t = tracker();
    assert.deepEqual(await poll(t, "08:00:00"), { ok: true, active: false });
    await start(t);
    assert.deepEqual(await t.end(), { ok: true, active: false });
    assert.equal((await poll(t, "08:01:00")).active, false);

    await start(t);
    await poll(t, "08:20:00", fixAt({ lat: DEST[0], lng: DEST[1] }, "08:20:00"));
    assert.equal((await poll(t, "08:35:00")).active, true);
    assert.equal((await poll(t, "08:35:01")).active, false);
  });

  it("falls back to the schedule when live data breaks", async (tt) => {
    tt.mock.method(console, "warn", () => {});
    const t = tracker([TRIP_A], { snapshot: async () => ({ options: () => { throw new Error("boom"); } }) });
    const r = await start(t);
    assert.equal(r.etaISO, isoAt("08:17:00"));
    assert.equal(r.live, false);
  });

  it("adds a subway delay from the alerts, and announces each alert once", async () => {
    const TRIP_S = route(PW(60, [O, B1]), PT("08:03:00", "08:20:00", "2", "Ossington Station", "Bloor-Yonge Station", [B1, [43.67, -79.4], B2], "SUBWAY"), PW(60, [B2, DEST]));
    const delay = "Line 2 Bloor-Danforth: Delays of up to 10 minutes eastbound.";
    const state = { alerts: [alertOf(delay)] };
    const t = tracker([TRIP_S], { snapshot: async () => null, alerts: async () => state.alerts });
    let r = await start(t);
    assert.equal(r.etaISO, isoAt("08:31:00"));
    assert.equal(r.legs[0].delayMin, 10);
    assert.deepEqual(r.alerts.map((a) => [a.line, a.effect, a.text]), [["2", "delay", delay]]);
    assert.equal(r.announcement, `On the way. Walking to Line 2 at Ossington Station. Arriving about 8:31 AM. ${delay}`);
    assert.equal((await poll(t, "08:02:00")).announcementId, 1, "not again");
    const bypass = "Line 2 Bloor-Danforth: Bypass eastbound at Bloor-Yonge station due to a security incident.";
    state.alerts = [...state.alerts, alertOf(bypass)];
    r = await poll(t, "08:03:00");
    assert.equal(r.announcement, `Service alert. Arriving about 8:31 AM. ${bypass}`);
    assert.equal(r.announcementId, 2);
  });

  it("places a fix on the vehicle reported there, over the one due there by its predictions", async () => {
    const { state, live } = fakeLive();
    const index = await live.snapshot();
    index.aboard = (ride, f) => (ride.line === "A" && f.atMs === ms("08:08:30") ? { tripId: "T2", arriveMs: ms("08:24:00") } : null);
    state.following.T2 = { arriveMs: ms("08:25:00") };
    const t = tracker([TRIP_A, TRIP_B], live);
    await start(t);
    const r = await poll(t, "08:11:00", fixAt(ON_A, "08:08:30"));
    assert.equal(r.etaISO, isoAt("08:27:00"), "T2, followed by its predictions");
    assert.deepEqual(r.legs.map((l) => [l.departISO, l.live]), [[isoAt("08:08:30"), true]]);
  });

  it("times a subway ride by the next trains, without adding an alert's delay", async () => {
    const TRIP_S = route(PW(60, [O, B1]), PT("08:03:00", "08:20:00", "2", "Ossington Station", "Bloor-Yonge Station", [B1, [43.67, -79.4], B2], "SUBWAY"), PW(60, [B2, DEST]));
    const trains = [{ departMs: ms("08:06:00"), arriveMs: ms("08:23:00") }, { departMs: ms("08:09:00"), arriveMs: ms("08:26:00") }];
    const asked = [];
    const live = {
      snapshot: async () => null,
      alerts: async () => [alertOf("Line 2 Bloor-Danforth: Delays of up to 10 minutes eastbound.")],
      subway: async (rides) => {
        asked.push(rides.map((r) => r.fromName));
        return { options: (ride, now) => (ride.line === "2" ? trains.filter((o) => o.departMs >= now) : null) };
      },
    };
    const t = tracker([TRIP_S], live);
    let r = await start(t);
    assert.deepEqual(asked, [["Ossington Station"]]);
    assert.equal(r.etaISO, isoAt("08:24:00"), "the 08:06, plus the walk");
    assert.deepEqual(r.legs.map((l) => [l.departISO, l.live, l.delayMin]), [[isoAt("08:06:00"), true, undefined]]);
    // Still at the station after it left: the next one.
    r = await poll(t, "08:07:00", fixAt({ lat: B1[0], lng: B1[1] }, "08:07:00"));
    assert.equal(r.etaISO, isoAt("08:27:00"));
  });

  it("reports an empty plan as an error", async () => {
    assert.deepEqual(await start(tracker([])), { ok: false, error: "no route found" });
  });
});

describe("HTTP server: /trip", () => {
  let server, base;
  const request = (method, path) =>
    new Promise((resolve, reject) =>
      http
        .request(base + path, { method }, (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(b) }));
        })
        .on("error", reject)
        .end(),
    );

  beforeEach(async () => {
    clock = ms("08:00:00");
    mockGoogle(() => [TRIP_A, TRIP_B]);
    server = createServer().listen(0);
    await once(server, "listening");
    base = `http://localhost:${server.address().port}`;
  });
  afterEach(() => {
    server.close();
    clock = null;
  });

  it("starts a trip from ?at= to HOME_ADDRESS, leaving now, with step paths", async () => {
    const { status, body } = await request("POST", `/trip/start?at=${O.join(",")}`);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(google.calls.length, 1);
    const call = google.calls[0];
    assert.deepEqual(call.body.origin, { location: { latLng: LL(...O) } });
    assert.deepEqual(call.body.destination, { address: "home" });
    assert.equal(call.body.departureTime, undefined);
    assert.equal(call.body.arrivalTime, undefined);
    assert.match(call.headers["X-Goog-FieldMask"], /steps\.polyline/);
  });

  it("follows the trip with GET /trip?at=&accuracy=&fixAt=, and ends it", async () => {
    await request("POST", `/trip/start?at=${O.join(",")}&destination=${encodeURIComponent("1 Elsewhere St")}`);
    assert.deepEqual(google.calls[0].body.destination, { address: "1 Elsewhere St" });
    clock = ms("08:07:00");
    let { body } = await request("GET", `/trip?at=43.65,-79.39&accuracy=15&fixAt=${ms("08:06:00") / 1000}`);
    assert.equal(body.route, "A");
    assert.equal(body.resolved, true);
    assert.equal(body.lastFixISO, isoAt("08:06:00"));
    ({ body } = await request("GET", "/trip?at=None,None")); // no location: no fix, still fine
    assert.equal(body.ok, true);
    assert.deepEqual((await request("POST", "/trip/end")).body, { ok: true, active: false });
    assert.deepEqual((await request("GET", "/trip")).body, { ok: true, active: false });
  });

  it("keeps trips with different ids apart", async () => {
    await request("POST", `/trip/start?at=${O.join(",")}&id=alex`);
    assert.equal((await request("GET", "/trip")).body.active, false);
    assert.equal((await request("GET", "/trip?id=alex")).body.active, true);
  });

  it("only starts and ends trips on POST, and needs ?at=", async (t) => {
    t.mock.method(console, "error", () => {});
    assert.equal((await request("GET", `/trip/start?at=${O.join(",")}`)).status, 405);
    assert.equal((await request("GET", "/trip/end")).status, 405);
    for (const qs of ["", "?at=None,None", "?at=unknown"]) {
      const { body } = await request("POST", `/trip/start${qs}`);
      assert.equal(body.ok, false);
      assert.match(body.error, /at=/);
    }
    assert.equal(google.calls.length, 0);
  });
});

// =============================================================================
// ---- Vehicle positions and service alerts ------------------------------------
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-4, `${a} vs ${b}`);

describe("decodeVehiclePositions and decodeAlerts", () => {
  it("reads each vehicle's trip, position, time, id and occupancy, leaving out deleted and unplaced ones", () => {
    const feed = decodeVehiclePositions(
      encodeVehicles([
        { tripId: "t1", routeId: "L1", lat: 43.7, lng: -79.4, at: "08:09:40", id: "4001", occupancy: 2 },
        { routeId: "L1" }, // no position
        { tripId: "t2", routeId: "L1", lat: 43.71, lng: -79.4, deleted: true },
        { routeId: "M1", lat: 43.72, lng: -79.41 }, // between trips
      ]),
    );
    assert.equal(feed.timestampMs, ms("08:10:00"));
    assert.equal(feed.vehicles.length, 2);
    const [v, idle] = feed.vehicles;
    close(v.lat, 43.7);
    close(v.lng, -79.4);
    assert.deepEqual({ ...v, lat: 0, lng: 0 }, { tripId: "t1", routeId: "L1", vehicleId: "4001", lat: 0, lng: 0, timestampMs: ms("08:09:40"), occupancy: 2 });
    assert.equal(idle.tripId, null);
    assert.equal(idle.occupancy, null);
  });

  it("rejects a truncated position", () => {
    const buf = encodeVehicles([{ tripId: "t1", routeId: "L1", lat: 43.7, lng: -79.4 }]);
    assert.throws(() => decodeVehiclePositions(buf.subarray(0, buf.length - 2)));
  });

  it("reads alerts' periods, routes, stops and English text", () => {
    const feed = decodeAlerts(
      encodeAlerts([
        { id: "a1", text: "Line 2 Bloor-Danforth: Delays.", fr: "Ligne 2: retards.", routes: ["504", "505"], stops: ["123"], periods: [["08:00:00", "09:00:00"], [null, "10:00:00"]] },
      ]),
    );
    assert.equal(feed.timestampMs, ms("08:10:00"));
    assert.deepEqual(feed.alerts, [
      {
        id: "a1",
        periods: [{ startMs: ms("08:00:00"), endMs: ms("09:00:00") }, { startMs: null, endMs: ms("10:00:00") }],
        routeIds: ["504", "505"],
        stopIds: ["123"],
        header: "Line 2 Bloor-Danforth: Delays.",
        description: "Line 2 Bloor-Danforth: Delays.",
      },
    ]);
  });
});

const alertOf = (text, extra = {}) => parseAlert({ id: text.slice(0, 24), description: text, periods: [], ...extra });
const BYPASS = "Line 2 Bloor-Danforth: Bypass eastbound at Broadview station due to a security incident. Thank you for your patience.";
const DELAY_15 = "Line 2 Bloor-Danforth: Delays of up to 15 minutes eastbound from Kipling to Broadview stations due to a signal problem.";
const CLOSED_WEST = "Line 2 Bloor-Danforth: No service between St George and Kipling stations while we investigate a security incident. Shuttle buses are running.";
const DETOUR_504 = "504 King: Detour westbound via Church St, Richmond St E, York St, Queen St E and Spadina Ave due to a collision.";

describe("parseAlert", () => {
  it("reads which line, what, which way and where from the TTC's wording", () => {
    const a = alertOf(BYPASS);
    assert.deepEqual(
      { effect: a.effect, lines: a.lines, routes: a.routes, ways: [...a.ways], span: a.span, at: a.at, delayMs: a.delayMs },
      { effect: "closure", lines: ["2"], routes: [], ways: ["east"], span: null, at: ["broadview"], delayMs: 0 },
    );
    const d = alertOf(DETOUR_504);
    assert.deepEqual({ effect: d.effect, lines: d.lines, routes: d.routes, ways: [...d.ways] }, { effect: "detour", lines: [], routes: ["504"], ways: ["west"] });
    assert.equal(d.text, DETOUR_504);
  });

  it("reads a stretch of line, given either way", () => {
    assert.deepEqual(alertOf(CLOSED_WEST).span, ["st george", "kipling"]);
    assert.deepEqual(alertOf(DELAY_15).span, ["kipling", "broadview"]);
    assert.deepEqual(alertOf("Line 1 Yonge-University: No service between St Clair and Finch while we investigate.").span, ["st clair", "finch"]);
  });

  it("takes the longest delay stated, or ALERT_DELAY_MIN when none is", () => {
    assert.equal(alertOf(DELAY_15).delayMs, 15 * 60000);
    assert.equal(alertOf("Line 1: Delays of 5 to 10 minutes northbound.").delayMs, 10 * 60000);
    assert.equal(alertOf("Line 2 Bloor-Danforth: Trains are moving slowly westbound.").delayMs, 5 * 60000);
  });

  it("reads several lines in one subject", () => {
    assert.deepEqual(alertOf("Lines 1 and 2: No service at St George station due to a fire investigation.").lines, ["1", "2"]);
  });

  it("ignores alerts about no line or route, and ones saying service is back", () => {
    assert.equal(alertOf("Leaside: Elevator out of service between Eglinton Avenue north side entrance and concourse."), null);
    assert.equal(alertOf("Have proof of payment ready for inspection."), null);
    assert.equal(alertOf("Line 2 Bloor-Danforth: Regular service has resumed."), null);
    assert.deepEqual(parseAlerts({ alerts: [{ id: "x", description: BYPASS }, { id: "y", description: "Please look both ways." }] }).map((a) => a.id), ["x"]);
  });

  it("names stations the same way Google and the TTC do", () => {
    assert.equal(stationKey("St. George Station"), "st george");
    assert.equal(stationKey("Bloor-Yonge Station"), "bloor yonge");
    assert.equal(stationKey("Queen's Park"), "queens park");
    assert.equal(stationKey("Eglinton West"), "cedarvale");
    assert.equal(stationKey("Dundas Station"), "tmu");
    assert.equal(stationKey("Dundas West Station"), "dundas west");
  });
});

describe("alertsFor", () => {
  const sub = (line, from, to, vehicle = "SUBWAY") => [
    { line, from: `${from} Station`, to: `${to} Station` },
    { line, vehicle, from: LL(43.66, -79.43), to: LL(43.67, -79.39) },
  ];
  const hit = (text, ride) => alertsFor([alertOf(text)], ...ride);
  const none = { alerts: [], delayMs: 0, disrupted: false };

  it("delays a ride on the stretch and in the direction the alert names", () => {
    const r = hit(DELAY_15, sub("2", "Dundas West", "Bloor-Yonge"));
    assert.equal(r.delayMs, 15 * 60000);
    assert.equal(r.disrupted, false);
    assert.deepEqual(r.alerts.map((a) => a.effect), ["delay"]);
    assert.deepEqual(hit(DELAY_15, sub("2", "Bloor-Yonge", "Dundas West")), none, "westbound");
    assert.deepEqual(hit(DELAY_15, sub("2", "Pape", "Kennedy")), none, "east of the delays");
  });

  it("marks a ride disrupted only when the closure covers more than its end", () => {
    assert.equal(hit(CLOSED_WEST, sub("2", "Dundas West", "Bloor-Yonge")).disrupted, true);
    assert.deepEqual(hit(CLOSED_WEST, sub("2", "St George", "Bloor-Yonge")), none);
  });

  it("counts a station bypass only where you get on or off", () => {
    assert.equal(hit(BYPASS, sub("2", "Bloor-Yonge", "Broadview")).disrupted, true);
    assert.deepEqual(hit(BYPASS, sub("2", "Bloor-Yonge", "Pape")), none, "passing through");
    assert.deepEqual(hit(BYPASS, sub("2", "Broadview", "Bloor-Yonge")), none, "westbound");
  });

  it("knows Line 1 runs south to Union and north from it", () => {
    const south = "Line 1 Yonge-University: Delays of up to 10 minutes southbound.";
    assert.equal(hit(south, sub("1", "Queen's Park", "Union")).delayMs, 10 * 60000);
    assert.deepEqual(hit(south, sub("1", "Union", "Bloor-Yonge")), none);
    assert.equal(hit(south, sub("1", "St Patrick", "Queen")).delayMs, 10 * 60000, "through Union: both ways");
  });

  it("can't place stations on lines it has no list for: delays count, closures are only passed on", () => {
    const ride = sub("5", "Kennedy", "Science Centre", "TRAM");
    const closed = hit("Line 5 Eglinton: No service between Kennedy and Laird stations.", ride);
    assert.equal(closed.disrupted, false);
    assert.equal(closed.alerts.length, 1);
    assert.equal(hit("Line 5 Eglinton: Delays of up to 8 minutes between Kennedy and Laird.", ride).delayMs, 8 * 60000);
  });

  it("disrupts every ride on a line closed outright", () => {
    assert.equal(hit("Line 4 Sheppard: No service due to a power problem.", sub("4", "Sheppard-Yonge", "Leslie")).disrupted, true);
  });

  it("passes bus and streetcar alerts on, without changing anything, in the direction named", () => {
    const west = [{ line: "504A", from: "King St at Church", to: "King St at Spadina" }, { line: "504A", vehicle: "TRAM", from: LL(43.649, -79.376), to: LL(43.645, -79.395) }];
    const r = alertsFor([alertOf(DETOUR_504)], ...west);
    assert.deepEqual({ ...r, alerts: r.alerts.map((a) => a.text) }, { alerts: [DETOUR_504], delayMs: 0, disrupted: false });
    const east = [west[0], { ...west[1], from: west[1].to, to: west[1].from }];
    assert.deepEqual(alertsFor([alertOf(DETOUR_504)], ...east), none);
  });

  it("keeps subway alerts off buses numbered like the line, and route alerts off the subway", () => {
    assert.deepEqual(hit(DELAY_15, sub("2", "Dundas West", "Bloor-Yonge", "BUS")), none);
    assert.deepEqual(hit("2 Line 2 Shuttle: Detour eastbound.", sub("2", "Dundas West", "Bloor-Yonge")), none);
  });
});

// Bus 29 to Dufferin, then Line 2 east to Bloor-Yonge, arriving 08:51.
const TS = (dep, arr, line, from, to) => {
  const step = T(dep, arr, line, from, to);
  step.transitDetails.transitLine.vehicle.type = "SUBWAY";
  return step;
};
const SUB = route(W(60), T("08:20:00", "08:30:00", "29", "Home Stop", "Dufferin Station"), W(60), TS("08:35:00", "08:50:00", "2", "Dufferin Station", "Bloor-Yonge Station"), W(60));
const SUB_DELAY = "Line 2 Bloor-Danforth: Delays of up to 10 minutes eastbound due to a signal problem.";
const SUB_CLOSED = "Line 2 Bloor-Danforth: No service between Keele and Broadview stations while we investigate.";

describe("applyAlerts", () => {
  const R_SUB = summarizeRoute(stepsOf(SUB));

  it("makes a delayed subway ride take longer, moving the rides before it earlier", () => {
    const r = applyAlerts(R_SUB, [alertOf(SUB_DELAY)]);
    assert.equal(r.leaveHouseMs, R_SUB.leaveHouseMs - 10 * 60000);
    assert.equal(r.arriveWorkMs, R_SUB.arriveWorkMs);
    assert.deepEqual(
      r.legs.map((l) => [l.line, l.departISO, l.arriveISO, l.scheduledDepartISO, l.delayMin, l.alerts?.length]),
      [
        ["29", isoAt("08:10:00"), isoAt("08:20:00"), at("08:20:00"), undefined, undefined],
        ["2", isoAt("08:25:00"), at("08:50:00"), at("08:35:00"), 10, 1],
      ],
    );
    assert.equal(r.disrupted, false);
    assert.equal(R_SUB.legs[0].departISO, at("08:20:00"), "the original is untouched");
  });

  it("adds up delays on more than one subway ride", () => {
    const two = summarizeRoute(stepsOf(route(W(60), TS("08:20:00", "08:30:00", "1", "Union Station", "St George Station"), W(60), TS("08:35:00", "08:50:00", "2", "St George Station", "Bloor-Yonge Station"), W(60))));
    const r = applyAlerts(two, [alertOf(SUB_DELAY), alertOf("Line 1 Yonge-University: Delays of up to 4 minutes northbound.")]);
    assert.equal(r.leaveHouseMs, two.leaveHouseMs - 14 * 60000);
    assert.equal(r.legs[0].departISO, isoAt("08:06:00"));
  });

  it("marks the route disrupted for a closure on your stretch", () => {
    assert.equal(applyAlerts(R_SUB, [alertOf(SUB_CLOSED)]).disrupted, true);
  });

  it("returns the route itself when no alert concerns it", () => {
    assert.equal(applyAlerts(R_SUB, [alertOf(DETOUR_504)]), R_SUB);
    assert.equal(applyAlerts(R_SUB, []), R_SUB);
  });

  it("lets live re-timing keep the subway's delay and find a bus for the earlier connection", () => {
    const delayed = applyAlerts(R_SUB, [alertOf(SUB_DELAY)]);
    // Must reach Dufferin by 08:25 − 1 walk − 4 = 08:20.
    const opts = (ride) => (ride.line === "29" ? [{ departMs: ms("08:08:00"), arriveMs: ms("08:19:00") }, { departMs: ms("08:12:00"), arriveMs: ms("08:22:00") }] : null);
    const r = retimeRoute(delayed, opts, ms("08:57:00"));
    assert.equal(r.legs[0].departISO, isoAt("08:08:00"));
    assert.equal(r.legs[0].scheduledDepartISO, at("08:20:00"), "the timetable's time, not the shifted one");
    assert.equal(r.legs[1].delayMin, 10);
  });
});

describe("chooseCommute with service alerts", () => {
  const plan = () => planCommute(DEADLINE, {}, ms("07:30:00"));
  const choose = async (routes, texts) => {
    mockGoogle(routes);
    return chooseCommute(await plan(), { now: ms("07:30:00"), alerts: texts.map((t) => alertOf(t)) });
  };

  it("leaves earlier for a subway delay, and says why", async () => {
    const r = await choose([Z, SUB], [SUB_DELAY]);
    assert.equal(r.route, "29 → 2");
    assert.equal(r.leaveAtISO, isoAt("08:07:00"));
    assert.equal(r.arriveAtISO, isoAt("08:51:00"));
    assert.equal(r.disrupted, false);
    assert.deepEqual(r.alerts, [{ id: SUB_DELAY.slice(0, 24), line: "2", effect: "delay", text: SUB_DELAY }]);
    assert.equal(r.summary, `Take 29 from Home Stop at 8:10 AM, then 2 from Dufferin Station at 8:25 AM. Arrive 8:51 AM. ${SUB_DELAY}`);
  });

  it("avoids a route through a closed stretch, even when it leaves later", async () => {
    const r = await choose([Z, SUB], [SUB_CLOSED]);
    assert.equal(r.route, "Z");
    assert.equal(r.disrupted, false);
    assert.deepEqual(r.alerts, []);
    assert.deepEqual(r.alternatives, [], "the disrupted route isn't offered as an alternative");
  });

  it("still answers when every route is disrupted, and says so", async () => {
    const r = await choose([SUB], [SUB_CLOSED]);
    assert.equal(r.route, "29 → 2");
    assert.equal(r.disrupted, true);
    assert.match(r.summary, /No service between Keele and Broadview/);
  });

  it("reports no alerts when there are none", async () => {
    const r = await best([Z, SUB]);
    assert.equal(r.disrupted, false);
    assert.deepEqual(r.alerts, []);
    assert.equal(r.summary, "Take 29 from Home Stop at 8:20 AM, then 2 from Dufferin Station at 8:35 AM. Arrive 8:51 AM.");
  });
});

// Line L from 0th to 3rd. G1-G4 run N0 -> N1 -> N3; PRE runs earlier in
// G1's block.
const GHOST_FILES = {
  "routes.txt": "route_id,route_short_name\nL1,L\n",
  "stops.txt": ["stop_id,stop_name,stop_lat,stop_lon", "N0,0th,43.6900,-79.4000", "N1,1st,43.7000,-79.4000", "N3,3rd,43.7200,-79.4000"].join("\n"),
  "stop_times.txt": [
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
    ...["G1", "G2", "G3", "G4", "PRE"].flatMap((t) => [`${t},08:00:00,08:00:00,N0,1`, `${t},08:05:00,08:05:00,N1,2`, `${t},08:15:00,08:15:00,N3,3`]),
  ].join("\n"),
  "trips.txt": ["trip_id,route_id,service_id,block_id", "G1,L1,1,BA", "G2,L1,1,BB", "G3,L1,1,BC", "G4,L1,1,BD", "PRE,L1,1,BA", "NOBLOCK,L1,1,"].join("\r\n"),
};
const loadGtfsWithBlocks = async (files) => {
  const zip = makeZip(files);
  return { ...parseStaticGtfs(zip), trips: await parseStopTimes(zip), blocks: await parseTripBlocks(zip) };
};
const GHOST = await loadGtfsWithBlocks(GHOST_FILES);
const GHOST_TRIPS = [
  { routeId: "L1", tripId: "G1", stops: [{ stopId: "N1", arr: "08:15:00" }, { stopId: "N3", arr: "08:25:00" }] }, // its block's bus is out
  { routeId: "L1", tripId: "G2", stops: [{ stopId: "N1", arr: "08:17:00" }, { stopId: "N3", arr: "08:27:00" }] }, // nobody
  { routeId: "L1", tripId: "G3", stops: [{ stopId: "N0", dep: "08:16:00" }, { stopId: "N1", arr: "08:18:00" }, { stopId: "N3", arr: "08:28:00" }] }, // not started
  { routeId: "L1", tripId: "G4", stops: [{ stopId: "N1", arr: "08:19:00" }, { stopId: "N3", arr: "08:29:00" }] }, // its bus went quiet
];
const GHOST_VEHICLES = [
  { tripId: "PRE", routeId: "L1", lat: 43.68, lng: -79.4, occupancy: 0 },
  { tripId: "G3", routeId: "L1", lat: 43.69, lng: -79.4, occupancy: 2 },
  { tripId: "G4", routeId: "L1", lat: 43.695, lng: -79.4, at: "07:59:00" },
];

describe("live index: ghost trips and crowding", () => {
  const RIDE = { line: "L", vehicle: "BUS", from: LL(43.70001, -79.40001), to: LL(43.72001, -79.40001), departMs: ms("08:15:00"), arriveMs: ms("08:25:00") };
  const index = (vehicles) =>
    createLiveIndex(GHOST, decodeTripUpdates(encodeFeed(GHOST_TRIPS, "08:10:30")), {
      vehicles: vehicles && decodeVehiclePositions(encodeVehicles(vehicles, "08:10:30")),
    });

  it("reads each trip's block", async () => {
    assert.deepEqual([...GHOST.blocks], [["G1", "BA"], ["G2", "BB"], ["G3", "BC"], ["G4", "BD"], ["PRE", "BA"]]);
    assert.equal((await parseTripBlocks(makeZip({ "routes.txt": "" }))).size, 0);
  });

  it("drops trips predicted partway along with no bus on them or their block, or whose bus has gone quiet", () => {
    const idx = index(GHOST_VEHICLES);
    assert.deepEqual(idx.options(RIDE, ms("08:10:30")).map((o) => o.tripId), ["G1", "G3"]);
    assert.equal(idx.ghosts, 2);
  });

  it("trusts every prediction when there are no vehicle positions", () => {
    const idx = index(null);
    assert.deepEqual(idx.options(RIDE, ms("08:10:30")).map((o) => o.tripId), ["G1", "G2", "G3", "G4"]);
    assert.equal(idx.ghosts, 0);
  });

  it("says how full the bus on the trip is", () => {
    const [g1, g3] = index(GHOST_VEHICLES).options(RIDE, ms("08:10:30"));
    assert.equal(g1.occupancy, undefined, "the block's bus is on another trip");
    assert.equal(g3.occupancy, "few_seats_available");
    const r = retimeRoute(summarizeRoute(stepsOf(route(W(60), T("08:18:00", "08:28:00", "L", "Home Stop", "Office Stop"), W(60)))), () => [g3], ms("08:57:00"));
    assert.equal(r.legs[0].occupancy, "few_seats_available");
  });
});

describe("live index: placing a fix on the bus you're on", () => {
  // SCHED is northbound past 2nd; SB is southbound across the street.
  const trips = [
    { routeId: "L1", tripId: "SCHED", stops: [{ stopId: "N2", arr: "08:15:00" }] },
    { routeId: "L1", tripId: "SB", stops: [{ stopId: "S1", arr: "08:14:00" }] },
  ];
  const tracks = new Map([
    ["SCHED", { routeId: "L1", points: [{ lat: 43.709, lng: -79.4, ms: ms("08:10:00") }, { lat: 43.711, lng: -79.4, ms: ms("08:11:00") }] }],
    ["SB", { routeId: "L1", points: [{ lat: 43.7101, lng: -79.4003, ms: ms("08:10:30") }] }],
    ["OTHER", { routeId: "M1", points: [{ lat: 43.71, lng: -79.40005, ms: ms("08:10:30") }] }],
  ]);
  const idx = createLiveIndex(GTFS, decodeTripUpdates(encodeFeed(trips)), { tracks });
  const fix = (lat, hms, accuracyM = 20) => ({ lat, lng: -79.40005, accuracyM, atMs: ms(hms) });

  it("finds the vehicle on the line that was where you were, heading to your stop", () => {
    // SB is nearer, but going the other way; OTHER is on another line.
    assert.deepEqual(idx.aboard(RIDE, fix(43.71, "08:10:30")), { tripId: "SCHED", arriveMs: ms("08:20:00") });
  });

  it("finds nothing too far away, or with no position near the fix's time", () => {
    assert.equal(idx.aboard(RIDE, fix(43.716, "08:10:30")), null);
    assert.equal(idx.aboard(RIDE, fix(43.71, "08:04:00")), null);
    assert.deepEqual(idx.aboard(RIDE, fix(43.7115, "08:11:50")), { tripId: "SCHED", arriveMs: ms("08:20:00") }, "near its last position");
  });

  it("only places buses and streetcars, and only with positions to go on", () => {
    assert.equal(idx.aboard({ ...RIDE, vehicle: "SUBWAY" }, fix(43.71, "08:10:30")), null);
    assert.equal(createLiveIndex(GTFS, decodeTripUpdates(encodeFeed(trips))).aboard(RIDE, fix(43.71, "08:10:30")), null);
  });
});

// =============================================================================
// ---- Subway next-train times (NTAS) -------------------------------------------
const platform = (line, direction, text, trains, code) => ({ line, direction, nextTrains: trains, directionText: text, stopCode: code });
// The TTC's answers, by platform code.
const NTAS_FIXTURE = {
  // St George
  13857: [platform("1", "1", "Southbound to Finch via Union", "2, 13, 15", "13857")],
  13858: [platform("1", "0", "Northbound to Vaughan Metropolitan Centre", "4, 9, 9", "13858")],
  13855: [platform("2", "1", "Westbound to Kipling", "5, 10, 15", "13855")],
  13856: [platform("2", "0", "Eastbound to Kennedy", "1, 3, 6", "13856")],
  // Union: both platforms say "Northbound"
  13816: [platform("1", "1", "Northbound to Finch", "0, 3, 8", "13816")],
  13815: [platform("1", "0", "Northbound to Vaughan Metropolitan Centre", "2, 3, 5", "13815")],
  // Eglinton: a short turn on Line 1, and Line 5
  13796: [platform("1", "1", "Northbound to Finch", "4", "13796")],
  13795: [platform("1", "0", "Southbound to St Clair", "3", "13795")],
  16074: [platform("5", "1", "Westbound to Mount Dennis", "1, 5", "16074")],
  16073: [platform("5", "0", "Eastbound to Kennedy", "2, 7", "16073")],
  // Dufferin
  13766: [platform("2", "0", "Eastbound to Kennedy", "20, 27, 34", "13766")],
  13765: [platform("2", "1", "Westbound to Kipling", "21", "13765")],
};
const STATION_LL = {
  "St George": LL(43.6682, -79.3998), "Bloor-Yonge": LL(43.6711, -79.3858), Union: LL(43.6453, -79.3806),
  Spadina: LL(43.6672, -79.4037), King: LL(43.6490, -79.3779), "St Andrew": LL(43.6476, -79.3848),
  Eglinton: LL(43.7057, -79.3983), "Science Centre": LL(43.7187, -79.3389), Dufferin: LL(43.6601, -79.4357),
};
// A subway ride as summarizeRoute gives it, scheduled `dep` -> `arr`.
const subRide = (line, from, to, dep = "08:10:00", arr = "08:20:00", vehicle = "SUBWAY") => ({
  line, vehicle, fromName: `${from} Station`, toName: `${to} Station`,
  from: STATION_LL[from], to: STATION_LL[to], departMs: ms(dep), arriveMs: ms(arr), walkBeforeMs: 0,
});

describe("parsePlatform", () => {
  it("reads the line, the next trains, and where they're heading", () => {
    assert.deepEqual(parsePlatform(NTAS_FIXTURE[13857]), [{ line: "1", minutes: [2, 13, 15], way: "south", toward: "finch" }]);
    assert.deepEqual(parsePlatform([platform("5", "0", "Eastbound to Kennedy", "", "x")]), [{ line: "5", minutes: [], way: "east", toward: "kennedy" }]);
  });

  it("copes with answers it doesn't expect", () => {
    assert.deepEqual(parsePlatform({ error: "x" }), []);
    assert.deepEqual(parsePlatform([{ nextTrains: "soon, -1" }]), [{ line: "", minutes: [], way: null, toward: null }]);
  });
});

describe("next-train times (NTAS)", () => {
  let net;
  const fakeFetch = async (url) => {
    const code = url.split("/").pop();
    net.calls.push(code);
    const body = net.answers[code];
    if (body === undefined) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
  const lookup = (rides) => createNtasSource({ fetch: fakeFetch }).lookup(rides, clock);

  beforeEach((t) => {
    t.mock.method(console, "warn", () => {});
    clock = ms("08:10:00");
    net = { calls: [], answers: { ...NTAS_FIXTURE } };
  });
  afterEach(() => (clock = null));

  it("times a ride by the trains on the platform heading past where you get off", async () => {
    const rides = [subRide("2", "St George", "Bloor-Yonge", "08:11:00", "08:14:00"), subRide("1", "St George", "Union"), subRide("1", "St George", "Spadina")];
    const ntas = await lookup(rides);
    assert.deepEqual(fmt(ntas.options(rides[0], clock)), ["08:11-08:14", "08:13-08:16", "08:16-08:19"]);
    assert.deepEqual(fmt(ntas.options(rides[1], clock)), ["08:12-08:22", "08:23-08:33", "08:25-08:35"], "southbound, to Finch via Union");
    assert.deepEqual(fmt(ntas.options(rides[2], clock)), ["08:14-08:24", "08:19-08:29"], "the same train listed twice counts once");
    assert.deepEqual(net.calls.sort(), ["13855", "13856", "13857", "13858"]);
  });

  it("tells Union's two northbound platforms apart by where they go", async () => {
    const rides = [subRide("1", "Union", "King", "08:10:00", "08:12:00"), subRide("1", "Union", "St Andrew", "08:10:00", "08:12:00")];
    const ntas = await lookup(rides);
    assert.deepEqual(fmt(ntas.options(rides[0], clock)), ["08:10-08:12", "08:13-08:15", "08:18-08:20"]);
    assert.deepEqual(fmt(ntas.options(rides[1], clock)), ["08:12-08:14", "08:13-08:15", "08:15-08:17"]);
  });

  it("leaves out trains that turn back before your stop", async () => {
    const ride = subRide("1", "Eglinton", "Union");
    assert.equal((await lookup([ride])).options(ride, clock), null);
  });

  it("goes by compass on lines whose stations it can't put in order", async () => {
    const ride = subRide("5", "Eglinton", "Science Centre", "08:12:00", "08:20:00", "TRAM");
    assert.deepEqual(fmt((await lookup([ride])).options(ride, clock)), ["08:12-08:20", "08:17-08:25"]);
  });

  it("only vouches for a ride when a train is due at or after the scheduled one, and not for trains gone", async () => {
    const ride = subRide("1", "Union", "King", "08:19:00", "08:21:00");
    const ntas = await lookup([ride]);
    assert.equal(ntas.options(ride, clock), null, "the last train known is 08:18");
    const now = subRide("1", "Union", "King", "08:10:00", "08:12:00");
    assert.deepEqual(fmt(ntas.options(now, clock + 15000)), ["08:13-08:15", "08:18-08:20"], "the 08:10 has left");
  });

  it("has nothing to say about buses, streetcars, stations it doesn't know, or old times", async () => {
    const ride = subRide("2", "St George", "Bloor-Yonge", "08:11:00", "08:14:00");
    const ntas = await lookup([ride]);
    assert.equal(ntas.options({ ...ride, vehicle: "BUS" }, clock), null);
    assert.equal(ntas.options({ ...ride, line: "505", vehicle: "TRAM" }, clock), null);
    assert.equal(ntas.options({ ...ride, fromName: "Nowhere Station" }, clock), null);
    assert.equal(ntas.options(ride, clock + 2 * 60000 + 1), null);
  });

  it("asks only about subway rides leaving within LIVE_HORIZON_MIN", async () => {
    await lookup([
      subRide("2", "St George", "Bloor-Yonge", "08:41:00", "08:44:00"),
      { ...subRide("2", "St George", "Bloor-Yonge"), vehicle: "BUS" },
      subRide("2", "Nowhere", "Bloor-Yonge"),
    ]);
    assert.deepEqual(net.calls, []);
  });

  it("asks about each platform at most every 20 seconds, and rides out failures on the last answer", async () => {
    const ntas = createNtasSource({ fetch: fakeFetch });
    const ride = subRide("1", "Union", "King", "08:10:00", "08:12:00");
    await ntas.lookup([ride], clock);
    await ntas.lookup([ride], clock);
    assert.equal(net.calls.length, 2);
    net.answers = {}; // NTAS down
    clock += 20000;
    const after = await ntas.lookup([ride], clock);
    assert.equal(net.calls.length, 4);
    assert.deepEqual(fmt(after.options(ride, clock)), ["08:13-08:15", "08:18-08:20"]);
  });
});

describe("combineLive", () => {
  const index = { options: () => [{ departMs: 1, arriveMs: 2 }], following: () => "f", aboard: () => "a" };
  const subway = { options: () => [{ departMs: 3, arriveMs: 4 }] };

  it("sends subway and light rail rides to the next-train times, the rest to the bus index", () => {
    const live = combineLive(index, subway);
    assert.equal(live.options({ line: "2", vehicle: "SUBWAY" })[0].departMs, 3);
    assert.equal(live.options({ line: "5", vehicle: "TRAM" })[0].departMs, 3);
    assert.equal(live.options({ line: "505", vehicle: "TRAM" })[0].departMs, 1);
    assert.equal(live.options({ line: "5", vehicle: "BUS" })[0].departMs, 1, "a shuttle bus");
    assert.equal(live.following, index.following);
    assert.equal(combineLive(null, subway).options({ line: "63", vehicle: "BUS" }), null);
    assert.equal(combineLive(null, null), null);
  });

  it("keeps Lines 5 and 6 off the shuttle buses numbered 5 and 6 in the bus schedule", () => {
    const gtfs = { ...GTFS, routeIds: new Map([...GTFS.routeIds, ["5", new Set(["L1"])]]) };
    assert.equal(liveIndex(FEED_TRIPS, gtfs).options({ ...RIDE, line: "5", vehicle: "TRAM" }, ms("08:10:00")), null);
  });
});

describe("chooseCommute with next-train times", () => {
  beforeEach((t) => {
    t.mock.method(console, "warn", () => {});
  });
  afterEach(() => (clock = null));
  const ntasLive = async (plan, now) => {
    clock = now;
    const fetchFn = async (url) => ({ ok: true, status: 200, json: async () => NTAS_FIXTURE[url.split("/").pop()] ?? [] });
    return combineLive(null, await createNtasSource({ fetch: fetchFn }).lookup(plan.candidates.flatMap((c) => c.rides), now));
  };

  it("catches the latest train that still arrives in time", async () => {
    mockGoogle([SUB]);
    const p = await planCommute(DEADLINE, {}, ms("07:30:00"));
    const now = ms("08:10:00");
    const r = chooseCommute(p, { now, live: await ntasLive(p, now) });
    // Trains at 08:30, 08:37, 08:44, each 15 min to Bloor-Yonge; must be there by 08:56.
    assert.deepEqual(r.legs.map((l) => [l.line, l.departISO, l.live]), [["29", at("08:20:00"), false], ["2", isoAt("08:37:00"), true]]);
    assert.equal(r.arriveAtISO, isoAt("08:53:00"));
    assert.equal(r.leaveAtISO, isoAt("08:17:00"));
  });

  it("doesn't add an alert's delay to a ride the next trains cover", async () => {
    mockGoogle([SUB]);
    const p = await planCommute(DEADLINE, {}, ms("07:30:00"));
    const now = ms("08:10:00");
    const r = chooseCommute(p, { now, live: await ntasLive(p, now), alerts: [alertOf(SUB_DELAY)] });
    assert.equal(r.leaveAtISO, isoAt("08:17:00"), "not moved earlier");
    assert.equal(r.legs[1].delayMin, undefined);
    assert.deepEqual(r.alerts.map((a) => a.effect), ["delay"], "still reported");
  });
});
