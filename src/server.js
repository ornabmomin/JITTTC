import http from "node:http";
import { getBestCommuteOption } from "./commute.js";

export const CACHE_TTL_MS = 3 * 60 * 1000;
// Failures are cached briefly so Home Assistant polling through a Google
// outage (or an unroutable request) doesn't re-hit the API on every poll.
export const ERROR_CACHE_TTL_MS = 30 * 1000;

// Accepts epoch seconds (preferred; no URL-encoding issues), epoch
// milliseconds, or an ISO 8601 string.
const parseArrive = (v) => {
  if (!v) return null;
  let d;
  if (/^\d{9,11}$/.test(v)) d = new Date(Number(v) * 1000);
  else if (/^\d{12,14}$/.test(v)) d = new Date(Number(v));
  else if (/^\d+$/.test(v)) return null; // Date("123") would be the year 123
  else d = new Date(v);
  return isNaN(d) ? null : d.toISOString();
};

const lookup = async (arrive, origin, destination) => {
  try {
    return await getBestCommuteOption(arrive, { origin, destination });
  } catch (err) {
    console.error(err);
    return { ok: false, error: err.message };
  }
};

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

// Computed per response (not cached) so cached results keep counting down
// and never offer an alternative that has already left.
const withCountdown = (body, now) => {
  if (!body.ok) return body;
  const leaveInMin = Math.floor((Date.parse(body.leaveAtISO) - now) / 60000);
  const alternatives = body.alternatives.filter(
    (a) => Date.parse(a.leaveAtISO) >= now,
  );
  return { ...body, leaveInMin, alternatives };
};

export const createServer = () => {
  const cache = new Map(); // arrive|origin|destination -> { expires, body }
  const inFlight = new Map(); // same key -> pending Promise<body>, so concurrent pings share one lookup

  // A cached route whose leave time has passed is useless even if the TTL
  // hasn't run out, so it counts as stale.
  const isFresh = ({ expires, body }, now) =>
    expires > now && !(body.ok && Date.parse(body.leaveAtISO) < now);

  const handle = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/health") return send(res, 200, { status: "ok" });
    if (url.pathname !== "/commute")
      return send(res, 404, { ok: false, error: "not found" });

    // Application errors return HTTP 200 with ok:false so Home Assistant can read them.
    const arrive = parseArrive(url.searchParams.get("arrive"));
    if (!arrive) {
      return send(res, 200, {
        ok: false,
        error: "missing or invalid ?arrive= (epoch seconds or ISO 8601)",
      });
    }

    const origin = url.searchParams.get("origin") || undefined;
    const destination = url.searchParams.get("destination") || undefined;
    const key = [arrive, origin ?? "", destination ?? ""].join("|");

    const now = Date.now();
    for (const [k, entry] of cache) if (!isFresh(entry, now)) cache.delete(k);
    const hit = cache.get(key);
    if (hit && url.searchParams.get("refresh") !== "1") {
      return send(res, 200, withCountdown(hit.body, now));
    }

    let pending = inFlight.get(key);
    if (!pending) {
      pending = lookup(arrive, origin, destination).then((body) => {
        const ttl = body.ok ? CACHE_TTL_MS : ERROR_CACHE_TTL_MS;
        cache.set(key, { expires: Date.now() + ttl, body });
        return body;
      });
      pending.finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    send(res, 200, withCountdown(await pending, Date.now()));
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((err) =>
      send(res, 500, { ok: false, error: err.message }),
    );
  });
};
