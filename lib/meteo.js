// Météo prévue et humidité des sols par secteur (Open-Meteo, sans clé), mêmes
// secteurs et mêmes règles que le site Crues 22 (onglets « Météo » et « Sols »).
//
// Lecture commune : le site Crues 22 lit Open-Meteo une fois par heure pour
// lui, ce connecteur et Ruissellement 22 (/api/meteo-commun). S'il ne répond
// pas, ou si sa lecture a plus de 2 h, le connecteur lit Open-Meteo lui-même :
// une seule demande pour les cinq secteurs. Réponse gardée 10 min. Les heures sont lues en temps Unix (absolu) et rendues en
// UTC ; les jours sont ceux de Paris (cumuls journaliers d'Open-Meteo).

import { SITE } from './config.js';
import { fetchJson, memo } from './http.js';
import { ToolError, norm } from './sources.js';
import { infoSecours, secteursAuFormatOpenMeteo } from './pluie_prevue_mf.js';

export const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
export const METEO_COMMUNE = `${SITE}/api/meteo-commun`;
const COMMUNE_AGE_MAX = 2 * 3600 * 1000;

// Secteurs météo du site (src/lib/crues/catalog.ts, METEO_ZONES).
export const SECTEURS = [
  { id: 'st-brieuc', nom: 'Saint-Brieuc', secteur: 'Baie de Saint-Brieuc', lat: 48.51, lon: -2.77, cours_eau: ['Gouessant', 'Gouët', 'Ic'], littoral: true },
  { id: 'lannion', nom: 'Lannion', secteur: 'Trégor', lat: 48.73, lon: -3.46, cours_eau: ['Jaudy', 'Léguer', 'Guindy'], littoral: true },
  { id: 'guingamp', nom: 'Guingamp', secteur: 'Argoat', lat: 48.56, lon: -3.15, cours_eau: ['Trieux', 'Leff'], littoral: true },
  { id: 'loudeac', nom: 'Loudéac', secteur: 'Centre / Blavet', lat: 48.18, lon: -2.75, cours_eau: ['Blavet', 'Oust', 'Lié'], littoral: false },
  { id: 'dinan', nom: 'Dinan', secteur: 'Rance / est', lat: 48.45, lon: -2.04, cours_eau: ['Rance', 'Arguenon'], littoral: true },
];

// Humidité du sol : cinq tranches de profondeur, pondérées (site : SOIL_LAYERS).
// Indice 0 % = sol sec (θ 0,10 m³/m³), 100 % = sol mouillé (θ 0,44).
export const COUCHES_SOL = [
  { cle: 'soil_moisture_0_to_1cm', profondeur: '0–1 cm', poids: 0.1 },
  { cle: 'soil_moisture_1_to_3cm', profondeur: '1–3 cm', poids: 0.15 },
  { cle: 'soil_moisture_3_to_9cm', profondeur: '3–9 cm', poids: 0.25 },
  { cle: 'soil_moisture_9_to_27cm', profondeur: '9–27 cm', poids: 0.3 },
  { cle: 'soil_moisture_27_to_81cm', profondeur: '27–81 cm', poids: 0.2 },
];
const SOL_SEC = 0.1;
const SOL_MOUILLE = 0.44;

export function etatSol(pct) {
  if (pct == null) return null;
  if (pct >= 90) return 'saturé';
  if (pct >= 75) return 'très humide';
  if (pct >= 60) return 'humide';
  if (pct >= 40) return 'normal';
  return 'sec';
}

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

// Indice d'humidité à l'heure i : une tranche manquante → pas d'indice (jamais comblé).
export function solA(hourly, i) {
  const couches = COUCHES_SOL.map(({ cle, profondeur }) => {
    const v = hourly?.[cle]?.[i];
    const theta = typeof v === 'number' && Number.isFinite(v) ? v : null;
    const indice = theta == null ? null : Math.min(100, Math.max(0, ((theta - SOL_SEC) / (SOL_MOUILLE - SOL_SEC)) * 100));
    return { profondeur, humidite_m3_m3: theta, indice_pct: indice == null ? null : Math.round(indice) };
  });
  const complet = couches.every((c) => c.indice_pct != null);
  const brut = complet ? COUCHES_SOL.reduce((a, c, k) => a + ((couches[k].humidite_m3_m3 - SOL_SEC) / (SOL_MOUILLE - SOL_SEC)) * 100 * c.poids, 0) : null;
  const indice = brut == null ? null : Math.round(Math.min(100, Math.max(0, brut)));
  return { indice_pct: indice, etat: etatSol(indice), couches };
}

// Résumé d'un secteur à partir des réponses Open-Meteo (pure : testée hors réseau).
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
  // Humidité du sol : l'heure la plus proche de maintenant.
  const ts = (sol?.hourly?.time ?? []).map((s) => s * 1000);
  let ks = ts.findIndex((x) => x >= now - 30 * 60 * 1000);
  if (ks < 0) ks = ts.length - 1;
  const humidite = ks >= 0 ? { ...solA(sol.hourly, ks), a: iso(ts[ks] / 1000) } : { indice_pct: null, etat: null, couches: [], a: null };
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
    sol: humidite,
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

const BASE = `${OPEN_METEO}?latitude=${SECTEURS.map((z) => z.lat).join(',')}&longitude=${SECTEURS.map((z) => z.lon).join(',')}&timezone=Europe%2FParis&timeformat=unixtime`;

const complets = (x) => x.length === SECTEURS.length && x.every((s) => Array.isArray(s?.hourly?.time));

async function lireSecteurs(parametres, quoi) {
  const x = liste(await fetchJson(`${BASE}&${parametres}`, 15000));
  if (!complets(x)) throw new Error(`api.open-meteo.com : ${quoi} au format inattendu`);
  return x;
}

// Lecture commune du site, ou null : sa panne ne doit rien changer ici.
const lireCommune = memo(60 * 1000, () => fetchJson(METEO_COMMUNE, 6000).catch(() => null));
const recente = (lu_le, secteurs) => Array.isArray(secteurs) && complets(secteurs) && Date.now() - Date.parse(lu_le) < COMMUNE_AGE_MAX;

const lirePrevision = memo(10 * 60 * 1000, async () => {
  const c = await lireCommune();
  if (recente(c?.lu_le, c?.meteo)) return { lu_le: c.lu_le, meteo: c.meteo };
  const meteo = await lireSecteurs('hourly=precipitation,wind_speed_10m,wind_gusts_10m,wind_direction_10m,pressure_msl&daily=precipitation_sum&forecast_days=5', 'prévision');
  return { lu_le: new Date().toISOString(), meteo };
});
const lireSols = memo(10 * 60 * 1000, async () => {
  const c = await lireCommune();
  if (recente(c?.sols_lus_le, c?.sols)) return c.sols;
  return lireSecteurs(`hourly=${COUCHES_SOL.map((x) => x.cle).join(',')}&past_days=1&forecast_days=3`, 'humidité des sols');
});

// Lecture brute des cinq secteurs : prévision (5 jours) et sols (hier à J+2).
// Sans les sols, la prévision de pluie reste donnée ; manquesMeteo dit le trou.
export async function lireMeteo() {
  const [prevision, sols] = await Promise.all([lirePrevision(), lireSols().catch(() => [])]);
  return { ...prevision, sols };
}
// Pour la pluie seule (get_meteo, synthèse) : si Open-Meteo ne répond pas, la
// pluie prévue du secours Météo-France (lib/pluie_prevue_mf.js), sans vent ni
// pression ; `secours` le dit. Les outils de la mer gardent lireMeteo : sans
// pression lue, ils le disent eux-mêmes.
export async function lireMeteoPluie(now = Date.now()) {
  try {
    return await lireMeteo();
  } catch (e) {
    let meteo;
    try {
      meteo = secteursAuFormatOpenMeteo(SECTEURS, now);
    } catch (e2) {
      throw new Error(`${e.message} ; ${e2.message}`);
    }
    const secours = infoSecours(e.message);
    return { lu_le: secours.lu_le, meteo, sols: [], secours };
  }
}

// Oublie les valeurs gardées (tests).
lireMeteo.vider = () => { lireCommune.vider(); lirePrevision.vider(); lireSols.vider(); };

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
    ...dire('humidité des sols non lue', (z) => z.sol.indice_pct == null),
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

export const SOURCE_METEO = 'Open-Meteo (meilleur modèle disponible : Météo-France sur la France, CC BY 4.0) : pluie, vent, pression et humidité du sol';
