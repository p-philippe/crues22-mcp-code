// Rivières : lectures communes du connecteur, reprises par le site Crues 22
// (api/commun.js) au lieu d'interroger Hub'Eau et Vigicrues chacun de son côté.
//
// - rivieresCommunes : hauteurs (50 h) et débits (20 h) des stations suivies ;
// - debitsCommuns : dernier débit de chaque rivière d'Eau 22 ;
// - vigilanceCommune : tronçons du 22 du flux Vigicrues, tels que publiés ;
// - previsionsCommunes : prévisions officielles Vigicrues, en hauteur.
//
// Une station non lue est nommée (non_lues) : jamais confondue avec une
// station muette.

import { getConfig } from './config.js';
import { lireEau22 } from './eau22.js';
import { partage } from './partage.js';
import { previsionsVigicrues } from './previsions_vigicrues.js';
import { hubeauDernieres, hubeauSeries, lots, vigicrues22 } from './sources.js';

const MIN = 60 * 1000;
export const HAUTEURS_H = 50;
export const DEBITS_H = 20;
// Hub'Eau met 10 à 16 s à rendre 50 h de mesures, 2 s pour 4 h (29/12/2026) :
// tout est relu une fois par demi-heure (mesures arrivées en retard), les
// dernières heures seulement entre-temps.
const RECENT_H = 4;
const COMPLET_MS = 30 * MIN;
const LOT = 4;
const DELAI_MS = 25000;

// [secondes Unix, millimètres ou litres par seconde], ordre chronologique.
const compact = (points) => points.map((p) => [Math.round(Date.parse(p.date) / 1000), Math.round(p.valeur * 1000)]);

// Nouvelles mesures ajoutées aux anciennes (une mesure corrigée remplace la
// première), sur les `heures` dernières heures.
export function fusionner(avant = [], apres = [], heures, now = Date.now()) {
  const depuis = now / 1000 - heures * 3600;
  return [...new Map([...avant, ...apres])].filter(([t]) => t >= depuis).sort((a, b) => a[0] - b[0]);
}

// Un lot en échec ne prive que ses stations, et seulement de leurs nouveautés :
// leurs mesures déjà lues restent, datées.
async function parLots(codes, heures, grandeur, avant, complet) {
  const groupes = lots(codes, LOT);
  const lus = await Promise.allSettled(groupes.map((lot) => hubeauSeries(lot, complet ? heures : RECENT_H, grandeur, LOT, DELAI_MS)));
  const series = {}; const nonLues = []; const erreurs = [];
  lus.forEach((r, i) => {
    if (r.status === 'rejected') erreurs.push(r.reason.message);
    for (const code of groupes[i]) {
      const points = fusionner(avant?.[code], compact(r.value?.[code] ?? []), heures);
      if (points.length) series[code] = points;
      else if (r.status === 'rejected') nonLues.push(code);
    }
  });
  return { series, nonLues, erreurs, rate: erreurs.length === groupes.length };
}

export const rivieresCommunes = partage('rivieres', { perime: (at, now) => now - at > 2 * MIN, garde: 24 * 60 * MIN }, async (avant) => {
  const codes = Object.keys((await getConfig()).stations);
  const lu_le = new Date().toISOString();
  const complet = !(Date.now() - Date.parse(avant?.complet_le) < COMPLET_MS) || avant.non_lues.length > 0;
  const [h, q] = await Promise.all([
    parLots(codes, HAUTEURS_H, 'H', avant?.hauteurs, complet),
    parLots(codes, DEBITS_H, 'Q', avant?.debits, complet),
  ]);
  if (h.rate) throw new Error(h.erreurs[0]);
  const sansSerie = codes.filter((c) => !h.series[c]?.length);
  const connues = sansSerie.length ? await hubeauDernieres(sansSerie) : {};
  return {
    lu_le, complet_le: complet && !h.erreurs.length ? lu_le : avant?.complet_le ?? null,
    source: 'Hub’Eau, hydrométrie temps réel (hauteurs et débits)',
    unites: { hauteurs: 'mm', debits: 'l/s' },
    hauteurs_heures: HAUTEURS_H, debits_heures: DEBITS_H,
    hauteurs: h.series, debits: q.series,
    dernieres: Object.fromEntries(Object.entries(connues).map(([c, p]) => [c, compact([p])[0]])),
    non_lues: h.nonLues, debits_non_lus: q.nonLues,
    ...(h.erreurs.length ? { erreurs: [...new Set(h.erreurs)] } : {}),
  };
});

// Dernier débit de chaque rivière d'Eau 22 (code de site Hub'Eau à 8 caractères) :
// la lecture ci-dessus pour les stations suivies ; les autres (petits cours
// d'eau) sont demandées à Hub'Eau, une fois par quart d'heure.
const debitsAutres = partage('debits-autres', { perime: (at, now) => now - at > 15 * MIN, garde: 24 * 60 * MIN }, async () => {
  const suivis = new Set(Object.keys((await getConfig()).stations).map((c) => c.slice(0, 8)));
  const autres = Object.keys((await lireEau22()).rivieres).filter((s) => !suivis.has(s));
  const lus = await hubeauDernieres(autres, 'Q');
  if (autres.length && !Object.keys(lus).length) throw new Error('hubeau.eaufrance.fr : débits des petits cours d’eau non lus');
  return Object.fromEntries(Object.entries(lus).map(([s, p]) => [s, compact([p])[0]]));
});

export async function debitsCommuns() {
  const [r, autres] = await Promise.all([rivieresCommunes(), debitsAutres().catch(() => ({}))]);
  const suivis = Object.entries(r.debits).filter(([, x]) => x.length).map(([c, x]) => [c.slice(0, 8), x.at(-1)]);
  return { lu_le: r.lu_le, source: 'Hub’Eau, hydrométrie temps réel : dernier débit, non contrôlé', unite: 'l/s', debits: { ...autres, ...Object.fromEntries(suivis) } };
}
debitsCommuns.vider = () => { debitsAutres.vider(); rivieresCommunes.vider(); };

export async function vigilanceCommune() {
  const { troncons } = await getConfig();
  const v = await vigicrues22();
  const code = (p) => p.CdEntCru || p.CdEntVigiCru || p.acroentcru;
  return { lu_le: v.lu_le, source: 'Vigicrues, flux InfoVigiCru', bulletin_le: v.DtHrInfoVigiCru ?? null, features: v.features.filter((f) => troncons.includes(code(f.properties))) };
}

export const previsionsCommunes = partage('previsions-vigicrues', { perime: (at, now) => now - at > 5 * MIN, garde: 30 * MIN }, async () => {
  const codes = Object.keys((await getConfig()).stations);
  const lu_le = new Date().toISOString();
  const lues = Object.entries(await previsionsVigicrues(codes));
  if (lues.every(([, v]) => v.statut === 'indisponible')) throw new Error(lues[0][1].erreur);
  return {
    lu_le,
    source: 'Vigicrues, prévisions officielles (SPC Vilaine et côtiers bretons), hauteurs en m',
    colonnes: ['date', 'basse', 'centrale', 'haute'],
    stations: Object.fromEntries(lues.map(([code, v]) => {
      const s = v.series?.hauteur_m;
      return [code, {
        statut: v.statut, ...(v.erreur ? { erreur: v.erreur } : {}),
        ...(s ? { produite_le: s.produite_le, commentaire: s.commentaire, points: s.points.map((p) => [p.date, p.basse, p.centrale, p.haute]) } : {}),
      }];
    })),
  };
});
