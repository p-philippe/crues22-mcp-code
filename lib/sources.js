// Sources amont : Hub'Eau, Vigicrues, carte publique APIC / Vigicrues Flash.

import { SITE_TRONCONS } from './config.js';
import { fetchJson, memo } from './http.js';
import { partage } from './partage.js';

const HUBEAU = 'https://hubeau.eaufrance.fr/api/v2/hydrometrie/observations_tr';
// Adresse canonique : l'ancienne (/services/1/InfoVigiCru.geojson/) y redirige.
const VIGICRUES = 'https://www.vigicrues.gouv.fr/services/InfoVigiCru.geojson';
const CARTE = 'https://apic-vigicruesflash.fr/static/carto';

// Erreur imputable à la demande (paramètre inconnu ou ambigu), pas à une source.
export class ToolError extends Error {}

// Au-delà, le dernier créneau de la carte n'est plus « en cours » (un créneau
// est publié toutes les 15 min).
export const CARTE_ANCIENNE_MIN = 90;

// Une mesure datée de quelques minutes dans le futur vient d'un écart
// d'horloge : elle est gardée. Au-delà, sa date n'est pas fiable.
const AVANCE_MAX_MS = 5 * 60 * 1000;

export const VL = {
  '-1': 'N/A',
  0: 'Vert — pas de vigilance particulière',
  1: 'Jaune — débordements possibles',
  2: 'Orange — débordements importants',
  3: 'Rouge — crue majeure',
};
export const APIC_NIV = { 1: 'précipitations intenses', 2: 'précipitations très intenses' };
export const VF_NIV = { 1: 'risque de crue forte', 2: 'risque de crue très forte' };

// ── Hub'Eau ────────────────────────────────────────────────────────────────

// Hub'Eau met un temps à peu près proportionnel au nombre de stations demandées
// (27 stations d'un coup : 5 à 8 s ; trois lots de 9 en parallèle : 1,5 s,
// mesuré le 01/12/2026). Les lots partent donc ensemble.
export const LOT_HUBEAU = 9;

export function lots(liste, taille = LOT_HUBEAU) {
  const out = [];
  for (let i = 0; i < liste.length; i += taille) out.push(liste.slice(i, i + taille));
  return out;
}

async function hubeauLot(codes, depuis, grandeur, ms = 15000) {
  const qs = new URLSearchParams({
    code_entite: codes.join(','), grandeur_hydro: grandeur, date_debut_obs: depuis,
    sort: 'asc', size: '5000', fields: 'code_station,date_obs,resultat_obs',
  });
  let url = `${HUBEAU}?${qs}`;
  const rows = [];
  for (let page = 0; url && page < 5; page++) {
    const d = await fetchJson(url, ms);
    if (!Array.isArray(d?.data)) throw new Error('Hub’Eau : série hydrométrique au format inattendu');
    rows.push(...d.data);
    url = d.next;
  }
  return rows;
}

// Observations temps réel depuis `heures`, groupées par station, ordre chronologique.
// Hub'Eau renvoie H en mm et Q en l/s : convertis en m et m³/s.
// Tout ou rien : si un lot échoue, l'appel échoue. Des stations manquantes
// faute de réponse ne doivent pas passer pour des stations « sans donnée ».
// `taille` : stations par requête (une seule pour une longue période : Hub'Eau
// répond alors en une page, au lieu de plusieurs pages lues l'une après l'autre).
// `ms` : budget de chaque page, relance comprise.
export async function hubeauSeries(codes, heures, grandeur = 'H', taille = LOT_HUBEAU, ms = 15000) {
  const depuis = new Date(Date.now() - heures * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  const rows = (await Promise.all(lots(codes, taille).map((lot) => hubeauLot(lot, depuis, grandeur, ms)))).flat();
  const limite = Date.now() + AVANCE_MAX_MS;
  const out = {};
  for (const r of rows) {
    const valeur = Number(r.resultat_obs);
    const date = Date.parse(r.date_obs);
    if (r.resultat_obs == null || r.resultat_obs === '' || !Number.isFinite(valeur) || !Number.isFinite(date) || date > limite) continue;
    (out[r.code_station] ||= []).push({ date: r.date_obs, valeur: valeur / 1000 });
  }
  return out;
}

// Dernière hauteur (ou débit, grandeur 'Q') connue de chaque station, sans borne de date : dit depuis
// quand une station absente du balayage est muette. Une requête par station
// (elles sont peu nombreuses) ; un échec laisse simplement la station sans date.
export async function hubeauDernieres(codes, grandeur = 'H') {
  const lus = await Promise.allSettled(codes.map((code) => {
    const qs = new URLSearchParams({ code_entite: code, grandeur_hydro: grandeur, sort: 'desc', size: '1', fields: 'code_station,date_obs,resultat_obs' });
    return fetchJson(`${HUBEAU}?${qs}`, 8000);
  }));
  const limite = Date.now() + AVANCE_MAX_MS;
  const out = {};
  lus.forEach((r, i) => {
    const o = r.status === 'fulfilled' ? r.value.data?.[0] : null;
    if (Date.parse(o?.date_obs) <= limite && o.resultat_obs != null && o.resultat_obs !== '' && Number.isFinite(Number(o.resultat_obs))) {
      out[codes[i]] = { date: o.date_obs, valeur: Number(o.resultat_obs) / 1000 };
    }
  });
  return out;
}

// Points des `heures` précédant la dernière mesure (elle comprise).
export function derniers(points, heures) {
  if (!points?.length) return [];
  const min = Date.parse(points[points.length - 1].date) - heures * 3600000;
  return points.filter((p) => Date.parse(p.date) >= min);
}

// Tendance sur la fenêtre : écart dernier − premier, et vitesse en cm/h.
export function tendance(points) {
  if (!points || points.length < 2) return { label: 'insuffisant', delta_m: null, cm_par_h: null };
  const premier = points[0]; const dernier = points[points.length - 1];
  const delta = +(dernier.hauteur_m - premier.hauteur_m).toFixed(3);
  const heures = Math.max(0.25, (Date.parse(dernier.date) - Date.parse(premier.date)) / 3600000);
  return {
    label: delta > 0.02 ? 'hausse' : delta < -0.02 ? 'baisse' : 'stable',
    delta_m: delta,
    cm_par_h: +((delta * 100) / heures).toFixed(1),
    fenetre_h: +heures.toFixed(2),
  };
}

// Plus haut seuil atteint. Un seuil absent (station sans troisième crue de
// référence) est ignoré : sous le premier seuil défini, « sous_<ce seuil> ».
export function seuilAtteint(h, seuils) {
  if (h == null || !seuils) return null;
  const definis = ['s3', 's2', 's1'].filter((k) => seuils[k] != null);
  if (!definis.length) return null;
  for (const k of definis) if (h >= seuils[k]) return k;
  return `sous_${definis[definis.length - 1]}`;
}

// Réduit une série à ~`max` points en gardant toujours le dernier.
export function echantillonner(points, max = 48) {
  if (points.length <= max) return points;
  const pas = Math.ceil(points.length / max);
  return points.filter((_, i) => i % pas === 0 || i === points.length - 1);
}

// ── Vigicrues ──────────────────────────────────────────────────────────────

// Vigicrues code 1..4 ; l'application ramène en 0..3 (officialVigiLevel).
export function officialLevel(raw) {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const n = Number(raw);
  if (String(raw).trim() === '' || !Number.isInteger(n)) return null;
  if (n >= 1 && n <= 4) return n - 1;
  if (n === 0) return 0;
  return null;
}

// Le flux national pèse ~2 Mo, surtout des géométries : seuls les tronçons du
// 22 (tracés compris, pour le site Crues 22) et la date du bulletin sont gardés.
// Une même lecture pour les outils et pour le site. En panne, elle ne resert
// que 10 min : au-delà, la vigilance est dite non lue.
export const vigicrues22 = partage('vigicrues', { perime: (at, now) => now - at > 2 * 60 * 1000, garde: 10 * 60 * 1000 }, async () => {
  const geo = await fetchJson(VIGICRUES, 20000);
  if (!Array.isArray(geo?.features)) throw new Error('www.vigicrues.gouv.fr : flux de vigilance au format inattendu');
  return {
    lu_le: new Date().toISOString(),
    DtHrInfoVigiCru: geo.DtHrInfoVigiCru, RefInfoVigiCru: geo.RefInfoVigiCru,
    features: geo.features
      .filter(({ properties: p }) => p && SITE_TRONCONS.includes(p.CdEntCru || p.CdEntVigiCru || p.acroentcru))
      .map((f) => ({ type: 'Feature', properties: f.properties, geometry: f.geometry })),
  };
});

export function parseVigilance(geo, troncons) {
  const wanted = new Set(troncons);
  const trouves = {};
  for (const f of geo.features || []) {
    const p = f.properties || {};
    const troncon = p.CdEntCru || p.CdEntVigiCru || p.acroentcru;
    const level = officialLevel(p.NivInfViCr ?? p.NivSituVigiCruEnt);
    if (!troncon || !wanted.has(troncon) || level == null) continue;
    trouves[troncon] = {
      troncon,
      libelle: p.lbentcru || p.NomEntVigiCru || troncon,
      level,
      libelle_niveau: VL[level],
      // Date de mise à jour du référentiel du tronçon, pas de la vigilance.
      maj_referentiel: p.dhmentcru || p.dhcentcru || null,
    };
  }
  const levels = Object.values(trouves).map((t) => t.level);
  const max = levels.length ? Math.max(...levels) : -1;
  return {
    source: VIGICRUES,
    // Date du bulletin national dont sont tirés les niveaux.
    bulletin_le: geo.DtHrInfoVigiCru || null,
    statut: levels.length ? 'officiel' : 'troncons_absents',
    niveau_max: { level: max, libelle: VL[max] },
    troncons: troncons.filter((t) => trouves[t]).map((t) => trouves[t]),
    troncons_absents_du_flux: troncons.filter((t) => !trouves[t]),
  };
}

export async function loadVigilance(troncons) {
  return parseVigilance(await vigicrues22(), troncons);
}

// ── Carte publique APIC / Vigicrues Flash ──────────────────────────────────

const communes22 = memo(24 * 3600 * 1000, async () => {
  const list = await fetchJson('https://geo.api.gouv.fr/departements/22/communes?fields=nom,code&format=json', 5000);
  return Object.fromEntries(list.map((c) => [c.code, c.nom]));
});

// Population et superficie des communes du 22 (geo.api.gouv.fr : population
// municipale INSEE, superficie en hectares). Lu en direct, jamais recopié.
export const communesDetail = memo(24 * 3600 * 1000, async () => {
  const list = await fetchJson('https://geo.api.gouv.fr/departements/22/communes?fields=nom,code,population,surface&format=json', 8000);
  return Object.fromEntries(list.map((c) => [c.code, c]));
});

// { nom, code, population, surface (ha) } → fiche avec densité en hab/km².
export function ficheCommune(c) {
  const km2 = c.surface > 0 ? c.surface / 100 : null;
  return {
    code_insee: c.code, nom: c.nom,
    population: c.population ?? null,
    superficie_km2: km2 == null ? null : +km2.toFixed(1),
    densite_hab_km2: km2 && c.population != null ? Math.round(c.population / km2) : null,
  };
}

// "202610200830" (UTC) → "2026-10-20T08:30Z"
export function isoCarte(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(s || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}Z` : s || null;
}

export function norm(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

// Codes INSEE désignés par un filtre commune (code 22xxx ou nom). Une commune
// inconnue est une erreur : répondre « aucune alerte » pour un nom mal
// orthographié serait faussement rassurant.
export function resoudreCommunes(noms, filtre) {
  const q = String(filtre).trim();
  const connues = Object.keys(noms).length > 0;
  if (/^22\d{3}$/.test(q)) {
    if (connues && !noms[q]) throw new ToolError(`Code INSEE ${q} inconnu dans les Côtes-d’Armor.`);
    return [q];
  }
  if (!connues) throw new Error('Référentiel des communes (geo.api.gouv.fr) indisponible : filtrer par code INSEE (22xxx).');
  const nq = norm(q);
  if (!nq) throw new ToolError('Filtre « commune » vide : donner un nom ou un code INSEE (22xxx).');
  const codes = Object.keys(noms);
  const exact = codes.filter((c) => norm(noms[c]) === nq);
  const hits = exact.length ? exact : codes.filter((c) => norm(noms[c]).includes(nq));
  if (!hits.length) throw new ToolError(`Commune « ${q} » inconnue dans les Côtes-d’Armor (nom ou code INSEE 22xxx attendu).`);
  return hits;
}

// "202610200830" (UTC) → âge en minutes, ou null.
export function ageCarteMin(date, now = Date.now()) {
  const t = Date.parse(isoCarte(date));
  return Number.isFinite(t) ? Math.round((now - t) / 60000) : null;
}

export function parseCarte(payload, noms = {}) {
  if (!payload?.grains || typeof payload.grains !== 'object' || Array.isArray(payload.grains)) {
    throw new Error('Carte APIC / Vigicrues Flash au format inattendu');
  }
  const communes = Object.entries(payload.grains)
    .filter(([code]) => /^22\d{3}$/.test(code))
    .map(([code, g]) => ({
      code_insee: code,
      nom: noms[code] || null,
      niveau: Number(g.alert_level),
      premiere_alerte: isoCarte(g.date_frst_alrt),
      derniere_alerte: isoCarte(g.date_alrt_inc),
      ...(g.proba_1h1 != null ? { proba_1h: g.proba_1h1, proba_2h: g.proba_2h } : {}),
    }))
    .sort((a, b) => b.niveau - a.niveau || (a.nom || a.code_insee).localeCompare(b.nom || b.code_insee));
  const d = payload.deps?.['22'];
  return {
    departement_22: d ? {
      niveau: Number(d.alert_level),
      nouvelles_alertes: Number(d.nb_new_alerts || 0),
      premiere_alerte: isoCarte(d.date_first_alert),
      derniere_alerte: isoCarte(d.date_last_alert),
    } : null,
    communes_22: communes,
  };
}

const cartes = {
  apic: memo(2 * 60 * 1000, () => loadCarteBrute('apic')),
  vf: memo(2 * 60 * 1000, () => loadCarteBrute('vf')),
};

async function loadCarteBrute(mode) {
  const reseaux = await fetchJson(`${CARTE}/${mode}/fr/${mode}_fr_reseaux.json`);
  const latest = (reseaux.reseaux || [])[0];
  if (!latest) throw new Error(`Aucun créneau ${mode} publié`);
  const url = `${CARTE}/${mode}/fr/${mode}_fr_${latest.date}.json`;
  return { latest, url, payload: await fetchJson(url) };
}

// Carte du dernier créneau, restreinte au 22 et éventuellement à une commune
// (code INSEE ou nom, accents et tirets ignorés).
export async function loadCarte(mode, commune) {
  const [{ latest, url, payload }, noms] = await Promise.all([
    cartes[mode](),
    communes22().catch(() => ({})),
  ]);
  const { departement_22, communes_22 } = parseCarte(payload, noms);
  let liste = communes_22;
  let filtrees = null;
  if (commune != null && String(commune).trim() !== '') {
    const codes = resoudreCommunes(noms, commune);
    filtrees = codes.map((c) => ({ code_insee: c, nom: noms[c] || null }));
    liste = liste.filter((c) => codes.includes(c.code_insee));
  }
  const age = ageCarteMin(latest.date);
  // Seuil comparé à l'âge exact, pas à l'âge arrondi à la minute.
  const ageMs = Date.now() - Date.parse(isoCarte(latest.date));
  return {
    echeance: isoCarte(latest.date),
    echeance_libelle: latest.date_str,
    age_echeance_min: age,
    carte_ancienne: age == null ? null : ageMs > CARTE_ANCIENNE_MIN * 60000,
    national: { n_indetermine: Number(latest.n_i || 0), n_niveau_1: Number(latest.n_1 || 0), n_niveau_2: Number(latest.n_2 || 0) },
    departement_22,
    filtre: filtrees ? String(commune).trim() : null,
    ...(filtrees ? { communes_filtrees: filtrees.slice(0, 20), nb_communes_filtrees: filtrees.length } : {}),
    count_22: liste.length,
    communes_22: liste,
    source_json: url,
  };
}
