import { REQUEST_TIMEOUT_MS } from "./config.js";

const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";

const FIELD_MASK = [
  "routes.legs.steps.travelMode",
  "routes.legs.steps.staticDuration",
  "routes.legs.steps.transitDetails", // stopDetails, transitLine, headsign
].join(",");

export const fetchTransitRoutes = async (
  origin,
  destination,
  arrivalTimeISO,
  apiKey,
) => {
  const res = await fetch(ROUTES_URL, {
    method: "POST",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey,
      "X-Goog-FieldMask": FIELD_MASK,
    },
    body: JSON.stringify({
      origin,
      destination,
      travelMode: "TRANSIT",
      arrivalTime: arrivalTimeISO,
      computeAlternativeRoutes: true,
    }),
  });
  // Gateways can return HTML error pages, so don't assume the body is JSON.
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      `Routes API ${res.status}: ${data.error?.message ?? "unknown error"}`,
    );
  return data.routes ?? [];
};
