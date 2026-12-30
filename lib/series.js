// Longues séries journalières d'Eau 22 : débits des rivières et niveaux des
// nappes (Hub'Eau), depuis la première mesure. Règle du 30/12/2026 :
// le connecteur les lit et les garde, Eau 22 les reprend chez lui.
//
// Tout l'historique est relu une fois par semaine (corrections anciennes) ;
// entre-temps, seuls les derniers mois. Une série par station dans le cache
// d'exécution de Vercel (≈ 100 Ko) : s'il est vidé, tout est simplement relu.

import { fetchJson } from './http.js';
import { partage } from './partage.js';

const HUBEAU = 'https://hubeau.eaufrance.fr/api';
const H = 3600 * 1000;
const J = 24 * H;
export const COMPLET_JOURS = 7;
export const RECENT_JOURS = 120;
const DIRECT_JOURS = 10; // jours communs entre la série d'une nappe et ses mesures en direct
const DELAI_MS = 60 * 1000;

const jour = (t) => new Date(t).toISOString().slice(0, 10);

// Toutes les pages, ou une erreur : jamais un résultat incomplet.
export async function pagesHubeau(chemin, params) {
  const lignes = [];
  let url = `${HUBEAU}/${chemin}?${new URLSearchParams(params)}`; let attendu = 0;
  while (url) {
    const p = await fetchJson(url, DELAI_MS);
    if (!Array.isArray(p?.data)) throw new Error('hubeau.eaufrance.fr : réponse au format inattendu');
    attendu ||= p.count;
    lignes.push(...p.data);
    // Suite toujours demandée à Hub'Eau, quelle que soit l'adresse donnée.
    url = p.next ? `${HUBEAU}/${chemin}${new URL(p.next).search}` : null;
  }
  if (lignes.length < attendu) throw new Error(`hubeau.eaufrance.fr : ${lignes.length} lignes reçues sur ${attendu}`);
  return lignes;
}

// Stations du département : les champs utiles à Eau 22, tels que publiés.
const champs = (l, noms) => l.map((x) => Object.fromEntries(noms.map((n) => [n, x[n] ?? null])));
export const stationsSeries = partage('series-stations', { perime: (at, now) => now - at > 6 * H, garde: 15 * J }, async () => {
  const [rivieres, nappes] = await Promise.all([
    pagesHubeau('v2/hydrometrie/referentiel/stations', { code_departement: '22', en_service: 'true', size: '500' }),
    pagesHubeau('v1/niveaux_nappes/stations', { code_departement: '22', size: '100' }),
  ]);
  if (!rivieres.length || !nappes.length) throw new Error('hubeau.eaufrance.fr : liste des stations vide');
  return {
    lu_le: new Date().toISOString(), source: 'Hub’Eau, hydrométrie et piézométrie',
    rivieres: champs(rivieres, ['code_site', 'libelle_site', 'code_station', 'libelle_station', 'type_station', 'longitude_station', 'latitude_station']),
    nappes: champs(nappes, ['code_bss', 'nom_commune', 'date_fin_mesure', 'geometry', 'x', 'y']),
  };
});

// Débit de chaque jour (l/s). Le site agrège ses stations successives (code_station vide) : on le préfère.
export function debitsParJour(lignes) {
  const m = new Map(); const site = new Set();
  for (const { code_station, date_obs_elab: d, resultat_obs_elab: v } of lignes) {
    if (!d || v == null || (m.has(d) && (code_station != null || site.has(d)))) continue;
    m.set(d, [v]);
    if (code_station == null) site.add(d);
  }
  return m;
}

// Niveau (m d'altitude) et profondeur (m) de chaque jour ; moyenne si un jour a plusieurs mesures.
export function niveauxParJour(lignes) {
  const m = new Map();
  for (const { date_mesure: d, niveau_nappe_eau: n, profondeur_nappe: p } of lignes) {
    if (!d || n == null) continue;
    if (!m.has(d)) m.set(d, [[], []]);
    m.get(d)[0].push(n);
    if (p != null) m.get(d)[1].push(p);
  }
  const moyenne = (l) => (l.length ? l.reduce((a, v) => a + v, 0) / l.length : null);
  return new Map([...m].map(([d, x]) => [d, x.map(moyenne)]));
}

// Map jour → [valeurs] vers { debut, valeurs: [[…], …] } : une case par jour, null sans mesure.
export function compacte(m, n) {
  const dates = [...m.keys()].sort();
  if (!dates.length) return { debut: null, valeurs: Array.from({ length: n }, () => []) };
  const t0 = Date.parse(dates[0]);
  const jours = Math.round((Date.parse(dates.at(-1)) - t0) / J) + 1;
  const valeurs = Array.from({ length: n }, () => Array(jours).fill(null));
  for (const [d, v] of m) valeurs.forEach((s, k) => { s[Math.round((Date.parse(d) - t0) / J)] = v[k]; });
  return { debut: dates[0], valeurs };
}

export function deplie({ debut, valeurs }) {
  const m = new Map();
  if (debut) valeurs[0].forEach((v, i) => { if (v != null) m.set(jour(Date.parse(debut) + i * J), valeurs.map((s) => s[i])); });
  return m;
}

const GENRES = {
  debit: {
    noms: ['debit'], unite: 'l/s', source: 'Hub’Eau, hydrométrie : débit moyen de chaque jour (QmnJ)',
    codes: (s) => s.rivieres.map((x) => x.code_site),
    lire: async (code, depuis) => debitsParJour(await pagesHubeau('v2/hydrometrie/obs_elab', {
      code_entite: code, grandeur_hydro_elab: 'QmnJ', size: '20000', fields: 'code_station,date_obs_elab,resultat_obs_elab', ...(depuis ? { date_debut_obs_elab: depuis } : {}),
    })),
  },
  nappe: {
    noms: ['niveau', 'profondeur'], unite: 'm', source: 'Hub’Eau, piézométrie : niveau et profondeur de chaque jour ; direct : mesures non contrôlées [date, niveau, profondeur]',
    codes: (s) => s.nappes.map((x) => x.code_bss),
    lire: async (code, depuis) => niveauxParJour(await pagesHubeau('v1/niveaux_nappes/chroniques', {
      code_bss: code, size: '20000', fields: 'date_mesure,niveau_nappe_eau,profondeur_nappe', ...(depuis ? { date_debut_mesure: depuis } : {}),
    })),
    // La série journalière a parfois plus d'une semaine de retard : Eau 22 la prolonge avec ces mesures.
    direct: async (code, dernier) => (await pagesHubeau('v1/niveaux_nappes/chroniques_tr', {
      code_bss: code, size: '20000', fields: 'date_mesure,niveau_eau_ngf,profondeur_nappe', date_debut_mesure: jour(Date.parse(dernier) - DIRECT_JOURS * J),
    })).map((x) => [x.date_mesure, x.niveau_eau_ngf ?? null, x.profondeur_nappe ?? null]),
  },
};

async function relire(g, code, avant) {
  const now = Date.now();
  const connus = avant ? deplie(avant) : new Map();
  const recents = async () => {
    const depuis = jour(now - RECENT_JOURS * J);
    const lus = await g.lire(code, depuis);
    if (!lus.size && [...connus.keys()].some((d) => d >= depuis)) throw new Error('hubeau.eaufrance.fr : derniers mois vides');
    // Les derniers mois sont remplacés, pas seulement complétés : une mesure retirée à la source disparaît.
    return new Map([...[...connus].filter(([d]) => d < depuis), ...lus]);
  };
  let serie = null; let complet_le = avant?.complet_le ?? null;
  if (!(now - Date.parse(complet_le) < COMPLET_JOURS * J)) {
    try {
      serie = await g.lire(code);
      if (!serie.size && connus.size) throw new Error('hubeau.eaufrance.fr : série vide');
      complet_le = new Date(now).toISOString();
    } catch (e) {
      if (!avant) throw e;
      serie = null; // historique illisible aujourd'hui : les derniers mois suffisent, il sera redemandé
    }
  }
  serie ??= await recents();
  const x = compacte(serie, g.noms.length);
  const dernier = [...serie.keys()].sort().at(-1);
  // null : mesures en direct illisibles, à ne pas confondre avec « aucune ».
  const direct = g.direct && dernier ? await g.direct(code, dernier).catch(() => null) : undefined;
  return { lu_le: new Date(now).toISOString(), complet_le, code, source: g.source, unite: g.unite, series: g.noms, ...x, ...(direct === undefined ? {} : { direct }) };
}

const gardees = new Map();
export async function serieJournaliere(genre, code) {
  const g = Object.hasOwn(GENRES, genre ?? '') ? GENRES[genre] : null;
  if (!g) throw Object.assign(new Error(`type : ${Object.keys(GENRES).join(' ou ')}.`), { statut: 400 });
  // Liste fermée : les stations du département, rien d'autre n'est demandé à Hub'Eau.
  if (!g.codes(await stationsSeries()).includes(code)) throw Object.assign(new Error('code : station inconnue dans les Côtes-d’Armor (/commun/series-stations.json).'), { statut: 404 });
  const cle = `serie-${genre}-${code}`;
  if (!gardees.has(cle)) gardees.set(cle, partage(cle, { perime: (at, now) => now - at > H, garde: 15 * J }, (avant) => relire(g, code, avant)));
  return gardees.get(cle)();
}
serieJournaliere.vider = () => { gardees.clear(); stationsSeries.vider(); };
