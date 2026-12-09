// Reads what this service needs out of a static GTFS zip: routes.txt and
// stops.txt whole, and stop_times.txt (hundreds of MB unpacked) streamed into
// a compact per-trip schedule, and trips.txt streamed for each trip's block.
// No I/O beyond the zip buffer it is given.
import { inflateRawSync, createInflateRaw } from "node:zlib";
import { Readable } from "node:stream";
import { createInterface } from "node:readline";

// Minimal zip reader: finds entries through the central directory, so it
// copes with streamed archives whose local headers lack sizes. No zip64,
// which only matters past 4 GB.
// -> Map<name, { method, data }>, data still compressed
const zipDirectory = (buf) => {
  const out = new Map();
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
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error("bad zip entry");
    const start =
      local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (method !== 0 && method !== 8)
      throw new Error(`unsupported zip compression ${method}`);
    out.set(name, { method, data: buf.subarray(start, start + size) });
  }
  return out;
};

export const readZipEntries = (buf, wanted) => {
  const out = {};
  for (const [name, { method, data }] of zipDirectory(buf)) {
    if (!wanted.includes(name)) continue;
    out[name] = method === 0 ? data : inflateRawSync(data);
  }
  return out;
};

// Lines of one zip entry, inflated as a stream so the whole file is never in
// memory at once. Yields nothing if the entry is missing.
async function* zipLines(buf, name) {
  const entry = zipDirectory(buf).get(name);
  if (!entry) return;
  let input = Readable.from([entry.data]);
  if (entry.method === 8) input = input.pipe(createInflateRaw());
  yield* createInterface({ input, crlfDelay: Infinity });
}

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

// -> { routeIds: Map<shortName, Set<route_id>>, stops: [{ id, name, lat, lng }] }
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
      name: s.stop_name,
      lat: parseFloat(s.stop_lat), // not +x: +"" is 0, a stop off Africa
      lng: parseFloat(s.stop_lon),
    }))
    .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lng));
  return { routeIds, stops };
};

// One CSV line -> fields, honouring quotes. Stops after field `last`, since
// only the leading columns of stop_times.txt are needed.
const splitCsvLine = (line, last) => {
  const out = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (line[i + 1] === '"') (field += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(field);
      if (out.length > last) return out;
      field = "";
    } else field += c;
  }
  out.push(field);
  return out;
};

// "25:04:30" -> seconds past midnight of the service day (can pass 24 h).
const gtfsSeconds = (hms) => {
  const m = /^\s*(\d+):(\d\d):(\d\d)\s*$/.exec(hms);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
};

// Growable Int32Array.
const pool = () => {
  let a = new Int32Array(1 << 20);
  let n = 0;
  return {
    get length() { return n; },
    push(v) {
      if (n === a.length) {
        const b = new Int32Array(a.length * 2);
        b.set(a);
        a = b;
      }
      a[n++] = v;
    },
    at: (i) => a[i],
    done: () => a.slice(0, n),
  };
};

// stop_times.txt -> Map<trip_id, { stops, arr, dep }>: the trip's stop ids in
// order, with scheduled arrival and departure (seconds past midnight, -1
// where the schedule gives no time).
// ~100k trips and millions of rows, so: trips that run the same stops share
// one `stops` array, and every trip's times are views into two shared
// Int32Arrays. Rows are expected grouped by trip, as GTFS producers write
// them; a trip that turns up again is merged.
export const parseStopTimes = async (zip) => {
  const ranges = new Map(); // trip_id -> { stops, at }
  const patterns = new Map();
  const ids = new Map(); // one string per stop id
  const seqs = pool();
  const arrs = pool();
  const deps = pool();
  let col = null;
  let last = 0;
  let cur = null;

  const finish = () => {
    if (!cur) return;
    const prev = ranges.get(cur.tripId);
    const rows = prev
      ? [
          ...prev.stops.map((s, i) => {
            const k = prev.at + i;
            return [seqs.at(k), s, arrs.at(k), deps.at(k)];
          }),
          ...cur.rows,
        ]
      : cur.rows;
    rows.sort((a, b) => a[0] - b[0]);
    const key = rows.map((r) => r[1]).join(",");
    let stops = patterns.get(key);
    if (!stops) patterns.set(key, (stops = rows.map((r) => r[1])));
    ranges.set(cur.tripId, { stops, at: seqs.length });
    for (const [seq, , arr, dep] of rows) seqs.push(seq), arrs.push(arr), deps.push(dep);
    cur = null;
  };

  for await (const line of zipLines(zip, "stop_times.txt")) {
    if (!col) {
      const keys = splitCsvLine(line.replace(/^\uFEFF/, ""), Infinity).map((k) => k.trim());
      col = Object.fromEntries(keys.map((k, i) => [k, i]));
      for (const k of ["trip_id", "stop_id", "stop_sequence"])
        if (!(k in col)) throw new Error(`stop_times.txt has no ${k} column`);
      last = Math.max(...["trip_id", "stop_id", "stop_sequence", "arrival_time", "departure_time"].map((k) => col[k] ?? 0));
      continue;
    }
    if (!line) continue;
    const f = splitCsvLine(line, last);
    const tripId = f[col.trip_id];
    if (cur?.tripId !== tripId) {
      finish();
      cur = { tripId, rows: [] };
    }
    const a = gtfsSeconds(f[col.arrival_time] ?? "");
    const d = gtfsSeconds(f[col.departure_time] ?? "");
    const raw = f[col.stop_id];
    let stopId = ids.get(raw);
    if (stopId === undefined) ids.set(raw, (stopId = raw));
    // An untimed stop keeps its place in the order, with time -1.
    cur.rows.push([+f[col.stop_sequence], stopId, a ?? d ?? -1, d ?? a ?? -1]);
  }
  finish();
  const arr = arrs.done();
  const dep = deps.done();
  const trips = new Map();
  for (const [id, { stops, at }] of ranges) {
    const end = at + stops.length;
    trips.set(id, { stops, arr: arr.subarray(at, end), dep: dep.subarray(at, end) });
  }
  return trips;
};

// trips.txt -> Map<trip_id, block_id>: which trips one vehicle runs in turn.
// Trips without a block are left out. Empty if trips.txt is missing.
export const parseTripBlocks = async (zip) => {
  const blocks = new Map();
  const ids = new Map(); // one string per block id
  let col = null;
  let last = 0;
  for await (const line of zipLines(zip, "trips.txt")) {
    if (!col) {
      const keys = splitCsvLine(line.replace(/^﻿/, ""), Infinity).map((k) => k.trim());
      col = Object.fromEntries(keys.map((k, i) => [k, i]));
      if (!("trip_id" in col) || !("block_id" in col)) return blocks;
      last = Math.max(col.trip_id, col.block_id);
      continue;
    }
    if (!line) continue;
    const f = splitCsvLine(line, last);
    const raw = f[col.block_id];
    if (!raw) continue;
    let block = ids.get(raw);
    if (block === undefined) ids.set(raw, (block = raw));
    blocks.set(f[col.trip_id], block);
  }
  return blocks;
};
