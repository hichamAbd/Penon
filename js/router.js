// Weather routing on a grid: time-dependent A* over (cell, tack) states.
// Runs in a Web Worker; no DOM access here.
import { makeProj } from './geo.js';
import { sampleWeather, windFrom } from './weather.js';
import { boatSpeed, MIN_TWA } from './polar.js';

const DATA_BOX = { lon0: -7.0, lat0: 40.6, lon1: 11.0, lat1: 51.8 };
// Near a harbour: under engine within this distance, no gennaker within the next one (miles).
export const PORT_MOTOR_NM = 1, PORT_NO_GENNAKER_NM = 2;
const TACK_H = 3 / 60, GYBE_H = 4 / 60, GYBE_GENNAKER_H = 6 / 60, MOTOR_SWITCH_H = 3 / 60;

// 32 headings: every primitive step with |dx|,|dy| <= 3
const DIRS = [];
for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) {
  if (!dx && !dy) continue;
  const g = gcd(Math.abs(dx), Math.abs(dy));
  if (g === 1) DIRS.push([dx, dy, Math.hypot(dx, dy), ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360]);
}
function gcd(a, b) { return b ? gcd(b, a % b) : a; }

/** Area and resolution for a route through these points. */
export function planBox(points) {
  const lat0 = points.reduce((s, p) => s + p.lat, 0) / points.length;
  const lon0 = points.reduce((s, p) => s + p.lon, 0) / points.length;
  const proj = makeProj(lat0, lon0);
  const xy = points.map((p) => proj.toXY(p.lat, p.lon));
  let x0 = Math.min(...xy.map((p) => p.x)), x1 = Math.max(...xy.map((p) => p.x));
  let y0 = Math.min(...xy.map((p) => p.y)), y1 = Math.max(...xy.map((p) => p.y));
  const span = Math.max(x1 - x0, y1 - y0);
  const m = Math.max(6, 0.3 * span);
  x0 -= m; x1 += m; y0 -= m; y1 += m;
  const lim0 = proj.toXY(DATA_BOX.lat0, DATA_BOX.lon0), lim1 = proj.toXY(DATA_BOX.lat1, DATA_BOX.lon1);
  x0 = Math.max(x0, lim0.x); y0 = Math.max(y0, lim0.y); x1 = Math.min(x1, lim1.x); y1 = Math.min(y1, lim1.y);
  const area = (x1 - x0) * (y1 - y0);
  const cell = Math.min(1.2, Math.max(0.08, Math.sqrt(area / 26000)));
  let px = Math.min(0.1, Math.max(0.02, cell / 4));
  px = Math.max(px, Math.sqrt(area / 7e6));
  const ll0 = proj.toLL(x0, y0), ll1 = proj.toLL(x1, y1);
  return {
    proj: { lat0, lon0 }, box: { x0, y0, x1, y1 }, cell, px,
    ll: { lat0: ll0.lat, lon0: ll0.lon, lat1: ll1.lat, lon1: ll1.lon },
  };
}

/** Distance to land in nautical miles for every pixel (chamfer 3-4). */
function distanceField(land, w, h, px) {
  const INF = 1e9, d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = land[i] ? 0 : INF;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    let v = d[i];
    if (v === 0) continue;
    if (x > 0) v = Math.min(v, d[i - 1] + 3);
    if (y > 0) {
      v = Math.min(v, d[i - w] + 3);
      if (x > 0) v = Math.min(v, d[i - w - 1] + 4);
      if (x < w - 1) v = Math.min(v, d[i - w + 1] + 4);
    }
    d[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    let v = d[i];
    if (v === 0) continue;
    if (x < w - 1) v = Math.min(v, d[i + 1] + 3);
    if (y < h - 1) {
      v = Math.min(v, d[i + w] + 3);
      if (x < w - 1) v = Math.min(v, d[i + w + 1] + 4);
      if (x > 0) v = Math.min(v, d[i + w - 1] + 4);
    }
    d[i] = v;
  }
  for (let i = 0; i < w * h; i++) d[i] = d[i] >= INF ? 999 : (d[i] / 3) * px;
  return d;
}

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length; k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0];
    const lk = k.pop(), lv = v.pop();
    const n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

/** Everything that does not change with the departure time. */
export function prepare(job) {
  const { mask, settings } = job;
  const proj = makeProj(mask.proj.lat0, mask.proj.lon0);
  const { x0, y0, x1, y1 } = mask.box;
  const { w, h, px, land } = mask;
  // water depth (codes, see js/depth.js) and what the boat needs: draft + under-keel clearance
  const depth = mask.depth || null;
  const need = Math.round(((settings.boat.draft || 0) + (settings.boat.clearance || 0)) * 10);
  // for choosing the route, shallow water is widened by about one depth cell (115 m),
  // because a cell's mean depth can hide a shallower spot next to it
  let safe = null;
  if (depth) {
    const rad = Math.max(1, Math.round(0.062 / px));
    const tmp = new Uint8Array(w * h);
    safe = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let m = 201;
        const a = Math.max(0, x - rad), b = Math.min(w - 1, x + rad);
        for (let k = a; k <= b; k++) { const v = depth[row + k]; if (v < m) m = v; }
        tmp[row + x] = m;
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) {
        let m = 201;
        const a = Math.max(0, y - rad), b = Math.min(h - 1, y + rad);
        for (let k = a; k <= b; k++) { const v = tmp[k * w + x]; if (v < m) m = v; }
        safe[y * w + x] = m;
      }
    }
  }
  const dist = distanceField(land, w, h, px);
  const margin = settings.limits.coastNm;
  const ends = job.points.map((p) => proj.toXY(p.lat, p.lon));
  const exitR = Math.max(1.5, margin * 2 + 0.6);
  const shoals = (job.shoals || []).map((s) => ({ ...proj.toXY(s.lat, s.lon), r: s.r }))
    .filter((s) => s.x + s.r > x0 && s.x - s.r < x1 && s.y + s.r > y0 && s.y - s.r < y1);

  const pix = (x, y) => {
    const c = Math.floor((x - x0) / px), r = Math.floor((y1 - y) / px);
    if (c < 0 || r < 0 || c >= w || r >= h) return -1;
    return r * w + c;
  };
  const nearEnd = (x, y) => {
    for (const e of ends) if ((x - e.x) ** 2 + (y - e.y) ** 2 < exitR * exitR) return true;
    return false;
  };
  const abEnds = [ends[0], ends[ends.length - 1]];
  const nearAB = (x, y) => abEnds.some((e) => (x - e.x) ** 2 + (y - e.y) ** 2 < exitR * exitR);
  const inShoal = (x, y) => {
    for (const s of shoals) if ((x - s.x) ** 2 + (y - s.y) ** 2 < s.r * s.r) return true;
    return false;
  };
  /** true when a boat may not be here */
  const forbidden = (x, y, raw = false) => {
    const i = pix(x, y);
    if (i < 0 || land[i]) return true;
    if (raw) return false;
    const ne = nearEnd(x, y);
    if (dist[i] < margin && !ne) return true;
    // too shallow at low tide (allowed close to the departure and arrival, where the tide decides)
    if (safe && !nearAB(x, y) && safe[i] < need) return true;
    return inShoal(x, y);
  };
  /** shallowest depth code along a segment (255 when unknown all along) */
  const minDepth = (ax, ay, bx, by) => {
    if (!depth) return 255;
    const L = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(L / px));
    let m = 255;
    for (let s = 0; s <= n; s++) {
      const i = pix(ax + ((bx - ax) * s) / n, ay + ((by - ay) * s) / n);
      if (i >= 0 && depth[i] !== 255 && depth[i] < m) m = depth[i];
    }
    return m;
  };
  /** same, ignoring the water close to the departure and the arrival */
  const minDepthAway = (ax, ay, bx, by) => {
    if (!depth) return 255;
    const L = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(L / px));
    let m = 255;
    for (let s = 0; s <= n; s++) {
      const x = ax + ((bx - ax) * s) / n, y = ay + ((by - ay) * s) / n;
      if (nearAB(x, y)) continue;
      const i = pix(x, y);
      if (i >= 0 && safe[i] < m) m = safe[i];
    }
    return m;
  };
  const segClear = (ax, ay, bx, by, raw = false) => {
    const L = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(L / (px * 0.7)));
    for (let s = 0; s <= n; s++) {
      const f = s / n;
      if (forbidden(ax + (bx - ax) * f, ay + (by - ay) * f, raw)) return false;
    }
    return true;
  };

  const cell = job.coarse ? Math.min(2.4, mask.cell * 2.1) : mask.cell;
  const nx = Math.max(2, Math.floor((x1 - x0) / cell)), ny = Math.max(2, Math.floor((y1 - y0) / cell));
  const nav = new Uint8Array(nx * ny);
  for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) {
    nav[i * nx + j] = forbidden(x0 + (j + 0.5) * cell, y0 + (i + 0.5) * cell) ? 0 : 1;
  }
  // connected areas of open water (8 neighbours); the largest one is the open sea
  const comp = new Int32Array(nx * ny).fill(-1);
  let main = -1, mainSize = 0;
  {
    const q = new Int32Array(nx * ny);
    let label = 0;
    for (let n0 = 0; n0 < nx * ny; n0++) {
      if (!nav[n0] || comp[n0] >= 0) continue;
      let qh = 0, qt = 0; q[qt++] = n0; comp[n0] = label;
      while (qh < qt) {
        const n = q[qh++], j = n % nx, i = (n / nx) | 0;
        for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= ny || jj >= nx) continue;
          const m = ii * nx + jj;
          if (!nav[m] || comp[m] >= 0) continue;
          // neighbours count as joined only if a boat can go straight from one to the other
          const ax = x0 + (j + 0.5) * cell, ay = y0 + (i + 0.5) * cell;
          if (!segClear(ax, ay, ax + dj * cell, ay + di * cell)) continue;
          comp[m] = label; q[qt++] = m;
        }
      }
      if (qt > mainSize) { mainSize = qt; main = label; }
      label++;
    }
  }
  const nodeXY = (n) => ({ x: x0 + ((n % nx) + 0.5) * cell, y: y0 + (Math.floor(n / nx) + 0.5) * cell });
  const nodeAt = (x, y) => {
    const j = Math.floor((x - x0) / cell), i = Math.floor((y - y0) / cell);
    if (j < 0 || i < 0 || j >= nx || i >= ny) return -1;
    return i * nx + j;
  };
  const bits = new Uint32Array(nx * ny), done = new Uint8Array(nx * ny);
  const edges = (n) => {
    if (done[n]) return bits[n];
    done[n] = 1;
    let b = 0;
    const j = n % nx, i = Math.floor(n / nx);
    const ax = x0 + (j + 0.5) * cell, ay = y0 + (i + 0.5) * cell;
    for (let d = 0; d < DIRS.length; d++) {
      const [dx, dy] = DIRS[d];
      const jj = j + dx, ii = i + dy;
      if (jj < 0 || ii < 0 || jj >= nx || ii >= ny || !nav[ii * nx + jj]) continue;
      if (segClear(ax, ay, ax + dx * cell, ay + dy * cell)) b |= 1 << d;
    }
    bits[n] = b;
    return b;
  };

  /** Water path from a point to the nearest open grid node, following the mask. */
  const connector = (P, want = -1) => {
    let start = pix(P.x, P.y);
    if (start < 0) return null;
    let r0 = Math.floor(start / w), c0 = start % w;
    if (land[start]) {
      // the point sits on a pixel of land: look for water within half a mile
      const R = Math.ceil(0.5 / px);
      let best = -1, bd = 1e9;
      for (let r = r0 - R; r <= r0 + R; r++) for (let c = c0 - R; c <= c0 + R; c++) {
        if (r < 0 || c < 0 || r >= h || c >= w || land[r * w + c]) continue;
        const dd = (r - r0) ** 2 + (c - c0) ** 2;
        if (dd < bd) { bd = dd; best = r * w + c; }
      }
      if (best < 0) return null;
      r0 = Math.floor(best / w); c0 = best % w;
    }
    // cheapest water path in a window around the point: deep water costs little,
    // water too shallow for the boat costs a lot, so the path keeps to the channels
    const R = Math.min(Math.ceil(12 / px), 700);
    const wr0 = Math.max(0, r0 - R), wc0 = Math.max(0, c0 - R);
    const ww = Math.min(w, c0 + R + 1) - wc0, wh = Math.min(h, r0 + R + 1) - wr0;
    const seen = new Int32Array(ww * wh).fill(-2);
    const cost = new Float32Array(ww * wh).fill(Infinity);
    const heap = new Heap();
    const s0 = (r0 - wr0) * ww + (c0 - wc0);
    cost[s0] = 0; seen[s0] = -1; heap.push(0, s0);
    const done = new Uint8Array(ww * wh);
    let found = -1, node = -1;
    while (heap.size) {
      const p = heap.pop();
      if (done[p]) continue;
      done[p] = 1;
      const lr = Math.floor(p / ww), lc = p % ww;
      const x = x0 + (lc + wc0 + 0.5) * px, y = y1 - (lr + wr0 + 0.5) * px;
      const n = nodeAt(x, y);
      if (n >= 0 && nav[n] && (want < 0 || comp[n] === want) && edges(n)) {
        const nc = nodeXY(n);
        if (segClear(x, y, nc.x, nc.y, true)) { found = p; node = n; break; }
      }
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = lr + dr, cc = lc + dc;
        if (rr < 0 || cc < 0 || rr >= wh || cc >= ww) continue;
        const k = rr * ww + cc, gi = (rr + wr0) * w + cc + wc0;
        if (done[k] || land[gi]) continue;
        const d = depth ? depth[gi] : 255;
        const f = d === 255 || d >= need ? 1 : d === 0 ? 30 : 12;
        const c2 = cost[p] + (dr && dc ? 1.414 : 1) * f;
        if (c2 < cost[k]) { cost[k] = c2; seen[k] = p; heap.push(c2, k); }
      }
    }
    if (found < 0) return null;
    const path = [];
    for (let p = found; p !== -1; p = seen[p]) {
      path.push({ x: x0 + ((p % ww) + wc0 + 0.5) * px, y: y1 - (Math.floor(p / ww) + wr0 + 0.5) * px });
    }
    path.reverse();
    path[0] = { x: P.x, y: P.y };
    path.push(nodeXY(node));
    // keep only the turns that are needed: a shortcut must stay off the land
    // and must not cross shallower water than the path it replaces
    const dAt = (p) => { const i = pix(p.x, p.y); return i < 0 || !depth || depth[i] === 255 ? 255 : depth[i]; };
    const pd = path.map(dAt);
    const out = [path[0]];
    let i = 0;
    while (i < path.length - 1) {
      let j = path.length - 1;
      for (; j > i + 1; j--) {
        if (!segClear(path[i].x, path[i].y, path[j].x, path[j].y, true)) continue;
        let m = 255;
        for (let q = i; q <= j; q++) m = Math.min(m, pd[q]);
        if (minDepth(path[i].x, path[i].y, path[j].x, path[j].y) >= Math.min(m, need)) break;
      }
      out.push(path[j]);
      i = j;
    }
    return { node, path: out };
  };

  const boatPlain = { ...settings.boat, gennaker: false };
  // departure and arrival harbours (not via points, not a spot in open water)
  const last = job.points.length - 1;
  const portEnds = job.points.map((p, i) => ((i === 0 || i === last) && p.port ? proj.toXY(p.lat, p.lon) : null)).filter(Boolean);
  // fastest possible speed over ground, for the A* estimate
  const W = job.weather;
  let maxTws = 0, maxCur = 0;
  for (let i = 0; i < W.u.length; i++) maxTws = Math.max(maxTws, Math.hypot(W.u[i], W.v[i]));
  if (W.marine) for (let i = 0; i < W.marine.cu.length; i++) maxCur = Math.max(maxCur, Math.hypot(W.marine.cu[i], W.marine.cv[i]));
  let vPolar = 0;
  for (let a = 40; a <= 180; a += 5) vPolar = Math.max(vPolar, boatSpeed(a, Math.min(maxTws, settings.limits.maxWind), settings.boat));
  const vmax = Math.max(vPolar * 1.15, settings.limits.motor.on ? settings.limits.motor.speed : 0) + maxCur + 0.2;
  return { job, proj, cell, nx, ny, nav, comp, main, boatPlain, portEnds, vmax, minDepth, minDepthAway, need, exitR, nodeXY, nodeAt, edges, segClear, connector, ends, inShoal, x0, y0, x1, y1 };
}

/** Physics of one straight stretch. Writes into `o`; returns false if it cannot be sailed. */
export function legPhysics(G, ax, ay, bx, by, t, kPrev, o, forceMotor = false, harbour = false) {
  const { job, proj } = G;
  const S = job.settings, lim = S.limits;
  const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
  // close to the departure or arrival harbour: engine, and never the gennaker
  let dPort = Infinity;
  for (const e of G.portEnds) dPort = Math.min(dPort, Math.hypot((ax + bx) / 2 - e.x, (ay + by) / 2 - e.y));
  if ((harbour || dPort < PORT_MOTOR_NM) && lim.motor.on) forceMotor = true;
  const noGenn = harbour || dPort < PORT_NO_GENNAKER_NM;
  const boat = noGenn ? G.boatPlain : S.boat;
  const beta = Math.atan2(dx, dy);
  const ll = proj.toLL((ax + bx) / 2, (ay + by) / 2);
  const wx = sampleWeather(job.weather, ll.lat, ll.lon, t, o.wx || (o.wx = {}));
  if (!wx) { o.why = 'horizon'; return false; }
  const { tws, twd } = windFrom(wx.u, wx.v);
  if (tws > lim.maxWind || wx.gust > lim.maxWind + 12 || wx.wave > lim.maxWave) { o.why = 'limits'; return false; }
  const cpar = wx.cu * Math.sin(beta) + wx.cv * Math.cos(beta);
  const cperp = wx.cu * Math.cos(beta) - wx.cv * Math.sin(beta);
  const twdR = (twd * Math.PI) / 180;
  const best = boatSpeed(110, tws, G.boatPlain);
  let motor = forceMotor || (lim.motor.on && best < lim.motor.below);
  let V, hdg, upwindMotor = false;
  if (!motor) {
    hdg = beta;
    for (let it = 0; it < 3; it++) {
      let twa = ((twdR - hdg) * 180) / Math.PI;
      twa = ((twa + 540) % 360) - 180;
      V = boatSpeed(twa, tws, boat);
      if (V < 0.4) break;
      const s = Math.max(-0.95, Math.min(0.95, -cperp / V));
      hdg = beta + Math.asin(s);
    }
    if (!(V >= 0.4)) {
      // dead upwind with no room to tack (a pass, a channel): motor, at a high cost so that
      // tacking stays the choice wherever it is possible
      if (!lim.motor.on) { o.why = 'upwind'; return false; }
      motor = true; upwindMotor = true;
    }
  }
  if (motor) {
    V = lim.motor.speed;
    hdg = beta + Math.asin(Math.max(-0.95, Math.min(0.95, -cperp / V)));
  }
  let twa = ((twdR - hdg) * 180) / Math.PI;
  twa = ((twa + 540) % 360) - 180; // positive: wind on starboard side
  const sog = V * Math.cos(hdg - beta) + cpar;
  if (sog < 0.3) { o.why = 'current'; return false; }
  const a = Math.abs(twa);
  let f = upwindMotor ? 2.5 : 1;
  if (!motor) {
    if (a < 55) f *= 1.12;
    if (tws > 20) f *= 1.08;
    if (wx.wave > 2) f *= 1.05;
  }
  const k = motor ? 2 : twa >= 0 ? 0 : 1;
  let pen = 0;
  if (kPrev >= 0 && kPrev !== k) {
    if (kPrev === 2 || k === 2) pen = MOTOR_SWITCH_H;
    else pen = a < 90 ? TACK_H : boat.gennaker && a > 95 ? GYBE_GENNAKER_H : GYBE_H;
  }
  o.dt = (L / sog) * f;
  o.pen = pen; o.k = k; o.motor = motor; o.V = V; o.sog = sog;
  o.hdg = ((hdg * 180) / Math.PI + 360) % 360;
  o.cog = ((beta * 180) / Math.PI + 360) % 360;
  o.noGenn = noGenn;
  o.twa = twa; o.tws = tws; o.twd = twd; o.gust = wx.gust; o.wave = wx.wave;
  o.cur = Math.hypot(wx.cu, wx.cv);
  o.curDir = ((Math.atan2(wx.cu, wx.cv) * 180) / Math.PI + 360) % 360;
  o.why = '';
  return true;
}

/** A* from one grid node to another, starting at time t0 (ms). */
function search(G, startNode, goalNode, t0) {
  const { nx, nodeXY, edges, cell, job } = G;
  const S = job.settings;
  const N = G.nav.length * 3;
  const best = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const heap = new Heap();
  const goal = nodeXY(goalNode);
  const vmax = G.vmax;
  const hcost = (n) => { const p = nodeXY(n); return Math.hypot(p.x - goal.x, p.y - goal.y) / vmax; };
  const T0 = t0 / 3600e3; // hours
  for (let k = 0; k < 3; k++) {
    const s = startNode * 3 + k;
    best[s] = T0; heap.push(T0 + hcost(startNode), s);
  }
  const o = {};
  const why = { limits: 0, horizon: 0 };
  let expanded = 0;
  while (heap.size) {
    const s = heap.pop();
    if (closed[s]) continue;
    closed[s] = 1;
    const n = (s / 3) | 0, k = s % 3;
    if (n === goalNode) return { state: s, best, prev, why, expanded };
    if (++expanded > 400000) break;
    const t = best[s];
    const b = edges(n);
    if (!b) continue;
    const j = n % nx, i = (n / nx) | 0;
    const ax = G.x0 + (j + 0.5) * cell, ay = G.y0 + (i + 0.5) * cell;
    for (let d = 0; d < DIRS.length; d++) {
      if (!(b & (1 << d))) continue;
      const [dx, dy] = DIRS[d];
      if (!legPhysics(G, ax, ay, ax + dx * cell, ay + dy * cell, t * 3600e3, k, o)) {
        if (o.why === 'limits') why.limits++;
        else if (o.why === 'horizon') why.horizon++;
        continue;
      }
      const m = (i + dy) * nx + (j + dx);
      const s2 = m * 3 + o.k;
      const t2 = t + o.dt + o.pen;
      if (t2 < best[s2]) {
        best[s2] = t2; prev[s2] = s;
        heap.push(t2 + hcost(m), s2);
      }
    }
  }
  return { state: -1, why, expanded };
}

function connected(G, a, b) {
  const seen = new Uint8Array(G.nav.length), q = [a];
  seen[a] = 1;
  while (q.length) {
    const n = q.pop();
    if (n === b) return true;
    const bits = G.edges(n), j = n % G.nx, i = (n / G.nx) | 0;
    for (let d = 0; d < DIRS.length; d++) {
      if (!(bits & (1 << d))) continue;
      const m = (i + DIRS[d][1]) * G.nx + (j + DIRS[d][0]);
      if (!seen[m]) { seen[m] = 1; q.push(m); }
    }
  }
  return false;
}

/** Time to follow a short polyline (harbour exit or approach). */
function polyTime(G, path, t, kPrev) {
  const o = {};
  let k = kPrev;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1];
    const motorOk = G.job.settings.limits.motor.on;
    if (!legPhysics(G, a.x, a.y, b.x, b.y, t, k, o, false)) {
      if (o.why === 'horizon') return null;
      if (motorOk) legPhysics(G, a.x, a.y, b.x, b.y, t, k, o, true);
      else { o.dt = Math.hypot(b.x - a.x, b.y - a.y) / 2.5; o.pen = 0; o.k = k < 0 ? 0 : k; }
    }
    t += (o.dt + o.pen) * 3600e3;
    k = o.k;
  }
  return { t, k };
}

/** Routes one stretch between two points. */
function routeStretch(G, P, Q, t0) {
  let ca = G.connector(P), cb = G.connector(Q);
  if (ca && cb && G.comp[ca.node] !== G.comp[cb.node]) {
    // one end sits in a pocket (a river, a narrow bay): reach the open sea instead
    if (G.comp[ca.node] !== G.main) ca = G.connector(P, G.main);
    if (cb && G.comp[cb.node] !== G.main) cb = G.connector(Q, G.main);
  }
  if (!ca || !cb) return { ok: false, reason: 'land' };
  const exit = polyTime(G, ca.path, t0, -1);
  if (!exit) return { ok: false, reason: 'horizon' };
  let nodes, ks, times;
  if (ca.node === cb.node) {
    nodes = [ca.node]; ks = [exit.k]; times = [exit.t];
  } else {
    const r = search(G, ca.node, cb.node, exit.t);
    if (r.state < 0) {
      if (!connected(G, ca.node, cb.node)) return { ok: false, reason: 'land' };
      const reason = r.why.limits > 0 && r.why.limits >= r.why.horizon ? 'limits' : r.why.horizon > 0 ? 'horizon' : 'blocked';
      return { ok: false, reason, expanded: r.expanded, why: r.why };
    }
    nodes = []; ks = []; times = [];
    for (let s = r.state; s !== -1; s = r.prev[s]) {
      nodes.push((s / 3) | 0); ks.push(s % 3); times.push(r.best[s] * 3600e3);
    }
    nodes.reverse(); ks.reverse(); times.reverse();
  }
  const pts = nodes.map(G.nodeXY);
  // string pulling inside each run on the same tack
  const runEnd = new Array(pts.length);
  runEnd[pts.length - 1] = pts.length - 1;
  for (let m = pts.length - 2; m >= 0; m--) runEnd[m] = ks[m + 1] === ks[m] ? runEnd[m + 1] : m;
  const o = {};
  const segD = pts.map((p, m) => (m < pts.length - 1 ? G.minDepthAway(p.x, p.y, pts[m + 1].x, pts[m + 1].y) : 255));
  const keep = [0];
  let i = 0;
  while (i < pts.length - 1) {
    const k = ks[i + 1];
    const end = runEnd[i + 1];
    let j = i + 1;
    for (let c = end; c > i + 1; c--) {
      if (!G.segClear(pts[i].x, pts[i].y, pts[c].x, pts[c].y)) continue;
      let was = 255;
      for (let m = i; m < c; m++) was = Math.min(was, segD[m]);
      if (G.minDepthAway(pts[i].x, pts[i].y, pts[c].x, pts[c].y) < Math.min(was, G.need)) continue;
      if (!legPhysics(G, pts[i].x, pts[i].y, pts[c].x, pts[c].y, times[i], -1, o) || o.k !== k) continue;
      j = c; break;
    }
    keep.push(j);
    i = j;
  }
  const core = keep.map((idx) => pts[idx]);
  const back = cb.path.slice().reverse();
  const poly = [...ca.path, ...core.slice(1, -1), ...back.slice(0)];
  // remove duplicates
  const clean = [poly[0]];
  for (const p of poly.slice(1)) {
    const q = clean[clean.length - 1];
    if (Math.hypot(p.x - q.x, p.y - q.y) > 0.01) clean.push(p);
  }
  // drop corners that are not needed: a straight line that can be sailed on one tack
  const nearEnds = (a, c) => Math.hypot(a.x - G.ends[0].x, a.y - G.ends[0].y) < 2 || Math.hypot(c.x - G.ends[G.ends.length - 1].x, c.y - G.ends[G.ends.length - 1].y) < 2;
  // can a straight line from a to c replace the corners in between?
  const direct = (a, c, legs, via) => {
    if (!G.segClear(a.x, a.y, c.x, c.y, nearEnds(a, c))) return false;
    // never trade the old path for shallower water
    let was = 255;
    for (let q = 0; q < via.length - 1; q++) was = Math.min(was, G.minDepthAway(via[q].x, via[q].y, via[q + 1].x, via[q + 1].y));
    if (G.minDepthAway(a.x, a.y, c.x, c.y) < Math.min(was, G.need)) return false;
    if (!legPhysics(G, a.x, a.y, c.x, c.y, exit.t, -1, o)) return false;
    return legs.includes(o.k);
  };
  const kOf = (a, b) => (legPhysics(G, a.x, a.y, b.x, b.y, exit.t, -1, o) ? o.k : -9);
  let changed = true;
  while (changed && clean.length > 2) {
    changed = false;
    for (let m = 1; m < clean.length - 1 && !changed; m++) {
      const a = clean[m - 1], b = clean[m], c = clean[m + 1];
      const k1 = kOf(a, b), k2 = kOf(b, c);
      const short = Math.min(Math.hypot(b.x - a.x, b.y - a.y), Math.hypot(c.x - b.x, c.y - b.y)) < 0.8;
      if ((k1 === k2 || short) && direct(a, c, [k1, k2], [a, b, c])) { clean.splice(m, 1); changed = true; }
    }
    // two quick tacks in a row: try to sail straight through
    for (let m = 1; m < clean.length - 2 && !changed; m++) {
      const a = clean[m - 1], b = clean[m], c = clean[m + 1], d = clean[m + 2];
      if (Math.hypot(c.x - b.x, c.y - b.y) > 0.8) continue;
      if (direct(a, d, [kOf(a, b), kOf(c, d)], [a, b, c, d])) { clean.splice(m, 2); changed = true; }
    }
  }
  const len = (path) => path.reduce((s, p, i) => (i ? s + Math.hypot(p.x - path[i - 1].x, p.y - path[i - 1].y) : 0), 0);
  return { ok: true, poly: clean, harbour: [len(ca.path), len(cb.path)] };
}

/** Follows a polyline in small steps and records the conditions. */
function simulate(G, poly, t0, harbour) {
  const samples = [];
  const o = {};
  let t = t0, k = -1, dist = 0;
  const motorOk = G.job.settings.limits.motor.on;
  let total = 0;
  for (let i = 0; i < poly.length - 1; i++) total += Math.hypot(poly[i + 1].x - poly[i].x, poly[i + 1].y - poly[i].y);
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i], b = poly[i + 1];
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    const nStep = Math.max(1, Math.ceil(L / 0.6));
    for (let s = 0; s < nStep; s++) {
      const fa = s / nStep, fb = (s + 1) / nStep;
      const ax = a.x + (b.x - a.x) * fa, ay = a.y + (b.y - a.y) * fa;
      const bx = a.x + (b.x - a.x) * fb, by = a.y + (b.y - a.y) * fb;
      // the channel out of the harbour, or into it
      const inHarbour = dist < harbour[0] || dist + L / nStep > total - harbour[1];
      let ok = legPhysics(G, ax, ay, bx, by, t, k, o, false, inHarbour);
      let approx = false;
      if (!ok) {
        if (o.why === 'horizon') return { ok: false, reason: 'horizon' };
        if (motorOk) ok = legPhysics(G, ax, ay, bx, by, t, k, o, true);
        if (!ok) {
          // tacking up a narrow channel: count a slow average speed
          legPhysics(G, ax, ay, bx, by, t, -1, o, true);
          o.motor = false; o.dt = (L / nStep) / 2.5; o.pen = 0; o.k = k < 0 ? 0 : k; o.sog = 2.5;
        }
        approx = true;
      }
      t += o.pen * 3600e3;
      const ll = G.proj.toLL(ax, ay);
      const e0 = G.ends[0], e1 = G.ends[G.ends.length - 1];
      const zone = Math.hypot(ax - e0.x, ay - e0.y) < G.exitR || dist < harbour[0] ? 'start'
        : Math.hypot(bx - e1.x, by - e1.y) < G.exitR || dist + L / nStep > total - harbour[1] ? 'end' : '';
      samples.push({
        t, lat: ll.lat, lon: ll.lon, x: ax, y: ay, dist,
        hdg: o.hdg, cog: o.cog, sog: o.sog, stw: o.V, tws: o.tws, twd: o.twd, gust: o.gust,
        twa: o.twa, k: o.k, motor: o.motor, wave: o.wave, cur: o.cur, curDir: o.curDir,
        noGenn: o.noGenn, approx, leg: i, depth: G.minDepth(ax, ay, bx, by), zone,
      });
      t += o.dt * 3600e3;
      dist += L / nStep;
      k = o.k;
    }
  }
  const end = poly[poly.length - 1], ll = G.proj.toLL(end.x, end.y);
  const last = samples[samples.length - 1];
  samples.push({ ...last, t, lat: ll.lat, lon: ll.lon, x: end.x, y: end.y, dist, end: true });
  return { ok: true, samples };
}

/** Full route through the points (A, vias, B) for one departure time. */
export function route(G, dep) {
  const pts = G.ends;
  let t = dep;
  const polys = [], allSamples = [], viaIdx = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const r = routeStretch(G, pts[i], pts[i + 1], t);
    if (!r.ok) return { ok: false, reason: r.reason, stretch: i, expanded: r.expanded, why: r.why };
    const first = i === 0, lastStretch = i === pts.length - 2;
    const harbour = [first && G.job.points[0].port ? r.harbour[0] : 0, lastStretch && G.job.points[pts.length - 1].port ? r.harbour[1] : 0];
    const sim = simulate(G, r.poly, t, harbour);
    if (!sim.ok) return { ok: false, reason: sim.reason, stretch: i };
    const s = sim.samples;
    const offset = allSamples.length ? allSamples[allSamples.length - 1].dist : 0;
    for (const x of s) x.dist += offset;
    if (allSamples.length) { allSamples.pop(); viaIdx.push(allSamples.length); }
    allSamples.push(...s);
    polys.push(...(polys.length ? r.poly.slice(1) : r.poly));
    t = s[s.length - 1].t;
  }
  return { ok: true, poly: polys.map((p) => G.proj.toLL(p.x, p.y)), samples: allSamples, viaIdx, dep, arr: t };
}

/** Quick summary for many departure times (coarse grid). */
export function compare(G, deps, onEach) {
  const out = [];
  for (const dep of deps) {
    const r = route(G, dep);
    let res;
    if (!r.ok) res = { dep, ok: false, reason: r.reason };
    else res = { dep, ok: true, ...summarize(r.samples) };
    out.push(res);
    onEach?.(res);
  }
  return out;
}

export function summarize(samples) {
  let maxTws = 0, maxGust = 0, maxWave = 0, motorH = 0, beatH = 0, tacks = 0, gybes = 0;
  for (let i = 0; i < samples.length - 1; i++) {
    const s = samples[i], dt = (samples[i + 1].t - s.t) / 3600e3;
    maxTws = Math.max(maxTws, s.tws); maxGust = Math.max(maxGust, s.gust); maxWave = Math.max(maxWave, s.wave || 0);
    if (s.motor) motorH += dt;
    else if (Math.abs(s.twa) < 55) beatH += dt;
    if (i > 0) {
      const p = samples[i - 1];
      if (p.k !== s.k && p.k !== 2 && s.k !== 2) { if (Math.abs(s.twa) < 90) tacks++; else gybes++; }
    }
  }
  const first = samples[0], last = samples[samples.length - 1];
  return {
    hours: (last.t - first.t) / 3600e3, dist: last.dist, arr: last.t,
    maxTws, maxGust, maxWave, motorH, beatH, tacks, gybes,
  };
}

export { MIN_TWA };
