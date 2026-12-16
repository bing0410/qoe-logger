// Offline recommendation for the web page: the best spots within walking distance, from offline_map_<carrier>.json
// (docs/interfaces.md section 8). No dependencies, no network: load the map once (cache it), then call recommend().
//
// Same rules as pipeline/recommend.py (the reference); test_reco.mjs checks that both give the same spots.
//
//   import { prepareMap, recommend } from "./reco.js";
//   const map = prepareMap(await (await fetch("offline_map_466-01.json")).json());
//   const res = recommend(map, { lat, lon }, { mode: "robust" });   // or { x, y } in local metres
//   // res.stay === true: nothing nearby beats staying; else res.spots[0..2] with walk_s, direction, dist_m ...
//
// Modes: "robust" (default; metric "tput" or "rtt") and "connect" (after repeated failed tests or the outage button).

export const DEFAULTS = {
  mode: "robust", metric: "tput", lam: 1.0, mu: 5.0, mu_rtt: 10.0, mu_connect: 0.05, k: 3, walk_mps: 1.3,
  max_walk_s: 600.0, min_sep_m: 60.0, margin_tput: 2.0, margin_rtt: 5.0, margin_connect: 0.05,
};
const DIRS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];
const key = (i, j) => `${i},${j}`;

export function prepareMap(doc) {
  const cells = new Map();
  for (const c of doc.cells) cells.set(key(c.gx, c.gy), c);
  return { gridM: Number(doc.grid_m), origin: doc.origin, cells, carrier: doc.carrier, tputSource: doc.tput_source };
}

// WGS84 local tangent plane at the map origin; within 0.1 m of scene/coordinates.py over the 2 km twin area.
const A = 6378137.0, F = 1 / 298.257223563, E2 = F * (2 - F), RAD = Math.PI / 180;
function radii(lat0) {
  const s = Math.sin(lat0 * RAD), w = 1 - E2 * s * s;
  return { n: A / Math.sqrt(w), m: (A * (1 - E2)) / Math.pow(w, 1.5) };
}
export function latLonToXY(lat, lon, origin) {
  const { n, m } = radii(origin.lat);
  return [(lon - origin.lon) * RAD * n * Math.cos(origin.lat * RAD), (lat - origin.lat) * RAD * m];
}
export function xyToLatLon(x, y, origin) {
  const { n, m } = radii(origin.lat);
  return [origin.lat + y / m / RAD, origin.lon + x / (n * Math.cos(origin.lat * RAD)) / RAD];
}

// Min-heap of [t, i, j] arrays ordered like Python tuples, so ties pop in the same order as heapq.
class Heap {
  constructor() { this.a = []; }
  static less(p, q) { return p[0] !== q[0] ? p[0] < q[0] : p[1] !== q[1] ? p[1] < q[1] : p[2] < q[2]; }
  push(v) {
    const a = this.a; a.push(v);
    for (let c = a.length - 1; c > 0;) {
      const p = (c - 1) >> 1;
      if (!Heap.less(a[c], a[p])) break;
      [a[c], a[p]] = [a[p], a[c]]; c = p;
    }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      for (let p = 0; ;) {
        const l = 2 * p + 1, r = l + 1;
        let m = p;
        if (l < a.length && Heap.less(a[l], a[m])) m = l;
        if (r < a.length && Heap.less(a[r], a[m])) m = r;
        if (m === p) break;
        [a[m], a[p]] = [a[p], a[m]]; p = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

// Seconds to every walkable cell from (x, y): Dijkstra over 8 neighbours, no corner cutting past a building cell.
export function walkTimes(map, x, y, maxWalkS, walkMps) {
  const g = map.gridM, cells = map.cells;
  const walk = (i, j) => { const c = cells.get(key(i, j)); return !!(c && c.walkable); };
  const gx = Math.floor(x / g), gy = Math.floor(y / g);
  const heap = new Heap(), dist = new Map();
  if (walk(gx, gy)) heap.push([0.0, gx, gy]);
  else {
    for (const radius of [60.0, 200.0]) {
      const r = Math.ceil(radius / g);
      for (let i = gx - r; i <= gx + r; i++) for (let j = gy - r; j <= gy + r; j++) {
        if (!walk(i, j)) continue;
        const d = Math.hypot((i + 0.5) * g - x, (j + 0.5) * g - y);
        if (d <= radius) heap.push([d / walkMps, i, j]);
      }
      if (heap.size) break;
    }
  }
  while (heap.size) {
    const [t, i, j] = heap.pop();
    if (dist.has(key(i, j)) || t > maxWalkS) continue;
    dist.set(key(i, j), t);
    for (const di of [-1, 0, 1]) for (const dj of [-1, 0, 1]) {
      const ni = i + di, nj = j + dj;
      if ((di || dj) && walk(ni, nj) && !dist.has(key(ni, nj))) {
        if (di && dj && (!walk(i + di, j) || !walk(i, j + dj))) continue;
        heap.push([t + (g * Math.hypot(di, dj)) / walkMps, ni, nj]);
      }
    }
  }
  return dist;
}

function score(c, walkS, p) {
  const minutes = walkS / 60.0;
  // A cell with no value is skipped (as in pipeline/recommend.py); null - x would quietly count as 0 here.
  if (p.mode === "connect") {
    if (c.connect.p_ok === null || c.connect.p_ok === undefined) return null;
    return c.connect.p_ok - p.mu_connect * minutes;
  }
  const r = c.robust;
  if (p.metric === "rtt") {
    if (r.rtt_ms === null || r.rtt_ms === undefined) return null;
    return -(r.rtt_ms + p.lam * (r.rtt_std || 0.0) + p.mu_rtt * minutes);
  }
  if (r.tput_mbps === null || r.tput_mbps === undefined) return null;
  return r.tput_mbps - p.lam * (r.tput_std || 0.0) - p.mu * minutes;
}

const round = (v, nd) => Math.round(v * 10 ** nd) / 10 ** nd;

export function recommend(map, pos, opts = {}) {
  const p = { ...DEFAULTS, ...opts };
  const g = map.gridM;
  const [x, y] = pos.x !== undefined ? [pos.x, pos.y] : latLonToXY(pos.lat, pos.lon, map.origin);
  const here = map.cells.get(key(Math.floor(x / g), Math.floor(y / g)));
  const hereScore = here ? score(here, 0.0, p) : null;
  const margin = p.mode === "connect" ? p.margin_connect : p.metric === "rtt" ? p.margin_rtt : p.margin_tput;
  const cands = [];
  for (const [k, t] of walkTimes(map, x, y, p.max_walk_s, p.walk_mps)) {
    const c = map.cells.get(k);
    const s = score(c, t, p);
    if (s === null || (hereScore !== null && s <= hereScore + margin)) continue;
    const tie = p.mode === "connect" ? c.connect.sinr_db : 0.0;
    cands.push([-s, -(tie === null || tie === undefined ? -99.0 : tie), t, c.gx, c.gy]);
  }
  cands.sort((u, v) => { for (let n = 0; n < 5; n++) if (u[n] !== v[n]) return u[n] < v[n] ? -1 : 1; return 0; });
  const spots = [];
  for (const [negS, , t, i, j] of cands) {
    const cx = (i + 0.5) * g, cy = (j + 0.5) * g;
    if (spots.some((q) => Math.hypot(cx - q.x_m, cy - q.y_m) < p.min_sep_m)) continue;
    const bearing = ((Math.atan2(cx - x, cy - y) / RAD) % 360 + 360) % 360;
    const c = map.cells.get(key(i, j));
    const [lat, lon] = map.origin ? xyToLatLon(cx, cy, map.origin) : [null, null];
    spots.push({
      gx: i, gy: j, x_m: cx, y_m: cy, lat, lon, walk_s: round(t, 1), dist_m: round(Math.hypot(cx - x, cy - y), 1),
      bearing_deg: round(bearing, 1), direction: DIRS[Math.floor((bearing + 22.5) / 45) % 8], score: round(-negS, 3),
      robust: c.robust, connect: c.connect,
    });
    if (spots.length === p.k) break;
  }
  return { here_score: hereScore === null ? null : round(hereScore, 3), stay: spots.length === 0, spots };
}
