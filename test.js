// Run: node test.js   (no network or API key needed; Google's API is mocked)
"use strict";
process.env.GOOGLE_API_KEY = "test";
process.env.HOME_ADDRESS = "home";
process.env.WORK_ADDRESS = "work";
process.env.TZ = "UTC";
const assert = require("node:assert");

const D = "2026-11-25T";
const loc = { latLng: { latitude: 1, longitude: 2 } };
const W = (s) => ({ travelMode: "WALK", staticDuration: `${s}s` });
const T = (dep, arr, line, from, to) => ({
  travelMode: "TRANSIT",
  transitDetails: {
    stopDetails: {
      departureTime: `${D}${dep}Z`,
      arrivalTime: `${D}${arr}Z`,
      departureStop: { name: from, location: loc },
      arrivalStop: { name: to, location: loc },
    },
    transitLine: { nameShort: line, vehicle: { type: "BUS" } },
  },
});
const endA = [8, 30, 387, 57, 15, 9, 11, 72, 77].map(W);
const endC = [4, 88, 9, 11, 72, 77].map(W);
const transferWalk = [47, 18, 15, 46, 39, 22].map(W);
const route = (steps) => ({ legs: [{ steps }] });

// Mock transit response (timings preserved)
const ROUTES = [
  route([
    W(52),
    W(64),
    T("12:45:22", "13:08:52", "10A", "Maple & 1st", "Oak & 5th"),
    W(15),
    W(42),
    T("13:14:11", "13:28:13", "20", "5th & Oak", "5th & Pine"),
    ...endA,
  ]),
  route([
    W(52),
    W(64),
    T("12:45:22", "12:55:00", "10A", "Maple & 1st", "Maple Stn"),
    W(15),
    W(53),
    T("13:01:21", "13:09:03", "2", "Maple", "Central"),
    W(44),
    W(133),
    W(36),
    T("13:20:15", "13:31:06", "30", "Pine & 2nd", "Hillside"),
    ...endC,
  ]),
  route([
    W(84),
    T("12:41:55", "12:59:19", "40", "1st & Maple", "Westgate"),
    W(16),
    W(73),
    T("13:04:35", "13:09:35", "1", "Westgate", "Library"),
    ...transferWalk,
    T("13:19:09", "13:31:06", "30", "Library Stn", "Hillside"),
    ...endC,
  ]),
  route([
    W(52),
    W(64),
    T("12:36:22", "12:59:52", "10A", "Maple & 1st", "Oak & 5th"),
    W(15),
    W(42),
    T("13:08:11", "13:22:13", "20", "5th & Oak", "5th & Pine"),
    ...endA,
  ]),
  route([
    W(84),
    T("12:38:54", "12:58:54", "50", "1st & Maple", "Southgate"),
    W(33),
    W(8),
    W(9),
    W(27),
    T("13:05:48", "13:12:06", "1", "Southgate", "Library"),
    ...transferWalk,
    T("13:19:09", "13:31:06", "30", "Library Stn", "Hillside"),
    ...endC,
  ]),
  route([
    W(122),
    W(311),
    W(25),
    T("12:48:41", "12:59:51", "60", "Market & Cedar", "Southgate"),
    W(33),
    W(8),
    W(9),
    W(27),
    T("13:05:48", "13:12:06", "1", "Southgate", "Library"),
    ...transferWalk,
    T("13:19:09", "13:31:06", "30", "Library Stn", "Hillside"),
    ...endC,
  ]),
];

let fetchCalls = 0;
let lastBody = null;
global.fetch = async (_url, opts) => {
  fetchCalls++;
  lastBody = JSON.parse(opts.body);
  return { ok: true, json: async () => ({ routes: ROUTES }) };
};

const { createServer } = require("./server");
const { parseWaypoint } = require("./commute");

(async () => {
  assert.deepStrictEqual(parseWaypoint("10.5, -20.5"), {
    location: { latLng: { latitude: 10.5, longitude: -20.5 } },
  });
  assert.deepStrictEqual(parseWaypoint("1 Main St"), { address: "1 Main St" });

  const server = createServer().listen(0);
  const base = `http://localhost:${server.address().port}`;
  const get = (path) =>
    new Promise((resolve, reject) =>
      require("node:http")
        .get(base + path, (res) => {
          let b = "";
          res.on("data", (c) => (b += c));
          res.on("end", () => resolve(JSON.parse(b)));
        })
        .on("error", reject),
    );

  const epoch = Date.parse(D + "13:40:00Z") / 1000;
  const r = await get(`/commute?arrive=${epoch}`);
  console.log(
    r.summary,
    "\nleave:",
    r.leaveAtISO,
    "| route:",
    r.route,
    "| alternatives:",
    r.alternatives.map((a) => a.route),
  );

  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.route, "10A → 2 → 30");
  assert.strictEqual(r.leaveAtISO, "2026-11-25T12:41:26.000Z");
  assert.strictEqual(r.legs[0].from, "Maple & 1st");
  assert.strictEqual(
    fetchCalls,
    1,
    "tight routes that can't win should not trigger re-queries",
  );

  await get(`/commute?arrive=${epoch}`);
  assert.strictEqual(fetchCalls, 1, "second call should be served from cache");

  // origin/destination request params override env defaults and get their own cache entries
  await get(
    `/commute?arrive=${epoch}&origin=${encodeURIComponent("123 Example Ave")}&destination=12.34,-56.78`,
  );
  assert.strictEqual(fetchCalls, 2);
  assert.deepStrictEqual(lastBody.origin, { address: "123 Example Ave" });
  assert.deepStrictEqual(lastBody.destination, {
    location: { latLng: { latitude: 12.34, longitude: -56.78 } },
  });
  await get(`/commute?arrive=${epoch}`); // default env locations, still cached
  assert.strictEqual(fetchCalls, 2);

  // Concurrent identical requests share a single upstream lookup
  const epoch2 = epoch + 60;
  const [c1, c2] = await Promise.all([
    get(`/commute?arrive=${epoch2}`),
    get(`/commute?arrive=${epoch2}`),
  ]);
  assert.strictEqual(fetchCalls, 3, "concurrent requests should be deduped");
  assert.deepStrictEqual(c1, c2);

  // Epoch milliseconds are accepted too
  assert.strictEqual((await get(`/commute?arrive=${epoch2 * 1000}`)).ok, true);
  assert.strictEqual(fetchCalls, 3, "ms epoch should hit the same cache entry");

  // Upstream errors (even non-JSON ones) surface as ok:false and aren't cached
  const realFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => {
      throw new SyntaxError("Unexpected token <");
    },
  });
  const failed = await get(`/commute?arrive=${epoch + 120}`);
  assert.strictEqual(failed.ok, false);
  assert.match(failed.error, /Routes API 502/);
  global.fetch = realFetch;
  assert.strictEqual((await get(`/commute?arrive=${epoch + 120}`)).ok, true);

  assert.strictEqual((await get("/commute")).ok, false);
  assert.strictEqual((await get("/commute?arrive=garbage")).ok, false);
  assert.strictEqual((await get("/nope")).ok, false);
  assert.strictEqual((await get("/health")).status, "ok");

  server.close();
  console.log("all tests passed");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
