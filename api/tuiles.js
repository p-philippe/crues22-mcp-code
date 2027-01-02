// GET /tuiles/radar/<id>/<z>/<x>/<y>.png : images du radar de pluie du site
// Crues 22 (lib/tuiles.js). Lecture seule, sans jeton.

import { adresseTuile, lireTuile } from '../lib/tuiles.js';

// Une image datée ne change plus.
const CACHE = 'public, max-age=3600, s-maxage=7200';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const repondre = (statut, erreur) => {
    res.statusCode = statut;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify({ erreur }));
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return repondre(405, 'Méthode non permise : GET seulement.');
  const p = Object.fromEntries(new URLSearchParams(req.query ?? new URL(req.url, 'https://x').search));
  const url = adresseTuile(p);
  if (!url) return repondre(404, 'Image inconnue ou hors des limites servies.');
  try {
    const { type, corps } = await lireTuile(url);
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', CACHE);
    return res.end(req.method === 'HEAD' ? undefined : corps);
  } catch (e) {
    return repondre(e.statut ?? 502, e.message);
  }
}
