// Decodes the parts of a GTFS-Realtime TripUpdates feed this service uses.
// The protobuf wire format is simple and these fields have been stable since
// GTFS-RT 1.0, so this avoids a protobuf toolchain dependency.
// Spec: https://gtfs.org/documentation/realtime/proto/

// Varints. Signed int32/int64 negatives are 10 bytes of two's complement,
// beyond float precision, so long ones go through BigInt.
const readVarint = (buf, pos) => {
  let value = 0;
  let mult = 1;
  const start = pos;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated varint");
    const b = buf[pos++];
    if (pos - start > 7) break; // too long for a safe Number
    value += (b & 0x7f) * mult;
    mult *= 128;
    if (b < 0x80) return [value, pos];
  }
  let big = 0n;
  for (let i = start, shift = 0n; ; i++, shift += 7n) {
    if (i >= buf.length || i - start >= 10) throw new Error("bad varint");
    big |= BigInt(buf[i] & 0x7f) << shift;
    if (buf[i] < 0x80) return [Number(BigInt.asIntN(64, big)), i + 1];
  }
};

// Calls fn(field, value) for each field in buf[start, end). Varints arrive as
// numbers; length-delimited fields as [start, end) offsets; fixed-width
// fields are skipped (none of the fields read here use them).
const eachField = (buf, start, end, fn) => {
  let pos = start;
  while (pos < end) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      fn(field, v);
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      if (len < 0 || pos + len > end) throw new Error("bad length");
      fn(field, [pos, pos + len]);
      pos += len;
    } else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
  if (pos !== end) throw new Error("truncated message");
};

const str = (buf, [s, e]) => buf.toString("utf8", s, e);

// TripDescriptor.ScheduleRelationship
export const TRIP_CANCELED = 3;
// StopTimeUpdate.ScheduleRelationship
export const STOP_SKIPPED = 1;
export const STOP_NO_DATA = 2;

const stopTimeEvent = (buf, range) => {
  let time = null;
  eachField(buf, ...range, (f, v) => {
    if (f === 2) time = v * 1000; // POSIX seconds -> ms
  });
  return time;
};

const stopTimeUpdate = (buf, range) => {
  const u = { stopId: null, arrivalMs: null, departureMs: null, status: 0 };
  eachField(buf, ...range, (f, v) => {
    if (f === 4) u.stopId = str(buf, v);
    else if (f === 2) u.arrivalMs = stopTimeEvent(buf, v);
    else if (f === 3) u.departureMs = stopTimeEvent(buf, v);
    else if (f === 5) u.status = v;
  });
  return u;
};

const tripUpdate = (buf, range) => {
  const t = { tripId: null, routeId: null, status: 0, stops: [] };
  eachField(buf, ...range, (f, v) => {
    if (f === 1) {
      eachField(buf, ...v, (tf, tv) => {
        if (tf === 1) t.tripId = str(buf, tv);
        else if (tf === 5) t.routeId = str(buf, tv);
        else if (tf === 4) t.status = tv;
      });
    } else if (f === 2) t.stops.push(stopTimeUpdate(buf, v));
  });
  return t;
};

// -> { timestampMs, trips: [{ tripId, routeId, status, stops: [{ stopId,
//      arrivalMs, departureMs, status }] }] }   (times are null if absent)
export const decodeTripUpdates = (buf) => {
  let timestampMs = null;
  const trips = [];
  eachField(buf, 0, buf.length, (f, v) => {
    if (f === 1) {
      eachField(buf, ...v, (hf, hv) => {
        if (hf === 3) timestampMs = hv * 1000;
      });
    } else if (f === 2) {
      let deleted = false;
      let trip = null;
      eachField(buf, ...v, (ef, ev) => {
        if (ef === 2) deleted = ev === 1;
        else if (ef === 3) trip = tripUpdate(buf, ev);
      });
      if (trip && !deleted) trips.push(trip);
    }
  });
  return { timestampMs, trips };
};
