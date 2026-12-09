// Checks live matching against the TTC's real data: npm run check:live
//
// Downloads the BusTime schedule (~65 MB; pass a saved copy's path to skip
// that) and the current predictions feed, then:
//   1. confirms the feed's stop ids are the schedule's,
//   2. runs a sample of rides on vehicles in the feed through live matching,
//      each to the trip's last stop (which the feed never lists) and named
//      with a branch letter, as Google names lines ("63X"),
//   3. reports the next live 63s from Ossington & Queen to Ossington Station,
//   4. confirms vehicle positions are on the predicted trips, and counts the
//      ghosts (trips predicted partway along with no bus),
//   5. lists the service alerts that concern a line or route, as read,
//   6. checks the subway next-train times (NTAS): every station in order on
//      Lines 1, 2 and 4 has platform codes, and sample rides get times from
//      the right platform.
// Exits non-zero if live matching looks broken.
import { readFileSync } from "node:fs";
import {
  parseStaticGtfs,
  parseStopTimes,
  parseTripBlocks,
  readZipEntries,
  parseCsv,
} from "../src/gtfs-static.js";
import { decodeTripUpdates, decodeVehiclePositions, decodeAlerts } from "../src/gtfs-rt.js";
import { createLiveIndex } from "../src/live.js";
import { activeAlerts, parseAlerts } from "../src/alerts.js";
import { createNtasSource } from "../src/ntas.js";
import NTAS_STATIONS from "../src/ntas-stations.js";
import { LINES } from "../src/subway.js";
import {
  TTC_TRIP_UPDATES_URL,
  TTC_VEHICLES_URL,
  TTC_ALERTS_URL,
  TTC_GTFS_URL,
} from "../src/config.js";

const CKAN =
  "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=surface-routes-and-schedules-for-bustime";
const SAMPLE = 200;

const get = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};
const metres = (a, b) => {
  const r = Math.PI / 180;
  const x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  return Math.hypot(x, (b.lat - a.lat) * r) * 6371000;
};
const pct = (n, d) => `${((100 * n) / d).toFixed(1)}%`;
const hhmm = (ms) =>
  new Date(ms).toLocaleTimeString("en-CA", {
    timeZone: "America/Toronto",
    hour: "numeric",
    minute: "2-digit",
  });

let zip;
if (process.argv[2]) {
  zip = readFileSync(process.argv[2]);
} else {
  const url =
    TTC_GTFS_URL ||
    JSON.parse(await get(CKAN)).result.resources.find(
      (r) => String(r.format).toUpperCase() === "ZIP",
    ).url;
  console.log(`downloading ${url}`);
  zip = await get(url);
}
const gtfs = {
  ...parseStaticGtfs(zip),
  trips: await parseStopTimes(zip),
  blocks: await parseTripBlocks(zip),
};
const [feed, vehicles] = await Promise.all([
  get(TTC_TRIP_UPDATES_URL).then(decodeTripUpdates),
  get(TTC_VEHICLES_URL).then(decodeVehiclePositions),
]);
const now = feed.timestampMs ?? Date.now();
const live = createLiveIndex(gtfs, feed);
const stop = new Map(gtfs.stops.map((s) => [s.id, s]));
console.log(
  `schedule: ${gtfs.stops.length} stops, ${gtfs.trips.size} trips; feed: ${feed.trips.length} trips, ${Math.round((Date.now() - now) / 1000)} s old\n`,
);
let ok = true;

// 1. Same stop ids: nearly every feed stop is in the schedule, and stops in a
// row are a block or two apart, not across the city.
const refs = feed.trips.flatMap((t) => t.stops.map((s) => s.stopId));
const known = refs.filter((id) => stop.has(id)).length;
const gaps = feed.trips
  .flatMap((t) =>
    t.stops.slice(1).map((s, i) => [stop.get(t.stops[i].stopId), stop.get(s.stopId)]),
  )
  .filter(([a, b]) => a && b)
  .map(([a, b]) => metres(a, b))
  .sort((a, b) => a - b);
const median = gaps[gaps.length >> 1];
console.log(`1. feed stop ids in the schedule: ${pct(known, refs.length)}`);
console.log(`   median distance between consecutive stops: ${Math.round(median)} m`);
if (known / refs.length < 0.95 || !(median < 1000)) {
  console.log("   FAIL: the feed and the schedule don't share stop ids");
  ok = false;
}

// 2. Rides to the end of the trip. Picks vehicles whose next predicted stop
// is a few minutes off and whose schedule continues past the feed's last
// stop, so the arrival has to come from the schedule.
const routeName = new Map();
for (const [name, ids] of gtfs.routeIds) for (const id of ids) routeName.set(id, name);
const LL = (s) => ({ latitude: s.lat, longitude: s.lng });
const time = (s) => s.departureMs ?? s.arrivalMs;
const candidates = feed.trips.filter((t) => {
  const sched = gtfs.trips.get(t.tripId);
  const first = t.stops.find((s) => time(s) > now + 60000);
  return (
    sched && first && routeName.has(t.routeId) && stop.has(first.stopId) &&
    stop.has(sched.stops.at(-1)) && sched.stops.at(-1) !== t.stops.at(-1).stopId &&
    time(first) - now < 25 * 60000
  );
});
const sample = candidates.sort(() => Math.random() - 0.5).slice(0, SAMPLE);
let matched = 0;
const misses = [];
for (const t of sample) {
  const board = t.stops.find((s) => time(s) > now + 60000);
  const sched = gtfs.trips.get(t.tripId);
  const end = sched.stops.at(-1);
  const ride = {
    line: `${routeName.get(t.routeId)}X`,
    vehicle: "BUS",
    from: LL(stop.get(board.stopId)),
    to: LL(stop.get(end)),
    departMs: time(board),
    arriveMs: time(board) + 10 * 60000,
  };
  const opts = live.options(ride, now);
  if (opts?.some((o) => o.departMs === time(board))) matched++;
  else misses.push(`${ride.line} trip ${t.tripId}: ${board.stopId} -> ${end}`);
}
console.log(
  `\n2. rides to the trip's last stop, via the schedule: ${matched}/${sample.length} matched (${pct(matched, sample.length || 1)})`,
);
for (const m of misses.slice(0, 5)) console.log(`   missed ${m}`);
if (!sample.length || matched / sample.length < 0.9) {
  console.log("   FAIL: most rides that end where the trip does get no live times");
  ok = false;
}

// 3. A real commute ride.
const names = parseCsv(readZipEntries(zip, ["stops.txt"])["stops.txt"].toString("utf8"));
const named = (n) => names.find((s) => s.stop_name === n);
const from = named("Ossington Ave at Queen St West North Side");
const to = named("Ossington Station at Bus Bay 2");
console.log("\n3. 63B, Ossington & Queen -> Ossington Station:");
if (from && to) {
  const LLs = (s) => ({ latitude: +s.stop_lat, longitude: +s.stop_lon });
  // Due now, so every tracked 63 counts as at or after the scheduled one.
  const opts = live.options(
    { line: "63B", vehicle: "BUS", from: LLs(from), to: LLs(to), departMs: now, arriveMs: now + 10 * 60000 },
    now,
  );
  if (opts?.length) {
    for (const o of opts.sort((a, b) => a.departMs - b.departMs))
      console.log(`   board ${hhmm(o.departMs)}, arrive ${hhmm(o.arriveMs)}`);
  } else console.log("   no live 63s right now (normal late at night)");
} else console.log("   stops not found in this schedule");

// 4. Vehicle positions: on trips the predictions know, and how many
// predicted trips no bus vouches for.
const predicted = new Set(feed.trips.map((t) => t.tripId));
const onTrips = vehicles.vehicles.filter((v) => v.tripId);
const known4 = onTrips.filter((v) => predicted.has(v.tripId)).length;
const vouched = createLiveIndex(gtfs, feed, { vehicles });
const occ = {};
for (const v of vehicles.vehicles) occ[v.occupancy ?? "none"] = (occ[v.occupancy ?? "none"] ?? 0) + 1;
console.log(`\n4. vehicle positions: ${vehicles.vehicles.length}, ${onTrips.length} on a trip; ${pct(known4, onTrips.length || 1)} of those trips are predicted`);
console.log(`   ghosts (predicted partway along, no bus): ${vouched.ghosts} of ${feed.trips.length} predicted trips`);
console.log(`   occupancy codes: ${JSON.stringify(occ)}`);
if (!onTrips.length || known4 / onTrips.length < 0.7) {
  console.log("   FAIL: vehicle positions don't match the predicted trips");
  ok = false;
}

// 5. Service alerts, as read.
const raw = decodeAlerts(await get(TTC_ALERTS_URL));
const alerts = activeAlerts(parseAlerts(raw), Date.now());
console.log(`\n5. service alerts: ${raw.alerts.length}, ${alerts.length} about a line or route`);
for (const a of alerts) {
  const where = a.span ? ` ${a.span.join(" to ")}` : a.at.length ? ` at ${a.at.join(", ")}` : "";
  const subject = a.lines.length ? `Line ${a.lines.join("/")}` : a.routes.join("/");
  console.log(`   ${subject}: ${a.effect}${a.ways.size ? ` ${[...a.ways].join("/")}bound` : ""}${where}${a.delayMs ? `, ${a.delayMs / 60000} min` : ""}`);
}

// 6. Subway next-train times.
const unlisted = Object.values(LINES).flatMap((l) => l.stations).filter((s) => !NTAS_STATIONS[s]);
console.log(`\n6. next-train times: ${Object.keys(NTAS_STATIONS).length} stations with platform codes`);
if (unlisted.length) {
  console.log(`   FAIL: no platform codes for ${[...new Set(unlisted)].join(", ")} (npm run update:ntas-stations)`);
  ok = false;
}
const at = Date.now();
const sub = (line, from, to, vehicle = "SUBWAY", ll = []) => ({
  line, vehicle, fromName: `${from} Station`, toName: `${to} Station`, from: ll[0], to: ll[1],
  departMs: at, arriveMs: at + 10 * 60000, walkBeforeMs: 0,
});
const samples = [
  sub("1", "Union", "King"),
  sub("1", "Union", "St Andrew"),
  sub("1", "St George", "Union"),
  sub("2", "St George", "Bloor-Yonge"),
  sub("2", "Bloor-Yonge", "St George"),
  sub("4", "Sheppard-Yonge", "Don Mills"),
  sub("5", "Eglinton", "Science Centre", "TRAM", [{ latitude: 43.7057, longitude: -79.3983 }, { latitude: 43.7187, longitude: -79.3389 }]),
];
const ntas = await createNtasSource().lookup(samples, at);
let timed = 0;
for (const r of samples) {
  const opts = ntas.options(r, at);
  if (opts) timed++;
  const when = opts ? opts.map((o) => Math.round((o.departMs - at) / 60000)).join(", ") + " min" : "no times";
  console.log(`   Line ${r.line} ${r.fromName} -> ${r.toName}: ${when}`);
}
if (!timed) console.log("   no times for any sample (normal late at night; otherwise NTAS may have changed)");

console.log(ok ? "\nlive matching OK" : "\nlive matching BROKEN");
process.exit(ok ? 0 : 1);
