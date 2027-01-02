// Images de carte reprises par le site Crues 22 à travers le connecteur : fond
// de carte Plan IGN v2 (Géoplateforme, licence ouverte) et radar de pluie
// RainViewer (usage personnel et éducatif, source à citer). Le navigateur ne
// s'adresse plus à ces sources ; les caches de Vercel et du navigateur
// évitent de redemander deux fois la même image.

import { fetchJson, UA } from './http.js';
import { partage } from './partage.js';

const RADAR_LISTE = 'https://api.rainviewer.com/public/weather-maps.json';
const RADAR_TUILES = 'https://tilecache.rainviewer.com/v2/radar';
const FOND = 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0'
  + '&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png';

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

// Emprises servies : l'Europe de l'Ouest aux petites échelles, la France aux
// grandes. Le connecteur ne sert pas de relais pour le reste du monde.
const EUROPE = { o: -30, e: 30, s: 30, n: 65 };
const FRANCE = { o: -6.5, e: 10, s: 41, n: 51.5 };

const entier = (v) => (/^\d{1,7}$/.test(String(v ?? '')) ? Number(v) : null);
const lon = (x, z) => (x / 2 ** z) * 360 - 180;
const lat = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;

// Adresse de l'image à la source, ou null si la demande est hors des limites.
export function adresseTuile(couche, { z, x, y, id }) {
  const [nz, nx, ny] = [entier(z), entier(x), entier(y)];
  const zMax = couche === 'radar' ? 7 : 18;
  if (nz == null || nx == null || ny == null || nz > zMax || nx >= 2 ** nz || ny >= 2 ** nz) return null;
  const b = nz <= 7 ? EUROPE : FRANCE;
  if (lon(nx + 1, nz) < b.o || lon(nx, nz) > b.e || lat(ny, nz) < b.s || lat(ny + 1, nz) > b.n) return null;
  if (couche === 'fond') return `${FOND}&TILEMATRIX=${nz}&TILEROW=${ny}&TILECOL=${nx}`;
  if (couche === 'radar' && ID.test(String(id ?? ''))) return `${RADAR_TUILES}/${id}/256/${nz}/${nx}/${ny}/2/1_1.png`;
  return null;
}

export async function lireTuile(url, ms = 10000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'image/png' }, signal: AbortSignal.timeout(ms) });
  const type = r.headers.get('content-type') ?? '';
  if (!r.ok || !type.startsWith('image/')) {
    throw Object.assign(new Error(`${new URL(url).host} : HTTP ${r.status}`), { statut: r.status === 404 ? 404 : 502 });
  }
  return { type, corps: Buffer.from(await r.arrayBuffer()) };
}
