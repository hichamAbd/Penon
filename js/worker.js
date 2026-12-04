// Runs the router away from the interface so the map stays smooth.
import { prepare, route, compare } from './router.js';
import { buildPlan } from './plan.js';

self.onmessage = (e) => {
  const { id, type, job } = e.data;
  try {
    if (type === 'route') {
      const G = prepare(job);
      const r = route(G, job.dep);
      if (!r.ok) { self.postMessage({ id, ok: false, reason: r.reason }); return; }
      r.toPort = !!job.points[job.points.length - 1].port;
      const plan = buildPlan(r, job.settings);
      const track = r.samples.map((s) => ({
        t: s.t, lat: s.lat, lon: s.lon, dist: s.dist, k: s.k, motor: s.motor, hdg: s.hdg, cog: s.cog,
        twa: s.twa, tws: s.tws, gust: s.gust, twd: s.twd, sog: s.sog,
      }));
      self.postMessage({ id, ok: true, poly: r.poly, track, kps: plan.kps, summary: plan.summary, dep: r.dep, arr: r.arr });
    } else if (type === 'compare') {
      const G = prepare({ ...job, coarse: true });
      compare(G, job.deps, (res) => self.postMessage({ id, partial: res }));
      self.postMessage({ id, done: true });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, reason: 'error', message: String(err && err.message || err) });
  }
};
