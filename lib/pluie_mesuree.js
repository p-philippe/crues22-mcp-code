// Pluie MESURÉE heure par heure par les pluviomètres de Météo-France des
// Côtes-d'Armor : API publique « Package Observations » (DPPaquetObs), Licence
// Ouverte 2.0. Une seule requête donne les heures récentes de tout le département
// (113 heures à l'essai du 25 décembre 2026) ; actualisée chaque heure, vers
// l'heure ronde + 10 min.
//
// Clé gratuite de portail-api.meteofrance.fr dans METEOFRANCE_API_KEY. Elle ne
// doit apparaître nulle part : son format est contrôlé AVANT l'envoi, car une
// clé mal copiée (retour à la ligne, par ex.) serait citée en entier dans
// l'erreur de fetch.

import { fetchJson, memo } from './http.js';

export const OBSERVATIONS_MF = 'https://public-api.meteofrance.fr/public/DPPaquetObs/v2/paquet/horaire?id-departement=22&format=json';
export const SOURCE_PLUIE_MESUREE = 'Météo-France, API Package Observations (Licence Ouverte 2.0) : hauteur de pluie de chaque heure aux pluviomètres du département, mesures brutes';

// Pluviomètres automatiques du département (fichier Météo-France « 6 minutes »
// du 22, lu le 25 décembre 2026), rattachés au secteur de get_meteo dont ils
// éclairent le mieux les cours d'eau. L'API ne donne que le numéro de poste.
export const POSTES = {
  22005003: { nom: 'Belle-Isle-en-Terre', secteur: 'lannion' },
  22016001: { nom: 'Île-de-Bréhat', secteur: 'guingamp' },
  22092001: { nom: 'Kerpert', secteur: 'guingamp' },
  22108001: { nom: 'Lanleff', secteur: 'guingamp' },
  22113006: { nom: 'Lannion (aéroport)', secteur: 'lannion' },
  22147006: { nom: 'Merdrignac', secteur: 'loudeac' },
  22168001: { nom: 'Ploumanac’h', secteur: 'lannion' },
  22219003: { nom: 'Plouguenast', secteur: 'loudeac' },
  22243001: { nom: 'Plusquellec', secteur: 'guingamp' },
  22247002: { nom: 'Pommerit-Jaudy', secteur: 'lannion' },
  22261002: { nom: 'Quintenic', secteur: 'st-brieuc' },
  22266001: { nom: 'Rostrenen', secteur: 'loudeac' },
  22282001: { nom: 'Saint-Cast-le-Guildo', secteur: 'dinan' },
  22372001: { nom: 'Saint-Brieuc (aéroport)', secteur: 'st-brieuc' },
};

const H = 3600 * 1000;
// Au-delà (mm en une heure), une valeur est tenue pour une erreur.
const PLUIE_MAX_MM_H = 150;
// Codage de Météo-France pour des traces de pluie, trop faibles pour être mesurées :
// une heure lue, comptée 0 mm, et non une heure manquante.
const TRACES = -0.1;
// Dernière mesure plus vieille : le poste ne dit plus ce qui tombe maintenant.
const MESURE_ANCIENNE_H = 3;

const isoZ = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// Réponse de l'API → Map poste → Map heure (ms, fin de l'heure mesurée) → mm.
// Poste inconnu, heure non ronde ou valeur absente ou aberrante : ignorés.
export function parsePluie(json) {
  if (!Array.isArray(json)) throw new Error('public-api.meteofrance.fr : réponse au format inattendu');
  const postes = new Map();
  for (const x of json) {
    const id = String(x?.geo_id_insee ?? '');
    const t = Date.parse(x?.validity_time);
    if (!Object.hasOwn(POSTES, id) || !Number.isFinite(t) || t % H) continue;
    const mm = x.rr1 === TRACES ? 0 : x.rr1;
    if (typeof mm !== 'number' || !(mm >= 0 && mm <= PLUIE_MAX_MM_H)) continue;
    if (!postes.has(id)) postes.set(id, new Map());
    postes.get(id).set(t, mm);
  }
  return postes;
}

// Cumul des n heures finissant à `fin`. Une heure sans mesure n'est pas une
// heure sans pluie : le cumul est alors un minimum, et les heures sont comptées.
function cumul(heures, fin, n) {
  let mm = 0; let manquantes = 0;
  for (let k = 0; k < n; k++) {
    const v = heures.get(fin - k * H);
    if (v == null) manquantes++; else mm += v;
  }
  return { mm: +mm.toFixed(1), ...(manquantes ? { heures_manquantes: manquantes } : {}) };
}

// Pluviomètres d'un secteur, du plus arrosé sur 24 h au moins arrosé. Les
// cumuls s'arrêtent à la dernière mesure du poste (jusqu_a).
export function postesDuSecteur(mesures, secteur, now = Date.now()) {
  return Object.entries(POSTES).filter(([, p]) => p.secteur === secteur).map(([id, { nom }]) => {
    const heures = mesures.get(id);
    const passees = [...(heures?.keys() ?? [])].filter((t) => t <= now);
    if (!passees.length) return { poste: nom, etat: 'aucune mesure reçue' };
    const fin = Math.max(...passees);
    return {
      poste: nom,
      jusqu_a: isoZ(fin),
      ...(now - fin > MESURE_ANCIENNE_H * H ? { ancienne: true } : {}),
      derniere_heure_mm: heures.get(fin),
      dernieres_6h: cumul(heures, fin, 6),
      dernieres_24h: cumul(heures, fin, 24),
    };
  }).sort((a, b) => (b.dernieres_24h?.mm ?? -1) - (a.dernieres_24h?.mm ?? -1));
}

const lire = memo(5 * 60 * 1000, async () => {
  const cle = process.env.METEOFRANCE_API_KEY.trim();
  // Jeton en trois parties séparées par des points, chacune complétée ou non par
  // des « = » ; jamais recopié dans l'erreur.
  if (!/^[\w-]+={0,2}\.[\w-]+={0,2}\.[\w-]+={0,2}$/.test(cle)) throw new Error('clé Météo-France incomplète ou mal copiée sur le connecteur');
  let json;
  try {
    json = await fetchJson(OBSERVATIONS_MF, 8000, { apikey: cle });
  } catch (e) {
    if (/HTTP 40[13]\b/.test(e.message)) throw new Error('clé refusée par Météo-France : expirée, ou sans abonnement à l’API « Package Observations »');
    throw e;
  }
  const mesures = parsePluie(json);
  if (!mesures.size) throw new Error('public-api.meteofrance.fr : aucune pluie mesurée lisible');
  return { lu_le: isoZ(Date.now()), mesures };
});

// { lu_le, mesures } ou { erreur } : la prévision reste donnée sans les mesures.
export async function lirePluieMesuree() {
  if (!process.env.METEOFRANCE_API_KEY?.trim()) return { erreur: 'clé Météo-France non configurée sur le connecteur' };
  return lire().catch((e) => ({ erreur: e.message }));
}
// Oublie la valeur gardée (tests).
lirePluieMesuree.vider = lire.vider;
