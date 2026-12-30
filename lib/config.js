// Configuration des stations, sans dépendance à un site tiers.
//
// - data/stations.json : la seule partie tenue à la main (liste des stations
//   suivies, regroupement d'affichage) ;
// - data/referentiels.json : relevé daté des référentiels officiels
//   (scripts/sync-referentiels.js, chaque mois) : nom, cours d'eau, tronçon
//   Vigicrues, coordonnées, crues de référence, maximum mesuré.
//
// Seuils s1, s2, s3 : hauteurs des trois plus hautes crues de référence que le
// SPC Vilaine et côtiers bretons publie pour la station dans Hydroportail
// (seuils de nature « valeur historique — pic d'un événement historique
// daté »), la plus haute étant s3. Jamais inventés : une station qui n'en a que
// deux n'a pas de s1, deux crues de même hauteur donnent deux seuils égaux.
// Le chargement échoue bruyamment si les fichiers sont incohérents.

import stationsSuivies from '../data/stations.json' with { type: 'json' };
import referentiels from '../data/referentiels.json' with { type: 'json' };

export const SOURCE_CONFIG = 'data/stations.json + data/referentiels.json';
// Adresse publique du projet, donnée aux clients et aux sources interrogées.
export const SITE = 'https://crues22.vercel.app';
// Relevé mensuel (le 1er) : un relevé manqué laisse au plus 62 jours entre deux
// relevés réussis, sans alerte ; au-delà de 70 jours (marge pour les retards des
// tâches planifiées GitHub), il en a manqué au moins deux de suite.
export const REFERENTIELS_ANCIENS_J = 70;

export const REGLE_SEUILS = 's1, s2, s3 = hauteurs des trois plus hautes crues de référence publiées par le SPC Vilaine et côtiers bretons '
  + '(DREAL Bretagne) dans Hydroportail pour la station, s3 étant la plus haute ; ce sont celles que Vigicrues trace sur ses graphiques. '
  + 'Repères historiques, pas des seuils de vigilance : le niveau de vigilance ne vient que de Vigicrues.';

// Trois plus hautes crues de référence → { s1, s2, s3 } (s3 = la plus haute).
export function seuilsDepuisCrues(crues) {
  const tri = [...(crues || [])].filter((c) => Number.isFinite(c?.hauteur_m)).sort((a, b) => b.hauteur_m - a.hauteur_m);
  const detail = (c) => (c ? { hauteur_m: c.hauteur_m, evenement: c.evenement, indice_gravite: c.indice_gravite ?? null, mis_a_jour_le: c.mis_a_jour_le ?? null } : null);
  const seuils = { s1: detail(tri[2]), s2: detail(tri[1]), s3: detail(tri[0]) };
  return {
    seuils,
    seuils_m: { s1: seuils.s1?.hauteur_m ?? null, s2: seuils.s2?.hauteur_m ?? null, s3: seuils.s3?.hauteur_m ?? null },
  };
}

// Premier seuil défini (s1, sinon s2, sinon s3) : base des écarts et alertes.
export function premierSeuil(seuils_m) {
  for (const nom of ['s1', 's2', 's3']) if (seuils_m?.[nom] != null) return { nom, hauteur_m: seuils_m[nom] };
  return null;
}

// Le maximum mesuré n'est comparable aux hauteurs actuelles que s'il a été
// relevé dans la référence altimétrique de l'échelle en vigueur.
export function maximumMesure(r) {
  const m = r.maximum_mesure;
  if (!m) return null;
  const depuis = r.reference_altimetrique_depuis;
  const comparable = !(depuis && m.date && m.date.slice(0, 10) < depuis);
  return {
    hauteur_m: m.hauteur_m, date: m.date, comparable,
    ...(comparable ? {} : { note: `Mesuré avant la référence altimétrique en vigueur de l'échelle (depuis le ${depuis}) : pas comparable aux hauteurs actuelles.` }),
  };
}

export function construireConfig(suivies, refs, now = Date.now()) {
  const codes = Object.keys(suivies?.stations || {});
  if (!codes.length) throw new Error('Configuration illisible : aucune station dans data/stations.json');
  const absentes = codes.filter((c) => !refs?.stations?.[c]);
  if (absentes.length) throw new Error(`Référentiels manquants pour ${absentes.join(', ')} : lancer npm run referentiels`);
  const stations = {};
  for (const code of codes) {
    const r = refs.stations[code];
    const s = suivies.stations[code];
    const crues = [...(r.crues_reference || [])].sort((a, b) => b.hauteur_m - a.hauteur_m);
    const { seuils, seuils_m } = seuilsDepuisCrues(crues);
    const vals = ['s1', 's2', 's3'].map((k) => seuils_m[k]).filter((v) => v != null);
    if (vals.some((v, i) => i && v < vals[i - 1])) throw new Error(`Configuration incohérente : seuils décroissants (${code})`);
    stations[code] = {
      code, nom: r.nom, cours_eau: r.cours_eau, bassin: s.bassin ?? null, principale: Boolean(s.principale),
      troncon: r.troncon ?? null, troncon_libelle: r.troncon_libelle ?? null,
      lat: r.lat, lon: r.lon, commune_insee: r.commune_insee ?? null, commune_nom: r.commune ?? null,
      seuils, seuils_m,
      crues_historiques: crues.map(({ evenement, hauteur_m, indice_gravite, mis_a_jour_le }) => ({ evenement, hauteur_m, indice_gravite, mis_a_jour_le })),
      maximum_mesure: maximumMesure(r),
    };
  }
  const releve = Date.parse(refs.releve_le);
  const age = Number.isFinite(releve) ? Math.floor((now - releve) / 86400000) : null;
  return {
    stations,
    troncons: [...new Set(Object.values(stations).map((s) => s.troncon).filter(Boolean))].sort(),
    source: SOURCE_CONFIG,
    releve_le: refs.releve_le || null,
    age_releve_j: age,
    ...(age == null || age > REFERENTIELS_ANCIENS_J ? { referentiels_anciens: true } : {}),
  };
}

// Validée dès le chargement du module : un fichier incohérent fait échouer le
// démarrage (et les tests), jamais une réponse. L'âge du relevé est recalculé
// à chaque appel (27 stations : coût négligeable).
const CONFIG = construireConfig(stationsSuivies, referentiels);
// Tronçons Vigicrues des stations suivies.
export const SITE_TRONCONS = CONFIG.troncons;

export async function getConfig() {
  return construireConfig(stationsSuivies, referentiels);
}
