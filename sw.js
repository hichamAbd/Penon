// Offline support: the app and its data are cached on install;
// OpenSeaMap tiles are kept once seen. Weather is never cached here (plans keep their own copy).
const VERSION = 'penon-v5';
const DEPTH = `${VERSION}-depth`;
const TILES = 'penon-tiles';
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/chart.js', 'js/depth.js', 'js/geo.js', 'js/gpx.js', 'js/magvar.js', 'js/plan.js', 'js/polar.js',
  'js/router.js', 'js/store.js', 'js/weather.js', 'js/worker.js', 'js/zones.js',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css',
  'data/land-hi.json', 'data/land-lo.json', 'data/coast-hi.json', 'data/coast-lo.json', 'data/ports.json',
  'data/depth/index.json',
  'fonts/FiraSans-Regular.woff', 'fonts/FiraSans-Medium.woff', 'fonts/FiraSans-SemiBold.woff', 'fonts/Lora.woff', 'fonts/Lora-Italic.woff',
  'icons/icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
const MAX_TILES = 2500;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('penon-') && k !== VERSION && k !== TILES && k !== DEPTH).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

async function trimTiles() {
  const c = await caches.open(TILES);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.hostname === 'tiles.openseamap.org') {
    e.respondWith(caches.open(TILES).then(async (c) => {
      const hit = await c.match(e.request, { ignoreVary: true });
      if (hit) return hit;
      try {
        const res = await fetch(e.request);
        if (res.ok || res.type === 'opaque') { c.put(e.request, res.clone()); trimTiles(); }
        return res;
      } catch {
        return new Response('', { status: 504 });
      }
    }));
    return;
  }
  if (url.origin !== self.location.origin) return;
  // depth tiles: kept once loaded, so a planned route still works at sea
  if (url.pathname.includes('/data/depth/')) {
    const isIndex = url.pathname.endsWith('index.json');
    e.respondWith(caches.open(DEPTH).then(async (c) => {
      const hit = (await c.match(e.request)) || (await caches.match(e.request, { ignoreSearch: true }));
      if (hit && !isIndex) return hit;
      try {
        const res = await fetch(e.request);
        if (res.ok) c.put(e.request, res.clone());
        return res;
      } catch {
        return hit || new Response('', { status: 504 });
      }
    }));
    return;
  }
  e.respondWith(caches.open(VERSION).then(async (c) => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(e.request);
    } catch {
      return (await c.match('index.html')) || new Response('Hors ligne', { status: 503 });
    }
  }));
});
