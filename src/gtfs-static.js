// Reads the two small files this service needs (routes.txt, stops.txt) out of
// a static GTFS zip. Pure functions; no I/O.
import { inflateRawSync } from "node:zlib";

// Minimal zip reader: finds entries through the central directory, so it
// copes with streamed archives whose local headers lack sizes. No zip64,
// which only matters past 4 GB.
export const readZipEntries = (buf, wanted) => {
  const out = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + skip;
    if (!wanted.includes(name)) continue;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error("bad zip entry");
    const start =
      local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) out[name] = data;
    else if (method === 8) out[name] = inflateRawSync(data);
    else throw new Error(`unsupported zip compression ${method}`);
  }
  return out;
};

// RFC 4180 CSV -> array of objects keyed by the header row.
export const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field), rows.push(row), (row = []), (field = "");
    } else field += c;
  }
  if (field || row.length) row.push(field), rows.push(row);
  const [header = [], ...body] = rows;
  const keys = header.map((h) => h.replace(/^﻿/, "").trim());
  return body
    .filter((r) => r.length > 1 || r[0])
    .map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ""])));
};

// -> { routeIds: Map<shortName, Set<route_id>>, stops: [{ id, lat, lng }] }
export const parseStaticGtfs = (zip) => {
  const files = readZipEntries(zip, ["routes.txt", "stops.txt"]);
  if (!files["routes.txt"] || !files["stops.txt"])
    throw new Error("GTFS zip is missing routes.txt or stops.txt");
  const routeIds = new Map();
  for (const r of parseCsv(files["routes.txt"].toString("utf8"))) {
    const name = r.route_short_name || r.route_id;
    if (!routeIds.has(name)) routeIds.set(name, new Set());
    routeIds.get(name).add(r.route_id);
  }
  const stops = parseCsv(files["stops.txt"].toString("utf8"))
    .map((s) => ({
      id: s.stop_id,
      lat: parseFloat(s.stop_lat), // not +x: +"" is 0, a stop off Africa
      lng: parseFloat(s.stop_lon),
    }))
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  return { routeIds, stops };
};
