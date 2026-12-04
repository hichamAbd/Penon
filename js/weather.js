// Wind, waves and currents from Open-Meteo (https://open-meteo.com, CC BY 4.0).
// Only the coordinates of a grid around the route are sent.

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const KMH_TO_KN = 1 / 1.852;

/** Wind models offered (Open-Meteo `models` values). `days`: how far ahead they go in Penon. */
export const MODELS = [
  { id: 'best_match', name: 'Automatique', by: 'Open-Meteo', days: 7,
    detail: 'Le plus précis à chaque heure : en France, AROME HD puis ARPEGE de Météo-France, complétés au-delà par un modèle plus large.' },
  { id: 'meteofrance_seamless', name: 'AROME et ARPEGE', by: 'Météo-France', days: 4,
    detail: 'AROME, très fin, les 2 premiers jours, puis ARPEGE jusqu’à 4 jours.' },
  { id: 'meteofrance_arome_france_hd', name: 'AROME HD', by: 'Météo-France', days: 2,
    detail: 'Le plus fin (1,5 km), mais seulement 2 jours de prévision.' },
  { id: 'ecmwf_ifs', name: 'ECMWF IFS', by: 'Centre européen (CEPMMT)', days: 7,
    detail: 'Maille de 9 km, prévision longue.' },
  { id: 'icon_seamless', name: 'ICON', by: 'Service météo allemand (DWD)', days: 7,
    detail: 'Combine les versions Allemagne, Europe et monde du modèle.' },
  { id: 'gfs_seamless', name: 'GFS', by: 'NOAA (États-Unis)', days: 7,
    detail: 'Modèle américain, maille plus large.' },
  { id: 'ukmo_seamless', name: 'UKMO', by: 'Met Office (Royaume-Uni)', days: 7,
    detail: 'Service météo britannique, intéressant en Manche.' },
];
export const modelInfo = (id) => MODELS.find((m) => m.id === id) || MODELS[0];

/** Picks a regular grid of forecast points covering a lat/lon box. */
export function weatherGrid(box) {
  const lonSpan = Math.max(0.05, box.lon1 - box.lon0), latSpan = Math.max(0.05, box.lat1 - box.lat0);
  let sp = Math.max(0.05, Math.sqrt((lonSpan * latSpan) / 110));
  sp = Math.round(sp * 1000) / 1000;
  const nx = Math.min(16, Math.ceil(lonSpan / sp) + 1), ny = Math.min(16, Math.ceil(latSpan / sp) + 1);
  const dlon = lonSpan / (nx - 1), dlat = latSpan / (ny - 1);
  const lats = [], lons = [];
  for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) {
    lats.push((box.lat0 + i * dlat).toFixed(4));
    lons.push((box.lon0 + j * dlon).toFixed(4));
  }
  return { lat0: box.lat0, lon0: box.lon0, dlat, dlon, nx, ny, lats, lons };
}

async function getJSON(url) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
  } catch {
    throw new Error('Pas de réseau : la météo ne peut pas être chargée. Tes plans enregistrés restent consultables.');
  }
  if (!res.ok) {
    let reason = '';
    try { reason = (await res.json()).reason || ''; } catch { /* ignore */ }
    throw new Error(`Open-Meteo a refusé la demande (${res.status}). ${reason}`.trim());
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [data];
}

/** Downloads wind, gusts, waves and currents for the grid. */
export async function fetchWeather(grid, days = 6, model = 'best_match') {
  const loc = `latitude=${grid.lats.join(',')}&longitude=${grid.lons.join(',')}`;
  const common = `&timeformat=unixtime&timezone=GMT&forecast_days=${days}`;
  const [wind, marine] = await Promise.all([
    getJSON(`${FORECAST}?${loc}&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn&models=${encodeURIComponent(model)}${common}`),
    getJSON(`${MARINE}?${loc}&hourly=wave_height,ocean_current_velocity,ocean_current_direction${common}`).catch(() => null),
  ]);
  const n = grid.nx * grid.ny;
  if (wind.length !== n) throw new Error('Réponse météo incomplète. Réessaie dans un instant.');
  // a model answers with plain names, or with names ending in its id
  const col = (h, v) => h[v] ?? h[`${v}_${model}`] ?? [];
  const allTimes = wind[0].hourly.time;
  const ok = (t) => wind.every((p) => col(p.hourly, 'wind_speed_10m')[t] != null && col(p.hourly, 'wind_direction_10m')[t] != null);
  // keep only the hours the model actually covers
  let first = 0, last = allTimes.length - 1;
  while (first <= last && !ok(first)) first++;
  while (last > first && !ok(last)) last--;
  const name = modelInfo(model).name;
  if (last - first < 6) throw new Error(`Le modèle ${name} n’a pas de prévision pour cette zone. Choisis un autre modèle.`);
  const times = Float64Array.from(allTimes.slice(first, last + 1), (s) => s * 1000);
  const nt = times.length;
  const u = new Float32Array(n * nt), v = new Float32Array(n * nt), g = new Float32Array(n * nt);
  for (let p = 0; p < n; p++) {
    const h = wind[p].hourly;
    const S = col(h, 'wind_speed_10m'), D = col(h, 'wind_direction_10m'), Gu = col(h, 'wind_gusts_10m');
    let s = 0, d = 0, gu = 0;
    for (let t = 0; t < nt; t++) {
      const k = t + first;
      // a missing hour keeps the previous value
      if (S[k] != null && D[k] != null) { s = S[k]; d = (D[k] * Math.PI) / 180; }
      gu = Gu[k] ?? s;
      // vector pointing where the wind blows to
      u[p * nt + t] = -s * Math.sin(d);
      v[p * nt + t] = -s * Math.cos(d);
      g[p * nt + t] = Math.max(s, gu);
    }
  }
  const out = { ...grid, lats: undefined, lons: undefined, times, nt, u, v, g, fetchedAt: Date.now(), marine: null, model };
  if (marine && marine.length === n) {
    const mt = Float64Array.from(marine[0].hourly.time, (s) => s * 1000);
    const mnt = mt.length;
    const unit = (marine[0].hourly_units?.ocean_current_velocity || 'km/h').toLowerCase();
    const k = unit.includes('kn') ? 1 : unit.includes('m/s') ? 1.94384 : KMH_TO_KN;
    const cu = new Float32Array(n * mnt), cv = new Float32Array(n * mnt), wh = new Float32Array(n * mnt);
    for (let p = 0; p < n; p++) {
      const h = marine[p].hourly;
      for (let t = 0; t < mnt; t++) {
        const s = (h.ocean_current_velocity?.[t] ?? 0) * k, d = ((h.ocean_current_direction?.[t] ?? 0) * Math.PI) / 180;
        // current direction is where it flows to
        cu[p * mnt + t] = s * Math.sin(d);
        cv[p * mnt + t] = s * Math.cos(d);
        wh[p * mnt + t] = h.wave_height?.[t] ?? 0;
      }
    }
    out.marine = { times: mt, nt: mnt, cu, cv, wh };
  }
  return out;
}

function timeIndex(times, t) {
  const n = times.length;
  if (t < times[0] - 3600e3 || t > times[n - 1]) return null;
  if (t <= times[0]) { TI[0] = 0; TI[1] = 0; TI[2] = 0; return TI; }
  const step = times[1] - times[0];
  let i = Math.min(n - 2, Math.floor((t - times[0]) / step));
  while (i > 0 && times[i] > t) i--;
  while (i < n - 2 && times[i + 1] < t) i++;
  TI[0] = i; TI[1] = i + 1; TI[2] = (t - times[i]) / (times[i + 1] - times[i]);
  return TI;
}
const TI = [0, 0, 0];

/**
 * Weather at a point and time. Returns null past the end of the forecast.
 * u, v: wind vector (kn, towards); gust (kn); cu, cv: current (kn, towards); wave (m).
 */
export function sampleWeather(W, lat, lon, t, out = {}) {
  const ti = timeIndex(W.times, t);
  if (!ti) return null;
  let fx = (lon - W.lon0) / W.dlon, fy = (lat - W.lat0) / W.dlat;
  fx = Math.max(0, Math.min(W.nx - 1.0001, fx));
  fy = Math.max(0, Math.min(W.ny - 1.0001, fy));
  const j = Math.floor(fx), i = Math.floor(fy), ax = fx - j, ay = fy - i;
  const p00 = i * W.nx + j, p01 = p00 + 1, p10 = p00 + W.nx, p11 = p10 + 1;
  const w00 = (1 - ax) * (1 - ay), w01 = ax * (1 - ay), w10 = (1 - ax) * ay, w11 = ax * ay;
  const nt = W.nt, t0 = ti[0], t1 = ti[1], at = ti[2], bt = 1 - at;
  const q00 = p00 * nt, q01 = p01 * nt, q10 = p10 * nt, q11 = p11 * nt;
  const U = W.u, V = W.v, G = W.g;
  out.u = (U[q00 + t0] * w00 + U[q01 + t0] * w01 + U[q10 + t0] * w10 + U[q11 + t0] * w11) * bt
        + (U[q00 + t1] * w00 + U[q01 + t1] * w01 + U[q10 + t1] * w10 + U[q11 + t1] * w11) * at;
  out.v = (V[q00 + t0] * w00 + V[q01 + t0] * w01 + V[q10 + t0] * w10 + V[q11 + t0] * w11) * bt
        + (V[q00 + t1] * w00 + V[q01 + t1] * w01 + V[q10 + t1] * w10 + V[q11 + t1] * w11) * at;
  out.gust = (G[q00 + t0] * w00 + G[q01 + t0] * w01 + G[q10 + t0] * w10 + G[q11 + t0] * w11) * bt
        + (G[q00 + t1] * w00 + G[q01 + t1] * w01 + G[q10 + t1] * w10 + G[q11 + t1] * w11) * at;
  out.cu = 0; out.cv = 0; out.wave = 0;
  const M = W.marine;
  if (M) {
    const mi = timeIndex(M.times, t);
    if (mi) {
      const mnt = M.nt, m0 = mi[0], m1 = mi[1], am = mi[2], bm = 1 - am;
      const r00 = p00 * mnt, r01 = p01 * mnt, r10 = p10 * mnt, r11 = p11 * mnt;
      const CU = M.cu, CV = M.cv, WH = M.wh;
      out.cu = (CU[r00 + m0] * w00 + CU[r01 + m0] * w01 + CU[r10 + m0] * w10 + CU[r11 + m0] * w11) * bm
             + (CU[r00 + m1] * w00 + CU[r01 + m1] * w01 + CU[r10 + m1] * w10 + CU[r11 + m1] * w11) * am;
      out.cv = (CV[r00 + m0] * w00 + CV[r01 + m0] * w01 + CV[r10 + m0] * w10 + CV[r11 + m0] * w11) * bm
             + (CV[r00 + m1] * w00 + CV[r01 + m1] * w01 + CV[r10 + m1] * w10 + CV[r11 + m1] * w11) * am;
      out.wave = (WH[r00 + m0] * w00 + WH[r01 + m0] * w01 + WH[r10 + m0] * w10 + WH[r11 + m0] * w11) * bm
             + (WH[r00 + m1] * w00 + WH[r01 + m1] * w01 + WH[r10 + m1] * w10 + WH[r11 + m1] * w11) * am;
    }
  }
  return out;
}

/** Wind speed (kn) and the direction it comes from (deg) for a vector. */
export function windFrom(u, v) {
  return { tws: Math.hypot(u, v), twd: ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360 };
}
