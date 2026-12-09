import { REQUEST_TIMEOUT_MS } from "./config.js";

const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const RETRY_DELAY_MS = 300;

const FIELDS = [
  "routes.legs.steps.travelMode",
  "routes.legs.steps.staticDuration",
  "routes.legs.steps.transitDetails", // stopDetails, transitLine, headsign
];
// Where each step goes, for following a trip in progress.
const PATH_FIELDS = [
  "routes.legs.steps.polyline",
  "routes.legs.steps.startLocation",
  "routes.legs.steps.endLocation",
];

const request = async (body, apiKey, fieldMask) => {
  let res;
  try {
    res = await fetch(ROUTES_URL, {
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": fieldMask,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // A dropped connection is worth retrying; a timeout has already spent
    // the whole time budget.
    err.retryable = err.name !== "TimeoutError" && err.name !== "AbortError";
    throw err;
  }
  // Gateways can return HTML error pages, so don't assume the body is JSON.
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      `Routes API ${res.status}: ${data.error?.message ?? "unknown error"}`,
    );
    err.retryable = res.status === 429 || res.status >= 500;
    throw err;
  }
  return data.routes ?? [];
};

// `time` is { arrivalTime } or { departureTime }, as RFC 3339 strings, or {}
// for leaving now. `paths: true` adds each step's geometry.
// Transient failures (network, 429, 5xx) are retried once.
export const fetchTransitRoutes = async (
  origin,
  destination,
  time,
  apiKey,
  { paths = false } = {},
) => {
  const fieldMask = [...FIELDS, ...(paths ? PATH_FIELDS : [])].join(",");
  const body = {
    origin,
    destination,
    travelMode: "TRANSIT",
    ...time,
    computeAlternativeRoutes: true,
  };
  try {
    return await request(body, apiKey, fieldMask);
  } catch (err) {
    if (!err.retryable) throw err;
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    return request(body, apiKey, fieldMask);
  }
};
