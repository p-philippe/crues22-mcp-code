// Humidité des sols par commune : indice d'humidité du sol (SWI) du modèle
// SIM2 de Météo-France, jour par jour, au carré de 8 km de chaque commune des
// Côtes-d'Armor. Source unique de l'état des sols : carte Sols de Crues 22 et
// Ruissellement 22 (/commun/sols-communes.json), outils du connecteur ; Eau 22
// reprend la même lecture (lib/sim2.js) pour l'écart à la saison.
//
// SWI = (eau du sol − point de flétrissement) / (capacité au champ − point de
// flétrissement), calculé par Météo-France pour le sol de chaque carré :
// 0 = sol sec pour les plantes, 1 = sol plein (capacité au champ), au-delà =
// sol gorgé, l'eau en trop s'écoule. Ce n'est pas une prévision : le fichier
// « latest » (≈ 60 derniers jours, toute la France, ≈ 20 Mo compressés) est
// republié vers 8 h UTC avec la veille ; il peut prendre plusieurs jours de
// retard (jours fériés). Le dernier jour publié est toujours donné.

import { readFileSync } from 'node:fs';
import { MAILLES, sim2Recent } from './sim2.js';

export const PAGE_SIM2 = 'https://www.data.gouv.fr/datasets/donnees-changement-climatique-sim-quotidienne';
export const SOURCE_SOLS = 'Météo-France, modèle SIM2 (indice d’humidité du sol SWI, carrés de 8 km), data.gouv.fr « Données changement climatique – SIM quotidienne »';
export const JOURS_SOLS = 30;
const H = 3600 * 1000;

export const CARRES = JSON.parse(readFileSync(new URL('../data/sols_communes_sim2.json', import.meta.url)));

const date = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

// Rang de chaque carré de commune parmi les carrés lus (tous y sont : vérifié par un test).
const RANG = new Map(MAILLES.map(([x, y], i) => [`${x};${y}`, i]));
const LUS = CARRES.carres.map(([x, y]) => RANG.get(`${x};${y}`));

// SWI et pluie (mm) par carré de commune, sur les JOURS_SOLS derniers jours publiés.
// Un jour absent pour un carré reste nul, jamais comblé.
export function solsDe(d) {
  const n = Math.max(0, d.dates.length - JOURS_SOLS);
  const serie = (f) => LUS.map((i) => d.dates.slice(n).map((_, k) => f(i, n + k)));
  const { SWI, PRELIQ, PRENEI } = d.colonnes;
  const jours = d.dates.slice(n).map(date);
  return {
    lu_le: d.lu_le, publie_le: d.publie_le,
    jusqua: jours.at(-1),
    source: SOURCE_SOLS, page: PAGE_SIM2,
    lecture: 'swi : 0 = sol sec pour les plantes, 1 = sol plein (capacité au champ), au-delà = sol gorgé ; jour J = moyenne de la journée. pluie : pluie et neige tombées dans le carré ce jour-là (mm, analyse SAFRAN). null = valeur absente, jamais comblée. Pas une prévision : la veille au mieux.',
    jours,
    carres: CARRES.carres,
    swi: serie((i, k) => SWI[i][k] == null ? null : Math.round(SWI[i][k] * 1000) / 1000),
    pluie: serie((i, k) => (PRELIQ[i][k] == null || PRENEI[i][k] == null ? null : Math.round((PRELIQ[i][k] + PRENEI[i][k]) * 10) / 10)),
    communes: CARRES.communes,
  };
}

// Relue chaque heure ; le fichier n'est retéléchargé que s'il a changé (lib/sim2.js).
let vu = null; let sols = null;
export async function solsCommunes() {
  const d = await sim2Recent();
  if (d !== vu) { sols = solsDe(d); vu = d; }
  return sols;
}
solsCommunes.vider = sim2Recent.vider;

// Un seul état des sols pour tous : cet indice. Mêmes mots et mêmes bornes que
// l'onglet Sols du site Crues 22 (src/lib/crues/sols-carte.ts, CLASSES).
export const MOTS_SOLS = [[0.5, 'sec'], [0.7, 'assez sec'], [0.9, 'humide'], [1, 'très humide'], [1.1, 'plein'], [Infinity, 'gorgé d’eau']];
export const motSol = (v) => (v == null ? null : MOTS_SOLS.find(([max]) => v < max)[1]);

const jours = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / (24 * H));

// Dernier indice publié d'une commune, avec son jour ; un jour vide n'est jamais
// comblé, le précédent est donné avec sa date.
export function solCommune(d, insee, now = Date.now()) {
  const i = d?.communes?.[insee];
  const swi = d?.swi?.[i] ?? [];
  let k = swi.length - 1;
  while (k >= 0 && swi[k] == null) k--;
  if (k < 0) return { indice: null, etat: null, jour: null };
  const retard = jours(d.jours[k], new Date(now).toISOString().slice(0, 10));
  const avant = swi[k - 7] ?? null;
  return {
    indice: swi[k], etat: motSol(swi[k]), jour: d.jours[k],
    evolution_7_jours: avant == null ? null : +(swi[k] - avant).toFixed(2),
    ...(retard > 2 ? { avertissement: `Météo-France n’a rien publié depuis ${retard} jours : le sol a pu changer.` } : {}),
  };
}

export const LECTURE_SOLS = [
  'Un seul indice des sols pour Crues 22, Eau 22 et Ruissellement 22 : celui de Météo-France (SIM2). 0 = sol sec pour les plantes, 1 = sol plein, au-delà l’eau en trop s’écoule. C’est la moyenne d’une journée passée, la veille au mieux : toujours donner sa date.',
  'Il ne dit rien d’aujourd’hui ni des jours à venir : pour la suite, regarder la pluie prévue.',
  '« Pour la saison » (Eau 22) : le même indice, en moyenne sur 30 jours, comparé aux mêmes jours des années passées. Un sol peut être humide et pourtant plus sec que d’habitude en hiver.',
];

// Communes par état, au dernier jour publié.
export function solsDepartement(d) {
  const parEtat = Object.fromEntries(MOTS_SOLS.map(([, m]) => [m, 0]));
  let sans = 0;
  for (const insee of Object.keys(d.communes)) {
    const v = d.swi[d.communes[insee]]?.at(-1) ?? null;
    if (v == null) sans++; else parEtat[motSol(v)]++;
  }
  return { jour: d.jusqua, communes_par_etat: parEtat, ...(sans ? { communes_sans_valeur: sans } : {}) };
}
