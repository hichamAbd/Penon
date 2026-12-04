"""Builds data/land-*.json, data/coast-*.json and data/ports.json.

Sources (not kept in the repo, see CLAUDE.md):
  france-geojson (IGN Admin Express, Licence Ouverte), Natural Earth 10m countries
  (public domain), UN/LOCODE code list (UNECE).
Usage: python3 tools/build_geo.py SRC_DIR OUT_DIR
"""
import csv, json, math, sys
import numpy as np
from matplotlib.path import Path
from PIL import Image, ImageDraw

SRC, OUT = sys.argv[1], sys.argv[2]
BBOX = (-7.0, 40.6, 11.0, 51.8)
COASTAL = {'59','62','80','76','27','14','50','35','22','29','56','44','85','17','33',
           '40','64','66','11','34','30','13','83','06','2A','2B'}

def polys(geom):
    if geom['type'] == 'Polygon':
        return [geom['coordinates']]
    if geom['type'] == 'MultiPolygon':
        return geom['coordinates']
    return []

def bbox_of(rings):
    a = np.concatenate([np.asarray(r) for r in rings])
    return [float(a[:,0].min()), float(a[:,1].min()), float(a[:,0].max()), float(a[:,1].max())]

def inter(b, B=BBOX):
    return not (b[2] < B[0] or b[0] > B[2] or b[3] < B[1] or b[1] > B[3])

def clip_ring(ring, B=BBOX):
    pts = [tuple(p[:2]) for p in ring]
    def clip(pts, inside, cut):
        out = []
        if not pts: return out
        prev = pts[-1]
        for cur in pts:
            if inside(cur):
                if not inside(prev): out.append(cut(prev, cur))
                out.append(cur)
            elif inside(prev):
                out.append(cut(prev, cur))
            prev = cur
        return out
    def cx(x):
        return lambda a, b: (x, a[1] + (b[1]-a[1]) * (x-a[0]) / (b[0]-a[0]))
    def cy(y):
        return lambda a, b: (a[0] + (b[0]-a[0]) * (y-a[1]) / (b[1]-a[1]), y)
    pts = clip(pts, lambda p: p[0] >= B[0], cx(B[0]))
    pts = clip(pts, lambda p: p[0] <= B[2], cx(B[2]))
    pts = clip(pts, lambda p: p[1] >= B[1], cy(B[1]))
    pts = clip(pts, lambda p: p[1] <= B[3], cy(B[3]))
    return pts

def dp(pts, tol):
    pts = np.asarray(pts, float)
    if len(pts) < 5 or tol <= 0: return pts
    keep = np.zeros(len(pts), bool); keep[0] = keep[-1] = True
    stack = [(0, len(pts)-1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1: continue
        a, b = pts[i], pts[j]
        seg = b - a; L = math.hypot(*seg)
        sub = pts[i+1:j]
        if L == 0: d = np.hypot(*(sub - a).T)
        else: d = np.abs(seg[0]*(sub[:,1]-a[1]) - seg[1]*(sub[:,0]-a[0])) / L
        k = int(np.argmax(d))
        if d[k] > tol:
            m = i + 1 + k; keep[m] = True
            stack += [(i, m), (m, j)]
    out = pts[keep]
    return out if len(out) >= 4 else pts

def enc(ring, scale):
    q = np.round(np.asarray(ring)[:, :2] * scale).astype(np.int64)
    # drop consecutive duplicates
    keep = np.ones(len(q), bool); keep[1:] = np.any(q[1:] != q[:-1], axis=1)
    q = q[keep]
    d = q.copy(); d[1:] -= q[:-1]
    return d.reshape(-1).tolist()

# ---------- load sources
fr_hi = json.load(open(f'{SRC}/frgeo/departements.geojson'))['features']
fr_lo = json.load(open(f'{SRC}/frgeo/departements-version-simplifiee.geojson'))['features']
ne = json.load(open(f'{SRC}/ne/geojson/ne_10m_admin_0_countries.geojson'))['features']

neigh = []  # (iso, [polygon rings])
for f in ne:
    iso = f['properties']['ADM0_A3']
    if iso == 'FRA': continue
    for p in polys(f['geometry']):
        if not inter(bbox_of(p)): continue
        rings = [clip_ring(r) for r in p]
        rings = [r for r in rings if len(r) >= 4]
        if rings: neigh.append((iso, rings))
print('neighbour polygons', len(neigh), sorted({n for n, _ in neigh}))

# ---------- country raster (for telling coast from land borders)
RES = 0.004
W = int((BBOX[2]-BBOX[0]) / RES) + 1; H = int((BBOX[3]-BBOX[1]) / RES) + 1
img = Image.new('L', (W, H), 0); dr = ImageDraw.Draw(img)
codes = {'FRA': 1}
def px(p): return ((p[0]-BBOX[0]) / RES, (BBOX[3]-p[1]) / RES)
for f in fr_lo:
    for p in polys(f['geometry']):
        dr.polygon([px(q) for q in p[0]], fill=1)
for iso, rings in neigh:
    c = codes.setdefault(iso, len(codes) + 1)
    dr.polygon([px(q) for q in rings[0]], fill=c)
for f in fr_lo:  # holes are rare, ignore; redraw France on top so borders lean French
    pass
raster = np.asarray(img)

def country_at(x, y):
    i = int((BBOX[3]-y) / RES); j = int((x-BBOX[0]) / RES)
    if 0 <= i < H and 0 <= j < W: return int(raster[i, j])
    return 0

def is_border(a, b, own):
    mx, my = (a[0]+b[0]) / 2, (a[1]+b[1]) / 2
    dx, dy = b[0]-a[0], b[1]-a[1]
    k = math.cos(math.radians(my))
    L = math.hypot(dx*k, dy) or 1e-9
    nx, ny = -dy / L, dx*k / L  # unit normal in local metric
    off = 0.009
    for s in (1, -1):
        c = country_at(mx + s*nx*off/k, my + s*ny*off)
        if c and c != own: return True
    return False

def on_clip_edge(a, b):
    for v in (0, 2):
        if abs(a[0]-BBOX[v]) < 1e-9 and abs(b[0]-BBOX[v]) < 1e-9: return True
    for v in (1, 3):
        if abs(a[1]-BBOX[v]) < 1e-9 and abs(b[1]-BBOX[v]) < 1e-9: return True
    return False

def coast_runs(ring, own, shared=None, q=1e5):
    """Split a ring into runs of coastline edges."""
    runs, cur = [], []
    pts = [tuple(p[:2]) for p in ring]
    for a, b in zip(pts, pts[1:]):
        key = None
        if shared is not None:
            ka = (round(a[0]*q), round(a[1]*q)); kb = (round(b[0]*q), round(b[1]*q))
            key = (min(ka, kb), max(ka, kb))
        coast = not on_clip_edge(a, b) and (shared is None or shared[key] == 1) and not is_border(a, b, own)
        if coast:
            if not cur: cur = [a]
            cur.append(b)
        elif cur:
            runs.append(cur); cur = []
    if cur: runs.append(cur)
    return runs

def edge_counts(features, q):
    cnt = {}
    for f in features:
        for p in polys(f['geometry']):
            for r in p:
                pts = [(round(x*q), round(y*q)) for x, y, *_ in r]
                for a, b in zip(pts, pts[1:]):
                    k = (min(a, b), max(a, b)); cnt[k] = cnt.get(k, 0) + 1
    return cnt

# ---------- land files
def build(features, neigh_tol, scale, only_coastal, name):
    out = []
    for f in features:
        code = f['properties']['code']
        coastal = code in COASTAL
        if only_coastal and not coastal: continue
        for p in polys(f['geometry']):
            out.append({'b': [round(v, 4) for v in bbox_of(p)], 'c': 1 if coastal else 0,
                        'r': [enc(r, scale) for r in p]})
    for iso, rings in neigh:
        rr = [dp(r, neigh_tol) for r in rings]
        rr = [r for r in rr if len(r) >= 4]
        if not rr: continue
        out.append({'b': [round(v, 4) for v in bbox_of(rr)], 'c': 1, 'n': 1,
                    'r': [enc(r, scale) for r in rr]})
    data = {'scale': scale, 'polys': out}
    json.dump(data, open(f'{OUT}/{name}', 'w'), separators=(',', ':'))
    print(name, len(out), 'polygons')

build(fr_hi, 0.0004, 1e5, True, 'land-hi.json')
build(fr_lo, 0.008, 1e4, False, 'land-lo.json')

def build_coast(features, neigh_tol, scale, q, name):
    shared = edge_counts(features, q)
    lines = []
    for f in features:
        if f['properties']['code'] not in COASTAL: continue
        for p in polys(f['geometry']):
            for r in p:
                lines += coast_runs(r, 1, shared, q)
    for iso, rings in neigh:
        for r in rings:
            r = dp(r, neigh_tol)
            lines += coast_runs(r, codes[iso])
    lines = [l for l in lines if len(l) >= 2]
    enc_lines = []
    for l in lines:
        a = np.asarray(l)
        enc_lines.append({'b': [round(float(a[:,0].min()),4), round(float(a[:,1].min()),4),
                                round(float(a[:,0].max()),4), round(float(a[:,1].max()),4)],
                          'p': enc(a, scale)})
    json.dump({'scale': scale, 'lines': enc_lines}, open(f'{OUT}/{name}', 'w'), separators=(',', ':'))
    print(name, len(enc_lines), 'lines')

build_coast(fr_hi, 0.0004, 1e5, 1e5, 'coast-hi.json')
build_coast(fr_lo, 0.008, 1e4, 1e5, 'coast-lo.json')

# ---------- ports (UN/LOCODE, snapped to the nearest open water)
names = {f['properties']['code']: f['properties']['nom'] for f in fr_hi}
land_paths = []
for f in fr_hi:
    for p in polys(f['geometry']):
        land_paths.append((bbox_of(p), [Path(np.asarray(r)[:, :2]) for r in p]))
for iso, rings in neigh:
    land_paths.append((bbox_of(rings), [Path(np.asarray(r)[:, :2]) for r in rings]))

def parse(c):
    try:
        la, lo = c.split()
        lat = int(la[:2]) + int(la[2:4]) / 60; lat *= 1 if la[4] == 'N' else -1
        lon = int(lo[:3]) + int(lo[3:5]) / 60; lon *= 1 if lo[5] == 'E' else -1
        return lat, lon
    except Exception:
        return None

STEP = 0.0005; HALF = 0.045
from numpy.lib.stride_tricks import sliding_window_view as sw
def snap(lat, lon):
    xs = np.arange(lon-HALF, lon+HALF, STEP); ys = np.arange(lat-HALF, lat+HALF, STEP)
    gx, gy = np.meshgrid(xs, ys); pts = np.c_[gx.ravel(), gy.ravel()]
    land = np.zeros(len(pts), bool)
    win = [lon-HALF, lat-HALF, lon+HALF, lat+HALF]
    for b, paths in land_paths:
        if not inter(b, win): continue
        inside = paths[0].contains_points(pts)
        for h in paths[1:]: inside &= ~h.contains_points(pts)
        land |= inside
    land = land.reshape(gy.shape)
    if land.all(): return None
    pad = np.pad(land, 3, constant_values=False)
    ok = ~sw(pad, (7, 7)).any(axis=(2, 3))
    if not ok.any(): return None
    k = math.cos(math.radians(lat))
    d = np.hypot((gx - lon) * k, gy - lat)
    d[~ok] = 9
    i = np.unravel_index(np.argmin(d), d.shape)
    if d[i] * 111.2 > 3.5: return None
    return round(float(gy[i]), 4), round(float(gx[i]), 4)

ports, seen = [], set()
for r in csv.DictReader(open(f'{SRC}/unloc/data/code-list.csv', encoding='utf-8')):
    if r['Country'] != 'FR' or not r['Function'].startswith('1'): continue
    if r['Subdivision'] not in COASTAL: continue
    c = parse(r['Coordinates'])
    if not c: continue
    res = snap(*c)
    if res is None: continue
    name = r['Name'].strip()
    key = (name, r['Subdivision'])
    if key in seen: continue
    seen.add(key)
    ports.append([name, names.get(r['Subdivision'], ''), res[0], res[1]])
# marinas missing from UN/LOCODE (approximate positions, snapped like the others)
EXTRA = [
 ('Le Palais', '56', 47.348, -3.155), ('Port-Haliguen', '56', 47.488, -3.100), ('Houat', '56', 47.392, -2.958),
 ('Le Crouesty', '56', 47.543, -2.895), ('Pornichet', '44', 47.257, -2.345), ('Le Croisic', '44', 47.296, -2.512),
 ('Piriac-sur-Mer', '44', 47.382, -2.545), ("L'Herbaudière", '85', 47.022, -2.297), ('Bourgenay', '85', 46.440, -1.680),
 ('Saint-Quay-Portrieux', '22', 48.650, -2.820), ('Trébeurden', '22', 48.770, -3.585), ('Erquy', '22', 48.635, -2.465),
 ('Dahouët', '22', 48.580, -2.570), ('Camaret-sur-Mer', '29', 48.280, -4.595), ('Morgat', '29', 48.225, -4.495),
 ('Brest Moulin-Blanc', '29', 48.392, -4.432), ('Port-la-Forêt', '29', 47.895, -3.975), ('Les Glénan', '29', 47.722, -3.996),
 ('Sainte-Marine', '29', 47.868, -4.110), ('Kernével', '56', 47.720, -3.370), ('Port-Tudy (Groix)', '56', 47.6435, -3.4465), ('Ars-en-Ré', '17', 46.210, -1.515),
 ("Saint-Denis-d'Oléron", '17', 46.035, -1.375), ("Le Château-d'Oléron", '17', 45.885, -1.190), ('Port-Bloc', '33', 45.570, -1.060),
 ('Hendaye', '64', 43.372, -1.775), ('Saint-Jean-de-Luz', '64', 43.390, -1.665), ('Collioure', '66', 42.527, 3.085),
 ('Port-Camargue', '30', 43.520, 4.130), ('Le Frioul', '13', 43.280, 5.307), ('Cassis', '13', 43.212, 5.538),
 ('Bandol', '83', 43.135, 5.752), ('Hyères', '83', 43.080, 6.155), ('Port-Cros', '83', 43.006, 6.383),
 ('Le Lavandou', '83', 43.137, 6.370), ('Cavalaire-sur-Mer', '83', 43.170, 6.535), ('Sainte-Maxime', '83', 43.307, 6.640),
 ('Mandelieu-la-Napoule', '06', 43.523, 6.945), ('Golfe-Juan', '06', 43.565, 7.077), ('Beaulieu-sur-Mer', '06', 43.705, 7.335),
 ('Macinaggio', '2B', 42.962, 9.452), ('Solenzara', '2A', 41.858, 9.403), ('Saint-Vaast-la-Hougue', '50', 49.588, -1.265),
 ('Barfleur', '50', 49.672, -1.262), ('Carteret', '50', 49.375, -1.790), ('Diélette', '50', 49.553, -1.862),
 ('Grandcamp-Maisy', '14', 49.390, -1.045), ('Courseulles-sur-Mer', '14', 49.335, -0.455), ('Dives-sur-Mer', '14', 49.293, -0.100),
 ('Saint-Valery-en-Caux', '76', 49.872, 0.712), ('Monaco', 'Monaco', 43.735, 7.425),
 ('Saint-Hélier', 'Jersey', 49.180, -2.110), ('Saint-Pierre-Port', 'Guernesey', 49.455, -2.535), ('Braye', 'Aurigny', 49.722, -2.200),
]
DROP = {'Armentières', 'Roncq', 'Warneton', 'Groix'}
ports = [p for p in ports if p[0] not in DROP]
ports = [[p[0].replace("Penmarc'H Point", "Penmarc'h"), *p[1:]] for p in ports]
for name, dep, lat, lon in EXTRA:
    r = snap(lat, lon)
    if r is None: print('not snapped', name); continue
    ports.append([name, names.get(dep, dep), r[0], r[1]])
ports.sort(key=lambda p: p[0])
json.dump(ports, open(f'{OUT}/ports.json', 'w'), ensure_ascii=False, separators=(',', ':'))
print('ports', len(ports))
