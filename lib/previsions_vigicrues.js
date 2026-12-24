// Prévisions officielles Vigicrues (hauteur et débit) aux stations du 22.
//
// Service public de Vigicrues, une requête par station et par grandeur :
//   previsions.json/index.php?CdStationHydro=<code>&GrdSimul=H|Q&FormatDate=iso
// (l'adresse sans index.php redirige en perdant GrdSimul). Réponses observées
// le 10/12/2026 :
//   - station de prévision sans prévision en cours : 200, Prevs vide,
//     DtProdSimul = [] ;
//   - station qui n'en est pas une : HTTP 200 (parfois 400) et corps
//     { error_msg: « Cette station n'est pas une station de prévisions », code: 400 } ;
//   - prévision en cours : 200, Prevs = [{ DtPrev, ResMinPrev, ResMoyPrev,
//     ResMaxPrev }], horaires, avec la date de production et le commentaire du
//     SPC qui dit comment lire la fourchette (ex. « 80 % de chances »).
// Dans le 22, le 10/12/2026 : 11 stations de prévision sur 27.

import { fetchJsonStatut } from './http.js';
import { echantillonner } from './sources.js';

export const PREVISIONS = 'https://www.vigicrues.gouv.fr/services/previsions.json/index.php';
export const SOURCE_PREVISIONS = 'Vigicrues, prévisions officielles du réseau de prévision des crues (SPC Vilaine et côtiers bretons)';
const UNITES = { H: 'm', Q: 'm³/s' };
// Une prévision change à chaque production du SPC ; une station sans
// prévision le reste (son statut est relu une fois par jour).
const TTL_MS = 5 * 60 * 1000;
const TTL_SANS_PREVISION_MS = 24 * 3600 * 1000;
const DELAI_MS = 8000;
// Requêtes simultanées vers Vigicrues pour le résumé de toutes les stations.
const PARALLELE = 6;

export const STATUTS_PREVISION = {
  prevision_en_cours: 'Prévision Vigicrues en cours pour cette station.',
  prevision_echue: 'La dernière prévision Vigicrues publiée ne couvre plus l’avenir : pas de prévision en cours.',
  aucune_prevision_en_cours: 'Aucune prévision Vigicrues en cours pour cette station (station de prévision, mais rien de publié en ce moment).',
  station_sans_prevision: 'Aucune prévision Vigicrues : Vigicrues ne publie pas de prévision pour cette station.',
  indisponible: 'Prévision Vigicrues non lue (service injoignable) : son absence ici ne veut pas dire qu’il n’y en a pas.',
};

export const urlPrevision = (code, grandeur) => `${PREVISIONS}?CdStationHydro=${encodeURIComponent(code)}&GrdSimul=${grandeur}&FormatDate=iso`;

const nombre = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
const valeurCentrale = (p) => p.centrale ?? p.haute ?? p.basse;

// Réponse { status, corps } d'une grandeur → série complète, null (aucune
// prévision publiée) ou { sans_prevision, message } (réponse 4xx de Vigicrues).
export function parseSerie(rep, grandeur) {
  // L'erreur arrive en 400, ou en 200 avec { error_msg, code: 400 } dans le corps.
  if (rep.status !== 200 || rep.corps?.error_msg) return { sans_prevision: true, message: rep.corps?.error_msg || `HTTP ${rep.status}` };
  const s = rep.corps?.Simul;
  if (!s || !Array.isArray(s.Prevs)) throw new Error('www.vigicrues.gouv.fr : prévision au format inattendu');
  if (s.GrdSimul && s.GrdSimul !== grandeur) return null;
  const points = s.Prevs
    .map((p) => ({ date: p.DtPrev, basse: nombre(p.ResMinPrev), centrale: nombre(p.ResMoyPrev), haute: nombre(p.ResMaxPrev) }))
    .filter((p) => Number.isFinite(Date.parse(p.date)) && valeurCentrale(p) != null)
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  if (!points.length) return null;
  return {
    grandeur, unite: UNITES[grandeur],
    produite_le: typeof s.DtProdSimul === 'string' ? s.DtProdSimul : null,
    commentaire: s.CommentSimul || null,
    points,
  };
}

// Maximum (valeur centrale, et borne haute de la fourchette) sur une fenêtre
// [debut, fin[ en ms ; null si aucun point n'y tombe.
export function maximumFenetre(serie, debut = -Infinity, fin = Infinity) {
  const pts = (serie?.points ?? []).filter((p) => { const t = Date.parse(p.date); return t >= debut && t < fin; });
  if (!pts.length) return null;
  const centrale = pts.reduce((m, p) => (valeurCentrale(p) > valeurCentrale(m) ? p : m));
  const haute = pts.reduce((m, p) => ((p.haute ?? valeurCentrale(p)) > (m.haute ?? valeurCentrale(m)) ? p : m));
  return {
    centrale: { date: centrale.date, valeur: valeurCentrale(centrale), fourchette: [centrale.basse, centrale.haute] },
    haute: { date: haute.date, valeur: haute.haute ?? valeurCentrale(haute) },
  };
}

// Prévision des deux grandeurs → bilan daté, sans perte de points (pour comparer).
export function assemblerPrevision(code, H, Q, now = Date.now()) {
  const urls = { hauteur: urlPrevision(code, 'H'), debit: urlPrevision(code, 'Q') };
  const base = { code, source: SOURCE_PREVISIONS, urls, consulte_le: new Date(now).toISOString() };
  if (H?.sans_prevision && (Q == null || Q.sans_prevision)) {
    return { statut: 'station_sans_prevision', libelle: STATUTS_PREVISION.station_sans_prevision, message_vigicrues: H.message, ...base };
  }
  const series = Object.fromEntries([['hauteur_m', H], ['debit_m3s', Q]].filter(([, s]) => s?.points));
  if (!Object.keys(series).length) {
    return { statut: 'aucune_prevision_en_cours', libelle: STATUTS_PREVISION.aucune_prevision_en_cours, ...base };
  }
  const toutes = Object.values(series);
  const debut = Math.min(...toutes.map((s) => Date.parse(s.points[0].date)));
  const fin = Math.max(...toutes.map((s) => Date.parse(s.points[s.points.length - 1].date)));
  const statut = fin < now ? 'prevision_echue' : 'prevision_en_cours';
  const produite = toutes.map((s) => s.produite_le).filter(Boolean).sort().at(-1) ?? null;
  return {
    statut, libelle: STATUTS_PREVISION[statut], ...base,
    produite_le: produite,
    commentaire_spc: toutes.map((s) => s.commentaire).find(Boolean) ?? null,
    horizon: { debut: new Date(debut).toISOString(), fin: new Date(fin).toISOString(), heures_restantes: Math.max(0, Math.round((fin - now) / 36e5)) },
    series,
  };
}

// Présentation : maximum, dernière échéance et points échantillonnés, par grandeur.
export function presenterPrevision(v) {
  if (!v?.series) return v;
  const { series, ...reste } = v;
  const bloc = (s) => {
    const m = maximumFenetre(s);
    const der = s.points[s.points.length - 1];
    return {
      unite: s.unite,
      maximum_prevu: m.centrale,
      maximum_fourchette_haute: m.haute,
      derniere_echeance: { date: der.date, valeur: valeurCentrale(der), fourchette: [der.basse, der.haute] },
      points: echantillonner(s.points, 24),
    };
  };
  return {
    ...reste,
    ...Object.fromEntries(Object.entries(series).map(([k, s]) => [k, bloc(s)])),
    lecture_fourchette: 'valeur = tendance centrale ; fourchette = [basse, haute] publiée par le SPC (sa signification est donnée par commentaire_spc).',
  };
}

const cache = new Map();

// Prévision Vigicrues d'une station (les deux grandeurs), mémorisée.
// Une panne de Vigicrues lève une erreur : à l'appelant de la dire.
export async function previsionVigicrues(code, { now = Date.now(), lire = fetchJsonStatut } = {}) {
  const c = cache.get(code);
  if (c?.value && now - c.at < c.ttl) return c.value;
  if (c?.pending) return c.pending;
  const pending = Promise.all(['H', 'Q'].map((g) => lire(urlPrevision(code, g), DELAI_MS).then((r) => parseSerie(r, g))))
    .then(([H, Q]) => {
      const value = assemblerPrevision(code, H, Q, now);
      cache.set(code, { at: now, ttl: value.statut === 'station_sans_prevision' ? TTL_SANS_PREVISION_MS : TTL_MS, value });
      return value;
    })
    .catch((e) => { cache.delete(code); throw e; });
  cache.set(code, { ...c, pending });
  return pending;
}

export function previsionIndisponible(code, e) {
  return {
    code, statut: 'indisponible', libelle: STATUTS_PREVISION.indisponible, erreur: e.message,
    source: SOURCE_PREVISIONS, urls: { hauteur: urlPrevision(code, 'H'), debit: urlPrevision(code, 'Q') },
  };
}

// Plusieurs stations, PARALLELE requêtes à la fois ; une station en échec est
// « indisponible », jamais « sans prévision ».
export async function previsionsVigicrues(codes, options = {}) {
  const out = {};
  for (let i = 0; i < codes.length; i += PARALLELE) {
    const lot = codes.slice(i, i + PARALLELE);
    const lus = await Promise.allSettled(lot.map((c) => previsionVigicrues(c, options)));
    lus.forEach((r, k) => { out[lot[k]] = r.status === 'fulfilled' ? r.value : previsionIndisponible(lot[k], r.reason); });
  }
  return out;
}

export function viderCachePrevisions() {
  cache.clear();
}

// Niveau de vigilance du tronçon d'une station, ou le motif de son absence.
export function vigilanceTroncon(vig, station) {
  if (!vig || vig.erreur) return { level: null, motif: `vigilance Vigicrues non lue${vig?.erreur ? ` (${vig.erreur})` : ''}` };
  if (!station?.troncon) return { level: null, motif: 'station hors tronçon de vigilance Vigicrues' };
  const t = vig.troncons?.find((x) => x.troncon === station.troncon);
  if (!t) return { level: null, troncon: station.troncon, motif: 'tronçon absent du flux de vigilance' };
  return { troncon: t.troncon, libelle: t.libelle, level: t.level, libelle_niveau: t.libelle_niveau, bulletin_le: vig.bulletin_le };
}

// Prévision d'une station en bref (résumé de toutes les stations).
export function resumePrevision(v) {
  if (!v) return null;
  const { statut, libelle, produite_le, horizon } = v;
  const maxima = Object.fromEntries(Object.entries(v.series ?? {}).map(([g, serie]) => [g, maximumFenetre(serie)?.centrale ?? null]));
  return { statut, libelle, ...(produite_le ? { produite_le, horizon, maximum_prevu: maxima } : {}) };
}

// Bloc Vigicrues du résumé : stations à prévision en cours (avec leur maximum),
// stations non lues. Une station non lue n'est jamais comptée « sans prévision ».
export function blocVigicrues(previsions) {
  const liste = Object.entries(previsions).map(([code, v]) => ({ code, ...resumePrevision(v) }));
  const enCours = liste.filter((x) => x.statut === 'prevision_en_cours');
  return {
    source: SOURCE_PREVISIONS,
    stations_avec_prevision_en_cours: enCours,
    stations_prevision_non_lue: liste.filter((x) => x.statut === 'indisponible').map((x) => x.code),
    ...(enCours.length ? {} : { message: 'Aucune prévision Vigicrues en cours lue pour les stations du 22.' }),
  };
}
