// Decodes the parts of the GTFS-Realtime TripUpdates and Alerts feeds this
// service uses.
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

// Calls fn(range, entityId) with field `kind` of each entity that isn't
// deleted (3: TripUpdate, 5: Alert). -> the feed header's
// timestamp (ms), or null.
const eachEntity = (buf, kind, fn) => {
  let timestampMs = null;
  eachField(buf, 0, buf.length, (f, v) => {
    if (f === 1) {
      eachField(buf, ...v, (hf, hv) => {
        if (hf === 3) timestampMs = hv * 1000;
      });
    } else if (f === 2) {
      let id = null;
      let deleted = false;
      let body = null;
      eachField(buf, ...v, (ef, ev) => {
        if (ef === 1) id = str(buf, ev);
        else if (ef === 2) deleted = ev === 1;
        else if (ef === kind) body = ev;
      });
      if (body && !deleted) fn(body, id);
    }
  });
  return timestampMs;
};

// -> { timestampMs, trips: [{ tripId, routeId, status, stops: [{ stopId,
//      arrivalMs, departureMs, status }] }] }   (times are null if absent)
export const decodeTripUpdates = (buf) => {
  const trips = [];
  const timestampMs = eachEntity(buf, 3, (range) => trips.push(tripUpdate(buf, range)));
  return { timestampMs, trips };
};

// TranslatedString -> its English text, else its first.
const translated = (buf, range) => {
  let first = null;
  let en = null;
  eachField(buf, ...range, (f, v) => {
    if (f !== 1) return;
    let text = null;
    let lang = "";
    eachField(buf, ...v, (tf, tv) => {
      if (tf === 1) text = str(buf, tv);
      else if (tf === 2) lang = str(buf, tv);
    });
    first ??= text;
    if (/^en\b/i.test(lang)) en ??= text;
  });
  return en ?? first;
};

const alert = (buf, id, range) => {
  const a = { id, periods: [], routeIds: [], stopIds: [], header: null, description: null };
  eachField(buf, ...range, (f, v) => {
    if (f === 1) {
      const p = { startMs: null, endMs: null };
      eachField(buf, ...v, (pf, pv) => {
        if (pf === 1) p.startMs = pv * 1000;
        else if (pf === 2) p.endMs = pv * 1000;
      });
      a.periods.push(p);
    } else if (f === 5) {
      eachField(buf, ...v, (sf, sv) => {
        if (sf === 2) a.routeIds.push(str(buf, sv));
        else if (sf === 5) a.stopIds.push(str(buf, sv));
      });
    } else if (f === 10) a.header = translated(buf, v);
    else if (f === 11) a.description = translated(buf, v);
  });
  return a;
};

// -> { timestampMs, alerts: [{ id, periods: [{ startMs, endMs }], routeIds,
//      stopIds, header, description }] }
export const decodeAlerts = (buf) => {
  const alerts = [];
  const timestampMs = eachEntity(buf, 5, (range, id) => alerts.push(alert(buf, id, range)));
  return { timestampMs, alerts };
};
