// GET /tuiles/fond/<z>/<x>/<y>.png et /tuiles/radar/<id>/<z>/<x>/<y>.png :
// images de carte du site Crues 22 (lib/tuiles.js). Lecture seule, sans jeton.

import { adresseTuile, lireTuile } from '../lib/tuiles.js';

// Fond : le plan change rarement, une semaine dans le navigateur et un mois dans
// les caches de Vercel. Radar : une image datée ne change plus.
const CACHE = {
  fond: 'public, max-age=604800, s-maxage=2592000, stale-while-revalidate=86400',
  radar: 'public, max-age=3600, s-maxage=7200',
};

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
  const url = Object.hasOwn(CACHE, p.couche ?? '') ? adresseTuile(p.couche, p) : null;
  if (!url) return repondre(404, 'Image inconnue ou hors des limites servies.');
  try {
    const { type, corps } = await lireTuile(url);
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', CACHE[p.couche]);
    return res.end(req.method === 'HEAD' ? undefined : corps);
  } catch (e) {
    return repondre(e.statut ?? 502, e.message);
  }
}
