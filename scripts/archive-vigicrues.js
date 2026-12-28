// Archive des prévisions Vigicrues et du site (calcul GitHub archive-vigicrues.yml).
//
//   node scripts/archive-vigicrues.js            hauteurs mesurées et bilan seulement
//   DONNEES=<relevé> node scripts/archive-vigicrues.js
//                                                ajoute aussi le relevé reçu de Vercel
//
// Fichiers (ml/suivi/vigicrues/) :
//   productions.json  une entrée par production Vigicrues et station : heure de
//                     production, commentaire du service de prévision, état de
//                     la prévision du site calculée au même instant ;
//   previsions.csv    les deux prévisions, heure par heure (source vigicrues
//                     ou modele), telles que reçues : jamais réécrites ;
//   mesures.csv       hauteur mesurée à ces heures (Hub'Eau temps réel, même
//                     passage à l'heure ronde que la prévision horaire) ;
//   bilan.json        comparaison (lib/archive_vigicrues.js, bilan).
// Hub'Eau ne garde les mesures temps réel qu'environ un mois : une heure
// manquante est cherchée pendant MESURE_CHERCHEE_J jours, une heure lue est
// relue pendant MESURE_RELUE_J jours (corrections de la donnée brute).

import fs from 'node:fs';
import path from 'node:path';
import { bilan, decoder, hauteursHoraires } from '../lib/archive_vigicrues.js';
import { fetchJson } from '../lib/http.js';

const RACINE = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DOSSIER = path.join(RACINE, 'ml', 'suivi', 'vigicrues');
const F = {
  productions: path.join(DOSSIER, 'productions.json'),
  previsions: path.join(DOSSIER, 'previsions.csv'),
  mesures: path.join(DOSSIER, 'mesures.csv'),
  bilan: path.join(DOSSIER, 'bilan.json'),
};
const HUBEAU = 'https://hubeau.eaufrance.fr/api/v2/hydrometrie/observations_tr';
const H = 3600 * 1000;
const MESURE_CHERCHEE_J = 25;
const MESURE_RELUE_J = 3;
const COL_PREV = ['source', 'code', 'production', 'date', 'echeance_h', 'basse', 'centrale', 'haute'];
const COL_MES = ['code', 'date', 'hauteur_m'];

const isoZ = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const num = (x) => (x === '' || x == null ? null : Number(x));

function lireCsv(f, colonnes) {
  if (!fs.existsSync(f)) return [];
  const [tete, ...lignes] = fs.readFileSync(f, 'utf8').trim().split('\n');
  if (tete !== colonnes.join(',')) throw new Error(`${f} : en-tête inattendu`);
  return lignes.filter(Boolean).map((l) => Object.fromEntries(l.split(',').map((v, i) => [colonnes[i], v])));
}
function ecrireCsv(f, colonnes, lignes) {
  fs.writeFileSync(f, `${[colonnes.join(','), ...lignes.map((l) => colonnes.map((c) => l[c] ?? '').join(','))].join('\n')}\n`);
}
const lireJson = (f, defaut) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : defaut);
const ecrireJson = (f, x) => fs.writeFileSync(f, `${JSON.stringify(x, null, 1)}\n`);

// Ajout d'un relevé : la première version reçue d'une production reste.
export function ajouterReleve(productions, previsions, releve) {
  const connues = new Set(productions.map((p) => `${p.code}|${p.production}`));
  const nouvelles = releve.productions.filter((p) => !connues.has(`${p.code}|${p.production}`));
  for (const p of nouvelles) {
    const { points, ...modele } = p.modele ?? { etat: 'absent' };
    productions.push({ code: p.code, production: p.production, releve_le: releve.releve_le, commentaire: p.commentaire, modele });
    const t0 = Date.parse(p.production);
    const ligne = (source) => ([date, basse, centrale, haute]) => ({
      source, code: p.code, production: p.production, date,
      echeance_h: Math.round(((Date.parse(date) - t0) / H) * 10) / 10, basse, centrale, haute,
    });
    previsions.push(...p.vigicrues.map(ligne('vigicrues')));
    if (points) previsions.push(...points.map(ligne('modele')).filter((l) => l.echeance_h > 0));
  }
  productions.sort((a, b) => a.production.localeCompare(b.production) || a.code.localeCompare(b.code));
  return nouvelles.length;
}

// Heures à lire pour chaque station : celles des prévisions et l'heure de production.
export function heuresAMesurer(productions, previsions, mesures, now = Date.now()) {
  const lues = new Set(mesures.map((m) => `${m.code}|${m.date}`));
  const out = new Map();
  const voir = (code, date) => {
    const t = Date.parse(date);
    if (t > now - H || t < now - MESURE_CHERCHEE_J * 24 * H) return;
    if (lues.has(`${code}|${date}`) && t < now - MESURE_RELUE_J * 24 * H) return;
    if (!out.has(code)) out.set(code, new Set());
    out.get(code).add(date);
  };
  for (const p of previsions) voir(p.code, p.date);
  for (const p of productions) voir(p.code, isoZ(Math.floor(Date.parse(p.production) / H) * H));
  return out;
}

async function lireHubeau(code, debut, fin) {
  const qs = new URLSearchParams({
    code_entite: code, grandeur_hydro: 'H', date_debut_obs: isoZ(debut), date_fin_obs: isoZ(fin),
    sort: 'asc', size: '5000', fields: 'code_station,date_obs,resultat_obs',
  });
  let url = `${HUBEAU}?${qs}`;
  const points = [];
  for (let page = 0; url && page < 20; page++) {
    const d = await fetchJson(url, 20000);
    if (!Array.isArray(d?.data)) throw new Error('Hub’Eau : réponse au format inattendu');
    for (const r of d.data) {
      if (r.resultat_obs != null && r.resultat_obs !== '' && Number.isFinite(Number(r.resultat_obs))) points.push({ date: r.date_obs, valeur: Number(r.resultat_obs) / 1000 });
    }
    url = d.next;
  }
  return points;
}

async function main() {
  fs.mkdirSync(DOSSIER, { recursive: true });
  const now = Date.now();
  const productions = lireJson(F.productions, []);
  const previsions = lireCsv(F.previsions, COL_PREV);
  let mesures = lireCsv(F.mesures, COL_MES);
  if (process.env.DONNEES?.trim()) {
    const releve = decoder(process.env.DONNEES.trim());
    const n = ajouterReleve(productions, previsions, releve);
    console.log(`Relevé du ${releve.releve_le} : ${releve.productions.length} production(s) reçue(s), ${n} nouvelle(s).`);
  }
  const aLire = heuresAMesurer(productions, previsions, mesures, now);
  for (const [code, dates] of aLire) {
    const t = [...dates].map(Date.parse);
    try {
      const h = hauteursHoraires(await lireHubeau(code, Math.min(...t) - 13 * H, Math.max(...t) + 13 * H));
      const nouvelles = [...dates].filter((d) => h.has(Date.parse(d))).map((d) => ({ code, date: d, hauteur_m: h.get(Date.parse(d)).toFixed(3) }));
      const remplacees = new Set(nouvelles.map((m) => `${m.code}|${m.date}`));
      mesures = [...mesures.filter((m) => !remplacees.has(`${m.code}|${m.date}`)), ...nouvelles];
      console.log(`${code} : ${nouvelles.length} heure(s) mesurée(s) sur ${dates.size} cherchée(s).`);
    } catch (e) {
      // Une station non lue reste à lire au prochain passage ; les autres avancent.
      console.error(`${code} : hauteurs non lues (${e.message}).`);
    }
  }
  mesures.sort((a, b) => a.code.localeCompare(b.code) || a.date.localeCompare(b.date));
  previsions.sort((a, b) => a.production.localeCompare(b.production) || a.code.localeCompare(b.code) || a.source.localeCompare(b.source) || a.date.localeCompare(b.date));
  ecrireJson(F.productions, productions);
  ecrireCsv(F.previsions, COL_PREV, previsions);
  ecrireCsv(F.mesures, COL_MES, mesures);
  const b = bilan(
    previsions.map((p) => ({ ...p, echeance_h: num(p.echeance_h), basse: num(p.basse), centrale: num(p.centrale), haute: num(p.haute) })),
    new Map(mesures.map((m) => [`${m.code}|${m.date}`, Number(m.hauteur_m)])),
    productions, now,
  );
  // Le bilan ne change de date que si son contenu change (pas de commit vide).
  const ancien = lireJson(F.bilan, null);
  const sansDate = (x) => JSON.stringify({ ...x, calcule_le: null });
  ecrireJson(F.bilan, ancien && sansDate(ancien) === sansDate(b) ? ancien : b);
  console.log(`Bilan : ${b.productions_archivees} production(s) archivée(s), ${b.productions_comparees} comparée(s).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
