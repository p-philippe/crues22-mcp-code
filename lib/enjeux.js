// Établissements sensibles et exposition officielle aux inondations
// (data/enjeux.json, relevé par scripts/sync-enjeux.js).

import enjeux from '../data/enjeux.json' with { type: 'json' };
import communesTroncons from '../data/communes_troncons.json' with { type: 'json' };

export const CATEGORIES = {
  sante: 'santé (établissements hospitaliers, dialyse)',
  medico_social: 'médico-social avec hébergement (EHPAD, MAS, FAM, IME…)',
  social: 'social avec hébergement (foyers, CHRS, MECS…)',
  enseignement: 'écoles, collèges, lycées',
  industrie: 'installations Seveso ou IED',
};

// Du plus exposé au moins exposé.
export const STATUTS = ['en_zone_inondable', 'a_proximite', 'non_determinable', 'hors_zones_connues'];
// Même relevé mensuel que les référentiels, même tolérance (voir lib/config.js).
export const ENJEUX_ANCIENS_J = 70;

export const LECTURE_ENJEUX = [
  'en_zone_inondable : l’établissement est dans une zone réglementaire ou d’aléa d’un PPRi, ou dans l’Atlas des zones inondables (crues de référence). Le PPRi fait foi.',
  'a_proximite : à moins de 50 m d’une de ces zones ; le point d’adresse peut tomber à côté d’un bâtiment en partie inondable.',
  'non_determinable : localisé seulement à la commune ou au lieu-dit, exposition impossible à établir : à vérifier sur place.',
  'hors_zones_connues : hors de toute zone cartographiée, ce qui n’exclut pas un débordement au-delà des crues de référence ou sur un cours d’eau non cartographié.',
  'Exposition établie sur des zonages, pas sur la crue en cours : croiser avec la vigilance Vigicrues et simulate_flood.',
];

export function infosReleve(now = Date.now()) {
  const t = Date.parse(enjeux.releve_le);
  const age = Number.isFinite(t) ? Math.floor((now - t) / 86400000) : null;
  return {
    releve_le: enjeux.releve_le || null, age_releve_j: age,
    ...(age == null || age > ENJEUX_ANCIENS_J ? { releve_ancien: true } : {}),
  };
}

export function communesDuTroncon(troncon) {
  return Object.entries(communesTroncons.communes).filter(([, c]) => c.troncons.includes(troncon)).map(([code]) => code);
}

export function libelleTroncon(troncon) {
  return communesTroncons.troncons[troncon] || null;
}

// Sélection : { communes?: [codes INSEE], categorie?, tous? } → établissements
// triés du plus exposé au moins exposé, et comptes.
export function selection({ communes, categorie, tous = false } = {}, etablissements = enjeux.etablissements) {
  const set = communes ? new Set(communes) : null;
  const dansPerimetre = etablissements.filter((e) => (!set || set.has(e.commune_insee)) && (!categorie || e.categorie === categorie));
  const comptes = Object.fromEntries(STATUTS.map((s) => [s, 0]));
  const parCategorie = {};
  for (const e of dansPerimetre) {
    comptes[e.exposition.statut]++;
    const c = (parCategorie[e.categorie] ||= Object.fromEntries(STATUTS.map((s) => [s, 0])));
    c[e.exposition.statut]++;
  }
  const rang = (e) => STATUTS.indexOf(e.exposition.statut);
  const retenus = dansPerimetre
    .filter((e) => tous || e.exposition.statut !== 'hors_zones_connues')
    .sort((a, b) => rang(a) - rang(b) || a.categorie.localeCompare(b.categorie) || a.nom.localeCompare(b.nom));
  return { total: dansPerimetre.length, comptes, par_categorie: parCategorie, etablissements: retenus };
}

// Fiche compacte d'un établissement pour les réponses.
export function ficheEnjeu(e) {
  const { x, y, localisation_fiable, ...reste } = e;
  return reste;
}

export const TRONCONS_RIC = communesTroncons.troncons;
export const SOURCES_ENJEUX = enjeux.sources;
export const REGLES_ENJEUX = enjeux.regles;
export { enjeux };
