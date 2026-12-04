import { loadGeo, makeProj, rasterLand, distNm, bearing } from './geo.js';
import { chartLayer } from './chart.js';
import { planBox } from './router.js';
import { weatherGrid, fetchWeather, MODELS, modelInfo } from './weather.js';
import { loadSettings, saveSettings, plans, session, DEFAULTS } from './store.js';
import { SHOALS } from './zones.js';
import { declination } from './magvar.js';
import { toGPX } from './gpx.js';
import { REEF_STEPS, GUST_MARGIN } from './polar.js';
import { depthRaster, loadDepthIndex } from './depth.js';

/* ---------- helpers ---------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf1 = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });
const dayFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
const dayShort = new Intl.DateTimeFormat('fr-FR', { weekday: 'short' });
const fmtTime = (t) => { const d = new Date(t); return `${d.getHours()} h ${String(d.getMinutes()).padStart(2, '0')}`; };
const fmtDay = (t) => dayFmt.format(new Date(t));
const fmtDur = (h) => { const m = Math.round(h * 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
const deg = (v) => `${String(Math.round(((v % 360) + 360) % 360) % 360).padStart(3, '0')}°`;
const nm = (d) => `${d < 10 ? nf1.format(d) : nf0.format(d)} M`;
const kn = (v) => nf0.format(v);
const sideOf = (twa) => (twa >= 0 ? 'tribord' : 'bâbord');
const isoLocal = (t) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60e3); return d.toISOString().slice(0, 16); };
const COVER = { lat0: 41.0, lat1: 51.6, lon0: -6.6, lon1: 10.6 };

function coordLabel(lat, lon) {
  const f = (v, p, n) => {
    const a = Math.abs(v), d = Math.floor(a), m = (a - d) * 60;
    return `${d}°${nf1.format(m).padStart(4, '0')}′ ${v >= 0 ? p : n}`;
  };
  return `${f(lat, 'N', 'S')}, ${f(lon, 'E', 'W')}`;
}

/* ---------- state ---------- */
const state = {
  settings: loadSettings(),
  A: null, B: null, vias: [],
  dep: nextHour(),
  pick: null,
  weather: null,
  result: null, job: null,
  compare: [], comparing: false,
  stale: false,
  selected: null,
  planId: null,
  error: '',
  busy: false,
};
function nextHour() { return Math.ceil(Date.now() / 3600e3) * 3600e3; }

let geo, map, chart, seamarks;
const layers = {};

/* ---------- workers ---------- */
function makeRunner() {
  let w = null, seq = 0;
  const pending = new Map();
  const get = () => {
    if (!w) {
      w = new Worker('js/worker.js', { type: 'module' });
      w.onmessage = (e) => { const h = pending.get(e.data.id); if (h) h(e.data); };
      w.onerror = (e) => { for (const [, h] of pending) h({ ok: false, reason: 'error', message: e.message }); pending.clear(); };
    }
    return w;
  };
  return {
    run(type, job, onPartial) {
      return new Promise((resolve) => {
        const id = ++seq;
        pending.set(id, (d) => {
          if (d.partial) { onPartial?.(d.partial); return; }
          pending.delete(id); resolve(d);
        });
        get().postMessage({ id, type, job });
      });
    },
    stop() { if (w) { w.terminate(); w = null; } for (const [, h] of pending) h({ ok: false, reason: 'stopped' }); pending.clear(); },
  };
}
const routeRunner = makeRunner();
const compareRunner = makeRunner();

/* ---------- start ---------- */
init().catch((e) => { console.error(e); $('sheet-body').innerHTML = `<p class="error">Penon n’a pas pu démarrer : ${esc(e.message)}</p>`; });

async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  map = L.map('map', {
    zoomControl: false, minZoom: 5, maxZoom: 17, zoomSnap: 0.5,
    maxBounds: [[38.5, -10.5], [54, 14]], maxBoundsViscosity: 0.8,
  });
  map.attributionControl.setPrefix(false);
  map.attributionControl.addAttribution('Vent et mer <a href="https://open-meteo.com" target="_blank" rel="noopener">Open-Meteo</a> (CC BY 4.0), balises <a href="https://www.openseamap.org" target="_blank" rel="noopener">© OpenSeaMap</a> (CC BY-SA), côtes IGN et Natural Earth');
  map.fitBounds([[42.3, -5.2], [51.1, 9.6]]);
  geo = await loadGeo();
  try { await Promise.all([document.fonts.load('italic 12px Lora'), document.fonts.load('500 12px "Fira Sans"')]); } catch { /* fonts are optional */ }
  chart = chartLayer(geo, {
    marginNm: () => state.settings.limits.coastNm,
    needCode: () => Math.round((state.settings.boat.draft + state.settings.boat.clearance) * 10),
  }).addTo(map);
  loadDepthIndex().then((ix) => { if (ix) chart.redraw(); });
  seamarks = L.tileLayer('https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png', {
    minZoom: 9, maxZoom: 17, maxNativeZoom: 18, className: 'seamark-tiles', referrerPolicy: 'no-referrer', opacity: 1,
  }).addTo(map);
  layers.route = L.layerGroup().addTo(map);
  layers.marks = L.layerGroup().addTo(map);
  layers.ab = L.layerGroup().addTo(map);
  layers.gps = L.layerGroup().addTo(map);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { chart.refreshColours(); });

  map.on('click', onMapClick);
  $('btn-settings').onclick = openSettings;
  $('btn-plans').onclick = openPlans;
  $('panel-close').onclick = closePanel;
  setupSheet();

  const saved = await session.get();
  if (saved && saved.A && saved.B) {
    restore(saved);
  } else {
    state.pick = 'A';
  }
  render();
  if (state.result) { drawRoute(); fitRoute(); }
  drawAB();
}

function restore(p) {
  state.A = p.A; state.B = p.B; state.vias = p.vias || [];
  state.dep = p.dep || nextHour();
  state.weather = p.weather || null;
  state.result = p.result || null;
  state.compare = p.compare || [];
  state.planId = p.planId || null;
  state.job = null;
  state.pick = null;
  state.selected = null;
  state.stale = false;
}

function snapshot() {
  return { A: state.A, B: state.B, vias: state.vias, dep: state.dep, weather: state.weather, result: state.result, compare: state.compare, planId: state.planId, settings: state.settings };
}

/* ---------- sheet ---------- */
function setupSheet() {
  const handle = $('sheet-handle'), sheet = $('sheet');
  let y0 = null, moved = false;
  handle.addEventListener('pointerdown', (e) => { y0 = e.clientY; moved = false; handle.setPointerCapture(e.pointerId); });
  handle.addEventListener('pointermove', (e) => {
    if (y0 === null) return;
    const dy = e.clientY - y0;
    if (Math.abs(dy) > 24 && !moved) { moved = true; setSheet(dy < 0); }
  });
  handle.addEventListener('pointerup', () => { if (y0 !== null && !moved) setSheet(!sheet.classList.contains('open')); y0 = null; });
}
function setSheet(open) {
  $('sheet').classList.toggle('open', open);
  $('sheet-handle').setAttribute('aria-label', open ? 'Réduire le panneau' : 'Agrandir le panneau');
}

function render() {
  const hint = $('map-hint');
  if (state.pick) {
    hint.hidden = false;
    hint.textContent = state.pick === 'A' ? 'Touche la carte à l’endroit du départ' : 'Touche la carte à l’endroit de l’arrivée';
  } else hint.hidden = true;
  if (state.busy) return;
  if (state.result && !state.editing) renderResult(); else renderPlan();
}

function rowFor(which) {
  const p = state[which];
  const label = which === 'A' ? 'Départ' : 'Arrivée';
  const active = state.pick === which ? ' active' : '';
  return `<button class="row${active}" type="button" data-choose="${which}">
    <span class="label">${label}</span>
    <span>${p ? `<span class="dot-ab">${which}</span><span class="place">${esc(p.name)}</span>` : `<span class="empty">${state.pick === which ? 'Touche la carte' : 'Choisir'}</span>`}</span>
    <span class="chev" aria-hidden="true">›</span>
  </button>`;
}

function renderPlan() {
  const body = $('sheet-body');
  const first = !state.A && !state.B;
  body.innerHTML = `
    ${first ? '<p class="lead">Où vas-tu ? Touche la carte pour placer ton départ, ou choisis un port.</p>' : '<h2 class="title">Préparer la navigation</h2>'}
    <div class="rows">
      ${rowFor('A')}
      ${rowFor('B')}
      <label class="row" for="dep-input">
        <span class="label">Heure</span>
        <input id="dep-input" type="datetime-local" value="${isoLocal(state.dep)}" min="${isoLocal(Date.now() - 3600e3)}" max="${isoLocal(Date.now() + Math.min(4.5, modelInfo(state.settings.weatherModel).days - 0.25) * 86400e3)}">
        <span></span>
      </label>
      <button class="row" type="button" id="keel-row">
        <span class="label">Eau sous la quille</span>
        <span>${nf1.format(state.settings.boat.draft)} m <span class="small muted">de tirant d’eau, plus ${nf1.format(state.settings.boat.clearance)} m de pied de pilote</span></span>
        <span class="chev" aria-hidden="true">›</span>
      </button>
      <button class="row" type="button" id="model-row">
        <span class="label">Météo</span>
        <span>${esc(modelInfo(state.settings.weatherModel).name)} <span class="small muted">${esc(modelInfo(state.settings.weatherModel).by)}</span></span>
        <span class="chev" aria-hidden="true">›</span>
      </button>
    </div>
    ${state.vias.length ? `<p class="small muted">${state.vias.length === 1 ? '1 point de passage ajouté' : `${state.vias.length} points de passage ajoutés`}. <button class="text-btn" type="button" id="clear-vias">Les retirer</button></p>` : ''}
    ${state.error ? `<p class="error">${esc(state.error)}</p>` : ''}
    <button id="go" class="btn btn-primary btn-block" type="button">Calculer la route</button>
    ${state.result ? '<div class="btn-row"><button id="back-result" class="btn wide" type="button">Revenir à la route</button></div>' : ''}
  `;
  body.querySelectorAll('[data-choose]').forEach((b) => (b.onclick = () => chooseSheet(b.dataset.choose)));
  $('dep-input').onchange = (e) => {
    const t = new Date(e.target.value).getTime();
    if (!Number.isNaN(t)) state.dep = t;
  };
  $('go').onclick = () => { state.editing = false; computeRoute(); };
  $('model-row').onclick = chooseModel;
  $('keel-row').onclick = () => askBoat(null);
  if ($('back-result')) $('back-result').onclick = () => { state.editing = false; render(); };
  if ($('clear-vias')) $('clear-vias').onclick = () => { state.vias = []; render(); };
  setSheet(false);
}

function chooseSheet(which) {
  openPanel(which === 'A' ? 'Point de départ' : 'Point d’arrivée', `
    <div class="chips">
      <button class="chip" type="button" id="ch-map">Toucher la carte</button>
      <button class="chip" type="button" id="ch-gps">Ma position</button>
    </div>
    <input class="search" id="port-q" type="search" placeholder="Port ou mouillage, par exemple Concarneau" autocomplete="off" aria-label="Chercher un port">
    <ul class="list" id="port-list"></ul>
  `);
  $('ch-map').onclick = () => { closePanel(); state.pick = which; render(); };
  $('ch-gps').onclick = () => useMyPosition(which);
  const list = $('port-list'), q = $('port-q');
  const c = map.getCenter();
  const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const draw = () => {
    const v = norm(q.value.trim());
    let items = geo.ports.map((p) => ({ p, d: distNm({ lat: c.lat, lon: c.lng }, p) }));
    if (v) items = items.filter(({ p }) => norm(p.name).includes(v) || norm(p.area).includes(v));
    items.sort((a, b) => (v && norm(a.p.name).startsWith(v) !== norm(b.p.name).startsWith(v) ? (norm(a.p.name).startsWith(v) ? -1 : 1) : a.d - b.d));
    list.innerHTML = items.slice(0, 60).map(({ p }) => `<li><button type="button" data-port="${p.id}"><span class="place">${esc(p.name)}</span><span class="meta">${esc(p.area)}</span></button></li>`).join('')
      || '<li class="muted small">Aucun port de ce nom. Tu peux aussi toucher la carte.</li>';
    list.querySelectorAll('[data-port]').forEach((b) => (b.onclick = () => {
      const p = geo.ports[+b.dataset.port];
      closePanel();
      setPoint(which, { lat: p.lat, lon: p.lon }, p.name);
      map.flyTo([p.lat, p.lon], Math.max(map.getZoom(), 11), { duration: 0.6 });
    }));
  };
  q.oninput = draw;
  draw();
}

function useMyPosition(which) {
  if (!navigator.geolocation) { toast('La localisation n’est pas disponible sur cet appareil.'); return; }
  toast('Recherche de ta position…');
  navigator.geolocation.getCurrentPosition((pos) => {
    closePanel();
    const p = { lat: pos.coords.latitude, lon: pos.coords.longitude };
    setPoint(which, p, 'Ma position');
    map.flyTo([p.lat, p.lon], 12, { duration: 0.6 });
  }, () => toast('Position introuvable. Autorise la localisation pour Penon dans les réglages de l’iPhone.'), { enableHighAccuracy: true, timeout: 15000 });
}

function onMapClick(e) {
  if (!state.pick) return;
  setPoint(state.pick, { lat: e.latlng.lat, lon: e.latlng.lng });
}

/** Moves a tapped point off the land if needed. Returns null when there is no water nearby. */
function snapToWater(p) {
  const proj = makeProj(p.lat, p.lon);
  const box = { x0: -1.2, y0: -1.2, x1: 1.2, y1: 1.2 }, px = 0.01;
  const r = rasterLand(geo, proj, box, px);
  const c = Math.floor((0 - box.x0) / px), row = Math.floor((box.y1 - 0) / px);
  if (!r.land[row * r.w + c]) return p;
  let best = null, bd = Infinity;
  for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
    if (r.land[y * r.w + x]) continue;
    const d = (x - c) ** 2 + (y - row) ** 2;
    if (d < bd) { bd = d; best = [x, y]; }
  }
  if (!best) return null;
  return proj.toLL(box.x0 + (best[0] + 0.5) * px, box.y1 - (best[1] + 0.5) * px);
}

function setPoint(which, p, name) {
  if (p.lat < COVER.lat0 || p.lat > COVER.lat1 || p.lon < COVER.lon0 || p.lon > COVER.lon1) {
    toast('Penon couvre les côtes de France, de la mer du Nord à la Corse.');
    return;
  }
  const s = snapToWater(p);
  if (!s) { toast('Ce point est à terre. Touche un point en mer.'); return; }
  if (!name) {
    const near = geo.ports.map((q) => ({ q, d: distNm(s, q) })).sort((a, b) => a.d - b.d)[0];
    name = near && near.d < 0.8 ? near.q.name : coordLabel(s.lat, s.lon);
  }
  state[which] = { lat: s.lat, lon: s.lon, name };
  state.vias = [];
  state.error = '';
  if (state.result) { state.result = null; state.compare = []; clearRoute(); }
  state.planId = null;
  state.pick = which === 'A' && !state.B ? 'B' : null;
  drawAB();
  render();
}

/* ---------- route ---------- */
function weatherCovers(W, ll, dep) {
  if (!W) return false;
  if ((W.model || 'best_match') !== state.settings.weatherModel) return false;
  if (Date.now() - W.fetchedAt > 3 * 3600e3) return false;
  const lat1 = W.lat0 + W.dlat * (W.ny - 1), lon1 = W.lon0 + W.dlon * (W.nx - 1);
  const inside = ll.lat0 >= W.lat0 - 1e-6 && ll.lon0 >= W.lon0 - 1e-6 && ll.lat1 <= lat1 + 1e-6 && ll.lon1 <= lon1 + 1e-6;
  return inside && dep >= W.times[0] - 3600e3 && dep < W.times[W.times.length - 1] - 6 * 3600e3;
}

function setBusy(msg) {
  state.busy = true;
  $('sheet-body').innerHTML = `<p class="lead"><span class="spinner" aria-hidden="true"></span>${esc(msg)}</p>`;
}

async function computeRoute(opts = {}) {
  if (!state.A || !state.B) { state.error = 'Choisis un départ et une arrivée.'; render(); return; }
  if (!state.settings.boat.draftAsked) { askBoat(() => computeRoute(opts)); return; }
  if (distNm(state.A, state.B) < 0.3 && !state.vias.length) { state.error = 'Le départ et l’arrivée sont presque au même endroit.'; render(); return; }
  if (state.dep < Date.now() - 3 * 3600e3) state.dep = nextHour();
  state.error = '';
  state.pick = null;
  $('map-hint').hidden = true;
  compareRunner.stop();
  // a departure or arrival within 0.8 mile of a harbour of the list counts as a harbour
  const nearPort = (p) => geo.ports.some((q) => distNm(p, q) < 0.8);
  const points = [{ ...state.A, port: nearPort(state.A) }, ...state.vias, { ...state.B, port: nearPort(state.B) }];
  const pb = planBox(points);
  try {
    if (!weatherCovers(state.weather, pb.ll, state.dep)) {
      setBusy('Chargement du vent et de la mer…');
      setBusy(`Chargement du vent (${modelInfo(state.settings.weatherModel).name}) et de la mer…`);
      state.weather = await fetchWeather(weatherGrid(pb.ll), 7, state.settings.weatherModel);
      state.compare = [];
    }
    const T = state.weather.times;
    if (state.dep > T[T.length - 1] - 6 * 3600e3) {
      throw new Error(`Le modèle ${modelInfo(state.weather.model).name} ne prévoit pas si loin. Choisis un départ avant ${fmtDay(T[T.length - 1] - 6 * 3600e3)} à ${fmtTime(T[T.length - 1] - 6 * 3600e3)}, ou un autre modèle.`);
    }
    setBusy('Calcul de la route…');
    await new Promise((r) => setTimeout(r, 30));
    const proj = makeProj(pb.proj.lat0, pb.proj.lon0);
    const r = rasterLand(geo, proj, pb.box, pb.px);
    r.depth = await depthRaster(proj, pb.box, pb.px, r.w, r.h);
    state.noDepth = !r.depth;
    state.depthMissing = r.depth ? r.depth.missing || 0 : 0;
    const shoals = SHOALS.filter((s) => points.every((p) => distNm(p, s) > s.r + 0.2));
    const job = { mask: { ...pb, ...r }, settings: state.settings, weather: state.weather, points, shoals, dep: state.dep };
    const res = await routeRunner.run('route', job);
    state.busy = false;
    if (!res.ok) {
      state.result = null;
      clearRoute();
      state.error = failMessage(res);
      state.job = job;
      render();
      startCompare(job);
      return;
    }
    if (state.settings.declination && !state.settings.declination.auto) {
      for (const k of res.kps) { k.decl = state.settings.declination.value; k.hdgMag = (k.hdgTrue - k.decl + 360) % 360; }
    }
    state.result = res;
    state.job = job;
    state.stale = false;
    state.selected = null;
    if (!opts.keepCompare) state.compare = [];
    render();
    drawRoute();
    if (!opts.noFit) fitRoute();
    session.put(snapshot());
    if (!state.compare.length) startCompare(job);
    prefetchSeamarks();
  } catch (e) {
    state.busy = false;
    state.error = e.message || String(e);
    state.editing = true; // show the message in the planning form; the previous route stays one tap away
    render();
  }
}

function failMessage(res) {
  const lim = state.settings.limits;
  if (res.reason === 'land') return `Pas de passage par la mer entre ces points en gardant ${nf1.format(lim.coastNm)} mille des côtes. Réduis la distance à la côte dans Réglages ou ajoute un point de passage.`;
  if (res.reason === 'limits') return `Le vent ou la mer dépassent tes limites (${lim.maxWind} nœuds, ${nf1.format(lim.maxWave)} m) sur ce trajet à cette heure. Regarde les autres départs ci-dessous ou change tes limites dans Réglages.`;
  if (res.reason === 'horizon') return 'La prévision s’arrête avant l’arrivée. Choisis un départ plus tôt.';
  return `Le calcul a échoué. ${res.message || ''}`.trim();
}

function startCompare(job) {
  const W = state.weather;
  const end = W.times[W.times.length - 1] - 18 * 3600e3;
  const step = 3 * 3600e3;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), Math.ceil(now.getHours() / 3) * 3).getTime();
  const deps = [];
  for (let t = start; t <= Math.min(end, start + 72 * 3600e3); t += step) deps.push(t);
  if (!deps.some((t) => Math.abs(t - state.dep) < 60e3) && state.dep <= end) deps.push(state.dep);
  deps.sort((a, b) => a - b);
  state.compare = [];
  state.comparing = true;
  const jobKey = job;
  compareRunner.run('compare', { ...job, deps }, (res) => {
    if (state.job !== jobKey) return;
    state.compare.push(res);
    updateWindows();
  }).then(() => {
    if (state.job !== jobKey) return;
    state.comparing = false;
    updateWindows();
    session.put(snapshot());
  });
}

function score(c) {
  return c.hours + 0.5 * c.motorH + 0.3 * c.beatH + Math.max(0, c.maxGust - 22) * 0.15;
}

function windowsSVG() {
  const list = state.compare.slice().sort((a, b) => a.dep - b.dep);
  if (!list.length) return '';
  const ok = list.filter((c) => c.ok);
  const maxH = Math.max(1, ...ok.map((c) => c.hours));
  const best = ok.length ? ok.reduce((a, b) => (score(b) < score(a) ? b : a)) : null;
  const W = 340, H = 112, top = 8, base = 84;
  const t0 = list[0].dep, t1 = list[list.length - 1].dep;
  const span = Math.max(1, t1 - t0);
  const bw = Math.max(6, Math.min(16, (W - 20) / list.length - 3));
  const x = (t) => 10 + ((t - t0) / span) * (W - 20 - bw);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Durée du trajet selon l’heure de départ"><line class="axis" x1="0" x2="${W}" y1="${base + 0.5}" y2="${base + 0.5}"/>`;
  for (const c of list) {
    const X = x(c.dep);
    const sel = Math.abs(c.dep - state.dep) < 60e3;
    if (!c.ok) {
      s += `<g data-dep="${c.dep}"><rect x="${X}" y="${top}" width="${bw}" height="${base - top}" fill="transparent"/><path class="fail" d="M${X + 2} ${base - 10}l${bw - 4} 8M${X + bw - 2} ${base - 10}l${-(bw - 4)} 8"/></g>`;
      continue;
    }
    const h = Math.max(3, ((base - top) * c.hours) / maxH);
    s += `<g data-dep="${c.dep}"><rect x="${X}" y="${top}" width="${bw}" height="${base - top}" fill="transparent"/><rect class="bar${c === best ? ' best' : ''}${sel ? ' sel' : ''}" x="${X}" y="${base - h}" width="${bw}" height="${h}" rx="2"/></g>`;
  }
  // day labels at midnight
  const d0 = new Date(t0); d0.setHours(24, 0, 0, 0);
  for (let t = d0.getTime(); t <= t1; t += 86400e3) {
    const X = x(t);
    s += `<line class="axis" x1="${X}" x2="${X}" y1="${base}" y2="${base + 6}"/><text x="${X + 3}" y="${base + 18}">${esc(dayShort.format(new Date(t)))}</text>`;
  }
  s += `<text x="0" y="${base + 18}">${esc(fmtTime(t0).replace(' h 00', ' h'))}</text></svg>`;
  return s;
}

function suggestion() {
  const ok = state.compare.filter((c) => c.ok);
  if (!ok.length) return state.comparing ? '' : 'Aucun départ ne respecte tes limites sur les 3 prochains jours.';
  const best = ok.reduce((a, b) => (score(b) < score(a) ? b : a));
  const cur = state.compare.find((c) => Math.abs(c.dep - state.dep) < 60e3);
  if (Math.abs(best.dep - state.dep) < 60e3) return state.comparing ? '' : 'Ton heure de départ est le meilleur créneau des 3 prochains jours.';
  if (cur && cur.ok && score(best) > score(cur) * 0.85) return state.comparing ? '' : 'Ton heure de départ est parmi les bons créneaux.';
  const why = [];
  why.push(`${fmtDur(best.hours)} de route`);
  if (best.motorH > 0.2) why.push(`${fmtDur(best.motorH)} au moteur`);
  why.push(`vent jusqu’à ${kn(best.maxTws)} nœuds`);
  return `Meilleur créneau : ${fmtDay(best.dep)} à ${fmtTime(best.dep)}, ${why.join(', ')}. <button class="text-btn" type="button" data-pick-dep="${best.dep}">Partir à cette heure</button>`;
}

function updateWindows() {
  const box = $('windows');
  if (!box) return;
  box.innerHTML = `${windowsSVG()}<p class="suggest">${state.comparing && !state.compare.length ? '<span class="spinner" aria-hidden="true"></span>Comparaison des départs…' : suggestion()}</p>
    <p class="small muted">Une barre par départ, toutes les 3 heures. Plus elle est haute, plus le trajet est long. Une croix : tes limites sont dépassées. Touche une barre pour partir à cette heure.</p>`;
  box.querySelectorAll('[data-dep]').forEach((g) => (g.onclick = () => pickDeparture(+g.dataset.dep)));
  box.querySelectorAll('[data-pick-dep]').forEach((b) => (b.onclick = () => pickDeparture(+b.dataset.pickDep)));
}

function pickDeparture(t) {
  state.dep = t;
  computeRoute({ keepCompare: true });
}

/* ---------- result view ---------- */
function renderResult() {
  const r = state.result, s = r.summary;
  const body = $('sheet-body');
  const minTws = Math.min(...r.kps.map((k) => k.tws)), maxTws = s.maxTws;
  const facts = [];
  facts.push(Math.round(minTws) === Math.round(maxTws) ? `Vent de ${kn(maxTws)} nœuds, rafales ${kn(s.maxGust)}` : `Vent de ${kn(minTws)} à ${kn(maxTws)} nœuds, rafales ${kn(s.maxGust)}`);
  const man = [];
  if (s.tacks) man.push(s.tacks === 1 ? '1 virement' : `${s.tacks} virements`);
  if (s.gybes) man.push(s.gybes === 1 ? '1 empannage' : `${s.gybes} empannages`);
  if (man.length) facts.push(man.join(' et '));
  if (s.motorH > 0.05) facts.push(`${fmtDur(s.motorH)} au moteur`);
  if (s.maxWave > 0.2) facts.push(`mer jusqu’à ${nf1.format(s.maxWave)} m`);
  let depthLine = '';
  if (state.noDepth) depthLine = 'Profondeurs non disponibles pour ce calcul : la route ne tient pas compte du tirant d’eau.';
  else if (state.depthMissing) depthLine = 'Une partie des profondeurs n’a pas pu être chargée (pas de réseau ?) : à ces endroits, la route ne tient pas compte du tirant d’eau. Recalcule une fois connecté.';
  else if (s.depthMin != null) {
    const need = nf1.format((s.depthNeed || 0) / 10);
    depthLine = s.depthMin >= 201 || s.depthMin === 255
      ? `Plus de 20 m d’eau à marée basse sur toute la route, hors abords des ports.`
      : `Au moins ${nf1.format(s.depthMin / 10)} m d’eau à marée basse sur la route, hors abords des ports (il t’en faut ${need}).`;
    if (s.tideStart || s.tideEnd) depthLine += ` Attention : ${s.tideStart && s.tideEnd ? 'les chenaux de sortie et d’arrivée demandent' : s.tideStart ? 'le chenal de sortie demande' : 'le chenal d’arrivée demande'} sans doute assez de marée (voir la feuille de route).`;
  }
  const c = state.weather ? new Date(state.weather.fetchedAt) : null;
  const center = r.poly[Math.floor(r.poly.length / 2)];
  const windy = `https://www.windy.com/?${center.lat.toFixed(3)},${center.lon.toFixed(3)},9`;
  body.innerHTML = `
    <h2 class="title">${esc(state.A.name)} <span class="arrow">→</span> ${esc(state.B.name)}</h2>
    <p class="sub">Départ ${esc(fmtDay(r.dep))} à ${fmtTime(r.dep)}${state.vias.length ? `, par ${state.vias.length === 1 ? 'un point de passage' : `${state.vias.length} points de passage`}` : ''}</p>
    <div class="inst-grid">
      <div class="inst"><span class="inst-label">Durée</span><span class="inst-val">${fmtDur(s.hours)}</span></div>
      <div class="inst"><span class="inst-label">Distance</span><span class="inst-val">${s.dist < 10 ? nf1.format(s.dist) : nf0.format(s.dist)}<span class="inst-unit">M</span></span></div>
      <div class="inst"><span class="inst-label">Arrivée</span><span class="inst-val">${fmtTime(r.arr)}</span></div>
    </div>
    <p class="facts">${esc(facts.join(', '))}.</p>
    ${depthLine ? `<p class="facts">${esc(depthLine)}</p>` : ''}
    <p class="facts">Modèle météo : ${esc(modelInfo(state.weather?.model).name)}, ${esc(modelInfo(state.weather?.model).by)}. <button class="text-btn" type="button" id="b-model">Changer de modèle</button></p>
    ${state.stale ? '<p class="notice">Tes réglages ont changé depuis ce calcul. <button class="text-btn" type="button" id="recalc">Recalculer</button></p>' : ''}
    <div class="btn-row">
      <button class="btn btn-primary wide" type="button" id="b-nav">Suivre en mer</button>
      <button class="btn" type="button" id="b-save">${state.planId ? 'Enregistré' : 'Enregistrer'}</button>
      <button class="btn" type="button" id="b-gpx">Exporter en GPX</button>
      <a class="btn" href="${windy}" target="_blank" rel="noopener noreferrer">Voir sur Windy</a>
      <button class="btn" type="button" id="b-edit">Modifier</button>
    </div>
    <h3 class="section-title">Feuille de route</h3>
    <ol class="kps" id="kps">${r.kps.map(kpRow).join('')}</ol>
    <h3 class="section-title">Autres départs sur 3 jours</h3>
    <div class="windows" id="windows"></div>
    <p class="notice">Sur la carte, en bleu : moins de ${nf1.format(state.settings.boat.draft + state.settings.boat.clearance)} m d’eau à marée basse ; en vert : zones qui découvrent. Profondeurs EMODnet à environ 115 m près : une roche isolée peut ne pas y figurer. Penon aide à préparer la navigation : vérifie la route sur une carte marine à jour avant de partir.${c ? ` Prévision ${esc(modelInfo(state.weather.model).name)} chargée le ${esc(fmtDay(c))} à ${fmtTime(c)} ; vagues et courants : modèles par défaut d’Open-Meteo.` : ''}</p>
  `;
  $('b-nav').onclick = startNav;
  $('b-save').onclick = savePlan;
  $('b-gpx').onclick = exportGPX;
  $('b-edit').onclick = () => { state.editing = true; render(); setSheet(true); };
  $('b-model').onclick = chooseModel;
  if ($('recalc')) $('recalc').onclick = () => computeRoute({ noFit: true });
  body.querySelectorAll('.kp-head').forEach((b) => (b.onclick = () => selectKp(+b.dataset.n, true)));
  bindKpDetail();
  updateWindows();
}

function kpLine(k) {
  if (k.motor) return `Cap ${deg(k.hdgMag)}, au moteur à ${nf1.format(k.stw)} nœuds`;
  return `Cap ${deg(k.hdgMag)}, ${k.allure.toLowerCase()}, ${sideOf(k.twa)} amures`;
}

function kpRow(k) {
  const cls = k.type === 'heure' ? 'hour' : k.type === 'passage' ? 'passage' : '';
  const open = state.selected === k.n;
  return `<li class="kp ${cls}" id="kp-${k.n}">
    <button class="kp-head" type="button" data-n="${k.n}" aria-expanded="${open}">
      <span class="badge">${k.type === 'heure' ? '' : k.num}</span>
      <span><span class="kp-title">${esc(k.title)}</span><span class="kp-line">${esc(kpLine(k))}</span>${k.type !== 'heure' ? `<span class="kp-line">${esc(k.sails)}</span>` : ''}</span>
      <span class="kp-time">${fmtTime(k.t)}</span>
    </button>
    ${open ? kpDetail(k) : ''}
  </li>`;
}

function kpDetail(k) {
  const decl = k.decl || 0;
  const side = sideOf(k.twa);
  return `<div class="kp-detail">
    <div class="inst-grid two">
      <div class="inst full"><span class="inst-label">Cap compas à suivre</span><span class="inst-val big">${deg(k.hdgMag)}</span>
        <span class="inst-note">Cap vrai ${deg(k.hdgTrue)}, route fond ${deg(k.cog)}, déclinaison ${nf1.format(Math.abs(decl))}°\u00a0${decl >= 0 ? 'E' : 'W'}</span></div>
      <div class="inst"><span class="inst-label">Vent réel</span><span class="inst-val">${kn(k.tws)}<span class="inst-unit">nd</span></span><span class="inst-note">du ${deg(k.twd)}, rafales ${kn(k.gust)}</span></div>
      <div class="inst"><span class="inst-label">Vent apparent</span><span class="inst-val ${k.motor ? '' : side}">${nf0.format(k.awa)}°<span class="inst-unit">${k.motor ? '' : side}</span></span><span class="inst-note">${kn(k.aws)} nœuds</span></div>
      <div class="inst"><span class="inst-label">Vitesse</span><span class="inst-val">${nf1.format(k.stw || 0)}<span class="inst-unit">nd</span></span><span class="inst-note">fond ${nf1.format(k.sog || 0)} nœuds</span></div>
      <div class="inst"><span class="inst-label">Mer</span><span class="inst-val">${nf1.format(k.wave || 0)}<span class="inst-unit">m</span></span><span class="inst-note">${k.cur > 0.15 ? `courant ${nf1.format(k.cur)} nd vers ${deg(k.curDir)}` : 'courant faible'}</span></div>
    </div>
    <div class="sails">
      <dl>
        <dt>Allure</dt><dd>${esc(k.motor ? 'Au moteur' : `${k.allure}, ${side} amures`)}</dd>
        <dt>Grand-voile</dt><dd>${esc(k.main)}</dd>
        <dt>Génois</dt><dd>${esc(k.genoa)}</dd>
        ${k.plan.gennaker ? '<dt>Gennaker</dt><dd>Envoyé</dd>' : ''}
      </dl>
    </div>
    <ul class="tips">${k.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
    ${k.note ? `<p class="note">${esc(k.note)}</p>` : ''}
    ${k.approx ? '<p class="note">Passage étroit ou contre le vent : la durée de ce tronçon est approximative.</p>' : ''}
    ${k.toNext > 0.05 ? `<p class="small muted">Point suivant dans ${nm(k.toNext)}.</p>` : ''}
    ${k.type === 'via' ? `<button class="text-btn" type="button" data-remove-via="${k.n}">Retirer ce point de passage</button>` : ''}
    ${k.manoeuvre && k.type !== 'depart' && k.type !== 'arrivee' && k.type !== 'via' ? '<p class="small muted">Pour faire passer la route ailleurs, fais glisser ce point sur la carte.</p>' : ''}
  </div>`;
}

function bindKpDetail() {
  document.querySelectorAll('[data-remove-via]').forEach((b) => (b.onclick = () => {
    const k = state.result.kps.find((x) => x.n === +b.dataset.removeVia);
    const idx = state.result.kps.filter((x) => x.type === 'via' && x.dist < k.dist).length;
    const prev = { vias: state.vias.slice(), result: state.result };
    state.vias.splice(idx, 1);
    computeRoute({ keepCompare: false, noFit: true }).then(() => offerUndo(prev, 'Point de passage retiré.'));
  }));
}

function selectKp(n, fromList) {
  state.selected = state.selected === n && fromList ? null : n;
  const list = $('kps');
  if (list) {
    list.innerHTML = state.result.kps.map(kpRow).join('');
    list.querySelectorAll('.kp-head').forEach((b) => (b.onclick = () => selectKp(+b.dataset.n, true)));
    bindKpDetail();
  }
  drawMarks();
  if (state.selected) {
    const k = state.result.kps.find((x) => x.n === state.selected);
    map.panTo([k.lat, k.lon], { animate: true });
    if (!fromList) {
      setSheet(true);
      requestAnimationFrame(() => $(`kp-${n}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    }
  }
}

/* ---------- map drawing ---------- */
function abIcon(t) { return L.divIcon({ className: '', html: `<div class="ab-marker">${t}</div>`, iconSize: [30, 30], iconAnchor: [15, 15] }); }

function drawAB() {
  layers.ab.clearLayers();
  for (const w of ['A', 'B']) {
    const p = state[w];
    if (!p) continue;
    const m = L.marker([p.lat, p.lon], { icon: abIcon(w), draggable: true, keyboard: false, title: w === 'A' ? 'Départ' : 'Arrivée', zIndexOffset: 1000 });
    m.on('dragend', () => {
      const ll = m.getLatLng();
      const had = !!state.result;
      setPoint(w, { lat: ll.lat, lon: ll.lng });
      if (had && state.A && state.B) computeRoute({ noFit: true });
    });
    m.addTo(layers.ab);
  }
}

function clearRoute() { layers.route.clearLayers(); layers.marks.clearLayers(); }

function drawRoute() {
  layers.route.clearLayers();
  const tr = state.result.track;
  const all = tr.map((s) => [s.lat, s.lon]);
  L.polyline(all, { className: 'route-casing', weight: 7, opacity: 0.9, interactive: false }).addTo(layers.route);
  let seg = [all[0]], motor = tr[0].motor;
  const flush = () => {
    if (seg.length > 1) L.polyline(seg, { className: 'route-line', weight: 3, dashArray: motor ? '6 6' : null, interactive: false }).addTo(layers.route);
  };
  for (let i = 1; i < tr.length; i++) {
    seg.push(all[i]);
    if (tr[i].motor !== motor) { flush(); seg = [all[i]]; motor = tr[i].motor; }
  }
  flush();
  drawMarks();
}

function barb(tws) {
  const v = Math.round(tws / 5) * 5;
  let parts = '', y = -18;
  let rest = v;
  if (v < 3) return '<circle cx="0" cy="0" r="4" fill="none"/>';
  while (rest >= 50) { parts += `<path d="M0 ${y} L8 ${y + 2} L0 ${y + 5} Z"/>`; y += 6; rest -= 50; }
  while (rest >= 10) { parts += `<line x1="0" y1="${y}" x2="8" y2="${y - 4}"/>`; y += 3.5; rest -= 10; }
  if (rest >= 5) { if (y === -18) y += 3.5; parts += `<line x1="0" y1="${y}" x2="4.5" y2="${y - 2}"/>`; }
  return `<line x1="0" y1="0" x2="0" y2="-18"/>${parts}`;
}

function drawMarks() {
  layers.marks.clearLayers();
  if (!state.result) return;
  for (const k of state.result.kps) {
    if (k.type === 'depart' || k.type === 'arrivee') continue;
    if (k.type === 'heure') {
      const h = new Date(k.t).getHours();
      const html = `<div class="barb"><svg width="40" height="40" viewBox="-20 -20 40 40"><g transform="rotate(${Math.round(k.twd)})">${barb(k.tws)}</g></svg></div>`;
      L.marker([k.lat, k.lon], { icon: L.divIcon({ className: '', html, iconSize: [40, 40], iconAnchor: [20, 20] }), interactive: false, keyboard: false }).addTo(layers.marks);
      L.marker([k.lat, k.lon], {
        icon: L.divIcon({ className: '', html: `<div class="hour-marker"><i></i><b><span>${h} h</span></b></div>`, iconSize: [50, 14], iconAnchor: [3, 7] }),
        keyboard: false, title: k.title,
      }).on('click', () => selectKp(k.n, false)).addTo(layers.marks);
      continue;
    }
    const cls = `kp-marker${state.selected === k.n ? ' sel' : ''}${k.type === 'passage' ? ' passage' : ''}${k.type === 'via' ? ' via' : ''}`;
    const draggable = k.type !== 'passage';
    const m = L.marker([k.lat, k.lon], {
      icon: L.divIcon({ className: '', html: `<div class="${cls}">${k.num}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }),
      draggable, keyboard: false, title: k.title, zIndexOffset: 500,
    });
    m.on('click', () => selectKp(k.n, false));
    if (draggable) m.on('dragend', () => moveThrough(k, m.getLatLng()));
    m.addTo(layers.marks);
  }
}

function moveThrough(k, ll) {
  const s = snapToWater({ lat: ll.lat, lon: ll.lng });
  if (!s) { toast('Ce point est à terre.'); drawMarks(); return; }
  const prev = { vias: state.vias.slice(), result: state.result };
  const before = state.result.kps.filter((x) => x.type === 'via' && x.dist < k.dist).length;
  const p = { lat: s.lat, lon: s.lon, name: coordLabel(s.lat, s.lon) };
  if (k.type === 'via') state.vias[before] = p; else state.vias.splice(before, 0, p);
  computeRoute({ noFit: true }).then(() => offerUndo(prev, 'Route recalculée par ce point.'));
}

function offerUndo(prev, msg) {
  toast(msg, 'Annuler', () => {
    state.vias = prev.vias; state.result = prev.result; state.selected = null;
    render(); drawRoute(); session.put(snapshot());
  });
}

function fitRoute() {
  if (!state.result) return;
  const b = L.latLngBounds(state.result.track.map((s) => [s.lat, s.lon]));
  const sheetH = $('sheet').offsetHeight;
  const wide = innerWidth >= 700;
  map.fitBounds(b, {
    paddingTopLeft: [wide ? 460 : 30, 80],
    paddingBottomRight: [30, wide ? 30 : Math.min(sheetH + 20, innerHeight * 0.55)],
    maxZoom: 13,
  });
}

/* ---------- saving and export ---------- */
async function savePlan() {
  if (!state.result) return;
  const id = state.planId || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  state.planId = id;
  try {
    await plans.put({ id, saved: Date.now(), ...snapshot() });
    await session.put(snapshot());
    toast('Plan enregistré sur ce téléphone.');
    const b = $('b-save'); if (b) b.textContent = 'Enregistré';
  } catch {
    toast('Enregistrement impossible : la mémoire du téléphone est peut-être pleine.');
  }
}

async function exportGPX() {
  const text = toGPX({ A: state.A, B: state.B, result: state.result });
  const name = `Penon ${state.A.name} ${state.B.name}`.replace(/[^\p{L}\p{N} ._-]/gu, '').slice(0, 60) + '.gpx';
  const file = new File([text], name, { type: 'application/gpx+xml' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function openPlans() {
  plans.all().then((list) => {
    openPanel('Plans enregistrés', list.length ? `<ul class="list" id="plan-list">${list.map((p) => `
      <li class="plan-item">
        <button type="button" data-open="${esc(p.id)}"><span class="place">${esc(p.A.name)} → ${esc(p.B.name)}</span><br>
          <span class="small muted">Départ ${esc(fmtDay(p.dep))} à ${fmtTime(p.dep)}${p.result ? `, ${fmtDur(p.result.summary.hours)}` : ''}</span></button>
        <button class="text-btn del" type="button" data-del="${esc(p.id)}">Supprimer</button>
      </li>`).join('')}</ul>` : '<p class="lead">Aucun plan enregistré.</p><p class="muted">Calcule une route puis touche Enregistrer : elle restera consultable ici, même sans réseau.</p>');
    document.querySelectorAll('[data-open]').forEach((b) => (b.onclick = async () => {
      const p = await plans.get(b.dataset.open);
      if (!p) return;
      closePanel();
      compareRunner.stop();
      restore({ ...p, planId: p.id });
      state.comparing = false;
      state.editing = false;
      render(); drawAB(); if (state.result) { drawRoute(); fitRoute(); } else clearRoute();
      session.put(snapshot());
    }));
    document.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
      const p = await plans.get(b.dataset.del);
      await plans.del(b.dataset.del);
      if (state.planId === b.dataset.del) state.planId = null;
      openPlans();
      toast('Plan supprimé.', 'Annuler', async () => { await plans.put(p); openPlans(); });
    }));
  }).catch(() => toast('Les plans enregistrés ne sont pas accessibles.'));
}

/* ---------- settings ---------- */
function openSettings() {
  const S = state.settings;
  const here = state.A || { lat: map.getCenter().lat, lon: map.getCenter().lng };
  const auto = declination(here.lat, here.lon);
  const seg = (name, val, opts) => `<div class="seg" role="radiogroup">${opts.map(([v, l], i) => `<input type="radio" id="${name}-${i}" name="${name}" value="${v}" ${String(v) === String(val) ? 'checked' : ''}><label for="${name}-${i}">${l}</label>`).join('')}</div>`;
  openPanel('Réglages', `
    <h3 class="section-title">Bateau</h3>
    <div class="field"><span class="flabel">Longueur</span>${seg('len', S.boat.length, [[11, '11 m'], [12, '12 m'], [13, '13 m']])}</div>
    <div class="field"><span class="flabel">Bandes de ris sur ta grand-voile</span>${seg('reefs', S.boat.reefs, [[2, '2 bandes'], [3, '3 bandes']])}
      <span class="help">C’est le nombre de ris que tu peux prendre au maximum. Penon ne t’en proposera jamais plus.</span>
      <div id="reef-guide">${reefGuide(S.boat.reefs)}</div></div>
    <div class="field"><label for="draft">Tirant d’eau <output id="draft-o">${nf1.format(S.boat.draft)} m</output></label>
      <input type="range" id="draft" min="0.8" max="3.5" step="0.1" value="${S.boat.draft}"></div>
    <div class="field"><label for="clear">Pied de pilote <output id="clear-o">${nf1.format(S.boat.clearance)} m</output></label>
      <input type="range" id="clear" min="0.3" max="3" step="0.1" value="${S.boat.clearance}">
      <span class="help">La route garde au moins tirant d’eau plus pied de pilote à marée basse, sauf aux abords des ports où la marée décide.</span></div>
    <div class="field"><label class="switch" for="genn">Gennaker à bord <input type="checkbox" id="genn" ${S.boat.gennaker ? 'checked' : ''}></label></div>

    <h3 class="section-title">Limites</h3>
    <div class="field"><label for="maxw">Vent moyen maximum <output id="maxw-o">${S.limits.maxWind} nœuds</output></label>
      <input type="range" id="maxw" min="12" max="35" step="1" value="${S.limits.maxWind}">
      <span class="help">Au-delà, la route évite la zone ou l’heure. Les rafales sont acceptées jusqu’à 12 nœuds de plus.</span></div>
    <div class="field"><label for="maxs">Hauteur de vagues maximum <output id="maxs-o">${nf1.format(S.limits.maxWave)} m</output></label>
      <input type="range" id="maxs" min="0.5" max="4" step="0.5" value="${S.limits.maxWave}"></div>
    <div class="field"><label for="coast">Distance minimale à la côte <output id="coast-o">${nf1.format(S.limits.coastNm)} mille</output></label>
      <input type="range" id="coast" min="0.1" max="2" step="0.1" value="${S.limits.coastNm}">
      <span class="help">La bande bleue sur la carte montre cette marge. Elle est levée près du départ et de l’arrivée.</span></div>

    <h3 class="section-title">Moteur</h3>
    <div class="field"><label class="switch" for="mot">Utiliser le moteur <input type="checkbox" id="mot" ${S.limits.motor.on ? 'checked' : ''}></label>
      <span class="help">Pour sortir du port et y entrer (le premier et le dernier mille), et quand le vent tombe. Près des ports, Penon ne propose jamais le gennaker.</span></div>
    <div class="field"><label for="motb">Si le bateau avance à moins de <output id="motb-o">${S.limits.motor.below} nœuds</output></label>
      <input type="range" id="motb" min="1.5" max="5" step="0.5" value="${S.limits.motor.below}"></div>
    <div class="field"><label for="mots">Vitesse au moteur <output id="mots-o">${S.limits.motor.speed} nœuds</output></label>
      <input type="range" id="mots" min="4" max="8" step="0.5" value="${S.limits.motor.speed}"></div>

    <h3 class="section-title">Compas</h3>
    <div class="field"><label class="switch" for="dauto">Déclinaison calculée automatiquement <input type="checkbox" id="dauto" ${S.declination.auto ? 'checked' : ''}></label>
      <span class="help">Ici : ${nf1.format(Math.abs(auto))}° ${auto >= 0 ? 'Est' : 'Ouest'} (modèle magnétique mondial WMM 2025). La déviation propre à ton compas n’est pas prise en compte.</span></div>
    <div class="field" id="dman" ${S.declination.auto ? 'hidden' : ''}><label for="dval">Déclinaison de ta carte, en degrés (Est positif)</label>
      <input class="search" type="number" id="dval" inputmode="decimal" step="0.1" min="-10" max="10" value="${S.declination.value}"></div>

    <div class="btn-row"><button class="btn wide" type="button" id="reset">Revenir aux réglages de départ</button></div>

    <h3 class="section-title">À propos</h3>
    <div class="about">
      <p>Penon calcule une route à la voile entre deux points, avec les caps à suivre et les réglages de voile, pour un monocoque de croisière de 11 à 13 mètres. Ses vitesses viennent d’une polaire type, pas de celle de ton bateau.</p>
      <p>Tout reste sur ce téléphone. Pour la météo, seules les coordonnées de la zone sont envoyées à Open-Meteo. Les balises viennent d’OpenSeaMap.</p>
      <p>Penon ne remplace ni une carte marine officielle à jour, ni le bulletin météo marine, ni l’annuaire des marées. Les courants viennent d’un modèle à maille de 8 km, peu précis près des côtes.</p>
      <p>Profondeurs : EMODnet Bathymetry (coordonné par le Shom), grille d’environ 115 m rapportée aux plus basses mers astronomiques. Penon garde la valeur la moins profonde de chaque case et de ses voisines, mais une roche isolée peut manquer.</p>
    <p>Sources : vent, vagues et courants <a href="https://open-meteo.com" target="_blank" rel="noopener">Open-Meteo</a> (CC BY 4.0) ; balises <a href="https://www.openseamap.org" target="_blank" rel="noopener">OpenSeaMap</a> (CC BY-SA) ; côtes de France IGN Admin Express via france-geojson (Licence Ouverte) ; autres côtes Natural Earth ; ports UN/LOCODE ; déclinaison WMM 2025 (NOAA, BGS) ; profondeurs EMODnet Bathymetry (CC BY 4.0).</p>
    </div>
  `);
  const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
  const changed = () => { saveSettings(S); if (state.result) state.stale = true; chart.redraw(); };
  document.querySelectorAll('input[name="len"]').forEach((i) => (i.onchange = () => { S.boat.length = +i.value; changed(); }));
  document.querySelectorAll('input[name="reefs"]').forEach((i) => (i.onchange = () => { S.boat.reefs = +i.value; $('reef-guide').innerHTML = reefGuide(S.boat.reefs); changed(); }));
  on('genn', 'change', (e) => { S.boat.gennaker = e.target.checked; changed(); });
  const slider = (id, set, fmt) => on(id, 'input', (e) => { set(+e.target.value); $(`${id}-o`).textContent = fmt(+e.target.value); changed(); });
  slider('maxw', (v) => (S.limits.maxWind = v), (v) => `${v} nœuds`);
  slider('draft', (v) => { S.boat.draft = v; S.boat.draftAsked = true; }, (v) => `${nf1.format(v)} m`);
  slider('clear', (v) => { S.boat.clearance = v; S.boat.draftAsked = true; }, (v) => `${nf1.format(v)} m`);
  slider('maxs', (v) => (S.limits.maxWave = v), (v) => `${nf1.format(v)} m`);
  slider('coast', (v) => (S.limits.coastNm = v), (v) => `${nf1.format(v)} mille`);
  slider('motb', (v) => (S.limits.motor.below = v), (v) => `${nf1.format(v)} nœuds`);
  slider('mots', (v) => (S.limits.motor.speed = v), (v) => `${nf1.format(v)} nœuds`);
  on('mot', 'change', (e) => { S.limits.motor.on = e.target.checked; changed(); });
  on('dauto', 'change', (e) => { S.declination.auto = e.target.checked; $('dman').hidden = e.target.checked; changed(); });
  on('dval', 'change', (e) => { const v = parseFloat(String(e.target.value).replace(',', '.')); if (!Number.isNaN(v)) { S.declination.value = Math.max(-10, Math.min(10, v)); changed(); } });
  on('reset', 'click', () => { state.settings = structuredClone(DEFAULTS); saveSettings(state.settings); if (state.result) state.stale = true; chart.redraw(); openSettings(); toast('Réglages de départ rétablis.'); });
}

/** Asks the draft and the under-keel clearance (first route, or from the planning form). */
function askBoat(then) {
  const B = state.settings.boat;
  openPanel('Ton bateau', `
    <p class="muted" style="margin-top:14px">Penon ne fait passer la route que là où il reste assez d’eau à marée basse (zéro des cartes) : ton tirant d’eau plus le pied de pilote que tu veux garder.</p>
    <div class="field"><label for="ab-draft">Tirant d’eau <output id="ab-draft-o">${nf1.format(B.draft)} m</output></label>
      <input type="range" id="ab-draft" min="0.8" max="3.5" step="0.1" value="${B.draft}"></div>
    <div class="field"><label for="ab-clear">Pied de pilote <output id="ab-clear-o">${nf1.format(B.clearance)} m</output></label>
      <input type="range" id="ab-clear" min="0.3" max="3" step="0.1" value="${B.clearance}">
      <span class="help">L’eau que tu veux garder sous la quille. Prends plus large par mer formée.</span></div>
    <p class="facts" id="ab-sum">Il te faudra au moins ${nf1.format(B.draft + B.clearance)} m d’eau.</p>
    <div class="btn-row"><button class="btn btn-primary wide" type="button" id="ab-ok">${then ? 'Enregistrer et calculer' : 'Enregistrer'}</button></div>
  `);
  let draft = B.draft, clear = B.clearance;
  const upd = () => { $('ab-sum').textContent = `Il te faudra au moins ${nf1.format(draft + clear)} m d’eau.`; };
  $('ab-draft').oninput = (e) => { draft = +e.target.value; $('ab-draft-o').textContent = `${nf1.format(draft)} m`; upd(); };
  $('ab-clear').oninput = (e) => { clear = +e.target.value; $('ab-clear-o').textContent = `${nf1.format(clear)} m`; upd(); };
  $('ab-ok').onclick = () => {
    const changed = draft !== B.draft || clear !== B.clearance;
    Object.assign(B, { draft, clearance: clear, draftAsked: true });
    saveSettings(state.settings);
    chart.redraw();
    closePanel();
    if (then) then();
    else if (changed && state.result) computeRoute({ noFit: true });
    else render();
  };
}

/** Lets him pick the wind model; recalculates the route if there is one. */
function chooseModel() {
  const cur = state.settings.weatherModel;
  openPanel('Modèle météo', `
    <p class="muted small" style="margin-top:14px">Le modèle choisi sert au vent et aux rafales. Changer de modèle permet de comparer les prévisions : si elles divergent beaucoup, la météo est incertaine.</p>
    <ul class="list models">${MODELS.map((m) => `<li><button type="button" data-model="${m.id}" aria-pressed="${m.id === cur}">
      <span><span class="model-name">${esc(m.name)}</span> <span class="small muted">${esc(m.by)}</span><span class="model-detail">${esc(m.detail)}</span></span>
      <span class="meta">${m.id === cur ? '<span class="tick" aria-hidden="true">✓</span>' : `${m.days} jours`}</span>
    </button></li>`).join('')}</ul>`);
  document.querySelectorAll('[data-model]').forEach((b) => (b.onclick = () => {
    const id = b.dataset.model;
    closePanel();
    if (id === state.settings.weatherModel) return;
    state.settings.weatherModel = id;
    saveSettings(state.settings);
    if (state.result || state.error) computeRoute({ noFit: true });
    else render();
  }));
}

/** Table of the wind strengths at which Penon takes each reef. */
function reefGuide(reefs) {
  const cols = reefs >= 3 ? [0, 1, 2] : [0, 1];
  return `<table class="reef-table">
    <caption>Quand Penon fait prendre un ris (vent réel moyen, en nœuds)</caption>
    <thead><tr><th scope="col">Allure</th>${cols.map((c) => `<th scope="col">${c + 1}<sup>${c ? 'e' : 'er'}</sup> ris</th>`).join('')}</tr></thead>
    <tbody>${REEF_STEPS.map((s) => `<tr><th scope="row">${esc(s.label)}</th>${cols.map((c) => `<td>${s.wind[c]}</td>`).join('')}</tr>`).join('')}</tbody>
  </table>
  <span class="help">Les rafales comptent aussi : si elles dépassent le vent moyen de plus de ${GUST_MARGIN} nœuds, Penon réduit plus tôt. ${reefs < 3 ? 'Au-delà du 2<sup>e</sup> ris, il fait rouler davantage le génois.' : ''} Chaque prise de ris apparaît dans la feuille de route.</span>`;
}

/* ---------- panel and toast ---------- */
let lastFocus = null;
function openPanel(title, html) {
  lastFocus = document.activeElement;
  $('panel-title').textContent = title;
  $('panel-body').innerHTML = html;
  $('panel').hidden = false;
  $('panel-close').focus();
}
function closePanel() {
  $('panel').hidden = true;
  if (state.result && state.stale) render();
  lastFocus?.focus?.();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('panel').hidden) closePanel(); });

let toastTimer = null;
function toast(msg, action, fn) {
  const t = $('toast');
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
  t.hidden = false;
  if (action) t.querySelector('button').onclick = () => { t.hidden = true; fn(); };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 7000 : 3500);
}

/* ---------- at sea ---------- */
let navWatch = null, wakeLock = null, lastFix = null, navTimer = null, follow = true;

async function startNav() {
  if (!state.result) return;
  $('sheet').hidden = true;
  $('nav').hidden = false;
  follow = true;
  renderNav();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not available */ }
  if (!navigator.geolocation) { renderNav('La localisation n’est pas disponible sur cet appareil.'); return; }
  navWatch = navigator.geolocation.watchPosition((pos) => { lastFix = pos; renderNav(); }, (err) => {
    renderNav(err.code === 1 ? 'Localisation refusée. Autorise-la pour Penon dans les réglages de l’iPhone (Confidentialité, Service de localisation).' : 'Position GPS introuvable pour l’instant.');
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
  navTimer = setInterval(() => renderNav(), 5000);
  map.on('dragstart', stopFollow);
}
function stopFollow() { follow = false; }
function stopNav() {
  if (navWatch !== null) navigator.geolocation.clearWatch(navWatch);
  navWatch = null; clearInterval(navTimer); lastFix = null;
  wakeLock?.release?.(); wakeLock = null;
  map.off('dragstart', stopFollow);
  layers.gps.clearLayers();
  $('nav').hidden = true;
  $('sheet').hidden = false;
}
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && !$('nav').hidden && !wakeLock) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
  }
});

/** Where we are along the planned track. */
function locate(pos) {
  const tr = state.result.track;
  const proj = makeProj(pos.lat, pos.lon);
  let best = null;
  for (let i = 0; i < tr.length - 1; i++) {
    const a = proj.toXY(tr[i].lat, tr[i].lon), b = proj.toXY(tr[i + 1].lat, tr[i + 1].lon);
    const dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy || 1e-9;
    let f = -(a.x * dx + a.y * dy) / L2;
    f = Math.max(0, Math.min(1, f));
    const px = a.x + dx * f, py = a.y + dy * f;
    const d = Math.hypot(px, py);
    if (!best || d < best.d) {
      const side = Math.sign(dx * (0 - a.y) - dy * (0 - a.x)); // >0: we are left of the track
      best = { d, i, f, side, dist: tr[i].dist + (tr[i + 1].dist - tr[i].dist) * f, t: tr[i].t + (tr[i + 1].t - tr[i].t) * f };
    }
  }
  return best;
}

function renderNav(msg) {
  const box = $('nav');
  const r = state.result;
  let html = '';
  if (!lastFix) {
    html = `<p class="nav-next">${esc(msg || 'En attente de la position GPS…')}</p>`;
  } else {
    const c = lastFix.coords;
    const pos = { lat: c.latitude, lon: c.longitude };
    const at = locate(pos);
    const tr = r.track[at.i];
    const next = r.kps.find((k) => k.manoeuvre && k.dist > at.dist + 0.02) || r.kps[r.kps.length - 1];
    const toNext = Math.max(0, next.dist - at.dist);
    const sog = c.speed != null && c.speed >= 0 ? c.speed * 1.94384 : null;
    const minutes = sog && sog > 1 ? (toNext / sog) * 60 : (next.t - at.t) / 60e3;
    const decl = state.settings.declination.auto ? declination(pos.lat, pos.lon) : state.settings.declination.value;
    const capMag = (tr.hdg - decl + 360) % 360;
    const ahead = (Date.now() - at.t) / 60e3; // positive: behind plan
    const eta = Date.now() + (r.arr - at.t);
    const xte = at.d;
    const xteSide = at.side > 0 ? 'à gauche' : 'à droite';
    const xPos = 50 + Math.max(-45, Math.min(45, (at.side > 0 ? -1 : 1) * xte * 90));
    const leg = r.kps.filter((k) => k.dist <= at.dist + 0.01).pop() || r.kps[0];
    html = `
      <p class="nav-next">Prochaine manœuvre<strong>${esc(next.title)}</strong>dans ${nm(toNext)}, ${minutes < 90 ? `environ ${Math.max(1, Math.round(minutes))} min` : `vers ${fmtTime(Date.now() + minutes * 60e3)}`}</p>
      <div class="nav-head">
        <div class="nav-cap">${deg(capMag)}<small>cap compas à suivre</small></div>
      </div>
      <div class="xte" aria-hidden="true"><i style="left:calc(${xPos}% - 2px)"></i></div>
      <p class="small" style="margin:0;color:var(--inst-dim)">${xte < 0.05 ? 'Sur la route prévue' : `${nm(xte)} ${xteSide} de la route prévue`}</p>
      ${xte > 1 ? `<p class="note">Tu t’es écarté de la route de ${nm(xte)}. Le cap affiché est celui du plan : vérifie ta position sur la carte.</p>` : ''}
      <div class="inst-grid two" style="margin-top:12px">
        <div class="inst"><span class="inst-label">Vitesse fond</span><span class="inst-val">${sog != null ? nf1.format(sog) : '–'}<span class="inst-unit">nd</span></span><span class="inst-note">prévu ${nf1.format(tr.sog || 0)} nœuds</span></div>
        <div class="inst"><span class="inst-label">Cap fond GPS</span><span class="inst-val">${c.heading != null && !Number.isNaN(c.heading) && sog > 0.5 ? deg(c.heading) : '–'}</span><span class="inst-note">prévu ${deg(tr.cog)}</span></div>
        <div class="inst"><span class="inst-label">Arrivée prévue</span><span class="inst-val">${fmtTime(eta)}</span><span class="inst-note">${Math.abs(ahead) < 5 ? 'dans les temps' : ahead > 0 ? `${fmtDur(ahead / 60)} de retard` : `${fmtDur(-ahead / 60)} d’avance`}</span></div>
        <div class="inst"><span class="inst-label">Reste</span><span class="inst-val">${nm(Math.max(0, r.summary.dist - at.dist)).replace(' M', '')}<span class="inst-unit">M</span></span><span class="inst-note">précision GPS ${nf0.format(c.accuracy)} m</span></div>
      </div>
      <p class="nav-sails">${esc(leg.sails)}. ${esc(leg.motor ? 'Au moteur' : `${leg.allure}, ${sideOf(leg.twa)} amures`)}.</p>`;
    layers.gps.clearLayers();
    L.marker([pos.lat, pos.lon], { icon: L.divIcon({ className: '', html: '<div class="gps-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), interactive: false }).addTo(layers.gps);
    if (follow) panVisible([pos.lat, pos.lon]);
  }
  box.innerHTML = `${html}<div class="btn-row"><button class="btn" type="button" id="nav-center">Recentrer</button><button class="btn" type="button" id="nav-quit">Quitter le suivi</button></div>`;
  $('nav-quit').onclick = stopNav;
  $('nav-center').onclick = () => { follow = true; if (lastFix) panVisible([lastFix.coords.latitude, lastFix.coords.longitude]); };
}

/** Pans so that a point sits in the middle of the map area left visible above the panel. */
function panVisible(ll) {
  const panel = $('nav');
  const cover = innerWidth >= 700 ? 0 : panel.offsetHeight;
  const p = map.project(ll, map.getZoom());
  p.y += cover / 2;
  map.panTo(map.unproject(p, map.getZoom()), { animate: true });
}

/* ---------- offline seamarks along the route ---------- */
function prefetchSeamarks() {
  if (!navigator.onLine || !state.result) return;
  const tiles = new Set();
  const tr = state.result.track;
  for (let z = 10; z <= 14; z++) {
    const n = 2 ** z;
    for (const s of tr) {
      const x = Math.floor(((s.lon + 180) / 360) * n);
      const sn = Math.sin((s.lat * Math.PI) / 180);
      const y = Math.floor((0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI)) * n);
      tiles.add(`${z}/${x}/${y}`);
      if (z <= 12) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) tiles.add(`${z}/${x + dx}/${y + dy}`);
    }
  }
  const list = [...tiles].slice(0, 320);
  let i = 0;
  const next = () => {
    if (i >= list.length) return;
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.onload = img.onerror = () => setTimeout(next, 60);
    img.src = `https://tiles.openseamap.org/seamark/${list[i++]}.png`;
  };
  for (let k = 0; k < 3; k++) next();
}

// small helper for tests and debugging
window.__penon = { state, bearing };
Object.defineProperty(window, "__penonMap", { get: () => map });
