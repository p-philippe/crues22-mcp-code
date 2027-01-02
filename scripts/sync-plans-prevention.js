#!/usr/bin/env node
// Plans de prévention des inondations (PPR) des Côtes-d'Armor → data/plans_prevention.json.
//
// Repris des secteurs précalculés du site Crues 22 (carte 3D, /relief/sim/PPRI_*.json),
// eux-mêmes construits depuis les zonages officiels (GéoBretagne, Géo-IDE) : pour
// chaque PPR, le phénomène, les communes, et dans la zone d'aléa officielle la
// surface, les bâtiments et les routes par classe d'aléa ; pour un PPR où joue la
// mer, la cote des plus hautes eaux qu'il retient (m NGF) et le port de marée voisin.
//
// À relancer à la main quand le site refait ses secteurs : `npm run plans`.
// Échoue (fichier précédent inchangé) si un secteur manque ou a changé de forme.

import { readFileSync, writeFileSync } from 'node:fs';

const SITE = process.env.CRUES22_SITE || 'https://crues22.vercel.app';
const CLASSES = ['faible', 'moyen', 'fort', 'tres_fort', 'zone_expansion'];

// Code du site → nom du PPR dans le relevé des établissements (data/enjeux.json)
// et port de marée voisin (même choix que la carte 3D du site).
const PPR = {
  PPRI_BAIESB: { enjeux: 'PPRL-i de la baie de Saint-Brieuc', port: 'legue' },
  PPRI_BELLEISLE: { enjeux: 'PPRi de Belle-Isle-en-Terre' },
  PPRI_ERQUY: { enjeux: 'PPRi-sm d’Erquy et Pléneuf-Val-André', port: 'erquy' },
  PPRI_GOUAREC: { enjeux: 'PPRi de Gouarec' },
  PPRI_GOUESSANT: { enjeux: 'PPRi du Gouessant à Lamballe' },
  PPRI_GUINGAMP: { enjeux: 'PPRi de Guingamp' },
  PPRI_JUGON: { enjeux: 'PPRi de Jugon-les-Lacs' },
  PPRI_PAIMPOL: { enjeux: 'PPRi de Paimpol', port: 'paimpol' },
  PPRI_PERROS: { enjeux: 'PPRi-sm de Perros-Guirec', port: 'perros' },
  PPRI_PLANCOET: { enjeux: 'PPRi de Plancoët–Saint-Lormel', port: 'saint-cast' },
  PPRI_PONTRIEUX: { enjeux: 'PPRi de Pontrieux', port: 'lezardrieux' },
};

const parClasse = (valeurs, arrondi) => Object.fromEntries(CLASSES.map((c, i) => [c, arrondi(valeurs[i] ?? 0)]));

async function secteur(code) {
  const d = JSON.parse(readFileSync(new URL(`../public/carte/simulation/${code}.json`, import.meta.url), 'utf8'));
  const s = d?.stats;
  if (d?.code !== code || !s || !Array.isArray(s.bat) || s.bat.length !== CLASSES.length) {
    throw new Error(`${code} : secteur au format inattendu`);
  }
  const mer = Boolean(PPR[code].port);
  if (mer && !(d.zphe > 0)) throw new Error(`${code} : cote des plus hautes eaux absente`);
  return {
    code,
    nom: d.nom,
    phenomene: d.phen === 'submersion' ? 'submersion marine' : 'débordement de cours d’eau',
    cours_eau: d.cours,
    influence_mer: mer,
    communes: d.communes.map((c) => ({ nom: c.nom, insee: c.insee })),
    ...(mer ? { plus_hautes_eaux_m_ngf: d.zphe, port_maree: PPR[code].port } : {}),
    nom_releve_enjeux: PPR[code].enjeux,
    zone_officielle: {
      surface_ha: parClasse(s.ha, (v) => +v.toFixed(1)),
      batiments: parClasse(s.bat, Math.round),
      batiments_habitation: parClasse(s.res, Math.round),
      routes_m: parClasse(s.routes_m, Math.round),
    },
  };
}

const plans = [];
for (const code of Object.keys(PPR)) plans.push(await secteur(code));
const out = {
  releve_le: new Date().toISOString().slice(0, 10),
  source: `${SITE}/relief/ (secteurs du site Crues 22, construits depuis les zonages officiels des PPR publiés sur GéoBretagne et Géo-IDE, la BD TOPO et le RGE ALTI de l’IGN)`,
  classes: 'Classes d’aléa du zonage officiel : faible, moyen, fort, très fort ; zone d’expansion des crues à part.',
  plans,
};
writeFileSync(new URL('../data/plans_prevention.json', import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
console.log(`${plans.length} plans de prévention écrits dans data/plans_prevention.json`);
