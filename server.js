"use strict";
const http = require("node:http");
const { getBestCommuteOption } = require("./commute");

const CACHE_TTL_MS = 3 * 60 * 1000;
const cache = new Map(); // arrive|origin|destination -> { at, body }

// Accepts epoch seconds (preferred; no URL-encoding issues) or an ISO 8601 string.
function parseArrive(v) {
  if (!v) return null;
  const d = /^\d{9,11}$/.test(v) ? new Date(Number(v) * 1000) : new Date(v);
  return isNaN(d) ? null : d.toISOString();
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

  const hit = cache.get(key);
  if (
    hit &&
    Date.now() - hit.at < CACHE_TTL_MS &&
    url.searchParams.get("refresh") !== "1"
  ) {
    return send(res, 200, hit.body);
  }

  let body;
  try {
    body = (await getBestCommuteOption(arrive, { origin, destination })) ?? {
      ok: false,
      error: "no viable route found",
    };
  } catch (err) {
    console.error(err);
    body = { ok: false, error: err.message };
  }
  if (body.ok) cache.set(key, { at: Date.now(), body });
  send(res, 200, body);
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
  createServer().listen(port, () =>
    console.log(`commute service listening on :${port}`),
  );
}

module.exports = { createServer };
