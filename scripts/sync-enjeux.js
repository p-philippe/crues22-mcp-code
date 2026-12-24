#!/usr/bin/env node
// Relevé des établissements sensibles des Côtes-d'Armor et de leur exposition
// officielle aux inondations → data/enjeux.json, daté et sourcé. Lancé chaque
// mois par .github/workflows/referentiels.yml ; à la main : `npm run enjeux`.
//
// Établissements (données publiques de l'État) :
// - santé : FINESS (Atlasanté / ARS), établissements hospitaliers et dialyse ;
// - médico-social et social : FINESS, établissements avec capacité
//   d'hébergement de nuit (EHPAD, MAS, FAM, IME, foyers…) ;
// - enseignement : Annuaire de l'éducation, écoles, collèges, lycées ouverts ;
// - industrie : Géorisques, installations Seveso (seuils haut et bas) et IED.
//
// Exposition : inclusion du point de l'établissement dans
// - les zones réglementaires et d'aléa des PPRi des Côtes-d'Armor :
//   flux WFS de GéoBretagne (PPRi historiques) et, pour les PPR
//   publiés au standard COVADIS sur Géo-IDE (Perros-Guirec, Erquy et
//   Pléneuf-Val-André depuis 2025), les couches repérées dans le catalogue
//   GéoBretagne ;
// - l'Atlas des zones inondables de Bretagne (DREAL Bretagne).
// Un établissement localisé seulement à la commune ou au lieu-dit n'est pas
// testé : son exposition est « non déterminable », jamais « hors zone ».
//
// Échoue bruyamment (fichier précédent inchangé) si une source est vide ou au
// format inattendu.

import { readFileSync, writeFileSync, createReadStream } from 'node:fs';
import { fetchJson, fetchText } from './reseau.js';

const RACINE = new URL('..', import.meta.url);
const FINESS = 'https://www.data.gouv.fr/fr/datasets/r/796dfff7-cf54-493a-a0a7-ba3c2024c6f3';
const EDUCATION = 'https://data.education.gouv.fr/api/explore/v2.1/catalog/datasets/fr-en-annuaire-education/exports/json';
const GEORISQUES_ICPE = 'https://georisques.gouv.fr/api/v1/installations_classees';
const GEOBRETAGNE = 'https://geobretagne.fr/geoserver';
// Catalogue GéoBretagne (CSW) : y sont moissonnées les fiches Géo-IDE des
// PPR des Côtes-d'Armor, avec l'adresse du flux WFS de chaque couche PPR.
const CATALOGUE_GEOBRETAGNE = 'https://geobretagne.fr/geonetwork/srv/fre/csw';
const GEO_IDE = 'https://ogc.geo-ide.developpement-durable.gouv.fr/';
// Emprise des Côtes-d'Armor en Lambert-93, avec une marge.
const BBOX_22 = [200000, 6780000, 330000, 6890000];

// ── Géométrie (Lambert-93, mètres) ─────────────────────────────────────────

function dansAnneau([x, y], anneau) {
  let dedans = false;
  for (let i = 0, j = anneau.length - 1; i < anneau.length; j = i++) {
    const [xi, yi] = anneau[i]; const [xj, yj] = anneau[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) dedans = !dedans;
  }
  return dedans;
}

function dansPolygone(pt, anneaux) {
  return dansAnneau(pt, anneaux[0]) && !anneaux.slice(1).some((trou) => dansAnneau(pt, trou));
}

export function dansGeometrie(pt, g) {
  if (!g) return false;
  if (g.type === 'Polygon') return dansPolygone(pt, g.coordinates);
  if (g.type === 'MultiPolygon') return g.coordinates.some((p) => dansPolygone(pt, p));
  return false;
}

export function emprise(g) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  const parcourir = (c) => {
    if (typeof c[0] === 'number') {
      x0 = Math.min(x0, c[0]); y0 = Math.min(y0, c[1]); x1 = Math.max(x1, c[0]); y1 = Math.max(y1, c[1]);
    } else c.forEach(parcourir);
  };
  parcourir(g.coordinates);
  return [x0, y0, x1, y1];
}

const dansEmprise = (pt, b, marge = 0) => pt[0] >= b[0] - marge && pt[0] <= b[2] + marge && pt[1] >= b[1] - marge && pt[1] <= b[3] + marge;

// Zones d'un point parmi des entités { geom, bbox, ... }.
export function zonesDuPoint(pt, entites) {
  return entites.filter((e) => dansEmprise(pt, e.bbox) && dansGeometrie(pt, e.geom));
}

function distanceSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax; const dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Distance (m) du point au contour le plus proche de la géométrie.
export function distanceGeometrie(pt, g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  let d = Infinity;
  for (const poly of polys) for (const anneau of poly) for (let i = 1; i < anneau.length; i++) d = Math.min(d, distanceSegment(pt, anneau[i - 1], anneau[i]));
  return d;
}

// Zones situées à moins de `rayon` m du point (le point étant hors zone).
export function zonesProches(pt, entites, rayon) {
  return entites
    .filter((e) => dansEmprise(pt, e.bbox, rayon))
    .map((e) => ({ e, d: distanceGeometrie(pt, e.geom) }))
    .filter(({ d }) => d <= rayon);
}

// ── CSV (FINESS : virgule, guillemets doubles, UTF-8) ──────────────────────

// Analyse en flux : appelle `ligne(champs)` pour chaque enregistrement.
export function analyseurCsv(ligne) {
  let champ = ''; let champs = []; let guillemets = false; let precedent = '';
  return {
    pousser(texte) {
      for (const c of texte) {
        if (guillemets) {
          if (c === '"') guillemets = false;
          else champ += c;
        } else if (c === '"') {
          if (precedent === '"') champ += '"';
          guillemets = true;
        } else if (c === ',') { champs.push(champ); champ = ''; } else if (c === '\n') {
          champs.push(champ.replace(/\r$/, '')); ligne(champs); champs = []; champ = '';
        } else champ += c;
        precedent = c;
      }
    },
    finir() { if (champ || champs.length) { champs.push(champ); ligne(champs); } },
  };
}

async function lireFiness() {
  const local = process.env.FINESS_CSV; // développement : fichier déjà téléchargé
  const lignes = [];
  let entete = null;
  const csv = analyseurCsv((c) => {
    if (!entete) { entete = c; return; }
    const r = Object.fromEntries(entete.map((k, i) => [k, c[i]]));
    if (r.com_code?.startsWith('22') && r.etat === 'ACTUEL' && r.type === 'ET') lignes.push(r);
  });
  const decodeur = new TextDecoder('utf-8');
  if (local) {
    for await (const morceau of createReadStream(local)) csv.pousser(decodeur.decode(morceau, { stream: true }));
  } else {
    const r = await fetch(FINESS, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60 * 1000) });
    if (!r.ok) throw new Error(`FINESS injoignable (HTTP ${r.status})`);
    for await (const morceau of r.body) csv.pousser(decodeur.decode(morceau, { stream: true }));
  }
  csv.finir();
  if (!entete?.includes('geoloc_legal_x')) throw new Error('FINESS : colonnes inattendues');
  return lignes;
}

// ── Sélection et normalisation ─────────────────────────────────────────────

const nombre = (v) => (v == null || v === '' || v === '.' ? null : Number(v));

// Téléphone du registre public, au format « 02 96 00 00 00 » ; absent ou mal
// formé : pas de champ (jamais deviné).
export function telephone(v) {
  const n = String(v ?? '').replace(/[^\d+]/g, '').replace(/^\+33/, '0');
  return /^0\d{9}$/.test(n) ? n.replace(/(\d{2})(?=\d)/g, '$1 ') : null;
}

// Adresse postale du registre, en une ligne ; vide : pas de champ.
const TYPES_VOIE = { R: 'rue', AV: 'avenue', BD: 'boulevard', PL: 'place', RTE: 'route', CHE: 'chemin', IMP: 'impasse', ALL: 'allée', QUA: 'quai', SQ: 'square', CRS: 'cours', LD: 'lieu-dit', RES: 'résidence', HAM: 'hameau', ESP: 'esplanade', PROM: 'promenade', VLA: 'villa', CITE: 'cité', ZA: 'zone d’activités', ZI: 'zone industrielle' };
const ligne = (...parts) => parts.map((x) => String(x ?? '').trim()).filter(Boolean).join(' ');
export function adresseFiness(r) {
  const voie = ligne(r.adresse_num_voie, r.adresse_comp_voie, TYPES_VOIE[r.adresse_type_voie] ?? r.adresse_type_voie, r.adresse_nom_voie);
  const a = [voie, ligne(r.adresse_lieuditbp), ligne(r.adresse_code_postal, r.adresse_lib_routage)].filter(Boolean).join(', ');
  return a || null;
}
export function adresseEducation(r) {
  const a = [ligne(r.adresse_1), ligne(r.adresse_2), ligne(r.adresse_3), ligne(r.code_postal, r.nom_commune)].filter(Boolean).join(', ');
  return a || null;
}
// Sans rue ni lieu-dit, pas d'adresse (la commune est déjà donnée).
export function adresseIcpe(r) {
  const rue = [ligne(r.adresse1), ligne(r.adresse2), ligne(r.adresse3)].filter(Boolean);
  return rue.length ? [...rue, ligne(r.codePostal, r.commune)].filter(Boolean).join(', ') : null;
}
const courriel = (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? '').trim()) ? String(v).trim() : null);

export function depuisFiness(r) {
  const hospitalier = r.categ_niv2_lib === 'Etablissements Hospitaliers';
  const dialyse = r.categ_code === '146';
  const internat = nombre(r.esms_capaInternat_inst);
  let categorie = null;
  if (hospitalier || dialyse) categorie = 'sante';
  else if (internat > 0) categorie = r.categ_domaine === 'Social' ? 'social' : 'medico_social';
  if (!categorie) return null;
  const precision = r.geoloc_precision || '';
  return {
    id: `finess:${r.finess}`, categorie, type: r.categ_lib, nom: r.rs,
    commune_insee: r.com_code, commune: r.adresse_lib_routage || null,
    ...(adresseFiness(r) ? { adresse: adresseFiness(r) } : {}),
    ...(telephone(r.telephone) ? { telephone: telephone(r.telephone) } : {}),
    ...(internat > 0 ? { capacite_hebergement: internat } : {}),
    ...(nombre(r.esms_capaTot_inst) ? { capacite_totale: nombre(r.esms_capaTot_inst) } : {}),
    x: nombre(r.geoloc_legal_x), y: nombre(r.geoloc_legal_y),
    lat: nombre(r.geoloc_4326_lat), lon: nombre(r.geoloc_4326_long),
    epsg: /2154/.test(r.geoloc_legal_projection) ? 2154 : null,
    localisation: precision.replace(/^\d-/, ''),
    localisation_fiable: /^[12]-/.test(precision),
  };
}

const TYPES_SCOLAIRES = new Set(['Ecole', 'Collège', 'Lycée', 'EREA']);
// Valeurs rencontrées : Numéro de rue, Rue, Parfaite, Correcte (retenues) ; Ville, Lieu-dit (écartées).
const LOCALISATION_SCOLAIRE_FIABLE = /^(num[ée]ro de rue|rue|parfaite|correcte)$/i;

export function depuisEducation(r) {
  if (!TYPES_SCOLAIRES.has(r.type_etablissement) || r.etat !== 'OUVERT') return null;
  const precision = r.precision_localisation || '';
  return {
    id: `uai:${r.identifiant_de_l_etablissement}`, categorie: 'enseignement',
    type: r.libelle_nature || r.type_etablissement, nom: r.nom_etablissement,
    statut: r.statut_public_prive || null,
    commune_insee: r.code_commune, commune: r.nom_commune,
    ...(adresseEducation(r) ? { adresse: adresseEducation(r) } : {}),
    ...(telephone(r.telephone) ? { telephone: telephone(r.telephone) } : {}),
    ...(courriel(r.mail) ? { courriel: courriel(r.mail) } : {}),
    ...(r.hebergement === 1 ? { internat: true } : {}),
    x: r.coordx_origine ?? null, y: r.coordy_origine ?? null,
    lat: r.latitude ?? null, lon: r.longitude ?? null,
    epsg: r.epsg_origine === 'EPSG:2154' ? 2154 : null,
    localisation: precision,
    localisation_fiable: LOCALISATION_SCOLAIRE_FIABLE.test(precision.trim()),
  };
}

export function depuisIcpe(r) {
  const seveso = /seuil (haut|bas)/i.test(r.statutSeveso || '');
  if (!(seveso || r.ied) || /fin d'exploitation/i.test(r.etatActivite || '')) return null;
  return {
    id: `aiot:${r.codeAIOT}`, categorie: 'industrie',
    type: [seveso ? r.statutSeveso : null, r.ied ? 'IED' : null].filter(Boolean).join(' · '),
    nom: r.raisonSociale, commune_insee: r.codeInsee, commune: r.commune,
    ...(adresseIcpe(r) ? { adresse: adresseIcpe(r) } : {}),
    ...(/^\d{14}$/.test(String(r.siret ?? '')) ? { siret: String(r.siret) } : {}),
    regime: r.regime || null,
    x: r.coordonneeXAIOT ?? null, y: r.coordonneeYAIOT ?? null,
    lat: r.latitude ?? null, lon: r.longitude ?? null,
    epsg: String(r.systemeCoordonneesAIOT) === '2154' ? 2154 : null,
    localisation: 'coordonnées de l’inspection des installations classées',
    localisation_fiable: true,
  };
}

// ── Zonages ────────────────────────────────────────────────────────────────

const NIV_PPRI = { Fai: 'faible', M: 'moyen', F: 'fort', TF: 'très fort' };
// Standard COVADIS PPR v1.0 (CNIG, 2012), énumération <NiveauAleaStandardType> ;
// 03, 05 et 07 ne servent qu'aux PPRT.
export const NIV_COVADIS = { '01': 'faible', '02': 'moyen', '03': 'moyen plus', '04': 'fort', '05': 'fort plus', '06': 'très fort', '07': 'très fort plus' };
// Même standard, énumération <TypeReglementStandardType>.
export const REGLEMENT_COVADIS = { '01': 'prescriptions hors zone d’aléa', '02': 'prescriptions', '03': 'interdiction', '04': 'interdiction stricte' };
// Rayon « à proximité » : le point d'adresse peut tomber sur la voie ou au
// centre de la parcelle alors qu'une partie du bâtiment est en zone.
export const RAYON_PROXIMITE_M = 50;

// Noms des PPRi par identifiant GASPAR (les titres GéoBretagne comportent des coquilles).
const NOMS_PPRI = {
  20000002: 'PPRi de Guingamp', 20010002: 'PPRi de Pontrieux', 20010003: 'PPRi de Gouarec',
  20010004: 'PPRi de Jugon-les-Lacs', 20010005: 'PPRi de Paimpol', 20020002: 'PPRi de Belle-Isle-en-Terre',
  20110001: 'PPRi du Gouessant à Lamballe', 20110002: 'PPRL-i de la baie de Saint-Brieuc', 20170001: 'PPRi de Plancoët–Saint-Lormel',
  // Approuvés le 16 avril 2025 (arrêtés préfectoraux), publiés sur Géo-IDE.
  20230153: 'PPRi-sm de Perros-Guirec', 20250004: 'PPRi-sm d’Erquy et Pléneuf-Val-André',
};

// Libellé de zone réglementaire : les PPRi n'utilisent pas tous les mêmes champs.
export function libelleZone(p) {
  const zone = p.Zonage || p.libellezon || (p.CODEZONE && !/^PPR/i.test(p.CODEZONE) ? p.CODEZONE : '') || (p.NOM && p.NOM.length <= 40 ? p.NOM : '') || null;
  const description = p.NOM && p.NOM !== zone && p.NOM.length > 40 ? p.NOM : null;
  const reglement = REGLEMENT_COVADIS[p.typereg];
  return { zone, ...(reglement ? { reglement } : {}), ...(description ? { description } : {}) };
}
const RANG_ALEA = { faible: 1, moyen: 2, 'moyen plus': 2.5, fort: 3, 'fort plus': 3.5, 'très fort': 4, 'très fort plus': 4.5, indetermine: 0 };

// Niveau d'aléa d'une entité : déjà normalisé (Géo-IDE) ou code GéoBretagne.
const niveauAlea = (z) => z.alea ?? (NIV_PPRI[z.props.NIVALEA] || z.props.NIVALEA);
const aleaPpri = (z) => ({ ppri: z.ppri, alea: niveauAlea(z), ...(z.phenomene ? { phenomene: z.phenomene } : {}) });

async function wfs(espace, couche, extra = '') {
  const url = `${GEOBRETAGNE}/${espace}/wfs?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=${espace}:${couche}&OUTPUTFORMAT=application/json${extra}`;
  const d = await fetchJson(url, 120000);
  if (!Array.isArray(d?.features)) throw new Error(`GéoBretagne ${couche} : réponse inattendue`);
  if (d.crs && !/2154/.test(JSON.stringify(d.crs))) throw new Error(`GéoBretagne ${couche} : projection inattendue`);
  return d.features.filter((f) => f.geometry).map((f) => ({ props: f.properties, geom: f.geometry, bbox: emprise(f.geometry) }));
}

async function couchesPpri() {
  const caps = await fetchText(`${GEOBRETAGNE}/ddtm22/wfs?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetCapabilities`, 120000);
  const couches = [...caps.matchAll(/<(?:wfs:)?Name>ddtm22:(N_ZONE_(REG|ALEA)_PPRN_(\d+)_S_022)<\/(?:wfs:)?Name>\s*<(?:wfs:)?Title>([^<]*)</g)]
    .map(([, nom, nature, gaspar, titre]) => ({ nom, nature, gaspar, titre: NOMS_PPRI[gaspar] || titre.replace(/^Zones (régementaires|réglementaires|aléas) du /, '').replace(/\s*\(?22\)?$/, '').trim() }));
  if (!couches.some((c) => c.nature === 'REG')) throw new Error('GéoBretagne : aucune couche de zonage réglementaire PPRi des Côtes-d\'Armor');
  return couches;
}

// ── PPR publiés sur Géo-IDE (standard COVADIS) ─────────────────────────────

const ENTITES_XML = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const decodeXml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, c) => (c[0] === '#'
  ? String.fromCodePoint(c[1].toLowerCase() === 'x' ? parseInt(c.slice(2), 16) : Number(c.slice(1)))
  : ENTITES_XML[c] ?? m));

// Couches PPR des Côtes-d'Armor de Géo-IDE recensées dans le catalogue GéoBretagne :
// [{ nom, nature: 'REG' | 'ALEA', gaspar, url, titre }].
export function couchesGeoIdeDepuisCsw(xml) {
  const couches = new Map();
  for (const [, titre, corps] of xml.matchAll(/<csw:Record\b[^>]*>[\s\S]*?<dc:title>([^<]*)<\/dc:title>([\s\S]*?)<\/csw:Record>/g)) {
    for (const [, nom, gaspar, url] of corps.matchAll(/<dc:URI\b(?=[^>]*protocol="OGC:WFS")[^>]*name="(pprn_22ddtm(\d+)_zone(?:reglementaireurba|aleareference_\d+)_S)"[^>]*>([^<]*)<\/dc:URI>/g)) {
      const adresse = decodeXml(url).trim();
      if (!adresse.startsWith(GEO_IDE)) continue;
      couches.set(nom, { nom, nature: /reglementaire/.test(nom) ? 'REG' : 'ALEA', gaspar, url: adresse, titre: decodeXml(titre).trim() });
    }
  }
  return [...couches.values()];
}

// Polygones GML 3.1.1 (MultiSurface/Polygon, posList 2D, Lambert-93) et
// attributs ms:* d'une réponse WFS MapServer.
export function entitesGml(xml, couche) {
  const entites = [];
  for (const [, membre] of xml.matchAll(/<gml:featureMember>([\s\S]*?)<\/gml:featureMember>/g)) {
    const srs = membre.match(/srsName="([^"]*)"/)?.[1] || '';
    if (!/2154/.test(srs)) throw new Error(`Géo-IDE ${couche} : projection inattendue (${srs || 'absente'})`);
    const polygones = [...membre.matchAll(/<gml:Polygon\b[^>]*>([\s\S]*?)<\/gml:Polygon>/g)].map(([, p]) => [...p.matchAll(/<gml:posList\b([^>]*)>([^<]*)<\/gml:posList>/g)].map(([, attrs, liste]) => {
      if (/srsDimension="(?!2")/.test(attrs)) throw new Error(`Géo-IDE ${couche} : coordonnées non 2D`);
      const v = liste.trim().split(/\s+/).map(Number);
      const anneau = [];
      for (let i = 0; i + 1 < v.length; i += 2) anneau.push([v[i], v[i + 1]]);
      return anneau;
    }));
    const props = {};
    for (const [, k, val] of membre.matchAll(/<ms:(\w+)>([^<]*)<\/ms:\1>/g)) props[k] = decodeXml(val).trim();
    if (!polygones.length || polygones.some((p) => !p.length || p[0].length < 4 || p.flat(2).some((n) => !Number.isFinite(n)))) continue;
    const geom = { type: 'MultiPolygon', coordinates: polygones };
    entites.push({ props, geom, bbox: emprise(geom) });
  }
  return entites;
}

// Nom lisible d'un PPR Géo-IDE absent de NOMS_PPRI, tiré du titre de la fiche.
export function nomPprGeoIde(gaspar, titre) {
  if (NOMS_PPRI[gaspar]) return NOMS_PPRI[gaspar];
  const lieu = titre.replace(/^.*?plan de prévention des risques(?: naturels)?(?: inondation(?: et submersion marine)?)?\s+(?:de la |du |des |de |d’|d')/i, '').trim();
  return lieu && lieu !== titre ? `PPR de ${lieu}` : `PPR ${gaspar} (${titre})`;
}

async function couchesGeoIde(dejaConnus) {
  const contrainte = encodeURIComponent("AnyText LIKE '%pprn_22ddtm%'");
  const xml = await fetchText(`${CATALOGUE_GEOBRETAGNE}?SERVICE=CSW&VERSION=2.0.2&REQUEST=GetRecords&typeNames=csw:Record&resultType=results&elementSetName=full&maxRecords=200&constraintLanguage=CQL_TEXT&constraint_language_version=1.1.0&constraint=${contrainte}`, 120000);
  if (!/<csw:GetRecordsResponse\b/.test(xml)) throw new Error('Catalogue GéoBretagne : réponse CSW inattendue');
  // Un PPR déjà servi par le flux PPRi de GéoBretagne n'est pas relu ici.
  return couchesGeoIdeDepuisCsw(xml).filter((c) => !dejaConnus.has(c.gaspar))
    .map((c) => ({ ...c, titre_fiche: c.titre, titre: nomPprGeoIde(c.gaspar, c.titre) }));
}

async function wfsGeoIde(c) {
  const xml = await fetchText(`${c.url}&SERVICE=WFS&VERSION=1.1.0&REQUEST=GetFeature&TYPENAME=${c.nom}`, 120000);
  if (!/<wfs:FeatureCollection\b/.test(xml)) throw new Error(`Géo-IDE ${c.nom} : réponse inattendue`);
  const entites = entitesGml(xml, c.nom);
  if (!entites.length) throw new Error(`Géo-IDE ${c.nom} : aucune zone`);
  for (const e of entites) {
    e.ppri = c.titre;
    if (c.nature === 'ALEA') {
      e.alea = NIV_COVADIS[e.props.niveaualea];
      if (!e.alea) throw new Error(`Géo-IDE ${c.nom} : niveau d'aléa « ${e.props.niveaualea} » hors standard COVADIS`);
      if (e.props.descriptio) e.phenomene = e.props.descriptio;
    } else if (!libelleZone(e.props).zone) throw new Error(`Géo-IDE ${c.nom} : zone réglementaire sans libellé`);
  }
  return entites;
}

// ── Relevé ─────────────────────────────────────────────────────────────────

export function exposition(e, zonages) {
  if (e.epsg !== 2154 || !Number.isFinite(e.x) || !Number.isFinite(e.y)) return { statut: 'non_determinable', motif: 'coordonnées absentes ou hors Lambert-93' };
  if (!e.localisation_fiable) return { statut: 'non_determinable', motif: `localisation approximative (${e.localisation || 'précision inconnue'})` };
  const pt = [e.x, e.y];
  const reg = zonesDuPoint(pt, zonages.ppri_reglementaire).map((z) => ({ ppri: z.ppri, ...libelleZone(z.props) }));
  const alea = zonesDuPoint(pt, zonages.ppri_alea).map(aleaPpri);
  const azi = zonesDuPoint(pt, zonages.azi).map((z) => ({ cours_eau: z.props.Nom_AZI, alea: z.props.NIVEAU_ALE, annee: z.props.Date_prod }));
  const zones = {
    ...(reg.length ? { ppri_zone_reglementaire: reg } : {}),
    ...(alea.length ? { ppri_alea: alea.sort((a, b) => (RANG_ALEA[b.alea] ?? 0) - (RANG_ALEA[a.alea] ?? 0)) } : {}),
    ...(azi.length ? { azi: azi.sort((a, b) => (RANG_ALEA[b.alea] ?? 0) - (RANG_ALEA[a.alea] ?? 0)) } : {}),
  };
  if (Object.keys(zones).length) return { statut: 'en_zone_inondable', ...zones };
  const proches = [
    ...zonesProches(pt, zonages.ppri_reglementaire, RAYON_PROXIMITE_M).map(({ e, d }) => ({ source: e.ppri, zone: libelleZone(e.props).zone, distance_m: Math.round(d) })),
    ...zonesProches(pt, zonages.ppri_alea, RAYON_PROXIMITE_M).map(({ e, d }) => {
      const { ppri, ...a } = aleaPpri(e);
      return { source: ppri, ...a, distance_m: Math.round(d) };
    }),
    ...zonesProches(pt, zonages.azi, RAYON_PROXIMITE_M).map(({ e, d }) => ({ source: `AZI ${e.props.Nom_AZI}`, alea: e.props.NIVEAU_ALE, distance_m: Math.round(d) })),
  ].sort((a, b) => a.distance_m - b.distance_m);
  return proches.length ? { statut: 'a_proximite', distance_min_m: proches[0].distance_m, zones_proches: proches.slice(0, 3) } : { statut: 'hors_zones_connues' };
}

async function main() {
  const communesTroncons = JSON.parse(readFileSync(new URL('data/communes_troncons.json', RACINE))).communes;

  // Zonages
  const couches = await couchesPpri();
  const zonages = { ppri_reglementaire: [], ppri_alea: [], azi: [] };
  for (const c of couches) {
    const ents = await wfs('ddtm22', c.nom);
    for (const e of ents) e.ppri = c.titre;
    (c.nature === 'REG' ? zonages.ppri_reglementaire : zonages.ppri_alea).push(...ents);
  }
  const couchesIde = await couchesGeoIde(new Set(couches.map((c) => c.gaspar)));
  for (const c of couchesIde) {
    const ents = await wfsGeoIde(c);
    (c.nature === 'REG' ? zonages.ppri_reglementaire : zonages.ppri_alea).push(...ents);
  }
  // Un PPR publié sans son zonage réglementaire ne serait qu'à moitié pris en compte.
  for (const g of new Set(couchesIde.map((c) => c.gaspar))) {
    if (!couchesIde.some((c) => c.gaspar === g && c.nature === 'REG')) throw new Error(`Géo-IDE : PPR ${g} sans couche de zonage réglementaire`);
  }
  zonages.azi = await wfs('dreal_b', 'azibretagne', `&BBOX=${BBOX_22.join(',')},EPSG:2154`);
  if (!zonages.ppri_reglementaire.length || !zonages.azi.length) throw new Error('Zonages vides');

  // Établissements
  const finess = (await lireFiness()).map(depuisFiness).filter(Boolean);
  const where = encodeURIComponent('code_departement="022" and etat="OUVERT"');
  const education = (await fetchJson(`${EDUCATION}?where=${where}`, 120000)).map(depuisEducation).filter(Boolean);
  const icpeBrut = [];
  for (let page = 1, total = 1; page <= total; page++) {
    const d = await fetchJson(`${GEORISQUES_ICPE}?departement=22&page_size=200&page=${page}`, 60000);
    icpeBrut.push(...(d.data || []));
    total = d.total_pages || 0;
  }
  const vus = new Set();
  const icpe = icpeBrut.map(depuisIcpe).filter((e) => e && !vus.has(e.id) && vus.add(e.id));
  const comptes = { sante: 0, medico_social: 0, social: 0, enseignement: 0, industrie: 0 };
  const etablissements = [...finess, ...education, ...icpe];
  for (const e of etablissements) comptes[e.categorie]++;
  if (finess.length < 100 || education.length < 300 || icpe.length < 10) {
    throw new Error(`Effectifs anormalement bas (FINESS ${finess.length}, éducation ${education.length}, ICPE ${icpe.length}) : source tronquée ?`);
  }

  const sortie = {
    releve_le: new Date().toISOString().slice(0, 10),
    sources: {
      finess: `${FINESS} — Référentiel FINESS (Atlasanté / ARS), établissements ouverts`,
      education: `${EDUCATION} — Annuaire de l'éducation (ministère de l'Éducation nationale)`,
      icpe: `${GEORISQUES_ICPE} — Géorisques (BRGM / inspection des installations classées)`,
      ppri: `${GEOBRETAGNE}/ddtm22/wfs — zones réglementaires et d'aléa des PPRi des Côtes-d'Armor : ${[...new Set(couches.map((c) => c.titre))].join(', ')}`,
      ...(couchesIde.length ? {
        ppr_geo_ide: `${GEO_IDE}wxs (couches repérées dans le catalogue ${CATALOGUE_GEOBRETAGNE}) — zones réglementaires et d'aléa au standard COVADIS des PPR des Côtes-d'Armor : ${[...new Set(couchesIde.map((c) => c.titre))].join(', ')}`,
      } : {}),
      azi: `${GEOBRETAGNE}/dreal_b/wfs — Atlas des zones inondables de Bretagne (DREAL Bretagne)`,
      communes_troncons: 'data/communes_troncons.json — RIC SPC Vilaine et côtiers bretons, juillet 2025, annexe 8',
    },
    regles: {
      sante: 'FINESS : établissements hospitaliers (catégorie de niveau 2 « Etablissements Hospitaliers ») et structures de dialyse',
      medico_social: 'FINESS : établissements médico-sociaux avec une capacité d’hébergement (internat) installée',
      social: 'FINESS : établissements sociaux avec une capacité d’hébergement (internat) installée',
      enseignement: 'Annuaire de l’éducation : écoles, collèges, lycées et EREA ouverts',
      industrie: 'Géorisques : installations Seveso seuil haut ou bas, ou relevant de la directive IED, encore exploitées',
      exposition: `en_zone_inondable : point de l’établissement dans une zone réglementaire ou d’aléa d’un PPRi, ou dans l’Atlas des zones inondables ; a_proximite : à moins de ${RAYON_PROXIMITE_M} m d’une de ces zones ; non_determinable : localisation à la commune ou au lieu-dit seulement ; hors_zones_connues : aucune de ces zones, ce qui n’exclut pas un débordement hors zone cartographiée`,
    },
    comptes,
    etablissements: etablissements.map((e) => {
      const { epsg, ...reste } = e;
      const t = communesTroncons[e.commune_insee];
      return { ...reste, troncons: t?.troncons || [], exposition: exposition(e, zonages) };
    }).sort((a, b) => a.commune_insee.localeCompare(b.commune_insee) || a.categorie.localeCompare(b.categorie) || a.nom.localeCompare(b.nom)),
  };
  const parStatut = {};
  for (const e of sortie.etablissements) parStatut[e.exposition.statut] = (parStatut[e.exposition.statut] || 0) + 1;
  sortie.comptes_exposition = parStatut;
  writeFileSync(new URL('data/enjeux.json', RACINE), `${JSON.stringify(sortie)}\n`);
  console.log(`data/enjeux.json : ${etablissements.length} établissements (${JSON.stringify(comptes)}), exposition ${JSON.stringify(parStatut)}, relevés le ${sortie.releve_le}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(`Relevé des enjeux interrompu, data/enjeux.json inchangé : ${e.message}`); process.exit(1); });
}
