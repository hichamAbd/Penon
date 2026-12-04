"""Builds data/depth/: water depth tiles for the French coasts from the EMODnet Bathymetry DTM.

Runs on GitHub Actions (.github/workflows/depth.yml), which can reach EMODnet.
Depth is referred to the Lowest Astronomical Tide (LAT, close to the French chart datum).
Each tile covers 0.25° x 0.25° with 240 x 240 cells (1/16 arc minute, about 115 m).
One byte per cell, row 0 at the north:
  0 = dries or land, 1..200 = depth 0.1..20.0 m, 201 = deeper than 20 m, 255 = no data.
The value kept for a cell is the shallowest of it and its 8 neighbours (safety margin).
Files are zlib-compressed (decompress with DecompressionStream('deflate')).
"""
import io, json, math, os, sys, time, zlib
import numpy as np
import requests
import tifffile

OUT = sys.argv[1] if len(sys.argv) > 1 else 'data/depth'
WCS = 'https://ows.emodnet-bathymetry.eu/wcs'
RES = 1 / 960  # 1/16 arc minute
N = 240        # cells per 0.25 degree
BBOX = (-6.75, 41.0, 10.75, 51.75)
os.makedirs(OUT, exist_ok=True)
log = open(os.path.join(OUT, 'build-log.txt'), 'w')
def say(*a):
    s = ' '.join(str(x) for x in a)
    print(s, flush=True); log.write(s + '\n'); log.flush()

# 1. which coverage
caps = requests.get(WCS, params={'service': 'WCS', 'version': '1.0.0', 'request': 'GetCapabilities'}, timeout=120).text
import re
names = re.findall(r'<(?:wcs:)?name>([^<]+)</(?:wcs:)?name>', caps)
say('coverages:', ', '.join(names[:60]))
cov = 'emodnet__mean' if 'emodnet__mean' in names else next((n for n in names if 'mean' in n.lower()), names[0] if names else 'emodnet__mean')
say('using', cov)

# 2. one-degree chunks near the coast (from the app's own coastline file)
coast = json.load(open('data/coast-lo.json'))
pts = []
for l in coast['lines']:
    x = y = 0
    p = l['p']
    for i in range(0, len(p), 2):
        x += p[i]; y += p[i + 1]
        pts.append((x / coast['scale'], y / coast['scale']))
chunks = set()
for lon, lat in pts:
    for dl in (-0.4, 0, 0.4):
        for dk in (-0.4, 0, 0.4):
            la, lo = lat + dl, lon + dk
            if BBOX[0] <= lo < BBOX[2] and BBOX[1] <= la < BBOX[3]:
                chunks.add((math.floor(la), math.floor(lo)))
chunks = sorted(chunks)
say('chunks', len(chunks))

def get_chunk(lat0, lon0):
    params = {'service': 'wcs', 'version': '1.0.0', 'request': 'getcoverage', 'coverage': cov, 'crs': 'EPSG:4326',
              'BBOX': f'{lon0},{lat0},{lon0 + 1},{lat0 + 1}', 'format': 'image/tiff', 'interpolation': 'nearest',
              'resx': f'{RES:.10f}', 'resy': f'{RES:.10f}'}
    for attempt in range(4):
        try:
            r = requests.get(WCS, params=params, timeout=300)
            if r.ok and r.content[:2] in (b'II', b'MM'):
                with tifffile.TiffFile(io.BytesIO(r.content)) as t:
                    page = t.pages[0]
                    a = page.asarray().astype(np.float32)
                    tags = page.tags
                    scale = tags.get(33550); tie = tags.get(33922)
                    if scale is not None and tie is not None:
                        sx, sy = scale.value[0], scale.value[1]
                        x0, y0 = tie.value[3], tie.value[4]
                    else:
                        sx = 1 / a.shape[1]; sy = 1 / a.shape[0]; x0 = lon0; y0 = lat0 + 1
                    nod = tags.get(42113)
                    if nod is not None:
                        try:
                            a[a == float(str(nod.value).strip('\x00'))] = np.nan
                        except ValueError:
                            pass
                    a[(a < -12000) | (a > 9000)] = np.nan
                    return a, sx, sy, x0, y0
            say('  bad answer', r.status_code, r.headers.get('content-type'), r.content[:200])
        except Exception as e:
            say('  error', e)
        time.sleep(5 * (attempt + 1))
    return None

tiles = []
covered = []
for n, (lat0, lon0) in enumerate(chunks):
    res = get_chunk(lat0, lon0)
    if res is None:
        say('FAILED chunk', lat0, lon0); continue
    a, sx, sy, x0, y0 = res
    covered.append([lat0, lon0])
    say(f'chunk {n + 1}/{len(chunks)} {lat0} {lon0} shape {a.shape} px {sx:.7f} {sy:.7f} origin {x0:.5f} {y0:.5f} min {np.nanmin(a) if np.isfinite(a).any() else "nan"}')
    for qi in range(4):
        for qj in range(4):
            tlat1 = lat0 + (qi + 1) * 0.25
            tlon0 = lon0 + qj * 0.25
            # cell centres of this tile, row 0 at the north
            lats = tlat1 - (np.arange(N) + 0.5) * RES
            lons = tlon0 + (np.arange(N) + 0.5) * RES
            rows = np.clip(np.floor((y0 - lats) / sy).astype(int), 0, a.shape[0] - 1)
            cols = np.clip(np.floor((lons - x0) / sx).astype(int), 0, a.shape[1] - 1)
            e = a[np.ix_(rows, cols)]
            d = -e  # depth, positive down
            enc = np.full(e.shape, 255, np.uint8)
            ok = np.isfinite(d)
            enc[ok & (d <= 0)] = 0
            mid = ok & (d > 0) & (d < 20)
            enc[mid] = np.clip(np.round(d[mid] * 10), 1, 200).astype(np.uint8)
            enc[ok & (d >= 20)] = 201
            # shallowest of each cell and its neighbours (no data counts as deep here)
            work = np.where(enc == 255, 201, enc).astype(np.uint8)
            pad = np.pad(work, 1, mode='edge')
            m = work.copy()
            for di in (0, 1, 2):
                for dj in (0, 1, 2):
                    m = np.minimum(m, pad[di:di + N, dj:dj + N])
            m[(enc == 255) & (m == 201)] = 255
            if (m < 201).any():
                key = f'{int(round(tlat1 * 4)) - 1}_{int(round(tlon0 * 4))}'
                with open(os.path.join(OUT, key + '.bin'), 'wb') as f:
                    f.write(zlib.compress(m.tobytes(), 9))
                tiles.append(key)
    time.sleep(0.5)

json.dump({
    'source': 'EMODnet Bathymetry DTM (' + cov + ')', 'datum': 'LAT', 'tile': 0.25, 'n': N,
    'encoding': '0 dries, 1..200 = 0.1..20.0 m, 201 deeper, 255 no data; 3x3 minimum; zlib',
    'built': time.strftime('%Y-%m-%d'), 'chunks': covered, 'tiles': sorted(tiles),
}, open(os.path.join(OUT, 'index.json'), 'w'), separators=(',', ':'))
say('tiles written', len(tiles), 'chunks covered', len(covered), 'of', len(chunks))
