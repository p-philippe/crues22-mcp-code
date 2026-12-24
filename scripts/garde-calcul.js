// Garde des calculs quotidiens (prévision) lancés automatiquement :
// planning GitHub (schedule) ou tâche Vercel (workflow_dispatch « automatique »).
//
// Un lancement automatique ne calcule pas :
//  - avant 07 h UTC (08 h à Paris l'hiver) : les pluies Météo-France de la
//    veille ne sont pas encore publiées. Un passage GitHub en retard, la nuit,
//    referait le calcul de la veille et écraserait celui du jour ;
//  - si le calcul du jour a déjà été publié après 07 h UTC avec toutes les
//    pluies mesurées : les tâches Vercel et le planning GitHub de secours ne le
//    font qu'une fois. S'il est parti avant leur publication (pluie complétée
//    par la prévision), le lancement suivant le refait.
// Un lancement manuel (automatique = false) calcule toujours.
//
// Usage : node scripts/garde-calcul.js data/prevision_j0.json  → écrit faire=true|false
// dans $GITHUB_OUTPUT (ou sur la sortie standard hors GitHub).

import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const HEURE_PUBLICATION_UTC = 7;

// Stations dont la pluie mesurée manquait au calcul publié (remplacée par la pluie prévue).
export function pluieManquante(doc) {
  return Object.values(doc?.stations ?? {}).filter((s) => s?.situation?.pluie_completee_par_la_prevision?.length).length;
}

export function faireCalcul(genereUtc, now = Date.now(), sansPluie = 0) {
  const maintenant = new Date(now);
  if (maintenant.getUTCHours() < HEURE_PUBLICATION_UTC) {
    return { faire: false, motif: `avant ${HEURE_PUBLICATION_UTC} h UTC : pluies Météo-France de la veille pas encore publiées` };
  }
  const g = new Date(genereUtc);
  const aujourdhui = maintenant.toISOString().slice(0, 10);
  if (!Number.isNaN(g.getTime()) && g.toISOString().slice(0, 10) === aujourdhui && g.getUTCHours() >= HEURE_PUBLICATION_UTC) {
    if (sansPluie) return { faire: true, motif: `calcul du jour (${genereUtc}) fait sans toutes les pluies mesurées (${sansPluie} station(s)) : à refaire` };
    return { faire: false, motif: `déjà calculé aujourd'hui (${genereUtc})` };
  }
  return { faire: true, motif: genereUtc ? `dernier calcul : ${genereUtc}` : 'aucun calcul publié' };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  let doc = null;
  try { doc = JSON.parse(readFileSync(process.argv[2], 'utf8')); } catch { /* fichier absent : calculer */ }
  const { faire, motif } = faireCalcul(doc?.genere_utc ?? null, Date.now(), pluieManquante(doc));
  console.log(`${faire ? 'Calcul' : 'Pas de calcul'} : ${motif}`);
  const ligne = `faire=${faire}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, ligne); else process.stdout.write(ligne);
}
