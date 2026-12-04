// Draws the base chart (sea, land, coastline, safety band, harbours, shoals)
// on canvas tiles from the bundled coastline data. Works offline.
import { SHOALS } from './zones.js';
import { tileKeys, loadTiles, loadedTile } from './depth.js';

const TILE = 256;

function Y0(lat) {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

function inv(my) {
  const n = Math.PI - 2 * Math.PI * my;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function colours() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return {
    sea: v('--sea'), land: v('--land'), coast: v('--coast'), band: v('--band'),
    grid: v('--grid'), label: v('--ink-2'), shoal: v('--ink-3'),
    shallow: v('--shallow'), drying: v('--drying'),
  };
}

function gridStep(z) {
  if (z < 7) return 1;
  if (z < 9) return 0.5;
  if (z < 11) return 1 / 6;
  if (z < 13) return 1 / 12;
  return 1 / 60;
}

function anchor(ctx, x, y, c) {
  ctx.save();
  ctx.strokeStyle = c; ctx.lineWidth = 1.2; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.arc(x, y - 4.5, 1.6, 0, Math.PI * 2);
  ctx.moveTo(x, y - 2.9); ctx.lineTo(x, y + 4);
  ctx.moveTo(x - 2.6, y - 1.4); ctx.lineTo(x + 2.6, y - 1.4);
  ctx.moveTo(x - 4, y + 1.4); ctx.quadraticCurveTo(x - 3.2, y + 4.4, x, y + 4.4); ctx.quadraticCurveTo(x + 3.2, y + 4.4, x + 4, y + 1.4);
  ctx.stroke();
  ctx.restore();
}

export function chartLayer(geo, opts) {
  let C = colours();
  const Layer = L.GridLayer.extend({
    createTile(coords, done) {
      const tile = document.createElement('canvas');
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      tile.width = TILE * dpr; tile.height = TILE * dpr;
      const ctx = tile.getContext('2d');
      ctx.scale(dpr, dpr);
      const keys = coords.z >= 9 ? depthKeys(coords) : [];
      const paint = () => { draw(ctx, coords, keys); done(null, tile); };
      if (keys.length && keys.some((k) => !loadedTile(k))) loadTiles(keys).then(paint, paint);
      else setTimeout(paint, 0);
      return tile;
    },
  });

  function depthKeys({ x, y, z }) {
    const scale = TILE * 2 ** z;
    const lonW = ((x * TILE) / scale) * 360 - 180, lonE = (((x + 1) * TILE) / scale) * 360 - 180;
    return tileKeys(inv(((y + 1) * TILE) / scale), lonW, inv((y * TILE) / scale), lonE);
  }

  /** Water too shallow for the boat at low tide, and areas that dry, as on a paper chart. */
  function drawDepth(ctx, keys, scale, ox, oy, z) {
    const need = opts.needCode();
    const st = z >= 10 ? 1 : 2; // every other cell when zoomed out
    for (const k of keys) {
      const t = loadedTile(k);
      if (!t) continue;
      const [a, b] = k.split('_').map(Number);
      const latN = (a + 1) / 4, lonW = b / 4, step = 1 / 960;
      const colX = (c) => ((lonW + c * step + 180) / 360) * scale - ox;
      for (let r = 0; r < 240; r += st) {
        const yTop = Y0(latN - r * step) * scale - oy, yBot = Y0(latN - (r + st) * step) * scale - oy;
        if (yBot < 0 || yTop > TILE) continue;
        let c = 0;
        while (c < 240) {
          const v = t[r * 240 + c];
          const cls = v === 0 ? 2 : v < need ? 1 : 0;
          let e = c + st;
          while (e < 240) {
            const w = t[r * 240 + e];
            if ((w === 0 ? 2 : w < need ? 1 : 0) !== cls) break;
            e += st;
          }
          e = Math.min(e, 240);
          if (cls) {
            const x0 = colX(c), x1 = colX(e);
            if (x1 >= 0 && x0 <= TILE) {
              ctx.fillStyle = cls === 2 ? C.drying : C.shallow;
              ctx.fillRect(x0, yTop, x1 - x0 + 0.3, yBot - yTop + 0.3);
            }
          }
          c = e;
        }
      }
    }
  }

  function draw(ctx, { x, y, z }, depthTiles = []) {
    const scale = TILE * 2 ** z, ox = x * TILE, oy = y * TILE;
    const lonW = (ox / scale) * 360 - 180, lonE = ((ox + TILE) / scale) * 360 - 180;
    const latN = inv(oy / scale), latS = inv((oy + TILE) / scale);
    const latMid = (latN + latS) / 2;
    const mpp = (156543.034 * Math.cos((latMid * Math.PI) / 180)) / 2 ** z;
    const marginPx = (opts.marginNm() * 1852) / mpp;
    const padDeg = Math.max(0.02, ((marginPx + 4) * mpp) / 111000 / Math.cos((latMid * Math.PI) / 180));
    const box = [lonW - padDeg, latS - padDeg, lonE + padDeg, latN + padDeg];
    const hit = (b) => !(b[2] < box[0] || b[0] > box[2] || b[3] < box[1] || b[1] > box[3]);
    const X = (mx) => mx * scale - ox, Y = (my) => my * scale - oy;

    ctx.fillStyle = C.sea;
    ctx.fillRect(0, 0, TILE, TILE);

    // graticule
    const step = gridStep(z);
    ctx.strokeStyle = C.grid; ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let lo = Math.ceil(lonW / step) * step; lo <= lonE; lo += step) {
      const px = ((lo + 180) / 360) * scale - ox; ctx.moveTo(px, 0); ctx.lineTo(px, TILE);
    }
    for (let la = Math.ceil(latS / step) * step; la <= latN; la += step) {
      const s = Math.sin((la * Math.PI) / 180);
      const py = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale - oy;
      ctx.moveTo(0, py); ctx.lineTo(TILE, py);
    }
    ctx.stroke();

    const detailed = z >= 9;
    const coast = detailed ? geo.coastHi : geo.coastLo;
    const land = detailed ? geo.landDetailed : geo.landLo;
    const pathLine = (r) => {
      const n = r.mx.length;
      ctx.moveTo(X(r.mx[0]), Y(r.my[0]));
      for (let i = 1; i < n; i++) ctx.lineTo(X(r.mx[i]), Y(r.my[i]));
    };

    // safety band: the distance kept from the coast
    if (marginPx >= 1.5 && marginPx < 400) {
      ctx.strokeStyle = C.band; ctx.lineWidth = marginPx * 2; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath();
      for (const l of coast) if (hit(l.b)) pathLine(l.ring);
      ctx.stroke();
    }

    if (depthTiles.length) drawDepth(ctx, depthTiles, scale, ox, oy, z);

    ctx.fillStyle = C.land; ctx.strokeStyle = C.land; ctx.lineWidth = 1; ctx.lineJoin = 'round';
    for (const p of land) {
      if (!hit(p.b)) continue;
      ctx.beginPath();
      for (const r of p.rings) { pathLine(r); ctx.closePath(); }
      ctx.fill('evenodd');
      ctx.stroke(); // hides hairline seams between neighbouring areas
    }

    ctx.strokeStyle = C.coast; ctx.lineWidth = z >= 11 ? 1.1 : 0.8; ctx.lineJoin = 'round'; ctx.lineCap = 'butt';
    ctx.beginPath();
    for (const l of coast) if (hit(l.b)) pathLine(l.ring);
    ctx.stroke();

    // shoals kept clear by the router
    if (z >= 8) {
      ctx.save();
      ctx.setLineDash([2, 3]); ctx.strokeStyle = C.shoal; ctx.lineWidth = 1;
      for (const s of SHOALS) {
        const k = Math.cos((s.lat * Math.PI) / 180);
        const mx = (s.lon + 180) / 360, sn = Math.sin((s.lat * Math.PI) / 180);
        const my = 0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI);
        const rPx = (s.r * 1852) / ((156543.034 * k) / 2 ** z);
        const cx = X(mx), cy = Y(my);
        if (cx + rPx < -80 || cx - rPx > TILE + 80 || cy + rPx < -20 || cy - rPx > TILE + 20) continue;
        ctx.beginPath(); ctx.arc(cx, cy, rPx, 0, Math.PI * 2); ctx.stroke();
        if (z >= 10) {
          ctx.setLineDash([]);
          ctx.font = 'italic 11px Lora, Georgia, serif';
          ctx.fillStyle = C.shoal; ctx.textAlign = 'center';
          ctx.fillText(s.name, cx, cy + 4);
          ctx.setLineDash([2, 3]);
        }
      }
      ctx.restore();
    }

    // harbours
    if (z >= 9) {
      ctx.font = `italic ${z >= 12 ? 13 : 12}px Lora, Georgia, serif`;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      const margin = 140;
      for (const p of geo.ports) {
        const px = X(p.mx), py = Y(p.my);
        if (px < -margin || px > TILE + 8 || py < -10 || py > TILE + 10) continue;
        anchor(ctx, px, py, C.label);
        if (z >= 10) {
          ctx.lineWidth = 3; ctx.strokeStyle = C.sea; ctx.lineJoin = 'round';
          ctx.strokeText(p.name, px + 7, py);
          ctx.fillStyle = C.label;
          ctx.fillText(p.name, px + 7, py);
        }
      }
    }
  }

  const layer = new Layer({ maxZoom: 18, minZoom: 5, keepBuffer: 3, updateWhenZooming: false, className: 'chart-tiles' });
  layer.refreshColours = () => { C = colours(); layer.redraw(); };
  return layer;
}
