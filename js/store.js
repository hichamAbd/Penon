// Everything stays on this phone: settings in localStorage, plans in IndexedDB.
const KEY = 'penon.settings';
const DB = 'penon';

export const DEFAULTS = {
  boat: { length: 12, reefs: 3, gennaker: true, draft: 1.9, clearance: 1.0, draftAsked: false },
  limits: { maxWind: 25, maxWave: 2.5, coastNm: 0.5, motor: { on: true, below: 3, speed: 6 } },
  declination: { auto: true, value: 0 },
  weatherModel: 'best_match',
};

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (!s) return structuredClone(DEFAULTS);
    return {
      boat: { ...DEFAULTS.boat, ...s.boat },
      limits: { ...DEFAULTS.limits, ...s.limits, motor: { ...DEFAULTS.limits.motor, ...(s.limits?.motor || {}) } },
      declination: { ...DEFAULTS.declination, ...s.declination },
      weatherModel: s.weatherModel || DEFAULTS.weatherModel,
    };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

export function saveSettings(s) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage full or private mode */ }
}

let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('plans')) d.createObjectStore('plans', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('state')) d.createObjectStore('state');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    const req = fn(s);
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const plans = {
  all: () => tx('plans', 'readonly', (s) => s.getAll()).then((l) => (l || []).sort((a, b) => b.saved - a.saved)),
  get: (id) => tx('plans', 'readonly', (s) => s.get(id)),
  put: (p) => tx('plans', 'readwrite', (s) => s.put(p)),
  del: (id) => tx('plans', 'readwrite', (s) => s.delete(id)),
};

export const session = {
  get: () => tx('state', 'readonly', (s) => s.get('current')).catch(() => null),
  put: (v) => tx('state', 'readwrite', (s) => s.put(v, 'current')).catch(() => null),
  clear: () => tx('state', 'readwrite', (s) => s.delete('current')).catch(() => null),
};
