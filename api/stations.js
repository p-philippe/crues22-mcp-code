// GET /api/stations (ou /stations.json) : catalogue public des stations et de
// leurs seuils sourcés, en JSON. Lecture seule, sans jeton : données publiques.

import { catalogue } from '../lib/catalogue.js';

const ENTETES = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
  // Le catalogue change au plus une fois par mois (relevé du 1er).
  'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
};

export default async function handler(req, res) {
  for (const [k, v] of Object.entries(ENTETES)) res.setHeader(k, v);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ erreur: 'Méthode non permise : GET seulement.' }));
  }
  res.statusCode = 200;
  return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(await catalogue()));
}
