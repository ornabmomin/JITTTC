"use strict";
const http = require("node:http");
const { getBestCommuteOption } = require("./commute");

const CACHE_TTL_MS = 3 * 60 * 1000;
const cache = new Map(); // arrive|origin|destination -> { at, body }
const inFlight = new Map(); // same key -> pending Promise<body>, so concurrent pings share one lookup

function pruneCache(now = Date.now()) {
  for (const [key, { at }] of cache) {
    if (now - at >= CACHE_TTL_MS) cache.delete(key);
  }
}

// Accepts epoch seconds (preferred; no URL-encoding issues), epoch
// milliseconds, or an ISO 8601 string.
function parseArrive(v) {
  if (!v) return null;
  let d;
  if (/^\d{9,11}$/.test(v)) d = new Date(Number(v) * 1000);
  else if (/^\d{12,14}$/.test(v)) d = new Date(Number(v));
  else d = new Date(v);
  return isNaN(d) ? null : d.toISOString();
}

async function lookup(arrive, origin, destination) {
  try {
    return (
      (await getBestCommuteOption(arrive, { origin, destination })) ?? {
        ok: false,
        error: "no viable route found",
      }
    );
  } catch (err) {
    console.error(err);
    return { ok: false, error: err.message };
  }
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function handle(req, res) {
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

  pruneCache();
  const hit = cache.get(key);
  if (hit && url.searchParams.get("refresh") !== "1") {
    return send(res, 200, hit.body);
  }

  let pending = inFlight.get(key);
  if (!pending) {
    pending = lookup(arrive, origin, destination).then((body) => {
      if (body.ok) cache.set(key, { at: Date.now(), body });
      return body;
    });
    pending.finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  send(res, 200, await pending);
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch((err) =>
      send(res, 500, { ok: false, error: err.message }),
    );
  });
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  const server = createServer().listen(port, () =>
    console.log(`commute service listening on :${port}`),
  );
  // Node as PID 1 in a container ignores SIGTERM by default, so `docker stop`
  // would otherwise wait out its timeout and SIGKILL us.
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

module.exports = { createServer };
