// Pluie et sols de Météo-France (modèle SIM2, carrés de 8 km), lus une fois
// pour tous : état des sols (lib/sols_sim2.js) et longues séries d'Eau 22.
//
// - sim2Recent : fichier « latest », jour par jour sur les deux derniers mois ;
// - sim2Mois(annee) : totaux de chaque mois, depuis 1991 ;
// - sim2JoursDuMois(mois) : pluie de chaque jour d'un mois passé, tirée du
//   fichier de l'année (≈ 140 Mo, lu en flux : 10 à 20 s).
//
// Chaque fichier n'est rechargé que s'il a changé (demande conditionnelle).
// Valeurs telles que publiées ; une valeur absente reste nulle, jamais comblée.

import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { UA } from './http.js';
import { partage } from './partage.js';

const RACINE = 'https://meteofrance.s3.sbg.io.cloud.ovh.net/data/REF_CC';
export const URL_SIM2 = `${RACINE}/SIM/QUOT_SIM2_latest.csv.gz`;
export const PREMIERE_ANNEE = 1991;
const H = 3600 * 1000;
const J = 24 * H;

export const MAILLES = JSON.parse(readFileSync(new URL('../data/mailles_sim2.json', import.meta.url))).mailles;

// Lignes d'un flux de texte, par paquets : le fichier d'une année en compte 3,6 millions.
export async function* lignes(flux) {
  let reste = '';
  for await (const bloc of flux) {
    const l = (reste + bloc.toString('latin1')).split('\n');
    reste = l.pop();
    yield l;
  }
  if (reste) yield [reste];
}

// Lignes « LAMBX;LAMBY;DATE;… » → { dates, colonnes: { NOM: [maille][date] } }.
// `debut` : ne garder que les dates qui commencent ainsi (« 202512 »).
export async function extraire(source, colonnes, mailles = MAILLES, debut = '') {
  const rang = new Map(mailles.map(([x, y], i) => [`${x};${y}`, i]));
  let ou = null;
  const lu = new Map();
  for await (const paquet of source) {
    for (const l of typeof paquet === 'string' ? [paquet] : paquet) {
      if (!ou) {
        const h = l.trim().split(';');
        ou = colonnes.map((c) => h.indexOf(c));
        if (h[0] !== 'LAMBX' || h[2] !== 'DATE' || Math.min(...ou) < 0) throw new Error('SIM2 : en-tête inattendu');
        continue;
      }
      const b = l.indexOf(';', l.indexOf(';') + 1);
      const i = rang.get(l.slice(0, b));
      if (i == null || !l.startsWith(debut, b + 1)) continue;
      const p = l.trim().split(';');
      if (!lu.has(p[2])) lu.set(p[2], new Map());
      lu.get(p[2]).set(i, ou.map((k) => (p[k] === '' || !Number.isFinite(Number(p[k])) ? null : Number(p[k]))));
    }
  }
  if (!ou) throw new Error('SIM2 : fichier vide');
  const dates = [...lu.keys()].sort();
  if (!dates.length) throw new Error('SIM2 : aucun carré des Côtes-d’Armor dans le fichier');
  return { dates, colonnes: Object.fromEntries(colonnes.map((c, k) => [c, mailles.map((_, i) => dates.map((d) => lu.get(d).get(i)?.[k] ?? null))])) };
}

// Lecture partagée d'un fichier ; 304 : les valeurs gardées sont encore bonnes.
const fichier = (cle, url, colonnes, { perime, garde, delai = 60 * 1000, debut }) => partage(cle, { perime: (at, now) => now - at > perime, garde }, async (avant) => {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, ...(avant?.publie_le ? { 'If-Modified-Since': new Date(avant.publie_le).toUTCString() } : {}) },
    signal: AbortSignal.timeout(delai),
  });
  const lu_le = new Date().toISOString();
  if (r.status === 304 && avant) return { ...avant, lu_le };
  if (!r.ok) throw Object.assign(new Error(`meteofrance.s3.sbg.io.cloud.ovh.net : HTTP ${r.status}`), r.status === 404 ? { statut: 404 } : {});
  const x = await extraire(lignes(Readable.fromWeb(r.body).pipe(createGunzip())), colonnes, MAILLES, debut);
  const modifie = Date.parse(r.headers.get('last-modified') ?? '');
  return {
    lu_le, publie_le: Number.isFinite(modifie) ? new Date(modifie).toISOString() : null,
    source: 'Météo-France, modèle SIM2, data.gouv.fr (Données changement climatique)',
    lecture: 'colonnes[NOM][maille][date], valeurs telles que publiées ; null = valeur absente.',
    mailles: MAILLES, ...x,
  };
});

export const sim2Recent = fichier('sim2-recent', URL_SIM2, ['PRENEI', 'PRELIQ', 'ETP', 'SWI', 'SSWI_10J'], { perime: H, garde: 7 * J });

const refus = (message) => { throw Object.assign(new Error(message), { statut: 400 }); };
const gardees = (fabrique) => { const m = new Map(); return (k) => { if (!m.has(k)) m.set(k, fabrique(k)); return m.get(k); }; };

const parAnnee = gardees((a) => fichier(`sim2-mois-${a}`, `${RACINE}/SIM_MENS/MENS_SIM2_${a}.csv.gz`, ['PRETOTM', 'ETP', 'SWI', 'SSWI1'], { perime: 6 * H, garde: 60 * J }));
export function sim2Mois(annee, now = Date.now()) {
  const a = Number(annee);
  if (!/^\d{4}$/.test(annee ?? '') || a < PREMIERE_ANNEE || a > new Date(now).getUTCFullYear()) refus(`annee : de ${PREMIERE_ANNEE} à cette année.`);
  return parAnnee(a)();
}

// Mois utiles à Eau 22 : ceux des 14 derniers mois. Le fichier de l'année est lourd : pas d'autre mois.
const parMois = gardees((m) => fichier(`sim2-jours-${m}`, `${RACINE}/SIM/QUOT_SIM2_${m.slice(0, 4)}.csv.gz`, ['PRENEI', 'PRELIQ'], { perime: 6 * H, garde: 60 * J, delai: 200 * 1000, debut: m.replace('-', '') }));
export function sim2JoursDuMois(mois, now = Date.now()) {
  const n = new Date(now);
  const age = /^\d{4}-(0[1-9]|1[0-2])$/.test(mois ?? '') ? (n.getUTCFullYear() - mois.slice(0, 4)) * 12 + n.getUTCMonth() + 1 - mois.slice(5) : -1;
  if (age < 0 || age > 14) refus('mois : AAAA-MM, dans les 14 derniers mois.');
  return parMois(mois)();
}
