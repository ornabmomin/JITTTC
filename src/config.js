// Tuning values are read once, at import. Credentials and default locations
// are read per request (resolveConfig), so they can change without a restart.

const num = (key, fallback) => {
  const v = parseFloat(process.env[key]);
  return Number.isFinite(v) ? v : fallback;
};

export const TZ = process.env.TZ || "America/Toronto";
export const MIN_TRANSFER_MIN = num("MIN_TRANSFER_MIN", 4); // minimum gap at every transfer
export const DOOR_CUSHION_MIN = num("DOOR_CUSHION_MIN", 2); // buffer before the first walk
export const ARRIVAL_BUFFER_MIN = num("ARRIVAL_BUFFER_MIN", 3); // arrive at least this early
export const MAX_FIX_ITERATIONS = Math.trunc(num("MAX_FIX_ITERATIONS", 3)); // re-queries per tight route, per repair direction
export const REQUEST_TIMEOUT_MS = num("REQUEST_TIMEOUT_MS", 10000); // per Google API call
// Scales Google's walking times to your pace: 1.2 = you take 20% longer.
export const WALK_TIME_FACTOR = num("WALK_TIME_FACTOR", 1);

// TTC real-time predictions (bus and streetcar; the subway isn't in the feed).
export const TTC_LIVE = process.env.TTC_LIVE !== "0"; // TTC_LIVE=0 turns it off
// Rides departing further out than this keep their scheduled times.
export const LIVE_HORIZON_MIN = num("LIVE_HORIZON_MIN", 30);
export const TTC_TRIP_UPDATES_URL =
  process.env.TTC_TRIP_UPDATES_URL || "https://bustime.ttc.ca/gtfsrt/trips";
export const TTC_VEHICLES_URL =
  process.env.TTC_VEHICLES_URL || "https://bustime.ttc.ca/gtfsrt/vehicles";
export const TTC_ALERTS_URL =
  process.env.TTC_ALERTS_URL || "https://bustime.ttc.ca/gtfsrt/alerts";
// Subway next-train times from the TTC's NTAS service (undocumented; the TTC
// website uses it). NTAS=0 turns it off.
export const NTAS = process.env.NTAS !== "0";
export const NTAS_URL =
  process.env.NTAS_URL || "https://ntas.ttc.ca/api/ntas/get-next-train-time/";
// Subway delay assumed when a service alert reports delays without saying
// how long.
export const ALERT_DELAY_MIN = num("ALERT_DELAY_MIN", 5);
// The BusTime static GTFS zip, whose ids match the predictions feed. Unset:
// found through Toronto Open Data's catalogue, which survives the TTC
// republishing it under a new URL.
export const TTC_GTFS_URL = process.env.TTC_GTFS_URL || "";

// Trips in progress (/trip): announce when the ETA moves by this much, and
// once when this close.
export const ANNOUNCE_SHIFT_MIN = num("ANNOUNCE_SHIFT_MIN", 5);
export const ANNOUNCE_SOON_MIN = num("ANNOUNCE_SOON_MIN", 5);

// "43.64,-79.41" -> lat/lng waypoint; anything else -> address waypoint
export const parseWaypoint = (input) => {
  const s = typeof input === "string" ? input.trim() : "";
  if (!s) return null;
  const m = s.match(/^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/);
  return m
    ? { location: { latLng: { latitude: +m[1], longitude: +m[2] } } }
    : { address: s };
};

export const requireApiKey = () => {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error("GOOGLE_API_KEY is not set");
  return apiKey;
};

export const resolveConfig = ({ origin, destination } = {}) => {
  const apiKey = requireApiKey();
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
};

// For /trip/start: from `at` (where you are) to `destination`, which
// defaults to HOME_ADDRESS.
export const resolveTripConfig = ({ at, destination } = {}) => {
  requireApiKey();
  // Home Assistant fills in "None" or "unknown" when it has no location.
  const origin = /\b(none|unknown|unavailable)\b/i.test(at ?? "") ? null : parseWaypoint(at);
  if (!origin) throw new Error("missing ?at= (where you are: lat,lng or an address)");
  const dest =
    parseWaypoint(destination) || parseWaypoint(process.env.HOME_ADDRESS);
  if (!dest) {
    throw new Error("destination is required (?destination=, or the HOME_ADDRESS env var)");
  }
  return { origin, destination: dest };
};
