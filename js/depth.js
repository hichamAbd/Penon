// Water depth from the bundled EMODnet Bathymetry tiles (data/depth, built by tools/build_depth.py).
// Depths are referred to the lowest astronomical tide, so they are what remains at the lowest tides.
// Cell codes: 0 dries, 1..200 = 0.1..20.0 m, 201 deeper than 20 m, 255 unknown.

export const DRIES = 0, DEEP = 201, UNKNOWN = 255;
const RES = 960; // cells per degree

let indexP = null;
const tiles = new Map(); // key -> Promise<Uint8Array|null>

export function loadDepthIndex() {
  if (!indexP) {
    indexP = fetch('data/depth/index.json')
      .then((r) => (r.ok ? r.json() : null))
      .then((ix) => {
        if (!ix) { indexP = null; return null; } // try again later
        ix.tileSet = new Set(ix.tiles);
        ix.chunkSet = new Set(ix.chunks.map(([a, b]) => `${a}_${b}`));
        return ix;
      })
      .catch(() => { indexP = null; return null; });
  }
  return indexP;
}

async function inflate(buf) {
  const ds = new DecompressionStream('deflate');
  const stream = new Blob([buf]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function loadTile(key) {
  if (!tiles.has(key)) {
    tiles.set(key, fetch(`data/depth/${key}.bin`)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((b) => (b ? inflate(b) : null))
      .catch(() => null));
  }
  return tiles.get(key);
}

/** Loads every tile touching a lat/lon box; returns a lookup function (lat, lon) -> code. */
export async function depthLookup(box) {
  const ix = await loadDepthIndex();
  if (!ix) return null;
  const keys = [];
  for (let a = Math.floor(box.lat0 * 4); a <= Math.floor(box.lat1 * 4); a++) {
    for (let b = Math.floor(box.lon0 * 4); b <= Math.floor(box.lon1 * 4); b++) {
      const k = `${a}_${b}`;
      if (ix.tileSet.has(k)) keys.push(k);
    }
  }
  const loaded = new Map();
  const failed = new Set();
  await Promise.all(keys.map(async (k) => {
    const t = await loadTile(k);
    if (t) loaded.set(k, t);
    else { failed.add(k); tiles.delete(k); } // try again next time (no network now?)
  }));
  let lastKey = '', lastTile = null, lastA = 0, lastB = 0, lastCovered = false;
  const get = (lat, lon) => {
    const a = Math.floor(lat * 4), b = Math.floor(lon * 4);
    if (a !== lastA || b !== lastB || !lastKey) {
      lastA = a; lastB = b; lastKey = `${a}_${b}`;
      lastTile = loaded.get(lastKey) || null;
      // a tile that exists but could not be loaded is unknown, never "deep"
      lastCovered = ix.chunkSet.has(`${Math.floor(lat)}_${Math.floor(lon)}`) && !failed.has(lastKey);
    }
    if (!lastTile) return lastCovered ? DEEP : UNKNOWN;
    const r = Math.min(239, Math.max(0, Math.floor(((a + 1) / 4 - lat) * RES)));
    const c = Math.min(239, Math.max(0, Math.floor((lon - b / 4) * RES)));
    return lastTile[r * 240 + c];
  };
  get.missing = failed.size;
  return get;
}

/** Depth codes for every pixel of a router mask (row 0 at the north). */
export async function depthRaster(proj, box, px, w, h) {
  const ll0 = proj.toLL(box.x0, box.y0), ll1 = proj.toLL(box.x1, box.y1);
  const get = await depthLookup({ lat0: ll0.lat, lon0: ll0.lon, lat1: ll1.lat, lon1: ll1.lon });
  if (!get) return null;
  const out = new Uint8Array(w * h);
  out.missing = get.missing;
  const kx = 60 * proj.k;
  for (let r = 0; r < h; r++) {
    const lat = proj.lat0 + (box.y1 - (r + 0.5) * px) / 60;
    for (let c = 0; c < w; c++) {
      out[r * w + c] = get(lat, proj.lon0 + (box.x0 + (c + 0.5) * px) / kx);
    }
  }
  return out;
}

export const metres = (code) => (code === DEEP ? 20 : code / 10);

// --- for drawing the chart ---
const ready = new Map(); // key -> Uint8Array once loaded
let indexNow = null;
loadDepthIndex().then((ix) => { indexNow = ix; });

export function depthReady() { return !!indexNow; }

/** Tile keys present in the data for a lat/lon box. */
export function tileKeys(lat0, lon0, lat1, lon1) {
  if (!indexNow) return [];
  const out = [];
  for (let a = Math.floor(lat0 * 4); a <= Math.floor(lat1 * 4); a++) {
    for (let b = Math.floor(lon0 * 4); b <= Math.floor(lon1 * 4); b++) {
      const k = `${a}_${b}`;
      if (indexNow.tileSet.has(k)) out.push(k);
    }
  }
  return out;
}

/** Loads tiles; resolves once they can be read with `loadedTile`. */
export function loadTiles(keys) {
  return Promise.all(keys.map((k) => loadTile(k).then((t) => { if (t) ready.set(k, t); })));
}
export const loadedTile = (k) => ready.get(k);
