// Météo prévue par secteur (Open-Meteo, sans clé), mêmes secteurs et mêmes règles
// que le site Crues 22 (onglet « Météo »). Sols : l'indice de Météo-France, le
// même partout (lib/sols_sim2.js).
//
// Lecture commune : ce connecteur lit Open-Meteo une fois par heure (à partir de
// HH:05) pour lui, Crues 22, Ruissellement 22 et Eau 22, qui la reprennent
// (api/commun.js). Choix automatique des modèles : AROME, puis ARPEGE
// (Météo-France), puis des modèles plus larges. Les heures sont lues en temps
// Unix (absolu) et rendues en UTC ; les jours sont ceux de Paris (cumuls
// journaliers d'Open-Meteo).

import grille from '../data/points_communes.json' with { type: 'json' };
import { fetchJson } from './http.js';
import { parHeure, partage } from './partage.js';
import { ToolError, norm } from './sources.js';
import { solCommune, solsCommunes } from './sols_sim2.js';
import { infoSecours, secteursAuFormatOpenMeteo } from './pluie_prevue_mf.js';

export const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
// Au-delà, une lecture n'est plus donnée comme actuelle : le secours prend le relais.
const GARDE_MS = 3 * 3600 * 1000;

// Secteurs météo du site (src/lib/crues/catalog.ts, METEO_ZONES).
export const SECTEURS = [
  { id: 'st-brieuc', insee: '22278', nom: 'Saint-Brieuc', secteur: 'Baie de Saint-Brieuc', lat: 48.51, lon: -2.77, cours_eau: ['Gouessant', 'Gouët', 'Ic'], littoral: true },
  { id: 'lannion', insee: '22113', nom: 'Lannion', secteur: 'Trégor', lat: 48.73, lon: -3.46, cours_eau: ['Jaudy', 'Léguer', 'Guindy'], littoral: true },
  { id: 'guingamp', insee: '22070', nom: 'Guingamp', secteur: 'Argoat', lat: 48.56, lon: -3.15, cours_eau: ['Trieux', 'Leff'], littoral: true },
  { id: 'loudeac', insee: '22136', nom: 'Loudéac', secteur: 'Centre / Blavet', lat: 48.18, lon: -2.75, cours_eau: ['Blavet', 'Oust', 'Lié'], littoral: false },
  { id: 'dinan', insee: '22050', nom: 'Dinan', secteur: 'Rance / est', lat: 48.45, lon: -2.04, cours_eau: ['Rance', 'Arguenon'], littoral: true },
];

// Vent venant de la mer pour la côte nord du département : d'ouest-sud-ouest
// à nord-nord-est (site : `onshore`).
export function ventDeMer(dir) {
  return dir != null && Number.isFinite(dir) && (dir >= 250 || dir <= 30);
}

// Surcote due à la pression (baromètre inversé) : 1 cm par hPa sous 1013,25.
export function surcoteBarometriqueCm(hpa) {
  return hpa == null ? null : Math.round(1013.25 - hpa);
}

// Date du jour à Paris (AAAA-MM-JJ) d'un instant.
export function jourParis(ms) {
  return new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date(ms));
}

const iso = (s) => new Date(s * 1000).toISOString().replace(/\.000Z$/, 'Z');
const r1 = (v) => (v == null ? null : +v.toFixed(1));
const somme = (xs) => xs.reduce((a, x) => a + (x ?? 0), 0);

// Résumé d'un secteur à partir de la réponse d'Open-Meteo et de l'indice du sol (pure : testée hors réseau).
export function resumeSecteur(z, meteo, sol, now = Date.now()) {
  const h = meteo?.hourly ?? {};
  const t = (h.time ?? []).map((s) => s * 1000);
  const fin72 = now + 72 * 3600 * 1000;
  const pluie = h.precipitation ?? [];
  const passees = t.map((x, i) => (x < now && x >= now - 12 * 3600 * 1000 ? pluie[i] : null)).filter((v) => v != null);
  const dans72 = t.map((x, i) => i).filter((i) => t[i] >= now - 30 * 60 * 1000 && t[i] <= fin72);
  // Une heure sans valeur n'est pas une heure sans pluie : aucune valeur → null,
  // quelques trous → cumul des heures lues, et le nombre d'heures manquantes.
  const heures24 = dans72.slice(0, 24).map((i) => pluie[i]).filter((v) => v != null);
  const extreme = (serie, sens) => dans72.reduce((best, i) => {
    const v = serie?.[i];
    if (v == null) return best;
    return !best || (sens > 0 ? v > best.v : v < best.v) ? { v, i } : best;
  }, null);
  const rafale = extreme(h.wind_gusts_10m, 1);
  const pression = extreme(h.pressure_msl, -1);
  const aujourdhui = jourParis(now);
  const d = meteo?.daily ?? {};
  const jours = (d.time ?? []).map((s, i) => ({ date: jourParis(s * 1000 + 12 * 3600 * 1000), mm: r1(d.precipitation_sum?.[i] ?? null) }))
    .filter((j) => j.date >= aujourdhui).slice(0, 5);
  const trois = jours.slice(0, 3).filter((j) => j.mm != null);
  return {
    id: z.id, nom: z.nom, secteur: z.secteur, cours_eau: z.cours_eau, littoral: z.littoral,
    pluie: {
      dernieres_12h_mm: passees.length ? r1(somme(passees)) : null,
      prochaines_24h_mm: heures24.length ? r1(somme(heures24)) : null,
      ...(heures24.length < 24 ? { prochaines_24h_heures_manquantes: 24 - heures24.length } : {}),
      par_jour: jours,
      cumul_3_jours_mm: trois.length ? r1(somme(trois.map((j) => j.mm))) : null,
      ...(trois.length < 3 ? { cumul_3_jours_jours_manquants: 3 - trois.length } : {}),
    },
    vent: rafale
      ? { rafale_max_72h_kmh: Math.round(rafale.v), a: iso(h.time[rafale.i]), direction_deg: h.wind_direction_10m?.[rafale.i] ?? null, vent_de_mer: ventDeMer(h.wind_direction_10m?.[rafale.i]) }
      : null,
    pression: pression ? { min_72h_hpa: Math.round(pression.v), a: iso(h.time[pression.i]) } : null,
    sol: sol ?? { indice: null, etat: null, jour: null },
  };
}

// Conditions sur les secteurs littoraux à une heure donnée : pression la plus
// basse, rafale la plus forte et sa direction (site : `weatherAt`).
export function conditionsLittoral(brut, ms) {
  let hpa = null; let rafale = null; let dir = null;
  SECTEURS.forEach((z, n) => {
    if (!z.littoral) return;
    const h = brut.meteo[n]?.hourly ?? {};
    const t = h.time ?? [];
    let i = -1; let ecart = Infinity;
    t.forEach((s, j) => { const e = Math.abs(s * 1000 - ms); if (e < ecart) { ecart = e; i = j; } });
    if (i < 0 || ecart > 45 * 60 * 1000) return;
    const p = h.pressure_msl?.[i];
    const g = h.wind_gusts_10m?.[i];
    if (p != null && (hpa == null || p < hpa)) hpa = p;
    if (g != null && (rafale == null || g > rafale)) { rafale = g; dir = h.wind_direction_10m?.[i] ?? null; }
  });
  return {
    pression_hpa: hpa == null ? null : Math.round(hpa),
    surcote_barometrique_cm: surcoteBarometriqueCm(hpa),
    rafale_kmh: rafale == null ? null : Math.round(rafale),
    vent_de_mer: ventDeMer(dir),
  };
}

const liste = (x) => (Array.isArray(x) ? x : [x]);

async function lirePoints(points, parametres, quoi, ms = 15000) {
  const url = `${OPEN_METEO}?latitude=${points.map((p) => p.lat).join(',')}&longitude=${points.map((p) => p.lon).join(',')}&timezone=Europe%2FParis&timeformat=unixtime`;
  const x = liste(await fetchJson(`${url}&${parametres}`, ms));
  if (x.length !== points.length || !x.every((s) => Array.isArray(s?.hourly?.time))) throw new Error(`api.open-meteo.com : ${quoi} au format inattendu`);
  return x;
}
const luLe = () => new Date().toISOString();
const horaire = (cle, lire) => partage(cle, { perime: parHeure, garde: GARDE_MS }, lire);

// Un jour de plus que l'affichage : une lecture d'avant minuit reste complète après.
const lirePrevision = horaire('meteo-prevision', async () => ({
  meteo: await lirePoints(SECTEURS, 'hourly=precipitation,temperature_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m,pressure_msl'
    + '&daily=precipitation_sum,temperature_2m_max,temperature_2m_min&forecast_days=6', 'prévision'),
  lu_le: luLe(),
}));

// Saint-Brieuc pour Ruissellement 22 : même point et même réglage que le secteur,
// avec 14 jours passés (jours que Météo-France n'a pas encore publiés).
const CALCUL_AROME = 'https://api.open-meteo.com/data/meteofrance_arome_france0025/static/meta.json';
const lireVille = horaire('meteo-ville', async () => {
  const [[v], calcul] = await Promise.all([
    lirePoints([SECTEURS[0]], 'hourly=rain,showers,precipitation,temperature_2m&past_days=14&forecast_days=4', 'Saint-Brieuc'),
    fetchJson(CALCUL_AROME, 4000).catch(() => null),
  ]);
  return { lu_le: luLe(), calcul: calcul?.last_run_initialisation_time ?? null, hourly: v.hourly };
});

// Pluie et vent de chaque commune, pour les cartes d'Eau 22 et de Crues 22 : les
// points de la grille d'Eau 22. Le vent ne coûte rien de plus : Open-Meteo ne
// compte une demande double qu'au-delà de 10 variables ou de 2 semaines.
const VENT = ['wind_speed_10m', 'wind_gusts_10m', 'wind_direction_10m'];
const lireGrille = horaire('meteo-communes', async () => ({
  points: await lirePoints(grille.points.map(([lat, lon]) => ({ lat, lon })), `hourly=precipitation,${VENT.join(',')}&forecast_days=6`, 'pluie des communes', 25000)
    .then((x) => x.map((p) => ({ time: p.hourly.time, precipitation: p.hourly.precipitation, ...Object.fromEntries(VENT.map((k) => [k, p.hourly[k] ?? null])) }))),
  lu_le: luLe(),
}));

// Lecture commune donnée à Crues 22 et Ruissellement 22. Ville non lue : vide,
// jamais comblée ; sans la prévision, la lecture entière est en erreur.
export async function meteoCommune() {
  const [p, ville] = await Promise.all([lirePrevision(), lireVille().catch(() => null)]);
  // `sols` vide : les sols sont dans /commun/sols-communes.json (format gardé pour Crues 22).
  return { ...p, sols: [], sols_lus_le: null, ville };
}

// Pluie prévue par commune : une série par point de la grille, en dixièmes de mm,
// datée à la fin de l'heure. `communes` : communes qui prennent le point de leur
// secteur, pour afficher le même chiffre que Crues 22.
export async function pluieCommunes() {
  const [g, p] = await Promise.all([lireGrille(), lirePrevision()]);
  const { time } = p.meteo[0].hourly;
  const serie = (h) => {
    const v = new Map(h.time.map((t, i) => [t, h.precipitation[i]]));
    return time.map((t) => (v.get(t) == null ? null : Math.round(v.get(t) * 10)));
  };
  return {
    lu_le: g.lu_le < p.lu_le ? g.lu_le : p.lu_le,
    source: SOURCE_METEO, unite: 'dixièmes de mm', date_des_valeurs: 'fin de l’heure (temps Unix, s)',
    time,
    points: [...grille.points, ...SECTEURS.map((z) => [z.lat, z.lon])],
    pluie: [...g.points.map(serie), ...p.meteo.map((x) => serie(x.hourly))],
    communes: Object.fromEntries(SECTEURS.map((z, i) => [z.insee, grille.points.length + i])),
  };
}

// Vent prévu par commune : mêmes points, mêmes heures et même ordre que
// pluieCommunes (vent moyen et rafales en km/h, direction d'où vient le vent en
// degrés), à l'heure dite (valeur de l'instant, pas de l'heure écoulée). Une
// série absente (lecture d'avant l'ajout du vent) reste nulle, jamais comblée.
export async function ventCommunes() {
  const [g, p] = await Promise.all([lireGrille(), lirePrevision()]);
  const { time } = p.meteo[0].hourly;
  const serie = (h, cle, arrondi) => {
    const v = new Map((h.time ?? []).map((t, i) => [t, h[cle]?.[i]]));
    return time.map((t) => (v.get(t) == null ? null : arrondi(v.get(t))));
  };
  const tous = [...g.points, ...p.meteo.map((x) => x.hourly)];
  return {
    lu_le: g.lu_le < p.lu_le ? g.lu_le : p.lu_le,
    source: SOURCE_METEO, unite: 'km/h ; direction en degrés, d’où vient le vent', date_des_valeurs: 'à l’heure dite (temps Unix, s)',
    time,
    points: [...grille.points, ...SECTEURS.map((z) => [z.lat, z.lon])],
    vent: tous.map((h) => serie(h, 'wind_speed_10m', Math.round)),
    rafales: tous.map((h) => serie(h, 'wind_gusts_10m', Math.round)),
    direction: tous.map((h) => serie(h, 'wind_direction_10m', (v) => (Math.round(v / 10) * 10) % 360)),
    communes: Object.fromEntries(SECTEURS.map((z, i) => [z.insee, grille.points.length + i])),
  };
}

// Indice du sol à la ville de chaque secteur. Plus vieux que 7 jours, il ne dit
// plus l'état du sol : non lu, avec sa date.
const AGE_MAX_SOL_J = 7;
async function lireSols(now) {
  let d;
  try { d = await solsCommunes(); } catch (e) { return SECTEURS.map(() => ({ indice: null, etat: null, jour: null, erreur: e.message })); }
  return SECTEURS.map((z) => {
    const s = { commune: z.nom, ...solCommune(d, z.insee, now) };
    return s.jour && now - Date.parse(s.jour) > (AGE_MAX_SOL_J + 1) * 24 * 3600 * 1000 ? { ...s, indice: null, etat: null } : s;
  });
}

// Lecture brute des cinq secteurs : prévision (5 jours) et sols (dernier jour publié).
// Sans les sols, la prévision de pluie reste donnée ; manquesMeteo dit le trou.
export async function lireMeteo(now = Date.now()) {
  const [prevision, sols] = await Promise.all([lirePrevision(), lireSols(now)]);
  return { lu_le: prevision.lu_le, meteo: prevision.meteo, sols };
}
// Pour la pluie seule (get_meteo, synthèse) : si Open-Meteo ne répond pas, la
// pluie prévue du secours Météo-France (lib/pluie_prevue_mf.js), sans vent ni
// pression ; `secours` le dit. Les outils de la mer gardent lireMeteo : sans
// pression lue, ils le disent eux-mêmes.
export async function lireMeteoPluie(now = Date.now()) {
  try {
    return await lireMeteo(now);
  } catch (e) {
    let meteo;
    try {
      meteo = secteursAuFormatOpenMeteo(SECTEURS, now);
    } catch (e2) {
      throw new Error(`${e.message} ; ${e2.message}`);
    }
    const secours = infoSecours(e.message);
    return { lu_le: secours.lu_le, meteo, sols: await lireSols(now), secours };
  }
}

// Oublie les valeurs gardées (tests).
lireMeteo.vider = () => { for (const f of [lirePrevision, lireVille, lireGrille]) f.vider(); };

// Ce qui manque à la lecture, en clair et avec les secteurs touchés : un trou
// dans la prévision ne doit pas se lire comme un temps calme.
export function manquesMeteo(secteurs) {
  const dire = (quoi, manque) => {
    const z = secteurs.filter(manque);
    if (!z.length) return [];
    return [`${quoi} (${z.length === SECTEURS.length ? 'tous les secteurs' : z.map((x) => x.nom).join(', ')})`];
  };
  return [
    ...dire('pluie prévue non lue ou incomplète', (z) => z.pluie.prochaines_24h_heures_manquantes || z.pluie.cumul_3_jours_jours_manquants),
    ...dire('humidité des sols non lue', (z) => z.sol.indice == null),
    ...dire('pression prévue non lue', (z) => !z.pression),
  ];
}

export function secteursMeteo(brut, now = Date.now()) {
  return SECTEURS.map((z, i) => resumeSecteur(z, brut.meteo[i], brut.sols[i], now));
}

// Secteur demandé : id, nom de ville, nom de secteur ou cours d'eau.
export function resoudreSecteur(q) {
  const n = norm(q);
  if (!n) return null;
  const hits = SECTEURS.filter((z) => [z.id, z.nom, z.secteur, ...z.cours_eau].some((x) => norm(x) === n || norm(x).includes(n)));
  if (hits.length === 1) return hits[0];
  const ou = SECTEURS.map((z) => `${z.nom} (${z.cours_eau.join(', ')})`).join(' ; ');
  throw new ToolError(`Secteur « ${q} » ${hits.length ? 'ambigu' : 'inconnu'} : ${ou}.`);
}

export const SOURCE_METEO = 'Météo-France (AROME, ARPEGE), via Open-Meteo ; au-delà de 4 jours environ, modèles plus larges (CC BY 4.0) : pluie, vent, pression';
