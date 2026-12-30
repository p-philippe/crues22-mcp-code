// Autres sources d'Eau 22, lues ici et reprises par lui (règle commune : le
// connecteur lit, les sites reprennent) :
//
// - restrictionsCommunes : restrictions d'eau de chaque commune (VigiEau) ;
// - ruisseauxOnde : dernière observation de chaque petit ruisseau (réseau ONDE) ;
// - seuilsRivieres : seuils de sécheresse des rivières (DREAL Bretagne) ;
// - pluieStations : pluie des stations de Météo-France sur 30 jours, dont Eau 22
//   n'a besoin que si SIM2 est en retard.

import { createGunzip, createInflateRaw } from 'node:zlib';
import { Readable } from 'node:stream';
import { UA, fetchJson } from './http.js';
import { partage } from './partage.js';
import { pagesHubeau, stationsSeries } from './series.js';
import { lignes } from './sim2.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const J = 24 * H;
const jeu = (id) => fetchJson(`https://www.data.gouv.fr/api/1/datasets/${id}/`, 30 * 1000);

async function telecharger(url, delai = 60 * 1000) {
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(delai) });
  if (!r.ok) throw new Error(`${new URL(url).host} : HTTP ${r.status}`);
  return r;
}
// La ressource la plus récente : les titres portent l'année.
function ressource(d, choix) {
  const r = (d?.resources ?? []).filter((x) => choix(x.title)).sort((a, b) => (a.title < b.title ? -1 : 1)).at(-1);
  if (!r) throw new Error('data.gouv.fr : ressource introuvable');
  return r;
}

// ------------------------------------------------------------ Restrictions

const ENTREE = Buffer.from('{"commune":');

// Communes d'un département dans le fichier de VigiEau (800 Mo une fois décompressé, lu au fil de l'eau) :
// chaque commune y a ses niveaux de chaque jour de l'année. Seul le dernier jour est gardé.
export async function restrictionsDe(flux, departement = '22') {
  const jours = {};
  const debut = Buffer.from(`{"commune":{"code":"${departement}`);
  const prendre = (bloc) => {
    if (!bloc.subarray(0, debut.length).equals(debut)) return;
    const c = JSON.parse(bloc.subarray(0, bloc.lastIndexOf('}') + 1).toString('utf8'));
    jours[c.commune.code] = c.restrictions.reduce((a, b) => (b.date > a.date ? b : a));
  };
  let reste = Buffer.alloc(0);
  for await (const morceau of flux) {
    const b = reste.length ? Buffer.concat([reste, morceau]) : morceau;
    let i = b.indexOf(ENTREE);
    if (i < 0) { reste = b; continue; }
    for (let k; (k = b.indexOf(ENTREE, i + 1)) >= 0; i = k) prendre(b.subarray(i, k));
    reste = b.subarray(i);
  }
  if (!reste.toString('latin1').trimEnd().endsWith(']')) throw new Error('VigiEau : fichier coupé');
  prendre(reste);
  return jours;
}

const VIGIEAU = '662a5e2cd71b24df5e9a0827';
const CHAMPS = ['AEP', 'SUP', 'SOU'];

// Fichier publié chaque matin vers 5 h UTC : sa date est regardée toutes les dix minutes, il n'est rechargé
// que s'il a changé. `jour` : jour des restrictions, lu dans le fichier. Une lecture gardée n'est donnée
// que deux heures si la source se tait : jamais présentée comme celle du jour.
export const restrictionsCommunes = partage('restrictions-vigieau', { perime: (at, now) => now - at > 10 * MIN, garde: 2 * H }, async (avant) => {
  const f = ressource(await jeu(VIGIEAU), (t) => t.startsWith('Communes en restrictions'));
  const lu_le = new Date().toISOString();
  if (avant?.fichier === f.url) return { ...avant, lu_le };
  const zip = Buffer.from(await (await telecharger(f.url)).arrayBuffer());
  if (zip.readUInt32LE(0) !== 0x04034b50 || zip.readUInt16LE(8) !== 8) throw new Error('VigiEau : archive au format inattendu');
  const debut = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
  const lus = await restrictionsDe(Readable.from([zip.subarray(debut)]).pipe(createInflateRaw({ chunkSize: 1 << 20 })));
  const jour = Object.values(lus).reduce((a, x) => (x.date > a ? x.date : a), '');
  if (Object.keys(lus).length < 300) throw new Error(`VigiEau : ${Object.keys(lus).length} communes lues seulement`);
  return {
    lu_le, publie_le: new Date(f.last_modified).toISOString(), fichier: f.url, jour,
    source: 'VigiEau, data.gouv.fr (Donnée Sécheresse), arrêtés des préfets',
    lecture: 'AEP : eau du robinet, SUP : rivières, SOU : nappes ; null = non renseigné, pas « aucune restriction ». Niveaux du jour indiqué dans « jour ».',
    // Une commune dont le dernier jour n'est pas celui du fichier est donnée avec sa date.
    communes: Object.fromEntries(Object.entries(lus).map(([c, x]) => [c, { ...Object.fromEntries(CHAMPS.map((k) => [k, x[k] ?? null])), ...(x.date === jour ? {} : { jour: x.date }) }])),
  };
});

// ------------------------------------------------------------ Petits ruisseaux

const ONDE = ['code_station', 'libelle_station', 'libelle_commune', 'date_observation', 'libelle_ecoulement', 'longitude', 'latitude'];
export const ruisseauxOnde = partage('ruisseaux-onde', { perime: (at, now) => now - at > H, garde: 15 * J }, async () => {
  const lus = await pagesHubeau('v1/ecoulement/observations', { code_departement: '22', size: '5000', fields: ONDE.join(',') });
  if (!lus.length) throw new Error('hubeau.eaufrance.fr : aucune observation de ruisseau');
  const derniere = new Map();
  for (const x of lus) if (!(derniere.get(x.code_station)?.date_observation > x.date_observation)) derniere.set(x.code_station, x);
  return {
    lu_le: new Date().toISOString(), source: 'Hub’Eau, écoulement des cours d’eau (réseau ONDE, OFB) : dernière observation de chaque point',
    observations: [...derniere.values()].map((x) => Object.fromEntries(ONDE.map((k) => [k, x[k] ?? null]))),
  };
});

// ------------------------------------------------------------ Seuils de sécheresse

// Seuils tracés dans le graphique de la DREAL : débit moyen sur 3 jours le plus faible de l'année,
// atteint une année sur 5 ou une sur 10 (VCN3), en m³/s.
export function seuilsDe(page) {
  const debut = page.indexOf('[', page.indexOf('Plotly.newPlot('));
  // Fin du tableau des courbes : crochet qui referme le premier, hors des textes.
  let fin = debut; let ouverts = 0; let texte = false;
  for (; fin < page.length; fin++) {
    const c = page[fin];
    if (texte) { if (c === '\\') fin++; else if (c === '"') texte = false; continue; }
    if (c === '"') texte = true;
    else if (c === '[' || c === '{') ouverts++;
    else if ((c === ']' || c === '}') && --ouverts === 0) break;
  }
  const noms = { 'VCN3 5 ans': 5, 'VCN3 10 ans': 10 };
  return Object.fromEntries(JSON.parse(page.slice(debut, fin + 1)).filter((c) => noms[c.name]).map((c) => [noms[c.name], Number(c.y[0])]));
}

export const seuilsRivieres = partage('seuils-dreal', { perime: (at, now) => now - at > J, garde: 90 * J }, async () => {
  const sites = [...new Set((await stationsSeries()).rivieres.filter((s) => s.type_station === 'STD').map((s) => s.code_site))].sort();
  const seuils = {};
  for (let i = 0; i < sites.length; i += 4) {
    await Promise.all(sites.slice(i, i + 4).map(async (s) => {
      const r = await fetch(`https://www.hydrologie-bretagne.fr/data/${s}.html`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30 * 1000) });
      if (r.status === 404) return; // rivière sans page : pas de seuil
      if (!r.ok) throw new Error(`hydrologie-bretagne.fr : HTTP ${r.status}`);
      const x = seuilsDe(await r.text());
      if (Object.keys(x).length) seuils[s] = x;
    }));
  }
  if (!Object.keys(seuils).length) throw new Error('hydrologie-bretagne.fr : aucun seuil lu');
  return { lu_le: new Date().toISOString(), source: 'DREAL Bretagne, hydrologie-bretagne.fr : débits de sécheresse VCN3 (m³/s), une année sur 5 et une sur 10', seuils };
});

// ------------------------------------------------------------ Pluie des stations

// Côtes-d'Armor, et départements voisins : les carrés du bord prennent les six stations les plus proches.
const VOISINS = ['22', '29', '35', '56'];
const JOURS_STATIONS = 30;
const QUOTIDIEN = '6569b51ae64326786e4e8e1a';
const HORAIRE = '6569b4473bedf2e7abad3b72';
const chiffres = (t) => new Date(t).toISOString().replace(/\D/g, '');

// Lignes « NUM_POSTE;…;LAT;LON;…;date;…;valeur » → { postes: { poste: [lat, lon] }, dates, valeurs: { poste: [date] } }.
export async function mesuresStations(source, date, valeur, depuis) {
  let ou = null; const postes = {}; const lus = new Map(); const dates = new Set();
  for await (const paquet of source) {
    for (const l of paquet) {
      const p = l.trim().split(';');
      if (!ou) {
        ou = ['NUM_POSTE', 'LAT', 'LON', date, valeur].map((c) => p.indexOf(c));
        if (Math.min(...ou) < 0) throw new Error('pluie des stations : en-tête inattendu');
        continue;
      }
      const [n, la, lo, d, v] = ou.map((k) => p[k]);
      if (!(d >= depuis) || v === '' || !Number.isFinite(Number(v))) continue;
      postes[n] ??= [Number(la), Number(lo)];
      if (!lus.has(n)) lus.set(n, new Map());
      lus.get(n).set(d, Number(v)); dates.add(d);
    }
  }
  if (!ou) throw new Error('pluie des stations : fichier vide');
  return { postes, dates: [...dates].sort(), lus };
}

async function pas(id, prefixe, suffixe, date, valeur, depuis) {
  const d = await jeu(id);
  const parts = [];
  for (const c of VOISINS) { // un fichier à la fois : 10 à 18 Mo chacun
    const f = ressource(d, (t) => t.startsWith(`${prefixe}_departement_${c}_periode_2`) && t.endsWith(suffixe));
    parts.push(await mesuresStations(lignes(Readable.fromWeb((await telecharger(f.url)).body).pipe(createGunzip())), date, valeur, depuis));
  }
  const dates = [...new Set(parts.flatMap((p) => p.dates))].sort();
  return {
    postes: Object.assign({}, ...parts.map((p) => p.postes)), dates,
    valeurs: Object.fromEntries(parts.flatMap((p) => [...p.lus].map(([n, m]) => [n, dates.map((x) => m.get(x) ?? null)]))),
  };
}

export const pluieStations = partage('pluie-stations', { perime: (at, now) => now - at > H, garde: 12 * H }, async () => {
  const depuis = chiffres(Date.now() - JOURS_STATIONS * J).slice(0, 8);
  const [q, h] = await Promise.all([
    pas(QUOTIDIEN, 'QUOT', '_RR-T-Vent', 'AAAAMMJJ', 'RR', depuis),
    pas(HORAIRE, 'HOR', '', 'AAAAMMJJHH', 'RR1', `${depuis}00`),
  ]);
  return {
    lu_le: new Date().toISOString(), source: 'Météo-France, données climatologiques de base (par jour et par heure), data.gouv.fr',
    lecture: 'Pluie en mm. jour : AAAAMMJJ, de 6 h à 6 h UTC le lendemain ; heure : AAAAMMJJHH, fin de la mesure, UTC. null = pas de mesure.',
    departements: VOISINS, postes: { ...h.postes, ...q.postes },
    jour: { dates: q.dates, valeurs: q.valeurs }, heure: { dates: h.dates, valeurs: h.valeurs },
  };
});
