// Boat speed and sail advice for a 11–13 m cruising monohull.
// The polar is a generic table for a 12 m cruiser, scaled by sqrt(length / 12).

const TWA = [0, 30, 36, 40, 45, 52, 60, 75, 90, 110, 120, 135, 150, 165, 180];
const TWS = [0, 4, 6, 8, 10, 12, 14, 16, 20, 25, 30, 35, 40];
const SPEED = [
  // one row per wind speed, one value per wind angle
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 1.6, 2.2, 2.8, 3.2, 3.6, 4.0, 4.2, 4.1, 3.9, 3.5, 3.0, 2.6, 2.3],
  [0, 0, 2.6, 3.4, 4.1, 4.6, 5.0, 5.4, 5.6, 5.6, 5.4, 5.0, 4.4, 3.9, 3.5],
  [0, 0, 3.4, 4.3, 5.0, 5.5, 5.9, 6.3, 6.5, 6.5, 6.4, 6.0, 5.4, 4.9, 4.5],
  [0, 0, 4.0, 4.9, 5.6, 6.1, 6.5, 6.9, 7.0, 7.1, 7.0, 6.7, 6.2, 5.7, 5.3],
  [0, 0, 4.4, 5.3, 6.0, 6.5, 6.9, 7.2, 7.4, 7.5, 7.5, 7.2, 6.8, 6.3, 5.9],
  [0, 0, 4.7, 5.6, 6.3, 6.8, 7.1, 7.4, 7.6, 7.8, 7.9, 7.7, 7.3, 6.8, 6.4],
  [0, 0, 4.9, 5.8, 6.5, 6.9, 7.3, 7.6, 7.8, 8.0, 8.2, 8.1, 7.8, 7.3, 6.9],
  [0, 0, 5.0, 5.9, 6.6, 7.0, 7.4, 7.8, 8.0, 8.3, 8.6, 8.7, 8.5, 8.0, 7.6],
  [0, 0, 4.8, 5.7, 6.4, 6.9, 7.3, 7.8, 8.1, 8.5, 8.9, 9.2, 9.1, 8.6, 8.1],
  [0, 0, 4.3, 5.2, 6.0, 6.6, 7.1, 7.6, 8.0, 8.5, 9.0, 9.5, 9.6, 9.0, 8.4],
  [0, 0, 3.6, 4.5, 5.3, 5.9, 6.5, 7.2, 7.6, 8.2, 8.8, 9.3, 9.4, 8.8, 8.0],
  [0, 0, 2.8, 3.6, 4.4, 5.0, 5.6, 6.4, 7.0, 7.6, 8.2, 8.6, 8.6, 8.0, 7.2],
];

function bracket(arr, v) {
  if (v <= arr[0]) return [0, 0, 0];
  const n = arr.length - 1;
  if (v >= arr[n]) return [n, n, 0];
  let i = 0;
  while (arr[i + 1] < v) i++;
  return [i, i + 1, (v - arr[i]) / (arr[i + 1] - arr[i])];
}

export const MIN_TWA = 38;

/** Wind (kn) at which a reef is taken, by point of sail: 1st, 2nd, 3rd reef. */
export const REEF_STEPS = [
  { label: 'Près et bon plein', upTo: 70, wind: [16, 21, 27] },
  { label: 'Travers et largue', upTo: 120, wind: [19, 24, 30] },
  { label: 'Grand largue et vent arrière', upTo: 181, wind: [22, 27, 33] },
];
/** Gusts count once they are this much above the mean wind. */
export const GUST_MARGIN = 6;

/** Boat speed through the water (knots) under sail. */
export function boatSpeed(twa, tws, boat) {
  const a = Math.abs(twa);
  if (a < MIN_TWA) return 0;
  const [i0, i1, fi] = bracket(TWS, tws);
  const [j0, j1, fj] = bracket(TWA, a);
  const row = (i) => SPEED[i][j0] + (SPEED[i][j1] - SPEED[i][j0]) * fj;
  let v = row(i0) + (row(i1) - row(i0)) * fi;
  v *= Math.sqrt((boat.length || 12) / 12);
  if (boat.gennaker && useGennaker(a, tws, tws)) v *= tws < 12 ? 1.12 : 1.05;
  return v;
}

export function useGennaker(twa, tws, gust) {
  return twa >= 95 && twa <= 160 && tws <= 15 && gust <= 20;
}

/** Apparent wind from true wind angle/speed and boat speed. */
export function apparent(twa, tws, v) {
  const r = (Math.abs(twa) * Math.PI) / 180;
  const aws = Math.sqrt(tws * tws + v * v + 2 * tws * v * Math.cos(r));
  const awa = aws < 0.01 ? 0 : (Math.acos(Math.max(-1, Math.min(1, (tws * Math.cos(r) + v) / aws))) * 180) / Math.PI;
  return { aws, awa };
}

export function allure(twa) {
  const a = Math.abs(twa);
  if (a < 45) return 'Près serré';
  if (a < 52) return 'Près';
  if (a < 75) return 'Bon plein';
  if (a < 105) return 'Travers';
  if (a < 150) return 'Largue';
  if (a < 165) return 'Grand largue';
  return 'Vent arrière';
}

/**
 * Sail plan for the conditions.
 * Returns { motor, reef (0..3), genoa (% unrolled, 0 = furled), gennaker }.
 */
export function sailPlan(twa, tws, gust, boat, motor) {
  if (motor) return { motor: true, reef: 0, genoa: 0, gennaker: false, mainDown: true };
  const a = Math.abs(twa);
  const w = Math.max(tws, gust - GUST_MARGIN);
  const t = REEF_STEPS.find((s) => a < s.upTo).wind;
  let reef = w >= t[2] ? 3 : w >= t[1] ? 2 : w >= t[0] ? 1 : 0;
  const maxReef = boat.reefs || 2;
  reef = Math.min(reef, maxReef);
  const gennaker = !!boat.gennaker && useGennaker(a, tws, gust);
  const shift = a < 70 ? 0 : a < 120 ? 2 : 4;
  const steps = [[14, 100], [18, 85], [22, 70], [27, 55], [32, 40]];
  let genoa = 25;
  for (const [lim, pct] of steps) if (w < lim + shift) { genoa = pct; break; }
  if (gennaker) genoa = 0;
  return { motor: false, reef, genoa, gennaker, mainDown: false };
}

export function sameSails(a, b) {
  return a.motor === b.motor && a.reef === b.reef && a.genoa === b.genoa && a.gennaker === b.gennaker;
}

export function describeMain(p) {
  if (p.motor) return 'Affalée ou en appui';
  return ['Haute', '1 ris', '2 ris', '3 ris'][p.reef];
}

export function describeGenoa(p) {
  if (p.motor) return 'Roulé';
  if (p.gennaker) return 'Roulé, gennaker envoyé';
  if (p.genoa >= 100) return 'Déroulé en entier';
  return `Déroulé à ${p.genoa} %`;
}

/** Short summary of the sail plan, e.g. "1 ris, génois 85 %". */
export function sailSummary(p) {
  if (p.motor) return 'Au moteur';
  const main = ['GV haute', '1 ris', '2 ris', '3 ris'][p.reef];
  if (p.gennaker) return `${main}, gennaker`;
  return p.genoa >= 100 ? `${main}, génois plein` : `${main}, génois ${p.genoa} %`;
}

/** Two or three key trim tips for the point of sail. */
export function trimTips(twa, tws, waves, plan) {
  if (plan.motor) return ['Grand-voile affalée ou bordée au centre pour stabiliser', 'Surveille le régime et la température moteur'];
  const a = Math.abs(twa);
  const tips = [];
  if (a < 52) {
    tips.push('Écoutes bordées, penons du génois à l’horizontale');
    tips.push(tws < 10 ? 'Chariot légèrement au vent' : tws < 16 ? 'Chariot au centre' : 'Chariot sous le vent pour réduire la gîte');
    if (tws >= 15) tips.push('Pataras repris, bordure étarquée');
    else if (waves >= 1.5) tips.push('Choque un peu pour garder de la vitesse dans la mer');
  } else if (a < 75) {
    tips.push('Choque légèrement les écoutes');
    tips.push('Chariot un peu sous le vent');
    tips.push('Point de tire du génois un cran en arrière');
  } else if (a < 105) {
    tips.push('Choque jusqu’à ce que le guindant faseye, puis reborde un peu');
    tips.push('Chariot sous le vent, hale-bas repris');
  } else if (a < 150) {
    if (plan.gennaker) tips.push('Gennaker : écoute choquée jusqu’à ce que le guindant frémisse');
    else tips.push('Écoutes bien choquées');
    tips.push('Hale-bas repris pour tenir la bôme');
    if (tws >= 18) tips.push('Retenue de bôme en place');
  } else {
    tips.push('Retenue de bôme en place');
    tips.push(plan.gennaker ? 'Gennaker bien ouvert, barre douce' : 'Génois tangonné ou roulé');
    if (a > 165) tips.push('Évite le plein vent arrière : risque d’empannage');
  }
  return tips.slice(0, 3);
}
