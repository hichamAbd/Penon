// Coastline data, distances and the local flat projection used by the router.

export const NM = 1852; // metres in a nautical mile
const R_NM = 3440.065; // Earth radius in nautical miles

function decodeRing(arr, scale) {
  const n = arr.length / 2;
  const lon = new Float64Array(n), lat = new Float64Array(n);
  let x = 0, y = 0;
  for (let i = 0; i < n; i++) {
    x += arr[2 * i]; y += arr[2 * i + 1];
    lon[i] = x / scale; lat[i] = y / scale;
  }
  return { lon, lat };
}

function mercY(lat) {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

function withMercator(ring) {
  const n = ring.lon.length;
  ring.mx = new Float64Array(n); ring.my = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    ring.mx[i] = (ring.lon[i] + 180) / 360;
    ring.my[i] = mercY(ring.lat[i]);
  }
  return ring;
}

let cache = null;

/** Loads land and coastline files once. */
export async function loadGeo() {
  if (cache) return cache;
  const get = (f) => fetch(`data/${f}`).then((r) => r.json());
  const [hi, lo, coastHi, coastLo, ports] = await Promise.all([
    get('land-hi.json'), get('land-lo.json'), get('coast-hi.json'), get('coast-lo.json'), get('ports.json'),
  ]);
  const polys = (d) => d.polys.map((p) => ({
    b: p.b, coastal: !!p.c, neighbour: !!p.n,
    rings: p.r.map((r) => withMercator(decodeRing(r, d.scale))),
  }));
  const lines = (d) => d.lines.map((l) => ({ b: l.b, ring: withMercator(decodeRing(l.p, d.scale)) }));
  cache = {
    landHi: polys(hi),
    landLo: polys(lo),
    coastHi: lines(coastHi),
    coastLo: lines(coastLo),
    ports: ports.map(([name, area, lat, lon], i) => ({ id: i, name, area, lat, lon, mx: (lon + 180) / 360, my: mercY(lat) })),
  };
  // Land drawn at sea level of detail: detailed coastal polygons plus simplified inland ones.
  cache.landDetailed = cache.landHi.concat(cache.landLo.filter((p) => !p.coastal));
  return cache;
}

export { mercY };

/** Great-circle distance in nautical miles. */
export function distNm(a, b) {
  const p1 = (a.lat * Math.PI) / 180, p2 = (b.lat * Math.PI) / 180;
  const dp = p2 - p1, dl = ((b.lon - a.lon) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing in degrees true. */
export function bearing(a, b) {
  const p1 = (a.lat * Math.PI) / 180, p2 = (b.lat * Math.PI) / 180;
  const dl = ((b.lon - a.lon) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Flat projection in nautical miles around a reference latitude. */
export function makeProj(lat0, lon0) {
  const k = Math.cos((lat0 * Math.PI) / 180);
  return {
    lat0, lon0, k,
    toXY: (lat, lon) => ({ x: (lon - lon0) * 60 * k, y: (lat - lat0) * 60 }),
    toLL: (x, y) => ({ lat: lat0 + y / 60, lon: lon0 + x / (60 * k) }),
  };
}

/**
 * Rasterises land into a grid of pixels in the flat projection.
 * Returns a Uint8Array (1 = land) of w*h, row 0 at the top (north).
 */
export function rasterLand(geo, proj, box, px) {
  const w = Math.ceil((box.x1 - box.x0) / px), h = Math.ceil((box.y1 - box.y0) / px);
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#fff';
  const ll0 = proj.toLL(box.x0, box.y0), ll1 = proj.toLL(box.x1, box.y1);
  const bb = [ll0.lon, ll0.lat, ll1.lon, ll1.lat];
  const kx = 60 * proj.k;
  for (const p of geo.landDetailed) {
    if (p.b[2] < bb[0] || p.b[0] > bb[2] || p.b[3] < bb[1] || p.b[1] > bb[3]) continue;
    // one path per polygon so that touching polygons never cancel each other out
    ctx.beginPath();
    for (const r of p.rings) {
      const n = r.lon.length;
      for (let i = 0; i < n; i++) {
        const X = (((r.lon[i] - proj.lon0) * kx) - box.x0) / px;
        const Y = (box.y1 - (r.lat[i] - proj.lat0) * 60) / px;
        if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y);
      }
      ctx.closePath();
    }
    ctx.fill('evenodd');
  }
  const data = ctx.getImageData(0, 0, w, h).data;
  const land = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) land[i] = data[4 * i] > 127 ? 1 : 0;
  return { w, h, land };
}
