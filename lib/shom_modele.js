// Surcote et niveau d'eau total du modèle du Shom à chaque pleine mer à venir,
// au plus près de chaque port (la surcote prévue au marégraphe de
// Saint-Quay-Portrieux, lib/shom.js, sert de repli pour toute la côte).
//
// Source : « Modèle hydrodynamique 2D de niveaux d'eau et surcotes » du Shom
// (data.gouv.fr, Licence Ouverte 2.0), un run par jour, pas horaire, environ
// J+4. Lecture point par point (GetFeatureInfo) du service WMS du Shom, emprise
// Armor à 200 m (NIVEAUX_TOLOSA_R1130_ARMOR-200M) :
// - ssh : niveau d'eau total par rapport au niveau moyen (marée + surcote) ;
// - surge : surcote du modèle, pression ET vent déjà compris.
// La surcote barométrique (1 cm par hPa sous 1013) reste un contrôle et une
// explication : elle ne s'ajoute jamais au niveau total du Shom.
//
// Le service ne rend qu'une valeur par requête (une couche, une heure) : pour
// chaque pleine mer, niveau total aux trois heures qui l'entourent (pic par une
// parabole) et surcote à l'heure la plus proche, soit 4 requêtes.

import { fetchText, memo } from './http.js';
import { lireMarees } from './marees.js';

export const SHOM_WMS = 'https://services.data.shom.fr/ncwms2/wms';
export const COUCHE_SHOM = 'NIVEAUX_TOLOSA_R1130_ARMOR-200M';

// Points en mer, toujours en eau (vérifié à basse mer le 25/12/2026), au plus
// près de chaque port : sur la grille de 200 m, les points des ports eux-mêmes
// découvrent à basse mer ou tombent à terre (Lézardrieux, au fond du Trieux).
export const POINTS_SHOM = {
  paimpol: { lat: 48.8, lon: -3.0, lieu: 'entrée de l’anse de Paimpol' },
  lezardrieux: { lat: 48.835, lon: -3.06, lieu: 'embouchure du Trieux' },
  perros: { lat: 48.83, lon: -3.43, lieu: 'devant Perros-Guirec' },
  locquemeau: { lat: 48.74, lon: -3.585, lieu: 'devant Locquémeau' },
  legue: { lat: 48.56, lon: -2.7, lieu: 'fond de la baie de Saint-Brieuc' },
  erquy: { lat: 48.65, lon: -2.48, lieu: 'devant Erquy' },
  'saint-cast': { lat: 48.64, lon: -2.24, lieu: 'devant Saint-Cast' },
};

const H = 3600 * 1000;
const isoZ = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
// Parallélisme et budget : 7 ports × 6 pleines mers × 4 requêtes ≈ 170
// requêtes d'une demi-seconde, 3 pleines mers (12 requêtes) à la fois. Au-delà
// du budget, la lecture est dite partielle.
const EN_PARALLELE = 3;
const BUDGET_MS = 20000;
const REQUETE_MS = 8000;

export function urlShom(variable, lat, lon, ms) {
  const L = `${COUCHE_SHOM}/${variable}`;
  const d = 0.001;
  const q = new URLSearchParams({
    SERVICE: 'WMS', VERSION: '1.1.1', REQUEST: 'GetFeatureInfo', LAYERS: L, QUERY_LAYERS: L, STYLES: '',
    SRS: 'EPSG:4326', BBOX: [lon - d, lat - d, lon + d, lat + d].map((x) => +x.toFixed(4)).join(','),
    WIDTH: '3', HEIGHT: '3', X: '1', Y: '1', INFO_FORMAT: 'text/xml', TIME: new Date(ms).toISOString(),
  });
  return `${SHOM_WMS}?${q}`;
}

// Réponse GetFeatureInfo : <FeatureInfoResponse>…<value>-0.06</value>…
// - valeur lue → nombre (m) ;
// - point à terre (pas de <value>) → null ;
// - heure hors du run (ServiceException) → 'hors_echeance'.
export function lireValeurShom(xml) {
  if (typeof xml !== 'string') throw new Error('services.data.shom.fr : réponse vide');
  if (/ServiceException/.test(xml)) {
    if (/time|dimension/i.test(xml)) return 'hors_echeance';
    throw new Error(`services.data.shom.fr : ${(xml.match(/<ServiceException[^>]*>\s*([^<]*)/)?.[1] ?? 'erreur').trim().slice(0, 120)}`);
  }
  if (!/<FeatureInfoResponse/.test(xml)) throw new Error('services.data.shom.fr : réponse au format inattendu');
  const m = xml.match(/<value>([^<]*)<\/value>/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && Math.abs(v) < 20 ? v : null;
}

// Pic d'une série horaire (a, b, c) autour de son maximum b : parabole, décalage
// borné à ± 0,5 h (même calcul que les pleines mers du modèle Open-Meteo).
export function picParabole(a, b, c) {
  const den = a - 2 * b + c;
  const dec = den === 0 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
  return { decalage_h: dec, valeur: b - 0.25 * (a - c) * dec };
}

// Niveau total et surcote du Shom à une pleine mer : `lire(variable, ms)` rend
// la valeur du point (voir lireValeurShom).
export async function shomAPleineMer(pmMs, lire) {
  const hc = Math.round(pmMs / H) * H;
  const [a, b, c, s] = await Promise.all([lire('ssh', hc - H), lire('ssh', hc), lire('ssh', hc + H), lire('surge', hc)]);
  const vals = [a, b, c, s];
  if (vals.includes('hors_echeance')) return { indisponible: 'au-delà de l’échéance du run du Shom' };
  if (vals.some((v) => v == null)) return { indisponible: 'point du modèle sans valeur' };
  // Le pic se cherche autour de la plus haute des trois heures.
  let pic;
  if (b >= a && b >= c) pic = picParabole(a, b, c);
  else pic = { decalage_h: a > c ? -1 : 1, valeur: Math.max(a, c) };
  return {
    pic_a: isoZ(hc + Math.round(pic.decalage_h * 60) * 60000),
    niveau_total_m: Math.round(pic.valeur * 100) / 100,
    surcote_cm: Math.round(s * 100),
  };
}

// File de tâches à parallélisme borné, arrêtée au-delà de `fin`.
async function enFile(taches, n, fin) {
  const out = new Array(taches.length);
  let i = 0;
  const travailleur = async () => {
    while (i < taches.length) {
      const k = i++;
      if (Date.now() > fin) { out[k] = { hors_budget: true }; continue; }
      out[k] = await taches[k]();
    }
  };
  await Promise.all(Array.from({ length: n }, travailleur));
  return out;
}

// Lecture des pleines mers des 72 h à venir de chaque port suivi, gardée 2 h
// (un run par jour). Rend { lu_le, ports: { id: [{ a, pic_a, niveau_total_m,
// surcote_cm } | { a, indisponible }] }, erreurs? , partiel? }.
let dernier = null;
// Dernière lecture réussie, sans relire (synthèse : pas d'attente de 20 s).
export const modeleShomDejaLu = () => (dernier && Date.now() - Date.parse(dernier.lu_le) < 2 * H ? dernier : null);

export const lireModeleShom = memo(2 * H, async () => {
  const now = Date.now();
  const fin = now + BUDGET_MS;
  const marees = await lireMarees();
  const erreurs = new Set();
  let reussies = 0;
  let echecs = 0;
  const taches = [];
  for (const port of Object.values(marees.ports)) {
    const pt = POINTS_SHOM[port.id];
    if (!pt) continue;
    for (const e of port.extrema) {
      const t = Date.parse(e.a);
      if (e.type !== 'pleine_mer' || t <= now || t > now + 72 * H) continue;
      const lire = async (variable, ms) => {
        if (Date.now() > fin) throw Object.assign(new Error('budget'), { budget: true });
        // Service en panne (premiers essais tous en échec) : on n'insiste pas.
        if (!reussies && echecs >= 6) throw Object.assign(new Error('abandon'), { budget: true });
        try {
          const v = lireValeurShom(await fetchText(urlShom(variable, pt.lat, pt.lon, ms), REQUETE_MS));
          reussies++;
          return v;
        } catch (err) {
          if (!err.budget) { erreurs.add(err.message); echecs++; }
          throw err;
        }
      };
      taches.push({ id: port.id, a: e.a, lancer: async () => {
        try {
          return { id: port.id, a: e.a, ...(await shomAPleineMer(t, lire)) };
        } catch (err) {
          return { id: port.id, a: e.a, indisponible: err.budget ? 'lecture interrompue (temps dépassé)' : 'service du Shom non lu' };
        }
      } });
    }
  }
  const res = await enFile(taches.map((x) => x.lancer), EN_PARALLELE, fin);
  if (taches.length && !reussies) throw new Error(`Shom non lu : ${[...erreurs][0] ?? 'temps dépassé'}`);
  const ports = {};
  let manque = 0;
  res.forEach((r, k) => {
    const x = r?.hors_budget ? { id: taches[k].id, a: taches[k].a, indisponible: 'lecture interrompue (temps dépassé)' } : r;
    if (x.indisponible) manque++;
    const { id, ...pm } = x;
    (ports[id] ??= []).push(pm);
  });
  dernier = {
    lu_le: isoZ(now),
    ports,
    ...(manque ? { partiel: `${manque} pleine(s) mer(s) sur ${taches.length} sans valeur du Shom` } : {}),
    ...(erreurs.size ? { erreurs: [...erreurs].slice(0, 3) } : {}),
  };
  return dernier;
});

// Valeur du modèle à une pleine mer d'un port : { pic_a, niveau_total_m,
// surcote_cm } ou { indisponible } ; null si le port n'a pas de point ou si le
// modèle n'a pas été lu.
export function modeleAPleineMer(modele, portId, a) {
  if (!modele?.ports || !POINTS_SHOM[portId]) return null;
  const x = (modele.ports[portId] ?? []).find((y) => y.a === a);
  if (!x) return { indisponible: 'pleine mer non lue au Shom' };
  const { a: _a, ...v } = x;
  return v;
}

export const SOURCE_MODELE_SHOM = 'Shom, modèle hydrodynamique 2D de niveaux d’eau et surcotes (data.gouv.fr, Licence Ouverte 2.0), service WMS services.data.shom.fr, emprise Armor 200 m, un run par jour, pas horaire, environ 4 jours.';

export const LECTURE_MODELE_SHOM = [
  'Modèle du Shom au port (modele_shom, référence) : surcote du modèle (pression ET vent), retenue d’abord (surcote_source « shom_modele »), et niveau d’eau total au-dessus du niveau moyen, marée et surcote comprises. Lu en mer au plus près du port.',
  'La surcote barométrique (environ 1 cm par hPa sous 1013) est un contrôle et une explication ; elle ne s’ajoute jamais au niveau total du Shom.',
  'Le niveau total du Shom est rapporté au niveau moyen, pas au zéro des cartes ni au NGF : ne pas le comparer directement à la hauteur ou à la cote de la marée. La houle et le déferlement ne sont pas comptés.',
];
