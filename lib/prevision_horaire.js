// Prévision EXPÉRIMENTALE heure par heure des hauteurs d'eau sur 48 h, aux
// stations pour lesquelles Vigicrues ne publie pas de prévision. Ce n'est pas
// une prévision officielle : elle ne remplace jamais celle de Vigicrues.
//
// Modèle (data/prevision_horaire.json, appris par ml/prevision_horaire.py) :
// arbres de décision boostés, un par quantile (10 %, 50 %, 90 %), appris sur
// les hauteurs horaires des 27 stations depuis 2005 (HydroPortail, puis
// Hub'Eau) et la pluie horaire mesurée par Météo-France sur chaque bassin. Il
// prévoit la variation de hauteur depuis la dernière heure mesurée, pour des
// échéances de 1 à 48 h, entre lesquelles la courbe est interpolée.
//
// Calcul à l'appel, à partir de ce que le connecteur lit déjà :
//   - hauteurs temps réel des 8 derniers jours (Hub'Eau) ;
//   - pluie mesurée heure par heure (Météo-France, Package Observations) ;
//   - pluie prévue heure par heure (Open-Meteo, Météo-France AROME/ARPEGE),
//     aux points de prévision des bassins.
// Les variables sont calculées exactement comme à l'apprentissage ; la parité
// avec Python est vérifiée par les tests (test/donnees/prevision_horaire_cas.json).

import modele from '../data/prevision_horaire.json' with { type: 'json' };
import { evaluerModele } from './arbres.js';
import { fetchJson, memo } from './http.js';
import { avecSecours } from './pluie_prevue_mf.js';
import { lirePluieMesuree } from './pluie_mesuree.js';
import { hubeauSeries, seuilAtteint } from './sources.js';

const H = 3600 * 1000;
export const MODELE = modele;

// ── Hauteurs à l'heure ronde ──────────────────────────────────────────────
// Interpolation linéaire entre les mesures qui encadrent l'heure ; un écart
// de plus de 12 h entre ces mesures (72 h si la hauteur a bougé de 2 cm au
// plus) laisse l'heure sans valeur. Même règle qu'à l'apprentissage.
export function hauteursHoraires(points) {
  const pts = points
    .map((p) => ({ t: Math.floor(Date.parse(p.date) / 1000), v: p.valeur }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
    .sort((a, b) => a.t - b.t)
    .filter((p, i, a) => i === 0 || p.t !== a[i - 1].t);
  const out = new Map();
  if (pts.length < 2) return out;
  let j = 1;
  for (let g = (Math.floor(pts[0].t / 3600) + 1) * 3600; g <= Math.floor(pts[pts.length - 1].t / 3600) * 3600; g += 3600) {
    while (j < pts.length - 1 && pts[j].t <= g) j++;
    const a = pts[j - 1]; const b = pts[j];
    const w = b.t > a.t ? (g - a.t) / Math.max(b.t - a.t, 1) : 0;
    const ecart = (b.t - a.t) / 3600;
    if (ecart <= 12 || (ecart <= 72 && Math.abs(b.v - a.v) <= 0.02)) out.set(g * 1000, a.v + w * (b.v - a.v));
  }
  return out;
}

// ── Pluie moyenne d'un bassin pour une heure ──────────────────────────────
// Points du bassin (poids), chacun relié à ses pluviomètres les plus proches
// (inverse du carré de la distance). À chaque heure, les poids sont
// renormalisés sur les pluviomètres qui ont mesuré ; un bassin dont moins de
// la moitié (en poids) des points a une valeur reste sans pluie pour l'heure.
export function pluieBassin(cfg, mesures, t) {
  let num = 0; let den = 0; let total = 0;
  for (const [poids, postes] of cfg.points) {
    total += poids;
    let s = 0; let w = 0;
    for (const [id, wi] of postes) {
      const v = mesures.get(id)?.get(t);
      if (v != null) { s += v * wi; w += wi; }
    }
    if (w > 0) { num += poids * (s / w); den += poids; }
  }
  return den > 0.5 * total ? num / Math.max(den, 1e-9) : null;
}

const somme = (f, a, b) => {
  // Somme de f(k) pour k = a..b (inclus) ; null si une heure manque.
  let s = 0;
  for (let k = a; k <= b; k++) {
    const v = f(k);
    if (v == null || Number.isNaN(v)) return null;
    s += v;
  }
  return s;
};

const NA = Number.NaN;
const val = (x) => (x == null ? NA : x);

// Variables d'une station à l'émission t0 (ms, heure ronde) pour chaque échéance.
//   h : Map heure → hauteur (m) ; r : heure → pluie mesurée du bassin (mm,
//   heure finissant à t) ; rf : heure → pluie prévue du bassin ; amont : Map
//   des hauteurs de la station amont, ou null.
export function variables(st, t0, h, r, rf, amont = null) {
  const H0 = h.get(t0);
  const hk = (k) => h.get(t0 - k * H);
  const fen = (n, min) => {
    const v = [];
    for (let k = 0; k < n; k++) { const x = hk(k); if (x != null) v.push(x); }
    return v.length >= min ? v : null;
  };
  const f7 = fen(168, 48); const f72 = fen(72, 24);
  const dh = (k) => (hk(k) == null ? NA : H0 - hk(k));
  const rp = (k) => val(somme((i) => r.get(t0 - i * H), 0, k - 1));
  const rfs = (a, b) => val(somme((i) => rf.get(t0 + i * H), a, b));
  const jour = Math.floor((t0 - Date.UTC(new Date(t0).getUTCFullYear(), 0, 1)) / (24 * H)) + 1;
  const base = {
    h0: H0, h0_s1: H0 / st.s1, dmin7: f7 ? H0 - Math.min(...f7) : NA, dmax72: f72 ? Math.max(...f72) - H0 : NA,
    dh1: dh(1), dh2: dh(2), dh3: dh(3), dh6: dh(6), dh12: dh(12), dh24: dh(24), dh72: dh(72), dh168: dh(168),
    rp1: rp(1), rp3: rp(3), rp6: rp(6), rp12: rp(12), rp24: rp(24), rp48: rp(48), rp72: rp(72),
    s1: st.s1, surface: st.surface,
    doy_s: Math.sin((2 * Math.PI * jour) / 365.25), doy_c: Math.cos((2 * Math.PI * jour) / 365.25),
  };
  if (amont) {
    const a0 = amont.h.get(t0);
    const a = (k) => amont.h.get(t0 - k * H);
    Object.assign(base, {
      am_dh6: a0 == null || a(6) == null ? NA : a0 - a(6),
      am_dh12: a0 == null || a(12) == null ? NA : a0 - a(12),
      am_h0_s1: a0 == null ? NA : a0 / amont.s1,
    });
  } else Object.assign(base, { am_dh6: NA, am_dh12: NA, am_h0_s1: NA });
  const rf48 = rfs(1, 48);
  return modele.horizons.map((hz) => ({
    ...base, h: hz,
    rf_tot: rfs(1, hz), rf_der3: rfs(Math.max(hz - 2, 1), hz), rf_der6: rfs(Math.max(hz - 5, 1), hz),
    rf_der12: rfs(Math.max(hz - 11, 1), hz), rf_der24: rfs(Math.max(hz - 23, 1), hz), rf48,
    rp_av_cible24: hz < 24 ? rp(24 - hz) : 0,
  }));
}

// Classe connue à l'avance, pour l'élargissement de la fourchette : pluie
// prévue sur 48 h (< 5, 5 à 15, 15 à 30, ≥ 30 mm), un cran de plus si la
// hauteur centrale monte d'au moins 10 cm. Même règle que ml/prevision_horaire.py.
export function classeFourchette(rf48, montee) {
  let c = rf48 >= 30 ? 3 : rf48 >= 15 ? 2 : rf48 >= 5 ? 1 : 0;
  if (montee >= 0.1 && c < 3) c += 1;
  return c;
}

// Trois quantiles par échéance, rangés (basse ≤ centrale ≤ haute), en hauteur.
// La fourchette est ensuite élargie (facteurs appris avec la pluie réellement
// prévue, modele.elargissement) : apprise avec la pluie observée, elle était
// trop étroite face aux erreurs de la pluie prévue.
export function predire(lignes) {
  const noms = modele.variables;
  return lignes.map((x) => {
    const v = noms.map((n) => (x[n] == null ? NA : x[n]));
    const [q10, q50, q90] = ['q10', 'q50', 'q90'].map((k) => evaluerModele(modele.quantiles[k], v)).sort((a, b) => a - b);
    const k = modele.elargissement?.[`${x.h}_${classeFourchette(x.rf48, q50)}`] ?? 1;
    return { h: x.h, basse: x.h0 + q50 - (q50 - q10) * k, centrale: x.h0 + q50, haute: x.h0 + q50 + (q90 - q50) * k };
  });
}

// ── Lecture des entrées et calcul ─────────────────────────────────────────

const OPEN_METEO_PREVU = 'https://api.open-meteo.com/v1/forecast';
// Pluie prévue : AROME est recalculé toutes les 3 h ; garder la lecture 1 h
// suffit et ménage le quota d'Open-Meteo (une lecture = un appel par point).
const TTL_PLUIE_PREVUE_MS = 60 * 60 * 1000;
// Calcul gardé 15 min : les hauteurs Hub'Eau arrivent toutes les 5 à 60 min.
export const TTL_CALCUL_MS = 15 * 60 * 1000;
// Sans pluie (source en panne), la réponse « indisponible » n'est gardée qu'une
// minute : la prévision revient dès que la source répond.
export const TTL_PANNE_MS = 60 * 1000;
// Au-delà, la dernière hauteur ne dit plus l'état de la rivière : pas de prévision.
export const HAUTEUR_ANCIENNE_H = 6;

export function urlPluiePrevue(points = modele.points_prevus) {
  const qs = new URLSearchParams({
    latitude: points.map((p) => p[0].toFixed(4)).join(','),
    longitude: points.map((p) => p[1].toFixed(4)).join(','),
    hourly: 'precipitation', models: 'meteofrance_seamless', timezone: 'GMT',
    past_days: '1', forecast_days: '3', timeformat: 'unixtime',
  });
  return `${OPEN_METEO_PREVU}?${qs}`;
}

// Réponse Open-Meteo (un objet par point) → Map point → Map heure → mm.
// Open-Meteo date chaque cumul horaire à la FIN de l'heure, comme Météo-France.
export function parsePluiePrevue(json, points = modele.points_prevus) {
  const liste = Array.isArray(json) ? json : [json];
  if (liste.length !== points.length) throw new Error('api.open-meteo.com : nombre de points inattendu');
  return liste.map((r) => {
    const t = r?.hourly?.time; const p = r?.hourly?.precipitation;
    if (!Array.isArray(t) || !Array.isArray(p)) throw new Error('api.open-meteo.com : pluie prévue au format inattendu');
    const m = new Map();
    t.forEach((s, i) => { if (typeof p[i] === 'number' && p[i] >= 0) m.set(s * 1000, p[i]); });
    return m;
  });
}

// Pluie prévue du bassin : moyenne pondérée de ses points ; null si un point manque.
export function pluiePrevueBassin(cfg, parPoint, t) {
  let s = 0; let w = 0;
  for (const [i, poids] of cfg.prevus) {
    const v = parPoint[i]?.get(t);
    if (v == null) return null;
    s += v * poids; w += poids;
  }
  return w > 0 ? s / w : null;
}

// Prévision d'une station à partir des séries déjà lues (pure : testée hors réseau).
//   serieH : points Hub'Eau { date, valeur } de la station ; serieAmont : ceux
//   de la station amont (ou null) ; mesures : Map poste → Map heure → mm ;
//   prevus : pluie prévue par point (parsePluiePrevue).
export function prevoirStation(code, serieH, serieAmont, mesures, prevus, now = Date.now()) {
  const st = modele.stations[code];
  const h = hauteursHoraires(serieH ?? []);
  const heures = [...h.keys()];
  if (!heures.length) return { code, etat: 'sans_hauteur', motif: 'Aucune hauteur récente lue (Hub’Eau) : pas de prévision.' };
  const r = new Map(); const rf = new Map();
  const derniere = Math.max(...heures);
  // Émission : dernière heure dont la hauteur ET la pluie mesurée du bassin sont connues.
  let t0 = null;
  for (let t = derniere; t >= derniere - 3 * H; t -= H) {
    if (h.has(t) && pluieBassin(st.pluie, mesures, t) != null) { t0 = t; break; }
  }
  if ((now - derniere) / H > HAUTEUR_ANCIENNE_H) {
    return { code, etat: 'hauteur_ancienne', derniere_hauteur_a: new Date(derniere).toISOString(), motif: `Dernière hauteur vieille de plus de ${HAUTEUR_ANCIENNE_H} h : pas de prévision.` };
  }
  if (t0 == null) return { code, etat: 'sans_pluie_mesuree', motif: 'Pluie mesurée du bassin indisponible pour les dernières heures : pas de prévision.' };
  for (let k = 0; k < 72; k++) { const t = t0 - k * H; r.set(t, pluieBassin(st.pluie, mesures, t)); }
  for (let k = 1; k <= 48; k++) { const t = t0 + k * H; rf.set(t, pluiePrevueBassin(st, prevus, t)); }
  if ([...rf.values()].some((v) => v == null)) return { code, etat: 'sans_pluie_prevue', motif: 'Pluie prévue des 48 prochaines heures incomplète : pas de prévision.' };
  const amont = st.amont && serieAmont ? { h: hauteursHoraires(serieAmont), s1: modele.stations[st.amont]?.s1 ?? st.amont_s1 } : null;
  const ech = predire(variables(st, t0, h, r, rf, amont));
  const H0 = h.get(t0);
  // Courbe heure par heure : interpolation linéaire entre échéances, départ = hauteur mesurée.
  const noeuds = [{ h: 0, basse: H0, centrale: H0, haute: H0 }, ...ech];
  const points = [];
  for (let k = 1; k <= 48; k++) {
    const j = noeuds.findIndex((n) => n.h >= k);
    const a = noeuds[j - 1]; const b = noeuds[j];
    const w = (k - a.h) / (b.h - a.h);
    const l = (c) => +(a[c] + w * (b[c] - a[c])).toFixed(2);
    points.push({ date: new Date(t0 + k * H).toISOString().replace('.000Z', 'Z'), basse: l('basse'), centrale: l('centrale'), haute: l('haute') });
  }
  const somme48 = [...rf.values()].reduce((a, x) => a + x, 0);
  const somme24 = [...r.values()].slice(0, 24).reduce((a, x) => a + (x ?? 0), 0);
  return {
    code, etat: 'prevision',
    emission: new Date(t0).toISOString().replace('.000Z', 'Z'),
    hauteur_depart_m: +H0.toFixed(2),
    points,
    entrees: { pluie_mesuree_24h_mm: +somme24.toFixed(1), pluie_prevue_48h_mm: +somme48.toFixed(1) },
  };
}

// ── Outil get_prevision_horaire ───────────────────────────────────────────

export const LECTURE_PREVISION_HORAIRE = 'Prévision EXPÉRIMENTALE du site Crues 22, heure par heure sur 48 h, calculée à l’appel par apprentissage '
  + 'automatique pour les stations où Vigicrues ne publie AUCUNE prévision. Ce n’est PAS une prévision Vigicrues ni une prévision officielle : '
  + 'ne jamais la présenter comme telle, ni la mettre sur le même plan. Pour chaque heure : hauteur centrale et fourchette (basse, haute) '
  + 'qui devrait contenir la hauteur 8 fois sur 10 en temps ordinaire. Au test, pendant les montées rapides, la hauteur est sortie de la '
  + 'fourchette bien plus souvent (evaluation), presque toujours par le haut : ne jamais présenter la borne haute comme un maximum. '
  + 'La prévision dépend de la pluie prévue : une pluie mal prévue fausse la courbe. Dire l’heure d’émission (dernière hauteur mesurée), '
  + 'la hauteur la plus haute attendue et sa fourchette, et la situer par rapport aux crues passées de la station (seuils s1/s2/s3). '
  + 'Le niveau de vigilance ne vient que de Vigicrues (get_vigilance).';

export const SOURCES_PREVISION_HORAIRE = {
  hauteurs: 'Hub’Eau, observations temps réel (hauteurs à l’échelle)',
  pluie_mesuree: 'Météo-France, API Package Observations : pluie de chaque heure aux pluviomètres',
  pluie_prevue: 'Météo-France (AROME, ARPEGE), via Open-Meteo, pluie de chaque heure aux points des bassins',
  apprentissage: 'HydroPortail (hauteurs instantanées 2005-2026) et Météo-France (données climatologiques horaires), data.gouv.fr',
};

// Plus haute hauteur centrale et plus haute borne haute de la courbe.
export function sommets(points) {
  if (!points?.length) return null;
  const c = points.reduce((m, p) => (p.centrale > m.centrale ? p : m));
  const h = points.reduce((m, p) => (p.haute > m.haute ? p : m));
  return { centrale: { date: c.date, m: c.centrale, fourchette: [c.basse, c.haute] }, haute: { date: h.date, m: h.haute } };
}

// Stations calculées : les 16 sans prévision Vigicrues, et sur demande les 11 que
// Vigicrues prévoit (pour comparer aux prévisions officielles, jamais pour les afficher).
export const codesCalcules = (avecVigicrues = false) => Object.keys(modele.stations).filter((c) => avecVigicrues || !modele.stations[c].vigicrues);

// Points de pluie prévue utiles à ces stations (indices dans modele.points_prevus).
export function pointsUtiles(codes) {
  return [...new Set(codes.flatMap((c) => modele.stations[c].prevus.map(([i]) => i)))].sort((a, b) => a - b);
}

// Une lecture Open-Meteo pour les seuls points utiles, sinon le secours
// Météo-France (lib/pluie_prevue_mf.js) ; résultat rangé par indice global.
export async function pluiePrevueDesPoints(idx) {
  const pts = idx.map((i) => modele.points_prevus[i]);
  const lu = await avecSecours(async () => parsePluiePrevue(await fetchJson(urlPluiePrevue(pts), 15000), pts), pts);
  const parPoint = [];
  idx.forEach((i, k) => { parPoint[i] = lu.parPoint[k]; });
  return { ...lu, parPoint };
}
const lecturePluiePrevue = (avecVigicrues) => pluiePrevueDesPoints(pointsUtiles(codesCalcules(avecVigicrues)));
const lirePluiePrevue = {
  sans: memo(TTL_PLUIE_PREVUE_MS, () => lecturePluiePrevue(false)),
  avec: memo(TTL_PLUIE_PREVUE_MS, () => lecturePluiePrevue(true)),
};

// Historique demandé à Hub'Eau : 7 jours pour les variables, plus quelques heures de marge.
const HISTORIQUE_H = 7 * 24 + 6;
const BUDGET_HUBEAU_MS = 28000;

async function calcul(avecVigicrues) {
  const codes = codesCalcules(avecVigicrues);
  const amonts = [...new Set(codes.map((c) => modele.stations[c].amont).filter(Boolean))];
  // Une station par requête : 7 jours de mesures tiennent alors en une page Hub'Eau.
  // Budget plus long que d'habitude : une page de 7 jours peut prendre plus de 10 s
  // quand Hub'Eau est lent (27/12/2026), et la première tentative n'en a que 45 %.
  const hauteurs = hubeauSeries([...new Set([...codes, ...amonts])], HISTORIQUE_H, 'H', 1, BUDGET_HUBEAU_MS);
  // Sans pluie, pas de prévision : les hauteurs ne sont alors pas attendues.
  hauteurs.catch(() => {});
  const [pluie, prevue] = await Promise.all([
    lirePluieMesuree(),
    lirePluiePrevue[avecVigicrues ? 'avec' : 'sans']().catch((e) => ({ erreur: e.message })),
  ]);
  const manque = pluie.erreur ? `pluie mesurée indisponible (${pluie.erreur})` : prevue.erreur ? `pluie prévue indisponible (${prevue.erreur})` : null;
  const series = manque ? {} : await hauteurs;
  const now = Date.now();
  const stations = {};
  for (const code of codes) {
    stations[code] = manque
      ? { code, etat: 'indisponible', motif: `Pas de prévision : ${manque}.` }
      : prevoirStation(code, series[code], series[modele.stations[code].amont], pluie.mesures, prevue.parPoint, now);
  }
  return {
    calcule_le: new Date(now).toISOString(), pluie_mesuree_lue_le: pluie.lu_le ?? null, pluie_prevue_lue_le: prevue.lu_le ?? null,
    ...(prevue.secours ? { pluie_prevue_secours: prevue.secours } : {}),
    ...(manque ? { sans_pluie: true } : {}),
    stations,
  };
}
const dureeCalcul = (c) => (c.sans_pluie ? TTL_PANNE_MS : TTL_CALCUL_MS);
const calculer = { sans: memo(dureeCalcul, () => calcul(false)), avec: memo(dureeCalcul, () => calcul(true)) };

const arrondi = (x) => (x == null ? null : +x.toFixed(2));

// Résultat d'une station mis en forme pour l'outil, situé par rapport aux crues passées.
export function presenterStation(p, st) {
  const base = { code: p.code, nom: st?.nom ?? modele.stations[p.code]?.nom, statut: 'experimentale_crues22', ...(modele.stations[p.code]?.vigicrues ? { station_prevue_par_vigicrues: true } : {}) };
  if (p.etat !== 'prevision') return { ...base, etat: p.etat, motif: p.motif };
  const s = sommets(p.points);
  const seuils_m = st?.seuils_m ?? null;
  return {
    ...base, etat: 'prevision', emission: p.emission, hauteur_depart_m: p.hauteur_depart_m,
    plus_haute: {
      centrale: { ...s.centrale, m: arrondi(s.centrale.m), seuil_atteint: seuils_m ? seuilAtteint(s.centrale.m, seuils_m) : null },
      haute: { ...s.haute, m: arrondi(s.haute.m), seuil_atteint: seuils_m ? seuilAtteint(s.haute.m, seuils_m) : null },
    },
    seuils_m, entrees: p.entrees, points: p.points,
  };
}

// avecVigicrues : calcule aussi les 11 stations que Vigicrues prévoit (comparaison).
export async function previsionsHoraires(avecVigicrues = false) {
  return calculer[avecVigicrues ? 'avec' : 'sans']();
}
