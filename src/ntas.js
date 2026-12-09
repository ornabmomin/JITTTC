// Subway next-train times from the TTC's Next Train Arrival System (NTAS),
// the service behind the "next train" times on the TTC website. It isn't
// documented, so it's used cautiously: optional (NTAS=0), cached, asked only
// about stations on the routes being planned, and dropped quietly when it
// fails or answers oddly.
//
// It's asked one platform at a time, by a code from the website's station
// list (src/ntas-stations.js), and answers with the next few trains there:
//   [{ "line": "2", "direction": "0", "nextTrains": "1, 3, 6",
//      "directionText": "Eastbound to Kennedy", "stopCode": "13856" }]
// in whole minutes, about 15 to 20 minutes ahead. Trains carry no id, so a
// train can't be followed to your stop: the ride takes as long as Google's
// schedule says. An alert's delay isn't added to a ride these times cover:
// the gaps between trains already show it.
//
// Which platform is yours comes from where its trains are heading: on Lines
// 1, 2 and 4, the end of the line named in directionText must be beyond
// where you get off. (At Union, both Line 1 platforms say "Northbound".)
// On other lines, the direction word must match the ride's direction.
import { LIVE_HORIZON_MIN, NTAS_URL } from "./config.js";
import STATIONS from "./ntas-stations.js";
import { LINES, compass, isRailRide, lineNumber, point, stationKey } from "./subway.js";

const REFRESH_MS = 20 * 1000;
const MAX_AGE_MS = 2 * 60 * 1000; // older times aren't used
const TIMEOUT_MS = 3000;

// One platform's answer -> [{ line, minutes, way, toward }]: the line, the
// next trains in minutes, the direction word ("east"...) and the station
// they're heading to (a stationKey), each null if it can't be read.
export const parsePlatform = (json) =>
  (Array.isArray(json) ? json : []).map((e) => {
    const text = String(e?.directionText ?? "");
    const to = / to (.+?)(?: via .*)?$/i.exec(text)?.[1];
    return {
      line: String(e?.line ?? ""),
      minutes: String(e?.nextTrains ?? "")
        .split(",")
        .map((m) => parseFloat(m))
        .filter((m) => Number.isFinite(m) && m >= 0),
      way: /^\s*(north|south|east|west)bound/i.exec(text)?.[1].toLowerCase() ?? null,
      toward: to ? stationKey(to) : null,
    };
  });

// Whether trains on platform p carry a ride from its boarding station to
// its alighting one.
const carries = (p, ride, n) => {
  const st = LINES[n]?.stations;
  const i = st?.indexOf(stationKey(ride.fromName)) ?? -1;
  const j = st?.indexOf(stationKey(ride.toName)) ?? -1;
  const t = p.toward ? (st?.indexOf(p.toward) ?? -1) : -1;
  if (i >= 0 && j >= 0 && t >= 0 && i !== j) return j > i ? t >= j : t <= j;
  const a = point(ride.from);
  const b = point(ride.to);
  return !!(p.way && a && b && compass(a, b) === p.way);
};

// fetch: like the global fetch. -> { lookup(rides, now) -> { options } }
export const createNtasSource = ({ fetch: fetchFn = (...a) => fetch(...a) } = {}) => {
  const cache = new Map(); // code -> { at, platforms, nextAt, loading }

  const load = (code) => {
    const e = cache.get(code) ?? {};
    cache.set(code, e);
    return (e.loading ??= (async () => {
      e.nextAt = Date.now() + REFRESH_MS;
      try {
        const res = await fetchFn(NTAS_URL + encodeURIComponent(code), {
          signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: { Accept: "application/json" },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        e.platforms = parsePlatform(await res.json());
        e.at = Date.now();
      } catch (err) {
        console.warn(`TTC next-train times unavailable (${code}):`, err.message);
      } finally {
        e.loading = null;
      }
    })());
  };

  const codesFor = (ride) => STATIONS[stationKey(ride.fromName)] ?? [];

  // Live [{ departMs, arriveMs }] for a subway ride, or null when NTAS can't
  // vouch for it: not the subway, a station it doesn't know, no fresh times
  // for the right platform, or no train due at or after the scheduled one
  // (it's too far ahead).
  const options = (ride, now) => {
    if (!isRailRide(ride)) return null;
    const n = lineNumber(ride.line);
    const departs = [];
    for (const code of codesFor(ride)) {
      const e = cache.get(code);
      if (!e?.platforms || now - e.at > MAX_AGE_MS) continue;
      for (const p of e.platforms)
        if (p.line === n && carries(p, ride, n))
          for (const m of p.minutes) departs.push(e.at + m * 60000);
    }
    const rideMs = ride.arriveMs - ride.departMs;
    const found = [...new Set(departs)]
      .filter((t) => t >= now)
      .sort((a, b) => a - b)
      .map((departMs) => ({ departMs, arriveMs: departMs + rideMs }));
    return found.some((o) => o.departMs >= ride.departMs) ? found : null;
  };

  return {
    // Fetches (or refreshes) the times for the boarding stations of the
    // subway rides among `rides` that leave within LIVE_HORIZON_MIN.
    // Never throws. -> { options(ride, now) }
    lookup: async (rides, now = Date.now()) => {
      const codes = new Set(
        rides
          .filter((r) => isRailRide(r) && r.departMs - now <= LIVE_HORIZON_MIN * 60000)
          .flatMap(codesFor),
      );
      await Promise.all(
        [...codes].filter((c) => !(cache.get(c)?.nextAt > now)).map(load),
      );
      return { options };
    },
  };
};
