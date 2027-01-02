// Carré de 8 km de Météo-France (grille SAFRAN de SIM2) de chaque commune des
// Côtes-d'Armor, pour l'humidité des sols par commune (lib/sols_sim2.js).
// Chaque commune prend le carré dont le centre est le plus proche du centre de
// son contour (plus grand morceau, centre de surface). Contours : ceux de la
// carte Météo du site (IGN ADMIN EXPRESS, mêmes 344 communes et mêmes codes).
// À relancer seulement si les communes changent : node scripts/sync-sols-carres.js

import { readFileSync, writeFileSync } from 'node:fs';

const GRILLE = 'https://meteofrance.s3.sbg.io.cloud.ovh.net/data/REF_CC/SIM/coordonnees_grille_safran_lambert-2-etendu.csv';
const COMMUNES = new URL('../public/carte/communes.json', import.meta.url);

const lire = async (url, f) => { const r = await fetch(url); if (!r.ok) throw new Error(`${url} : HTTP ${r.status}`); return f(r); };
const csv = await lire(GRILLE, (r) => r.text());
const geo = JSON.parse(readFileSync(COMMUNES, 'utf8'));
const grille = csv.trim().split('\n').slice(1).map((l) => {
  const [x, y, la, lo] = l.split(';');
  return { x: Number(x), y: Number(y), la: Number(la.replace(',', '.')), lo: Number(lo.replace(',', '.')) };
});

function centre(g) {
  const anneaux = (g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates]).map((p) => p[0]);
  const a = anneaux.reduce((m, r) => (r.length > m.length ? r : m));
  let A = 0; let cx = 0; let cy = 0;
  for (let i = 0; i + 1 < a.length; i++) {
    const [x0, y0] = a[i]; const [x1, y1] = a[i + 1]; const c = x0 * y1 - x1 * y0;
    A += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c;
  }
  return [cy / (3 * A), cx / (3 * A)];
}

const carres = []; const rang = new Map(); const communes = {};
for (const f of geo.features) {
  const [la, lo] = centre(f.geometry);
  const k = Math.cos((la * Math.PI) / 180);
  let best = null; let d = Infinity;
  for (const g of grille) { const e = (g.la - la) ** 2 + ((g.lo - lo) * k) ** 2; if (e < d) { d = e; best = g; } }
  const cle = `${best.x};${best.y}`;
  if (!rang.has(cle)) { rang.set(cle, carres.length); carres.push([best.x, best.y, best.la, best.lo]); }
  communes[f.properties.c] = rang.get(cle);
}
writeFileSync(new URL('../data/sols_communes_sim2.json', import.meta.url), `${JSON.stringify({
  source: 'Carrés de 8 km de la grille SAFRAN de Météo-France (SIM2, coordonnées Lambert II étendu en hm, puis latitude et longitude du centre) ; chaque commune prend le carré le plus proche du centre de son contour (IGN ADMIN EXPRESS). scripts/sync-sols-carres.js.',
  carres, communes,
})}\n`);
console.log(`${Object.keys(communes).length} communes, ${carres.length} carrés`);
