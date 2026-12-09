// TTC service alerts, read for what they mean to a planned ride.
//
// The TTC's alerts carry no machine-readable effect or cause (both are
// UNKNOWN), and a subway alert is tagged with the bus routes serving the
// station concerned rather than with the subway line. So the text is what's
// read, e.g. "Line 2 Bloor-Danforth: Bypass eastbound at Broadview station
// due to a security incident." The subject, before the colon, says which line
// or route; the rest says what's happening, which way, and where.
//
// Only subway rides are re-timed by an alert, since nothing else predicts
// them: a delay makes the ride take longer, so you leave earlier, and a
// closure on the stretch you ride marks the route disrupted. Bus and
// streetcar alerts are passed on but change nothing: their live predictions
// already show the effect, and an alert can't say where on the route a
// detour is.
import { ALERT_DELAY_MIN } from "./config.js";
import { iso, timed } from "./route-analysis.js";

const MIN_MS = 60000;
const RAD = Math.PI / 180;
const BUS = new Set(["BUS", "TROLLEYBUS"]);
const SURFACE = new Set(["BUS", "TROLLEYBUS", "TRAM"]);
// Toronto's street grid, and so the TTC's "northbound", is turned about 16°
// anticlockwise from true north.
const GRID_TILT_DEG = 16;
const OPPOSITE = { north: "south", south: "north", east: "west", west: "east" };

// ---- Stations ----------------------------------------------------------------

// "St. George Station", "Bloor-Yonge", "Queen's Park" -> "st george",
// "bloor yonge", "queens park"; old or short names to the current one.
const ALIASES = {
  vmc: "vaughan metropolitan centre",
  "407": "highway 407",
  downsview: "sheppard west",
  "eglinton west": "cedarvale",
  dundas: "tmu",
  "toronto metropolitan university": "tmu",
  bloor: "bloor yonge",
  yonge: "bloor yonge",
  sheppard: "sheppard yonge",
  main: "main street",
};
export const stationKey = (name) => {
  let s = String(name ?? "").toLowerCase().replace(/\(.*?\)/g, " ");
  const end = s.search(/\bstations?\b/);
  if (end > 0) s = s.slice(0, end);
  s = s.replace(/[.'’]/g, "").replace(/[-–/]/g, " ").replace(/\s+/g, " ").trim();
  return ALIASES[s] ?? s;
};

// Stations in order, for telling whether an alert's stretch of line is the
// one you ride, and which way is which. `way(i)` is the direction from
// station i to i + 1. Lines not listed are judged by name and compass alone.
const LINE_1 = [
  "vaughan metropolitan centre", "highway 407", "pioneer village", "york university",
  "finch west", "downsview park", "sheppard west", "wilson", "yorkdale", "lawrence west",
  "glencairn", "cedarvale", "st clair west", "dupont", "spadina", "st george", "museum",
  "queens park", "st patrick", "osgoode", "st andrew", "union", "king", "queen", "tmu",
  "college", "wellesley", "bloor yonge", "rosedale", "summerhill", "st clair", "davisville",
  "eglinton", "lawrence", "york mills", "sheppard yonge", "north york centre", "finch",
];
const UNION = LINE_1.indexOf("union");
const LINES = {
  1: { stations: LINE_1, way: (i) => (i < UNION ? "south" : "north") },
  2: {
    stations: [
      "kipling", "islington", "royal york", "old mill", "jane", "runnymede", "high park",
      "keele", "dundas west", "lansdowne", "dufferin", "ossington", "christie", "bathurst",
      "spadina", "st george", "bay", "bloor yonge", "sherbourne", "castle frank", "broadview",
      "chester", "pape", "donlands", "greenwood", "coxwell", "woodbine", "main street",
      "victoria park", "warden", "kennedy",
    ],
    way: () => "east",
  },
  4: { stations: ["sheppard yonge", "bayview", "bessarion", "leslie", "don mills"], way: () => "east" },
};

// ---- Reading an alert ----------------------------------------------------------

// What ends a station name in running text.
const END = String.raw`(?=\s+(?:stations?|due|while|because|for|until|as|to allow)\b|\s*[.,;:)]|$)`;
const BETWEEN = new RegExp(String.raw`\bbetween\s+(.+?)\s+and\s+(.+?)${END}`, "i");
const FROM_TO = new RegExp(String.raw`\bfrom\s+(.+?)\s+to\s+(.+?)${END}`, "i");
const AT = /\bat\s+([A-Z][\w.'’ -]*?)\s+stations?\b/g;

const effectOf = (body) =>
  /\b(resum|restored|back in service|regular service)/i.test(body)
    ? null
    : /\b(no (?:\w+ )?service|suspend|not stopping|bypass|closed|closure|shuttle bus)/i.test(body)
      ? "closure"
      : /\b(delay|slow|holding|longer than (?:normal|usual))/i.test(body)
        ? "delay"
        : /\bdetour/i.test(body)
          ? "detour"
          : "other";

// A decoded alert -> { id, text, effect, lines, routes, delayMs, ways,
// span, at, periods }, or null when it's about no line or route (elevators,
// fare inspections) or says service is back to normal.
//   lines: subway line numbers ("Line 2 ..."); routes: bus or streetcar
//   numbers ("504 King ..."). ways: the directions named (empty: either).
//   span: [from, to] station keys for a stretch of line; at: station keys
//   named on their own.
export const parseAlert = (a) => {
  const text = (a.description || a.header || "").trim();
  const colon = text.indexOf(":");
  if (colon < 1) return null;
  const subject = text.slice(0, colon);
  const body = text.slice(colon + 1);
  const numbers = [...subject.matchAll(/\b(\d+)\b/g)].map((m) => m[1]);
  const isLine = /^\s*lines?\b/i.test(subject);
  if (!numbers.length || !(isLine || /^\s*\d/.test(subject))) return null;
  const effect = effectOf(body);
  if (!effect) return null;
  const minutes = [...body.matchAll(/(\d+)\s*(?:-\s*)?min/gi)].map((m) => +m[1]);
  const pair = BETWEEN.exec(body) ?? FROM_TO.exec(body);
  return {
    id: a.id,
    text,
    effect,
    lines: isLine ? numbers : [],
    routes: isLine ? [] : numbers,
    delayMs: effect === "delay" ? (minutes.length ? Math.max(...minutes) : ALERT_DELAY_MIN) * MIN_MS : 0,
    ways: new Set([...body.matchAll(/\b(north|south|east|west)bound\b/gi)].map((m) => m[1].toLowerCase())),
    span: pair ? [stationKey(pair[1]), stationKey(pair[2])] : null,
    at: pair ? [] : [...body.matchAll(AT)].map((m) => stationKey(m[1])),
    periods: a.periods ?? [],
  };
};

export const parseAlerts = (feed) => (feed?.alerts ?? []).map(parseAlert).filter(Boolean);

const isActive = (a, now) =>
  !a.periods.length ||
  a.periods.some((p) => (p.startMs ?? -Infinity) <= now && now < (p.endMs ?? Infinity));

export const activeAlerts = (alerts, now) => (alerts ?? []).filter((a) => isActive(a, now));

// ---- Which rides an alert is about ---------------------------------------------

const lineNumber = (line) => /\d+/.exec(String(line ?? ""))?.[0];

const point = (latLng) => latLng && { lat: latLng.latitude, lng: latLng.longitude };

// The grid direction from a to b.
const compass = (a, b) => {
  const x = (b.lng - a.lng) * Math.cos(a.lat * RAD);
  const deg = (((Math.atan2(x, b.lat - a.lat) / RAD + GRID_TILT_DEG) % 360) + 360) % 360;
  return deg < 45 || deg >= 315 ? "north" : deg < 135 ? "east" : deg < 225 ? "south" : "west";
};

// A ride on a subway line -> { from, to, lo, hi, ways }: station keys, the
// stretch it covers as indices into the line's stations (null when the line
// or a station isn't known), and the directions it travels.
const placeRide = (leg, ride, n) => {
  const from = stationKey(leg.from);
  const to = stationKey(leg.to);
  const table = LINES[n];
  const i = table?.stations.indexOf(from) ?? -1;
  const j = table?.stations.indexOf(to) ?? -1;
  if (i >= 0 && j >= 0 && i !== j) {
    const ways = new Set();
    for (let k = Math.min(i, j); k < Math.max(i, j); k++) {
      const w = table.way(k);
      ways.add(i < j ? w : OPPOSITE[w]);
    }
    return { from, to, lo: Math.min(i, j), hi: Math.max(i, j), ways, table };
  }
  const a = point(ride.from);
  const b = point(ride.to);
  return { from, to, lo: null, hi: null, ways: new Set(a && b ? [compass(a, b)] : []), table: null };
};

// Whether a subway alert hits the stretch you ride -> "yes", "maybe" (it
// names stations that can't be placed) or null (not your stretch).
const hitsStretch = (a, r) => {
  const idx = (key) => r.table?.stations.indexOf(key) ?? -1;
  if (a.span) {
    const [p, q] = a.span.map(idx);
    if (p < 0 || q < 0 || r.lo == null) return "maybe";
    // Overlapping by more than a station: a closure that ends where you get
    // on or off leaves your stretch running.
    return Math.max(Math.min(p, q), r.lo) < Math.min(Math.max(p, q), r.hi) ? "yes" : null;
  }
  if (!a.at.length) return "yes"; // the whole line
  // Trains passing through a closed station still get you there; a delay
  // anywhere along your stretch holds you up.
  if (a.at.some((s) => s === r.from || s === r.to)) return "yes";
  if (a.effect === "closure") return null;
  const inside = a.at.map(idx);
  if (r.lo == null || inside.some((k) => k < 0)) return "maybe";
  return inside.some((k) => k > r.lo && k < r.hi) ? "yes" : null;
};

// The alerts about one ride, and what they do to it.
// -> { alerts: [{ id, effect, text }], delayMs, disrupted }
export const alertsFor = (alerts, leg, ride) => {
  const out = { alerts: [], delayMs: 0, disrupted: false };
  const n = lineNumber(ride.line ?? leg.line);
  if (!n || !alerts?.length) return out;
  const subway = !BUS.has(ride.vehicle);
  let placed = null;
  for (const a of alerts) {
    let hit;
    if (subway && a.lines.includes(n)) {
      placed ??= placeRide(leg, ride, n);
      if (a.ways.size && placed.ways.size && ![...placed.ways].some((w) => a.ways.has(w))) continue;
      hit = hitsStretch(a, placed);
      if (!hit) continue;
      if (a.effect === "delay") out.delayMs = Math.max(out.delayMs, a.delayMs);
      if (a.effect === "closure" && hit === "yes") out.disrupted = true;
    } else if (SURFACE.has(ride.vehicle) && a.routes.includes(n)) {
      const from = point(ride.from);
      const to = point(ride.to);
      if (a.ways.size && from && to && !a.ways.has(compass(from, to))) continue;
    } else continue;
    out.alerts.push({ id: a.id, effect: a.effect, text: a.text });
  }
  return out;
};

// ---- Applying them to a route ----------------------------------------------------

// A route from summarizeRoute (or retimeRoute) -> the same route with each
// leg's alerts attached, delayed subway rides taking that much longer (and
// every ride before them moved earlier to match), and `disrupted` set when a
// closure is on a stretch you ride. Unchanged when no alert concerns it.
export const applyAlerts = (route, alerts) => {
  if (!alerts?.length) return route;
  const found = route.rides.map((ride, k) => alertsFor(alerts, route.legs[k], ride));
  if (!found.some((f) => f.alerts.length)) return route;
  const legs = route.legs.map((l) => ({ ...l }));
  const rides = route.rides.map((r) => ({ ...r }));
  // From the last ride back: each moves earlier by the delays after it, and
  // a delayed ride also sets off earlier by its own.
  let carry = 0;
  for (let k = rides.length - 1; k >= 0; k--) {
    const { alerts: list, delayMs } = found[k];
    rides[k].arriveMs -= carry;
    rides[k].departMs -= carry + delayMs;
    if (list.length) legs[k].alerts = list;
    if (delayMs) legs[k].delayMin = Math.round(delayMs / MIN_MS);
    if (carry || delayMs) {
      legs[k].scheduledDepartISO ??= legs[k].departISO;
      legs[k].departISO = iso(rides[k].departMs);
    }
    if (carry) legs[k].arriveISO = iso(rides[k].arriveMs);
    carry += delayMs;
  }
  return timed({ ...route, legs, rides, disrupted: found.some((f) => f.disrupted) });
};
