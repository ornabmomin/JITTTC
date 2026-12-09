// Geometry at the scale of a city. Flat-earth approximations are accurate to
// well under a metre over the few kilometres involved. Points are { lat, lng }.

const EARTH_M = 6371000;
const RAD = Math.PI / 180;

export const metres = (a, b) => {
  const x = (b.lng - a.lng) * RAD * Math.cos(((a.lat + b.lat) / 2) * RAD);
  const y = (b.lat - a.lat) * RAD;
  return Math.hypot(x, y) * EARTH_M;
};

// Google's encoded polyline format -> [{ lat, lng }].
// https://developers.google.com/maps/documentation/utilities/polylinealgorithm
export const decodePolyline = (str) => {
  const out = [];
  let i = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let b;
    do {
      b = str.charCodeAt(i++) - 63; // NaN past the end, which ends the loop
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  let lat = 0;
  let lng = 0;
  while (i < str.length) {
    lat += next();
    lng += next();
    out.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return out;
};

export const pathLength = (path) => {
  let m = 0;
  for (let i = 1; i < path.length; i++) m += metres(path[i - 1], path[i]);
  return m;
};

// The closest point on `path` to `p` -> { dist, frac }: how far away it is
// (metres) and how far along the path (0 to 1). null for an empty path.
export const project = (path, p) => {
  if (!path.length) return null;
  if (path.length === 1) return { dist: metres(path[0], p), frac: 0 };
  // Local x/y in metres, with p at the origin.
  const kx = Math.cos(p.lat * RAD) * RAD * EARTH_M;
  const ky = RAD * EARTH_M;
  let best = null;
  let along = 0;
  for (let i = 1; i < path.length; i++) {
    const ax = (path[i - 1].lng - p.lng) * kx;
    const ay = (path[i - 1].lat - p.lat) * ky;
    const dx = (path[i].lng - path[i - 1].lng) * kx;
    const dy = (path[i].lat - path[i - 1].lat) * ky;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const dist = Math.hypot(ax + t * dx, ay + t * dy);
    const len = Math.sqrt(len2);
    if (!best || dist < best.dist) best = { dist, along: along + t * len };
    along += len;
  }
  return { dist: best.dist, frac: along ? best.along / along : 0 };
};
