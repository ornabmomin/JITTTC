// The subway as the alerts and next-train times need it: station names
// matched across Google, the TTC's alerts and its website, the order of the
// stations on each line, and which way is which.

const RAD = Math.PI / 180;
const BUS = new Set(["BUS", "TROLLEYBUS"]);
// Toronto's street grid, and so the TTC's "northbound", is turned about 16°
// anticlockwise from true north.
const GRID_TILT_DEG = 16;
export const OPPOSITE = { north: "south", south: "north", east: "west", west: "east" };
// The lines that are subway or light rail, which no bus feed covers.
const RAIL_LINES = new Set(["1", "2", "4", "5", "6"]);

// "St. George Station", "Bloor-Yonge", "Queen's Park", "Aga Khan Park &
// Museum" -> "st george", "bloor yonge", "queens park", "aga khan park
// museum"; old or short names to the current one.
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
  s = s
    .replace(/[.'’]/g, "")
    .replace(/[-–/&]/g, " ")
    .replace(/\band\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return ALIASES[s] ?? s;
};

// Stations in order. `way(i)` is the direction from station i to i + 1.
// Lines not listed are judged by name and compass alone.
const LINE_1 = [
  "vaughan metropolitan centre", "highway 407", "pioneer village", "york university",
  "finch west", "downsview park", "sheppard west", "wilson", "yorkdale", "lawrence west",
  "glencairn", "cedarvale", "st clair west", "dupont", "spadina", "st george", "museum",
  "queens park", "st patrick", "osgoode", "st andrew", "union", "king", "queen", "tmu",
  "college", "wellesley", "bloor yonge", "rosedale", "summerhill", "st clair", "davisville",
  "eglinton", "lawrence", "york mills", "sheppard yonge", "north york centre", "finch",
];
const UNION = LINE_1.indexOf("union");
export const LINES = {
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

// "2", "Line 2", "63B" -> "2", "2", "63"
export const lineNumber = (line) => /\d+/.exec(String(line ?? ""))?.[0];

// A ride on the subway or light rail (Lines 1 to 6), as opposed to a bus
// or streetcar. Streetcars are numbered in the 300s and 500s.
export const isRailRide = (ride) => !BUS.has(ride.vehicle) && RAIL_LINES.has(lineNumber(ride.line));

export const point = (latLng) => latLng && { lat: latLng.latitude, lng: latLng.longitude };

// The grid direction from a to b.
export const compass = (a, b) => {
  const x = (b.lng - a.lng) * Math.cos(a.lat * RAD);
  const deg = (((Math.atan2(x, b.lat - a.lat) / RAD + GRID_TILT_DEG) % 360) + 360) % 360;
  return deg < 45 || deg >= 315 ? "north" : deg < 135 ? "east" : deg < 225 ? "south" : "west";
};
