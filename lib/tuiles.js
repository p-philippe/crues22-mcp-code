// Radar de pluie RainViewer (usage personnel et éducatif, source à citer),
// repris par le connecteur pour le site Crues 22 : le navigateur ne s'adresse
// pas à la source, et les caches de Vercel et du navigateur évitent de
// redemander deux fois la même image. Le fond de carte n'est pas une donnée :
// le site le lit directement à la Géoplateforme.

import { fetchJson, UA } from './http.js';
import { partage } from './partage.js';

const RADAR_LISTE = 'https://api.rainviewer.com/public/weather-maps.json';
const RADAR_TUILES = 'https://tilecache.rainviewer.com/v2/radar';
const MIN = 60 * 1000;
const ID = /^[A-Za-z0-9_]{1,40}$/;

export const lireRadar = partage('radar', { perime: (at, now) => now - at > 5 * MIN, garde: 60 * MIN }, async () => {
  const d = await fetchJson(RADAR_LISTE, 10000);
  const images = [...(d?.radar?.past ?? []), ...(d?.radar?.nowcast ?? [])]
    .map((f) => ({ time: f.time, id: String(f.path ?? '').split('/').pop() }))
    .filter((f) => Number.isFinite(f.time) && ID.test(f.id));
  if (!images.length) throw new Error('api.rainviewer.com : aucune image radar');
  return {
    lu_le: new Date().toISOString(),
    source: 'RainViewer (https://www.rainviewer.com/)',
    zoom_max: 7,
    tuiles: '/tuiles/radar/{id}/{z}/{x}/{y}.png',
    images,
  };
});

// Emprise servie : l'Europe de l'Ouest. Le connecteur ne sert pas de relais
// pour le reste du monde.
const EUROPE = { o: -30, e: 30, s: 30, n: 65 };

const entier = (v) => (/^\d{1,7}$/.test(String(v ?? '')) ? Number(v) : null);
const lon = (x, z) => (x / 2 ** z) * 360 - 180;
const lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

// Adresse de l'image à la source, ou null si la demande est hors des limites.
export function adresseTuile({ z, x, y, id }) {
  const [nz, nx, ny] = [entier(z), entier(x), entier(y)];
  if (nz == null || nx == null || ny == null || nz > 7 || nx >= 2 ** nz || ny >= 2 ** nz) return null;
  if (lon(nx + 1, nz) < EUROPE.o || lon(nx, nz) > EUROPE.e || lat(ny, nz) < EUROPE.s || lat(ny + 1, nz) > EUROPE.n) return null;
  return ID.test(String(id ?? '')) ? `${RADAR_TUILES}/${id}/256/${nz}/${nx}/${ny}/2/1_1.png` : null;
}

export async function lireTuile(url, ms = 10000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'image/png' }, signal: AbortSignal.timeout(ms) });
  const type = r.headers.get('content-type') ?? '';
  if (!r.ok || !type.startsWith('image/')) {
    throw Object.assign(new Error(`${new URL(url).host} : HTTP ${r.status}`), { statut: r.status === 404 ? 404 : 502 });
  }
  return { type, corps: Buffer.from(await r.arrayBuffer()) };
}
