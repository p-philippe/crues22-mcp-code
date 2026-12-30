// GET /api/pluie-mf (ou /pluie-mf.json) : dernière pluie prévue Météo-France
// lue en direct (AROME 0,025° puis ARPEGE 0,1°, « Données PNT » data.gouv.fr,
// licence ouverte), aux 49 points des bassins, aux 5 secteurs du site et aux
// 103 points des communes (carte Météo du site), en
// dixièmes de mm par heure (fin de l'heure, UTC). C'est le secours
// d'Open-Meteo du connecteur ; le site Crues 22 le prend aussi pour ses
// onglets Météo et Carte quand Open-Meteo ne répond pas. Lecture seule, sans
// jeton : données publiques.

import releve from '../data/pluie_prevue_mf.json' with { type: 'json' };

const ENTETES = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
  // Relu quatre fois par jour ; chaque relecture redéploie, ce qui vide le cache.
  'Cache-Control': 'public, max-age=300, s-maxage=1800, stale-while-revalidate=3600',
};

export default function handler(req, res) {
  for (const [k, v] of Object.entries(ENTETES)) res.setHeader(k, v);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ erreur: 'Méthode non permise : GET seulement.' }));
  }
  res.statusCode = 200;
  return res.end(req.method === 'HEAD' ? undefined : JSON.stringify(releve));
}
