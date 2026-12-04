// Approximate positions, radius in nautical miles. Not a substitute for a chart.

/** Passages with strong tidal streams: the plan flags them. */
export const TIDAL_PASSAGES = [
  { name: 'Raz de Sein', lat: 48.045, lon: -4.745, r: 2.5 },
  { name: 'Passage du Fromveur', lat: 48.445, lon: -5.045, r: 2.5 },
  { name: 'Chenal du Four', lat: 48.43, lon: -4.79, r: 3 },
  { name: 'Goulet de Brest', lat: 48.335, lon: -4.575, r: 1.5 },
  { name: 'Raz Blanchard', lat: 49.715, lon: -1.95, r: 4 },
  { name: 'Raz de Barfleur', lat: 49.71, lon: -1.225, r: 3 },
  { name: 'Passage de la Déroute', lat: 49.2, lon: -1.9, r: 5 },
  { name: 'Chenal du Ferlas et du Trieux', lat: 48.84, lon: -3.0, r: 2 },
  { name: 'Passage de la Teignouse', lat: 47.455, lon: -3.045, r: 1.5 },
  { name: 'Entrée du golfe du Morbihan', lat: 47.55, lon: -2.915, r: 1 },
  { name: 'Barre d’Étel', lat: 47.645, lon: -3.215, r: 1, note: 'Ne la franchis qu’avec l’accord du sémaphore d’Étel.' },
  { name: 'Pertuis de Maumusson', lat: 45.79, lon: -1.205, r: 1.5 },
  { name: 'Passes du bassin d’Arcachon', lat: 44.62, lon: -1.24, r: 3, note: 'Passes dangereuses avec la houle : vérifie l’état de la barre.' },
  { name: 'Embouchure de la Gironde', lat: 45.6, lon: -1.08, r: 3 },
  { name: 'Bouches de Bonifacio', lat: 41.33, lon: 9.2, r: 6, note: 'Le vent y accélère souvent : vérifie le bulletin côtier.' },
];

/** Shoal areas the route keeps clear of (rough circles). */
export const SHOALS = [
  { name: 'Plateau des Minquiers', lat: 48.95, lon: -2.12, r: 4.5 },
  { name: 'Les Écréhou', lat: 49.29, lon: -1.93, r: 1.6 },
  { name: 'Plateau des Roches-Douvres', lat: 49.1, lon: -2.82, r: 1.8 },
  { name: 'Les Héaux de Bréhat', lat: 48.91, lon: -3.09, r: 1.2 },
  { name: 'Plateau des Triagoz', lat: 48.875, lon: -3.645, r: 1.2 },
  { name: 'Plateau de Molène', lat: 48.4, lon: -4.93, r: 2.5 },
  { name: 'Les Pierres Noires', lat: 48.31, lon: -4.91, r: 1.2 },
  { name: 'Chaussée de Sein', lat: 48.04, lon: -5.0, r: 2.5 },
  { name: 'Archipel des Glénan', lat: 47.72, lon: -4.0, r: 2.5 },
  { name: 'Plateau des Birvideaux', lat: 47.49, lon: -3.29, r: 0.8 },
  { name: 'Plateau du Four', lat: 47.3, lon: -2.64, r: 2 },
  { name: 'Plateau de Rochebonne', lat: 46.2, lon: -2.37, r: 3 },
  { name: 'Îles Lavezzi', lat: 41.335, lon: 9.255, r: 1.5 },
];

export const TIDE_NOTE = 'Courant de marée fort : passe à l’étale ou avec le courant. Vérifie l’heure dans ton almanach ou l’annuaire des marées du SHOM.';
