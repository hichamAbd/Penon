// Turns the simulated track into the key points of the sailing plan.
import { sailPlan, sameSails, sailSummary, describeMain, describeGenoa, trimTips, allure, apparent } from './polar.js';
import { declination, decimalYear } from './magvar.js';
import { TIDAL_PASSAGES, TIDE_NOTE } from './zones.js';
import { distNm } from './geo.js';
import { summarize } from './router.js';

const fmtDepth = (code) => (code >= 201 ? 'plus de 20 m' : code === 0 ? '0 m (ça découvre)' : `${(code / 10).toFixed(1).replace('.', ',')} m`);

/** Shallowest water near the departure, near the arrival and on the rest of the route. */
function depthCheck(S, settings) {
  const need = Math.round(((settings.boat.draft || 0) + (settings.boat.clearance || 0)) * 10);
  const A = S[0], B = S[S.length - 1];
  const m = { start: 255, end: 255, '': 255 };
  const shallowLen = { start: 0, end: 0 };
  for (let i = 0; i < S.length - 1; i++) {
    const s = S[i];
    if (s.depth == null || s.depth === 255) continue;
    const z = s.zone || '';
    if (!z) { m[''] = Math.min(m[''], s.depth); continue; }
    // the harbour itself and its first half mile are finer than the depth grid (about 115 m): left to the chart
    if (distNm(s, z === 'start' ? A : B) < 0.5) continue;
    if (s.depth < need) shallowLen[z] += S[i + 1].dist - s.dist;
    m[z] = Math.min(m[z], s.depth);
  }
  // a single shallow cell next to the channel is noise; warn when it lasts a little
  if (shallowLen.start < 0.2) m.start = Math.max(m.start, need);
  if (shallowLen.end < 0.2) m.end = Math.max(m.end, need);
  const needTxt = fmtDepth(need);
  const note = (code, where) => {
    if (code === 255 || code >= need) return null;
    if (code === 0) return `${where} découvre par endroits à marée basse d’après la carte des profondeurs (il te faut ${needTxt} d’eau). Vérifie sur la carte marine et passe avec assez de marée (annuaire des marées).`;
    return `${where} : ${fmtDepth(code)} d’eau à marée basse par endroits d’après la carte des profondeurs, il te faut ${needTxt}. Vérifie sur la carte marine et passe avec au moins ${fmtDepth(need - code).replace(' m', '\u00a0m')} de marée (annuaire des marées).`;
  };
  return {
    need, min: m[''], minStart: m.start, minEnd: m.end,
    startNote: note(m.start, 'Le chenal de sortie'),
    endNote: note(m.end, 'Le chenal d’arrivée'),
  };
}

const MANOEUVRES = new Set(['depart', 'virement', 'empannage', 'moteur', 'voiles', 'reglage', 'passage', 'via', 'arrivee']);

function sailChange(a, b) {
  const parts = [];
  if (a.motor !== b.motor) return parts;
  if (b.reef > a.reef) parts.push(b.reef - a.reef === 1 ? (b.reef === 1 ? 'prendre 1 ris' : `prendre le ${b.reef}e ris`) : `prendre ${b.reef} ris`);
  if (b.reef < a.reef) parts.push(b.reef === 0 ? 'larguer le ris' : `revenir à ${b.reef} ris`);
  if (b.gennaker && !a.gennaker) parts.push('envoyer le gennaker');
  if (!b.gennaker && a.gennaker) parts.push(b.genoa >= 100 ? 'affaler le gennaker, dérouler le génois' : `affaler le gennaker, génois à ${b.genoa} %`);
  else if (!b.gennaker && b.genoa !== a.genoa) parts.push(b.genoa > a.genoa ? (b.genoa >= 100 ? 'dérouler le génois en entier' : `dérouler le génois à ${b.genoa} %`) : `rouler le génois à ${b.genoa} %`);
  return parts;
}

function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function details(s, boat, plan, t) {
  const decl = declination(s.lat, s.lon, decimalYear(new Date(t)));
  const ap = apparent(s.twa, s.tws, s.stw || 0);
  return {
    t, lat: s.lat, lon: s.lon,
    hdgTrue: s.hdg, hdgMag: (s.hdg - decl + 360) % 360, decl,
    cog: s.cog, sog: s.sog, stw: s.stw,
    tws: s.tws, twd: s.twd, gust: s.gust, twa: s.twa,
    side: s.twa >= 0 ? 'tribord' : 'bâbord',
    aws: ap.aws, awa: ap.awa,
    allure: plan.motor ? 'Au moteur' : allure(s.twa),
    motor: plan.motor, wave: s.wave || 0, cur: s.cur || 0, curDir: s.curDir || 0,
    plan, sails: sailSummary(plan), main: describeMain(plan), genoa: describeGenoa(plan),
    tips: trimTips(s.twa, s.tws, s.wave || 0, plan),
    approx: !!s.approx,
  };
}

/** Key points and summary for a routed track. */
export function buildPlan(r, settings) {
  const S = r.samples, boat = settings.boat;
  // no switching the engine on and off every few minutes
  const motor = S.map((s) => !!s.motor);
  const runs = [];
  for (let i = 0; i < S.length - 1;) {
    let j = i;
    while (j < S.length - 1 && motor[j] === motor[i]) j++;
    runs.push([i, j, motor[i]]);
    i = j;
  }
  for (let n = 1; n < runs.length - 1; n++) {
    const [i, j, m] = runs[n];
    const dur = S[j].t - S[i].t;
    if (!m && runs[n - 1][2] && runs[n + 1][2] && dur < 25 * 60e3) for (let q = i; q < j; q++) motor[q] = true;
  }
  for (let n = 0; n < runs.length; n++) {
    const [i, j, m] = runs[n];
    if (m && S[j].t - S[i].t < 8 * 60e3 && n > 0 && n < runs.length - 1 && !motor[runs[n - 1][0]] && !motor[runs[n + 1][0]]) for (let q = i; q < j; q++) motor[q] = false;
  }
  motor[S.length - 1] = motor[S.length - 2] ?? motor[S.length - 1];
  const plainBoat = { ...boat, gennaker: false };
  const plans = S.map((s, i) => sailPlan(s.twa, s.tws, s.gust, s.noGenn ? plainBoat : boat, motor[i]));
  const kps = [];

  // sail plan that the crew actually follows: no back and forth for short gusts
  const total = S[S.length - 1].dist, tEnd = S[S.length - 1].t;
  const eff = new Array(S.length);
  const changed = new Set();
  let cur = plans[0];
  eff[0] = cur;
  for (let i = 1; i < S.length; i++) {
    const pl = plans[i];
    if (!sameSails(pl, cur)) {
      if (pl.motor !== cur.motor) { cur = pl; changed.add(i); }
      // nearing the harbour: the gennaker comes down now, not after a while
      else if (cur.gennaker && !pl.gennaker && S[i].noGenn) { cur = pl; changed.add(i); }
      else {
        let j = i;
        while (j < S.length - 1 && sameSails(plans[j], pl)) j++;
        const dur = S[j].t - S[i].t;
        const reducing = pl.reef > cur.reef || (cur.gennaker && !pl.gennaker) || (!pl.gennaker && pl.genoa < cur.genoa);
        if (dur >= (reducing ? 20 : 45) * 60e3 || (j >= S.length - 1 && dur >= 10 * 60e3)) { cur = pl; changed.add(i); }
      }
    }
    eff[i] = cur;
  }
  const near = (i) => S[i].dist < 0.25 || S[i].dist > total - 0.25 || tEnd - S[i].t < 4 * 60e3;

  const events = [];
  let startIdx = 0;
  const viaSet = new Set(r.viaIdx || []);
  const inside = new Set();
  let prevPlan = eff[0];
  for (let i = 1; i < S.length - 1; i++) {
    const p = S[i - 1], s = S[i];
    const parts = [];
    let type = null;
    if (viaSet.has(i)) { type = 'via'; parts.push('point de passage'); }
    if (motor[i - 1] && !motor[i]) { type = type || 'voiles'; parts.push('envoyer les voiles, couper le moteur'); }
    else if (!motor[i - 1] && motor[i]) {
      type = type || 'moteur';
      const arriving = r.toPort && total - s.dist < 3;
      parts.push(arriving ? 'approche du port au moteur, affaler les voiles' : 'affaler, moteur en route');
    }
    else if (!motor[i] && p.k !== s.k && p.k !== 2 && s.k !== 2) {
      const gybe = Math.abs(s.twa) >= 90;
      type = type || (gybe ? 'empannage' : 'virement');
      parts.push(gybe ? 'empannage' : 'virement de bord');
    }
    if (changed.has(i) && !eff[i].motor && !prevPlan.motor) {
      const ch = sailChange(prevPlan, eff[i]);
      if (ch.length) { type = type || 'reglage'; parts.push(...ch); }
    }
    prevPlan = eff[i];
    if (type && type !== 'via' && near(i)) {
      if (S[i].dist < 0.25) startIdx = i;
      continue;
    }
    if (type) events.push([type, cap(parts.join(', ')), i]);
    for (const z of TIDAL_PASSAGES) {
      const d = distNm(s, z);
      if (d < z.r && !inside.has(z.name)) {
        inside.add(z.name);
        events.push(['passage', z.name, i, { note: z.note ? `${z.note} ${TIDE_NOTE}` : TIDE_NOTE }]);
      } else if (d > z.r + 1) inside.delete(z.name);
    }
  }
  const addAt = (type, title, i, extra = {}) => {
    const s = S[i];
    kps.push({ type, title, idx: i, dist: s.dist, ...details(s, boat, eff[i], s.t), ...extra });
  };
  addAt('depart', motor[startIdx] ? 'Départ au moteur' : 'Départ', startIdx, { t: S[0].t, lat: S[0].lat, lon: S[0].lon, dist: 0 });
  for (const [type, title, i, extra] of events) addAt(type, title, i, extra);
  const last = S.length - 1;
  const endMotor = motor[Math.max(0, last - 1)];
  kps.push({ type: 'arrivee', title: endMotor ? 'Arrivée au moteur' : 'Arrivée', idx: last, dist: S[last].dist, ...details(S[Math.max(0, last - 1)], boat, eff[Math.max(0, last - 1)], S[last].t), lat: S[last].lat, lon: S[last].lon });


  // a point every full hour, unless a manoeuvre is close by
  const t0 = S[0].t, t1 = S[S.length - 1].t;
  let H = Math.ceil(t0 / 3600e3) * 3600e3;
  let j = 0;
  const hourly = [];
  for (; H < t1; H += 3600e3) {
    while (j < S.length - 2 && S[j + 1].t <= H) j++;
    if (kps.some((k) => Math.abs(k.t - H) < 12 * 60e3)) continue;
    const a = S[j], b = S[j + 1];
    const f = b.t > a.t ? (H - a.t) / (b.t - a.t) : 0;
    const s = { ...a, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, dist: a.dist + (b.dist - a.dist) * f };
    hourly.push({ type: 'heure', title: `Point de ${new Date(H).getHours()} h`, idx: j, dist: s.dist, ...details(s, boat, eff[j], H) });
  }
  const dc = depthCheck(S, settings);
  const dep = kps.find((k) => k.type === 'depart'), arr = kps.find((k) => k.type === 'arrivee');
  if (dc.startNote && dep) dep.note = dep.note ? `${dep.note} ${dc.startNote}` : dc.startNote;
  if (dc.endNote && arr) arr.note = arr.note ? `${arr.note} ${dc.endNote}` : dc.endNote;
  const all = kps.concat(hourly).sort((a, b) => a.t - b.t || a.dist - b.dist);
  let num = 0;
  all.forEach((k, n) => {
    k.n = n + 1;
    k.manoeuvre = MANOEUVRES.has(k.type);
    if (k.manoeuvre) k.num = ++num;
    const nxt = all[n + 1];
    k.toNext = nxt ? nxt.dist - k.dist : 0;
  });
  return { kps: all, summary: { ...summarize(S), depthMin: dc.min, depthNeed: dc.need, tideStart: !!dc.startNote, tideEnd: !!dc.endNote } };
}
