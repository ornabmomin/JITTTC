import http from "node:http";
import { planCommute, chooseCommute } from "./commute.js";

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
    return await planCommute(arrive, { origin, destination });
  } catch (err) {
    console.error(err);
    return { ok: false, error: err.message };
  }
};

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

// Live data is an enhancement: if it breaks, answer from the schedule.
const choose = async (plan, live, now) => {
  if (live && plan.ok) {
    try {
      return chooseCommute(plan, { now, live: await live.snapshot(now) });
    } catch (err) {
      console.warn("Live re-timing failed, using the schedule:", err);
    }
  }
  return chooseCommute(plan, { now });
};

const withCountdown = (body, now) => {
  if (!body.ok) return body;
  const leaveInMin = Math.floor((Date.parse(body.leaveAtISO) - now) / 60000);
  return { ...body, leaveInMin };
};

// The Google plan is cached; choosing from it (with fresh live data) happens
// on every response, so answers keep counting down, drop routes that have
// left, and track the buses in real time.
// live: a createLiveSource() instance, or null to use the schedule only.
export const createServer = ({ live = null } = {}) => {
  const cache = new Map(); // arrive|origin|destination -> { expires, plan }
  const inFlight = new Map(); // same key -> pending Promise<plan>, so concurrent pings share one lookup

  // Once every planned route's leave time has passed the plan is useless,
  // even if the TTL hasn't run out.
  const isFresh = ({ expires, plan }, now) =>
    expires > now && !(plan.ok && plan.latestLeaveMs < now);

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
    let plan = cache.get(key)?.plan;
    if (!plan || url.searchParams.get("refresh") === "1") {
      let pending = inFlight.get(key);
      if (!pending) {
        pending = lookup(arrive, origin, destination).then((p) => {
          const ttl = p.ok ? CACHE_TTL_MS : ERROR_CACHE_TTL_MS;
          cache.set(key, { expires: Date.now() + ttl, plan: p });
          return p;
        });
        pending.finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      plan = await pending;
    }
    const at = Date.now();
    send(res, 200, withCountdown(await choose(plan, live, at), at));
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((err) =>
      send(res, 500, { ok: false, error: err.message }),
    );
  });
};
