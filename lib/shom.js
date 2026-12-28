// Marégraphe du Shom à Saint-Quay-Portrieux, le seul des Côtes-d'Armor :
// surcote prévue et hauteur de la mer mesurée.
//
// Surcote prévue : écart entre le niveau de la mer attendu et la marée
// astronomique, pression et vent compris, toutes les 10 minutes, à quatre jours
// environ. La houle n'y est pas.
//
// Service sans clé de data.shom.fr (réseau REFMAR, Licence Ouverte 2.0). La
// source 9 (surcote prévue) n'est pas décrite dans l'aide du Shom : la réponse
// est donc contrôlée, et l'estimation par la pression (lib/meteo.js) prend le
// relais dès que la série manque, change de forme ou ne couvre pas l'heure.
//
// Hauteur mesurée (source 1) : une mesure brute par minute, non validée par le
// Shom, reçue avec quelques minutes de retard.

import { fetchJson, memo } from './http.js';

const OBSERVATIONS = 'https://services.data.shom.fr/maregraphie/observation/json';
// zh : cote du zéro hydrographique dans l'IGN69 (fiche du marégraphe, lue le 25 décembre 2026).
export const MAREGRAPHE = { id: 506, nom: 'Saint-Quay-Portrieux', zh: -5.908 };
const SOURCE_MESURE = 1;
const SOURCE_SURCOTE = 9;

const H = 3600 * 1000;
const PAS_MS = 10 * 60 * 1000;
// Hors de ces bornes (m), une valeur est tenue pour une erreur.
const SURCOTE_MIN_M = -2;
const SURCOTE_MAX_M = 3;
const HAUTEUR_MIN_M = -1;
const HAUTEUR_MAX_M = 16;

// Au-delà, la dernière mesure ne dit plus où en est la mer.
const MESURE_ANCIENNE_MIN = 60;
// Fenêtre lue : plus d'une marée, pour contenir toujours une pleine mer.
const FENETRE_MESURE_H = 14;
const TENDANCE_MIN = 20;
const ETALE_CM = 5;

const isoZ = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// { data: [{ idstation: 506, idsource: 9, value: -0.03, timestamp: "2026/12/25 00:00:00" }] },
// en mètres et en UTC → [{ t, m }] triés, pour une source et des bornes données.
// Entrée illisible ignorée.
function parseSerie(json, source, min, max) {
  if (!Array.isArray(json?.data)) return [];
  const out = [];
  for (const x of json.data) {
    if (Number(x?.idstation) !== MAREGRAPHE.id || Number(x.idsource) !== source) continue;
    const d = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(x.timestamp);
    if (!d || typeof x.value !== 'number' || !(x.value >= min && x.value <= max)) continue;
    const t = Date.parse(`${d[1]}-${d[2]}-${d[3]}T${d[4]}Z`);
    if (Number.isFinite(t)) out.push({ t, m: x.value });
  }
  return out.sort((a, b) => a.t - b.t);
}

export const parseSurcote = (json) => parseSerie(json, SOURCE_SURCOTE, SURCOTE_MIN_M, SURCOTE_MAX_M).map(({ t, m }) => ({ t, cm: Math.round(m * 100) }));

// Mesures brutes, chacune remplacée par la médiane d'elle-même et de ses deux
// voisines de chaque côté : une valeur isolée aberrante ne fait pas un maximum.
export function parseMesures(json) {
  const brutes = parseSerie(json, SOURCE_MESURE, HAUTEUR_MIN_M, HAUTEUR_MAX_M);
  return brutes.map(({ t }, i) => {
    const v = brutes.slice(Math.max(0, i - 2), i + 3).map((p) => p.m).sort((a, b) => a - b);
    return { t, m: v[Math.floor(v.length / 2)] };
  });
}

// Surcote (cm) à un instant : le point le plus proche, à 10 minutes au plus ;
// null au-delà (trou dans la série, ou échéance non couverte).
export function surcoteA(serie, ms) {
  let best = null;
  for (const p of serie ?? []) if (!best || Math.abs(p.t - ms) < Math.abs(best.t - ms)) best = p;
  return best && Math.abs(best.t - ms) <= PAS_MS ? best.cm : null;
}

const adresse = (source, de, a) => `${OBSERVATIONS}/${MAREGRAPHE.id}?sources=${source}&dtStart=${isoZ(de)}&dtEnd=${isoZ(a)}`;

export const lireSurcoteShom = memo(10 * 60 * 1000, async () => {
  const now = Date.now();
  const serie = parseSurcote(await fetchJson(adresse(SOURCE_SURCOTE, now - H, now + 73 * H), 8000));
  if (!serie.length) throw new Error('services.data.shom.fr : aucune surcote prévue lisible');
  // Une série figée (des zéros, par ex.) n'est pas une mer calme.
  if (serie.length > 12 && serie.every((p) => p.cm === serie[0].cm)) throw new Error('services.data.shom.fr : surcote prévue figée, écartée');
  return { lu_le: isoZ(now), serie };
});

export const lireMesuresShom = memo(5 * 60 * 1000, async () => {
  const now = Date.now();
  const serie = parseMesures(await fetchJson(adresse(SOURCE_MESURE, now - FENETRE_MESURE_H * H, now), 8000));
  if (!serie.length) throw new Error('services.data.shom.fr : aucune hauteur mesurée lisible');
  return serie;
});

const niveau = ({ t, m }) => ({ a: isoZ(t), hauteur_m: +m.toFixed(2), cote_m_ngf: +(m + MAREGRAPHE.zh).toFixed(2) });

// Dernière pleine mer mesurée : le point le plus récent qu'aucun autre ne
// dépasse à 2 h près, avec au moins une demi-heure de mesures de chaque côté.
// null si la mer monte encore ou si des mesures manquent autour (sommet
// peut-être perdu).
function dernierePleineMer(serie) {
  const autour = (t, min) => serie.filter((q) => Math.abs(q.t - t) <= min * 60000);
  const fin = serie.at(-1).t;
  return serie.findLast((p) => p.t - serie[0].t >= 30 * 60000 && fin - p.t >= 30 * 60000
    && autour(p.t, 120).every((q) => q.m <= p.m) && autour(p.t, 30).length >= 45) ?? null;
}

// Dernière hauteur mesurée, sens de la marée, dernière pleine mer mesurée.
export function resumeMesures(serie, now = Date.now()) {
  const derniere = serie.at(-1);
  const age = Math.round((now - derniere.t) / 60000);
  const avant = serie.findLast((p) => p.t <= derniere.t - TENDANCE_MIN * 60000);
  const ecart = avant && derniere.t - avant.t <= 2 * TENDANCE_MIN * 60000 ? Math.round((derniere.m - avant.m) * 100) : null;
  const pleineMer = dernierePleineMer(serie);
  return {
    lieu: MAREGRAPHE.nom,
    ...(age > MESURE_ANCIENNE_MIN ? { etat: 'ancien', avertissement: `Dernière mesure il y a ${age} min : elle ne dit plus où en est la mer.` } : {}),
    derniere: { ...niveau(derniere), age_min: age },
    tendance: ecart == null ? null : Math.abs(ecart) < ETALE_CM ? 'étale' : ecart > 0 ? 'monte' : 'descend',
    derniere_pleine_mer: pleineMer ? niveau(pleineMer) : null,
    nature: 'Mesure brute, non validée par le Shom, au seul marégraphe des Côtes-d’Armor. Hauteur au-dessus du zéro des cartes de ce port : elle ne vaut pas pour un autre port ; la cote en m NGF est comparable.',
  };
}

export const SOURCE_SHOM = `Shom, surcote prévue au marégraphe de ${MAREGRAPHE.nom} (data.shom.fr, réseau REFMAR, DOI 10.17183/REFMAR#${MAREGRAPHE.id}, Licence Ouverte 2.0), appliquée à toute la côte.`;
export const SOURCE_MESURES = `Shom, marégraphe de ${MAREGRAPHE.nom} (data.shom.fr, réseau REFMAR, DOI 10.17183/REFMAR#${MAREGRAPHE.id}, Licence Ouverte 2.0).`;
