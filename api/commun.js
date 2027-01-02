// GET /commun/<quoi>.json : lectures communes du connecteur, reprises par les
// sites Crues 22, Eau 22 et Ruissellement 22 pour afficher tous la même chose.
// Lecture seule, sans jeton : données publiques.

import { bulletinsCommuns } from '../lib/bulletin_spc.js';
import { meteoCommune, pluieCommunes, ventCommunes } from '../lib/meteo.js';
import { mareesCommunes } from '../lib/marees.js';
import { depuisRelecture } from '../lib/partage.js';
import { debitsCommuns, previsionsCommunes, rivieresCommunes, vigilanceCommune } from '../lib/rivieres.js';
import { pluieStations, restrictionsCommunes, ruisseauxOnde, seuilsRivieres } from '../lib/secheresse_sources.js';
import { serieJournaliere, stationsSeries } from '../lib/series.js';
import { sim2JoursDuMois, sim2Mois, sim2Recent } from '../lib/sim2.js';
import { solsCommunes } from '../lib/sols_sim2.js';
import { solsComparaisons } from '../lib/eau22.js';
import { lireRadar } from '../lib/tuiles.js';
import webcams from '../data/webcams.json' with { type: 'json' };

// Reprise par les caches de Vercel 5 min au plus, et jamais au-delà de la
// prochaine relecture (HH:05).
const jusquaRelecture = () => Math.max(1, Math.min(300, Math.floor((3600 * 1000 - depuisRelecture(Date.now())) / 1000)));

export const LECTURES = {
  meteo: { lire: meteoCommune, cache: jusquaRelecture },
  'pluie-communes': { lire: pluieCommunes, cache: jusquaRelecture },
  'vent-communes': { lire: ventCommunes, cache: jusquaRelecture },
  rivieres: { lire: rivieresCommunes, cache: () => 30 },
  debits: { lire: debitsCommuns, cache: () => 60 },
  vigilance: { lire: vigilanceCommune, cache: () => 30 },
  // Sans argument : le premier est l'heure de lecture, pas les paramètres de l'adresse.
  bulletins: { lire: () => bulletinsCommuns(), cache: () => 120 },
  previsions: { lire: previsionsCommunes, cache: () => 60 },
  marees: { lire: mareesCommunes, cache: () => 600 },
  // Images du radar de pluie disponibles ; les images sont sous /tuiles/radar/.
  radar: { lire: () => lireRadar(), cache: () => 120 },
  webcams: { lire: async () => webcams, cache: () => 300 },
  // Météo-France ne publie qu'une fois par jour : 10 min de cache suffisent.
  'sols-communes': { lire: solsCommunes, cache: () => 600 },
  // Eau 22 relu après 30 min, Ruissellement 22 après 10 min.
  'sols-comparaisons': { lire: () => solsComparaisons(), cache: () => 300 },
  // Autres sources d'Eau 22.
  restrictions: { lire: () => restrictionsCommunes(), cache: () => 60 },
  ruisseaux: { lire: () => ruisseauxOnde(), cache: () => 300 },
  'seuils-rivieres': { lire: () => seuilsRivieres(), cache: () => 300 },
  'pluie-stations': { lire: () => pluieStations(), cache: () => 300 },
  // Longues séries d'Eau 22, une station, une année ou un mois à la fois (paramètres dans l'adresse).
  'series-stations': { lire: () => stationsSeries(), cache: () => 300 },
  serie: { lire: (p) => serieJournaliere(p.get('type'), p.get('code')), cache: () => 300 },
  'sim2-recent': { lire: () => sim2Recent(), cache: () => 300 },
  'sim2-mois': { lire: (p) => sim2Mois(p.get('annee')), cache: () => 300 },
  'sim2-jours': { lire: (p) => sim2JoursDuMois(p.get('mois')), cache: () => 300 },
};

const ENTETES = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
};

export default async function handler(req, res) {
  const repondre = (statut, corps, cache = 'no-store') => {
    for (const [k, v] of Object.entries({ ...ENTETES, 'Cache-Control': cache })) res.setHeader(k, v);
    res.statusCode = statut;
    return res.end(corps == null || req.method === 'HEAD' ? undefined : JSON.stringify(corps));
  };
  if (req.method === 'OPTIONS') return repondre(204);
  if (req.method !== 'GET' && req.method !== 'HEAD') return repondre(405, { erreur: 'Méthode non permise : GET seulement.' });
  const p = new URLSearchParams(req.query ?? new URL(req.url, 'https://x').search);
  const quoi = p.get('quoi');
  const l = Object.hasOwn(LECTURES, quoi ?? '') ? LECTURES[quoi] : null;
  if (!l) return repondre(404, { erreur: `Lecture inconnue. Lectures : ${Object.keys(LECTURES).join(', ')}.` });
  try {
    return repondre(200, await l.lire(p), `public, max-age=0, s-maxage=${l.cache()}`);
  } catch (e) {
    return repondre(e.statut ?? 502, { erreur: e.message });
  }
}
