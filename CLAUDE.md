# Penon — notes for future sessions

Personal web app for Hicham (GitHub `hichamAbd`, not a developer, uses an iPhone, no Mac).
Live at https://hichamabd.github.io/Penon/ — published from the `gh-pages` branch (the only branch).
Listed on his Shelf (`hichamAbd/Shelf`, `js/apps.js`); update that entry if the name, purpose or address changes.

## Brief (from the interview, 4 Dec 2026)

Sailing passage planner for the French coasts. He picks A and B; the app proposes a route from the
wind forecast, with key points showing the compass heading and the sail settings: "le plan de navigation plus ses réglages".

Decisions:
- Area: all French coasts (Channel, Atlantic, Mediterranean, Corsica) plus Channel Islands.
- Boat: cruising monohull 11–13 m. Sails: mainsail with 2 or 3 reefs, furling genoa, gennaker (all user settings).
- Routing: automatic (weather routing, avoids land, tacks) and editable: drag a manoeuvre marker to make the route pass there (becomes a via point, undo toast).
- Harbours (asked by his sailing friend): when the departure/arrival is within 0.8 mile of a listed port, the boat is under engine for the first/last mile and through the exit/approach channel (if the engine setting is on), and the gennaker is never used within 2 miles of those ports (`PORT_MOTOR_NM`, `PORT_NO_GENNAKER_NM` in `js/router.js`; the gennaker comes down as soon as that zone starts, see `js/plan.js`).
- Depth (asked by his sailing friend after a route ran aground): EMODnet Bathymetry DTM (≈115 m, referred to LAT), built into
  `data/depth/` by the GitHub workflow `.github/workflows/depth.yml` + `tools/build_depth.py` (sessions cannot reach EMODnet, Actions can;
  re-run it from the Actions tab or by pushing a change to the script). 0.25° tiles of 240×240 bytes, zlib, read with
  `DecompressionStream` (`js/depth.js`). The app asks draft + under-keel clearance ("pied de pilote", panel "Ton bateau" before the first
  route, a row in the planning form, Réglages). Routing forbids water whose depth (widened by ~1 cell, `safe` in `js/router.js`) is under
  draft + clearance, except within `exitR` of departure/arrival where the tide decides: there the plan warns if the channel (beyond 0.5 mile
  from the port, at least 0.2 mile long) is too shallow at low tide. Harbour exits follow deep water when they can (weighted flood fill).
  Where tacking is impossible (a pass), the engine is allowed at 2.5× cost. The chart shades water too shallow for the boat (blue) and
  drying areas (green) from zoom 9. Tiles that fail to load count as unknown and the result says so.
- Priority: comfort and safety: avoids close-hauled and strong wind, user limits (max mean wind, max waves, min distance to coast), engine when the wind drops.
- Departure: he picks date/time; the app compares departures every 3 h over 3 days and suggests a better slot.
- Data sources (he accepted these outside servers): Open-Meteo forecast + marine API (no key; Windy's API costs 990 €/yr so it is only a "Voir sur Windy" link), OpenSeaMap seamark tiles. Nothing else leaves the phone.
- Wind model: chosen by him (`settings.weatherModel`, list `MODELS` in `js/weather.js`: Automatique/best_match, Météo-France seamless, AROME HD, ECMWF IFS, ICON, GFS, UKMO; ids checked in Open-Meteo's ForecastapiController.swift). Shown on the result with a "Changer de modèle" link and as a row in the planning form. Hours a model does not cover (nulls) are dropped. Waves/currents stay on Open-Meteo's default marine models.
- Tidal currents: included (Open-Meteo SMOC, 8 km grid) + alerts at known tidal passages (`js/zones.js`).
- A/B: tap on the map, built-in port list (offline), or GPS position. No online geocoding.
- At sea: plan, chart and forecast work offline; "Suivre en mer" mode with GPS, next manoeuvre, compass heading, cross-track error, wake lock.
- Storage: on the phone only (he chose this over the encrypted GitHub sync): settings in localStorage `penon.settings`, plans + current session in IndexedDB `penon`.
- Heading: compass heading (WMM 2025 declination, or manual value) big, true heading small.
- Key points: every manoeuvre (tack, gybe, reef, sail change, engine on/off, tidal passage, via) + one point per hour (hour points show a wind barb on the map).
- Trim advice level: sail plan + 2–3 key trim tips (not the full detail).
- Name: Penon (telltale). Language: French. Look: paper nautical chart for the map and sheet (Lora italic for place names, chart magenta route), dark "instrument" tiles with Fira Sans for numbers (port red / starboard green). Night = `prefers-color-scheme: dark` rendered as red light only.
- GPX export (routes + waypoints) for Navionics or a plotter.

## House rules (apply silently)

Light and dark follow the phone. No tracking, ads, accounts, cookies, CDNs: fonts and Leaflet are in the repo. CSP in `index.html`
allows only self (depth data included) + api.open-meteo.com + marine-api.open-meteo.com + tiles.openseamap.org. Works offline after first load.
Fewest permissions (geolocation only when he taps "Ma position" or "Suivre en mer"). Storage keys start with `penon`.
Public repo: no personal data. Plain HTML/CSS/JS, no build step.

## Files

- `index.html`, `css/app.css` — UI. Colours are CSS variables (day chart / night red).
- `js/app.js` — interface, map (Leaflet), sheet, panels, at-sea mode, prefetch of seamark tiles along the route.
- `js/chart.js` — draws the base chart on canvas tiles from bundled data (land, coastline, safety band = coast distance, harbours, shoal circles).
- `js/geo.js` — loads `data/*.json`, distances, flat projection, `rasterLand` (land mask on a canvas).
- `js/weather.js` — Open-Meteo requests (grid ≤ 16×16 points around the route) and interpolation.
- `js/router.js` — routing: time-dependent A* on a grid of (cell, tack/engine) states, 32 headings, polar + current + limits,
  harbour exits by flood fill through channels (`connector`), corner removal, simulation. Runs in `js/worker.js`.
- `js/plan.js` — key points, sail plan with hysteresis, engine smoothing, hourly points, tidal passage alerts.
- `js/polar.js` — generic 12 m cruiser polar (scaled by length), reef thresholds `REEF_STEPS` (also shown as a table in Réglages), trim tips, allure names.
- `js/magvar.js` — WMM 2025 declination (checked against the WMM test value).
- `js/zones.js` — tidal passages (alerts) and shoal circles (avoided). Approximate, hand-placed.
- `js/depth.js` — depth index and tiles, lookup and raster for the router, tiles for the chart.
- `js/store.js`, `js/gpx.js`, `sw.js`, `manifest.webmanifest`, `icons/`.
- `data/` — built by `tools/build_geo.py` from france-geojson (IGN Admin Express), Natural Earth 10 m countries and UN/LOCODE
  (+ a hand-made list of marinas in the script). Sources are not in the repo: clone them with git (github.com works from a session):
  `gregoiredavid/france-geojson` (departements.geojson, departements-version-simplifiee.geojson), `nvkelso/natural-earth-vector`
  (geojson/ne_10m_admin_0_countries.geojson), `datasets/un-locode` (data/code-list.csv), then `python3 tools/build_geo.py SRC data`.
- `vendor/leaflet/leaflet.js` — Leaflet 1.9.4 bundled with esbuild (`/opt/npm-tools/node_modules/esbuild`) from the git tag source.

## Publishing

Push straight to `gh-pages` (standing permission). **Bump `VERSION` in `sw.js` on every change**, otherwise phones keep the old cached files.
Check: `gh api repos/hichamAbd/Penon --jq .has_pages` and the latest "pages build and deployment" run.

## Testing

Serve the folder with `python3 -m http.server`, drive it with Playwright (Chromium in `/opt/pw-browsers`) at 390×844 and 320×568,
light and dark, intercepting `https://` requests with a fake Open-Meteo (see the session notes: wind/marine JSON built from the
query's latitude/longitude lists, `timeformat=unixtime`). `window.__penon.state` and `window.__penonMap` are exposed for tests.
