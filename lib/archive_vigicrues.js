// Archive des prévisions Vigicrues et de la prévision horaire du site, aux
// mêmes stations, pour les comparer ensuite aux hauteurs mesurées.
//
// Pourquoi : Vigicrues ne garde aucune archive publique de ses prévisions
// (son service previsions.json ne donne que la production en cours, et rien
// n'est publié sur data.gouv.fr ; vérifié le 27/12/2026). Pour juger leur
// fiabilité sur nos rivières, il faut donc les relever nous-mêmes, à chaque
// production, et les garder telles quelles.
//
// Fonctionnement :
//   1. Chaque heure, une tâche planifiée Vercel (api/declencher) lit les
//      prévisions Vigicrues des stations du 22. Sans production récente (le cas
//      hors crue), rien d'autre n'est fait : aucun calcul GitHub, aucun appel
//      à la pluie prévue.
//   2. Pour chaque production publiée depuis moins de FENETRE_NOUVELLE_H, la
//      prévision horaire du site (lib/prevision_horaire.js) est calculée à la
//      même station, AU MÊME INSTANT : hauteurs et pluies mesurées coupées à
//      l'heure de production de Vigicrues. Seule la pluie prévue est celle lue
//      au moment du relevé (au plus quelques heures plus tard).
//   3. Les deux prévisions partent vers le calcul GitHub archive-vigicrues.yml
//      (workflow_dispatch, données compressées), qui les ajoute à
//      ml/suivi/vigicrues/ sans jamais réécrire une prévision déjà gardée,
//      lit les hauteurs mesurées (Hub'Eau) et refait le bilan.
// Le calcul se fait côté Vercel parce que la pluie mesurée demande la clé
// Météo-France du connecteur, absente de GitHub.

import { gunzipSync, gzipSync } from 'node:zlib';
import stationsSuivies from '../data/stations.json' with { type: 'json' };
import { lirePluieMesuree } from './pluie_mesuree.js';
import { MODELE, hauteursHoraires, pluiePrevueDesPoints, pointsUtiles, prevoirStation } from './prevision_horaire.js';
import { assemblerPrevision, parseSerie, urlPrevision } from './previsions_vigicrues.js';
import { fetchJsonStatut } from './http.js';
import { hubeauSeries } from './sources.js';

const H = 3600 * 1000;
export const CODES = Object.keys(stationsSuivies.stations);
// Une production est « nouvelle » pendant ces heures : le relevé horaire la
// voit donc plusieurs fois (la suite garde la première version reçue), même si
// un passage de la tâche Vercel manque.
export const FENETRE_NOUVELLE_H = 3;
// Écart maximal entre deux points Vigicrues pour interpoler une heure ronde.
const ECART_MAX_H = 3;
// GitHub limite les entrées d'un workflow_dispatch à 65 535 caractères.
export const TAILLE_MAX_ENTREE = 60000;
export const VERSION_ARCHIVE = 1;

const isoZ = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

// ── Prévision Vigicrues ramenée aux heures rondes ─────────────────────────
// Points interpolés linéairement entre deux points publiés distants de
// ECART_MAX_H au plus ; seules les heures postérieures à la production sont
// gardées (les premiers points publiés couvrent souvent le passé récent).
// Retour : [[date ISO, basse, centrale, haute]] en mètres ; une borne absente reste null.
export function heuresRondes(serie, production) {
  const pts = (serie?.points ?? [])
    .map((p) => ({ t: Date.parse(p.date), b: p.basse, c: p.centrale, h: p.haute }))
    .filter((p) => Number.isFinite(p.t) && p.c != null)
    .sort((a, b) => a.t - b.t);
  const t0 = Date.parse(production);
  if (pts.length < 1 || !Number.isFinite(t0)) return [];
  const out = [];
  let j = 0;
  for (let g = Math.floor(t0 / H) * H + H; g <= pts[pts.length - 1].t; g += H) {
    while (j < pts.length - 1 && pts[j + 1].t <= g) j++;
    const a = pts[j]; const b = pts[Math.min(j + 1, pts.length - 1)];
    if (a.t > g) continue;
    if (a.t === g) { out.push([isoZ(g), r2(a.b), r2(a.c), r2(a.h)]); continue; }
    if (b.t <= a.t || (b.t - a.t) / H > ECART_MAX_H) continue;
    const w = (g - a.t) / (b.t - a.t);
    const l = (x, y) => (x == null || y == null ? null : r2(x + w * (y - x)));
    out.push([isoZ(g), l(a.b, b.b), l(a.c, b.c), l(a.h, b.h)]);
  }
  return out;
}

// Productions Vigicrues en cours et récentes (au plus FENETRE_NOUVELLE_H).
export function productionsRecentes(previsions, now = Date.now()) {
  return Object.values(previsions)
    .filter((v) => v?.statut === 'prevision_en_cours' && v.produite_le && v.series?.hauteur_m)
    .filter((v) => now - Date.parse(v.produite_le) <= FENETRE_NOUVELLE_H * H && Date.parse(v.produite_le) <= now + H)
    .map((v) => ({
      code: v.code, production: isoZ(Date.parse(v.produite_le)),
      commentaire: v.commentaire_spc ?? null,
      vigicrues: heuresRondes(v.series.hauteur_m, v.produite_le),
    }))
    .filter((p) => p.vigicrues.length);
}

// ── Prévision du site au même instant ────────────────────────────────────
// Entrées coupées à l'heure de production : rien de ce qui a été mesuré après
// n'entre dans le calcul.
export function couper(serie, limite) {
  return (serie ?? []).filter((p) => Date.parse(p.date) <= limite);
}
export function couperMesures(mesures, limite) {
  const out = new Map();
  for (const [poste, m] of mesures ?? []) out.set(poste, new Map([...m].filter(([t]) => t <= limite)));
  return out;
}

export function modeleAuMemeInstant(code, production, entrees) {
  const st = MODELE.stations[code];
  if (!st) return { etat: 'hors_modele', motif: 'Station absente de la prévision horaire du site.' };
  if (entrees.erreur) return { etat: 'indisponible', motif: entrees.erreur };
  const limite = Date.parse(production);
  const p = prevoirStation(code, couper(entrees.series[code], limite), st.amont ? couper(entrees.series[st.amont], limite) : null,
    couperMesures(entrees.mesures, limite), entrees.prevus, limite);
  if (p.etat !== 'prevision') return { etat: p.etat, motif: p.motif };
  return {
    etat: 'prevision', emission: p.emission, hauteur_depart_m: p.hauteur_depart_m,
    points: p.points.map((x) => [x.date, x.basse, x.centrale, x.haute]),
  };
}

const HISTORIQUE_H = 7 * 24 + 6 + FENETRE_NOUVELLE_H + 1;
// Pluie prévue aux seuls points des stations relevées (Open-Meteo compte un
// appel par point), gardée 1 h comme celle de l'outil : une même production
// revue au relevé suivant ne coûte rien de plus.
const pluiesLues = new Map();
async function lirePluiePrevue(codes, now = Date.now()) {
  const idx = pointsUtiles(codes);
  const cle = idx.join(',');
  const c = pluiesLues.get(cle);
  if (c && now - c.at < H) return c.lu;
  // Open-Meteo, sinon le secours Météo-France (dit dans le relevé).
  const lu = await pluiePrevueDesPoints(idx);
  pluiesLues.clear();
  pluiesLues.set(cle, { at: now, lu });
  return lu;
}

async function lireEntrees(codes) {
  const avecAmont = [...new Set(codes.flatMap((c) => [c, MODELE.stations[c]?.amont].filter(Boolean)))];
  try {
    const [series, pluie, prevue] = await Promise.all([hubeauSeries(avecAmont, HISTORIQUE_H, 'H', 1), lirePluieMesuree(), lirePluiePrevue(codes)]);
    if (pluie.erreur) return { erreur: `pluie mesurée indisponible (${pluie.erreur})` };
    return { series, mesures: pluie.mesures, prevus: prevue.parPoint, ...(prevue.secours ? { secours: prevue.secours } : {}) };
  } catch (e) {
    return { erreur: `entrées indisponibles (${e.message})` };
  }
}

// Prévisions Vigicrues de hauteur seulement (une requête par station, six à la
// fois) : 27 requêtes par heure. Une station non lue est simplement sautée ;
// sa production sera vue au relevé suivant, tant qu'elle reste récente.
export async function hauteursVigicrues(codes, { now = Date.now(), lire = fetchJsonStatut } = {}) {
  const out = {};
  for (let i = 0; i < codes.length; i += 6) {
    const lot = codes.slice(i, i + 6);
    const lus = await Promise.allSettled(lot.map((c) => lire(urlPrevision(c, 'H'), 8000).then((r) => assemblerPrevision(c, parseSerie(r, 'H'), null, now))));
    lus.forEach((r, k) => { out[lot[k]] = r.status === 'fulfilled' ? r.value : { code: lot[k], statut: 'indisponible', erreur: r.reason?.message }; });
  }
  return out;
}

// Relevé complet : productions Vigicrues récentes et prévision du site à côté.
export async function relever({ now = Date.now(), lireVigicrues = (codes) => hauteursVigicrues(codes, { now }), entrees = lireEntrees } = {}) {
  const prods = productionsRecentes(await lireVigicrues(CODES), now);
  if (!prods.length) return { v: VERSION_ARCHIVE, releve_le: isoZ(now), productions: [] };
  const dansModele = prods.map((p) => p.code).filter((c) => MODELE.stations[c]);
  const e = dansModele.length ? await entrees(dansModele) : {};
  return {
    v: VERSION_ARCHIVE, releve_le: isoZ(now),
    // Pluie prévue du secours Météo-France : dite, pour ne pas la confondre avec Open-Meteo au bilan.
    ...(e.secours ? { pluie_prevue_secours: { calcul_arome: e.secours.calcul_arome, calcul_arpege: e.secours.calcul_arpege } } : {}),
    productions: prods.map((p) => ({ ...p, modele: modeleAuMemeInstant(p.code, p.production, e) })),
  };
}

// ── Transport vers GitHub ────────────────────────────────────────────────
export const encoder = (obj) => gzipSync(Buffer.from(JSON.stringify(obj))).toString('base64');
export const decoder = (s) => JSON.parse(gunzipSync(Buffer.from(s, 'base64')).toString('utf8'));

// Un ou plusieurs envois, chacun sous la limite de GitHub.
export function paquets(releve) {
  const out = [];
  let courant = [];
  for (const p of releve.productions) {
    const essai = encoder({ ...releve, productions: [...courant, p] });
    if (essai.length > TAILLE_MAX_ENTREE && courant.length) {
      out.push(encoder({ ...releve, productions: courant }));
      courant = [p];
    } else courant.push(p);
  }
  if (courant.length) out.push(encoder({ ...releve, productions: courant }));
  return out;
}

// ── Bilan : les deux prévisions face aux hauteurs mesurées ─────────────────

export const TRANCHES = [[0, 6], [6, 12], [12, 24], [24, 48], [48, Infinity]];
export const nomTranche = ([a, b]) => (b === Infinity ? `plus de ${a} h` : `${a === 0 ? 1 : a + 1} à ${b} h`);
// Montée retenue pour le sous-bilan « pendant les montées » (hauteur mesurée
// au moins 25 cm au-dessus de celle de l'heure de production).
export const MONTEE_M = 0.25;
// Sous ce nombre de productions comparées, le bilan se dit trop court.
export const PRODUCTIONS_MIN = 10;

function stats(lignes) {
  if (!lignes.length) return { n: 0 };
  const avecF = lignes.filter((l) => l.basse != null && l.haute != null);
  const dans = avecF.filter((l) => l.mesure >= l.basse - 0.005 && l.mesure <= l.haute + 0.005).length;
  const au_dessus = avecF.filter((l) => l.mesure > l.haute + 0.005).length;
  const e = lignes.map((l) => l.centrale - l.mesure);
  const cm = (x) => Math.round(x * 1000) / 10;
  return {
    n: lignes.length,
    dans_fourchette_pct: avecF.length ? Math.round((100 * dans) / avecF.length) : null,
    au_dessus_fourchette_pct: avecF.length ? Math.round((100 * au_dessus) / avecF.length) : null,
    ecart_moyen_cm: cm(e.reduce((a, x) => a + Math.abs(x), 0) / e.length),
    biais_cm: cm(e.reduce((a, x) => a + x, 0) / e.length),
  };
}

function parTranche(lignes) {
  const out = {};
  for (const t of TRANCHES) {
    const l = lignes.filter((x) => x.echeance_h > t[0] && x.echeance_h <= t[1]);
    if (l.length) out[nomTranche(t)] = stats(l);
  }
  return out;
}

function sommet(lignes, champ) {
  if (!lignes.length) return null;
  const m = lignes.reduce((a, x) => (x[champ] > a[champ] ? x : a));
  return { m: Math.round(m[champ] * 1000) / 1000, date: m.date };
}

// previsions : lignes { source: 'vigicrues'|'modele', code, production, date,
// echeance_h, basse, centrale, haute } ; mesures : Map `${code}|${date}` → m ;
// productions : liste { code, production, ... }.
export function bilan(previsions, mesures, productions, now = Date.now()) {
  const avecMesure = previsions
    .map((p) => ({ ...p, mesure: mesures.get(`${p.code}|${p.date}`) }))
    .filter((p) => p.mesure != null && p.centrale != null);
  const cle = (p) => `${p.code}|${p.production}|${p.date}`;
  const modele = new Map(avecMesure.filter((p) => p.source === 'modele').map((p) => [cle(p), p]));
  const vig = avecMesure.filter((p) => p.source === 'vigicrues');
  const communs = vig.filter((p) => modele.has(cle(p)));
  const communsModele = communs.map((p) => modele.get(cle(p)));
  // Hauteur à l'heure de production (heure ronde précédente) : pour les montées.
  const depart = (p) => mesures.get(`${p.code}|${isoZ(Math.floor(Date.parse(p.production) / H) * H)}`);
  const montee = (p) => depart(p) != null && p.mesure - depart(p) >= MONTEE_M;
  const prodsCommunes = new Set(communs.map((p) => `${p.code}|${p.production}`));
  const pics = [...prodsCommunes].map((k) => {
    const [code, production] = k.split('|');
    const v = communs.filter((p) => p.code === code && p.production === production);
    const m = v.map((p) => modele.get(cle(p)));
    return { code, production, mesure: sommet(v, 'mesure'), vigicrues: sommet(v, 'centrale'), modele: sommet(m, 'centrale') };
  }).sort((a, b) => a.production.localeCompare(b.production) || a.code.localeCompare(b.code));
  const nProd = prodsCommunes.size;
  return {
    calcule_le: isoZ(now),
    lecture: 'Écart = hauteur centrale prévue − hauteur mesurée, à la même heure ; biais positif = trop d’eau prévue. '
      + 'Fourchette Vigicrues : tendances basse et haute du service de prévision des crues (8 chances sur 10 d’y être, d’après son commentaire) ; '
      + 'fourchette du site : 10 % à 90 %, élargie selon la pluie prévue. Échéance comptée depuis l’heure de production de Vigicrues, pour les deux. '
      + '« Comparaison » : seulement les heures où les deux prévisions et une mesure existent, à la même station et pour la même production.',
    productions_archivees: productions.length,
    productions_vigicrues_avec_mesures: new Set(vig.map((p) => `${p.code}|${p.production}`)).size,
    productions_comparees: nProd,
    ...(nProd < PRODUCTIONS_MIN ? { avertissement: `Trop peu de productions comparées (${nProd}, il en faut au moins ${PRODUCTIONS_MIN}) pour conclure.` } : {}),
    comparaison: {
      n_heures: communs.length,
      ensemble: { vigicrues: stats(communs), modele: stats(communsModele) },
      par_echeance: { vigicrues: parTranche(communs), modele: parTranche(communsModele) },
      pendant_les_montees: { vigicrues: stats(communs.filter(montee)), modele: stats(communsModele.filter((p) => montee(p))) },
      pics,
    },
    vigicrues_toutes_productions: { ensemble: stats(vig), par_echeance: parTranche(vig), pendant_les_montees: stats(vig.filter(montee)) },
  };
}

export { hauteursHoraires };

// Relevé horaire (tâche Vercel) : sans production Vigicrues récente, rien
// n'est lancé ; sinon un calcul GitHub par paquet de données.
export async function lancerArchive({ token, now = Date.now(), releve = relever, envoyer } = {}) {
  let r;
  try {
    r = await releve({ now });
  } catch (e) {
    return { status: 502, corps: { erreur: `Relevé Vigicrues impossible : ${e.message}`, calcul: 'archive_vigicrues' } };
  }
  if (!r.productions.length) return { status: 200, corps: { lance: false, calcul: 'archive_vigicrues', motif: 'Aucune production Vigicrues récente.' } };
  const { declencher } = await import('./declenchement.js');
  const envoi = envoyer ?? ((donnees) => declencher('archive_vigicrues', { token, inputs: { donnees } }));
  const resultats = [];
  for (const donnees of paquets(r)) resultats.push(await envoi(donnees));
  const echec = resultats.find((x) => x.status !== 200);
  const resume = r.productions.map((p) => `${p.code} ${p.production} (site : ${p.modele.etat})`);
  return echec
    ? { status: echec.status, corps: { ...echec.corps, productions: resume } }
    : { status: 200, corps: { lance: true, calcul: 'archive_vigicrues', envois: resultats.length, productions: resume } };
}
