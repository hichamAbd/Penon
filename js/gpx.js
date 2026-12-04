// GPX 1.1 export: the route (turning points) and the key points as waypoints.
const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

export function toGPX(plan) {
  const iso = (t) => new Date(t).toISOString();
  const r = plan.result;
  const name = `${plan.A.name} vers ${plan.B.name}`;
  const wpts = r.kps.filter((k) => k.manoeuvre).map((k) =>
    `  <wpt lat="${k.lat.toFixed(6)}" lon="${k.lon.toFixed(6)}"><time>${iso(k.t)}</time><name>${esc(`${String(k.n).padStart(2, '0')} ${k.title}`)}</name>` +
    `<desc>${esc(`Cap compas ${Math.round(k.hdgMag)}°, ${k.allure}, ${k.sails}`)}</desc></wpt>`).join('\n');
  const rtepts = r.poly.map((p, i) => `    <rtept lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><name>${i === 0 ? 'Départ' : i === r.poly.length - 1 ? 'Arrivée' : `P${i}`}</name></rtept>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Penon" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${esc(name)}</name><time>${iso(Date.now())}</time></metadata>
${wpts}
  <rte>
    <name>${esc(name)}</name>
${rtepts}
  </rte>
</gpx>
`;
}
