// Déclenchement des calculs quotidiens par les tâches planifiées Vercel.
//
// Les tâches planifiées de GitHub (schedule) partent avec des heures de retard
// ou sont sautées quand GitHub est chargé (vérifié le 12/12/2026 : calculs
// quotidiens 15 à 17 h après l'heure prévue ; référentiels du lundi 10 à 11 h après). Vercel appelle
// donc /api/declencher à heure fixe (dans le quart d'heure sur l'offre Hobby), et cette
// route lance le calcul GitHub correspondant par l'API (workflow_dispatch).
// Le calcul lui-même ne change pas ; les plannings GitHub restent en secours.
//
// Liste fermée : seuls ces calculs peuvent être lancés, sur main : la prévision
// (paramètre « automatique » : garde « déjà calculé aujourd'hui ») et la
// vérification quotidienne du connecteur (sans paramètre ; sautée par GitHub
// le 21/12/2026), l'archive des prévisions Vigicrues (lib/archive_vigicrues.js)
// et la pluie prévue Météo-France lue à l'avance (secours d'Open-Meteo).

import { createHash, timingSafeEqual } from 'node:crypto';

export const DEPOT_GITHUB = process.env.DEPOT_GITHUB || 'p-philippe/crues22-mcp-code';
export const BRANCHE = 'main';

export const CALCULS = {
  prevision: { workflow: 'prevision.yml', inputs: { automatique: 'true' } },
  verification: { workflow: 'verification.yml', inputs: {} },
  // Archive des prévisions Vigicrues (lib/archive_vigicrues.js) : lancé
  // seulement quand Vigicrues a publié une production récente, avec les
  // prévisions relevées en entrée ; « mesures » : hauteurs mesurées et bilan.
  archive_vigicrues: { workflow: 'archive-vigicrues.yml', inputs: { donnees: '' } },
  archive_vigicrues_mesures: { workflow: 'archive-vigicrues.yml', inputs: { donnees: '' } },
  // Pluie prévue Météo-France lue à l'avance (secours d'Open-Meteo, lib/pluie_prevue_mf.js).
  pluie_mf: { workflow: 'pluie-mf.yml', inputs: {} },
};

// Planning des tâches Vercel (vercel.json, « schedules ») : toutes appellent
// /api/declencher ; Vercel joint l'expression qui a déclenché l'appel dans
// l'en-tête x-vercel-cron-schedule, d'où le calcul à lancer. Heures UTC ;
// départ dans le quart d'heure qui suit sur Hobby (les anciens « crons »
// partaient à 59 min près : la tâche de 08:05 partait vers 08:50).
// Prévision : dès 07:05 UTC, juste après la publication des pluies
// Météo-France (vers 07 h UTC). Second passage à 08:05 : la garde ne refait le
// calcul que si le premier a manqué, ou s'il est parti avant ces pluies.
// Vérification : après la prévision (09 h 43 UTC, comme le planning GitHub).
// Archive Vigicrues : relevé chaque heure (à hh:25, une tâche quotidienne par
// heure, comme les autres), hauteurs mesurées et bilan une fois par jour.
export const PLANNING = {
  '5 7 * * *': 'prevision',
  '5 8 * * *': 'prevision',
  '43 9 * * *': 'verification',
  ...Object.fromEntries(Array.from({ length: 24 }, (_, h) => [`25 ${h} * * *`, 'archive_vigicrues'])),
  '35 4 * * *': 'archive_vigicrues_mesures',
  // Secours pluie Météo-France : après la publication des calculs AROME et
  // ARPEGE de 00, 06, 12 et 18 h UTC (complets vers +3 h 40).
  '50 3 * * *': 'pluie_mf',
  '50 9 * * *': 'pluie_mf',
  '50 15 * * *': 'pluie_mf',
  '50 21 * * *': 'pluie_mf',
};

// Calcul demandé : celui du planning (tâche Vercel), sinon ?calcul= (essai manuel).
export function calculDemande(schedule, calcul) {
  return (schedule && PLANNING[schedule]) || calcul || '';
}

// Vercel envoie « Authorization: Bearer <CRON_SECRET> » à chaque tâche planifiée.
// Sans CRON_SECRET configuré, la route refuse tout : jamais ouverte par défaut.
export function autorise(authorization, secret) {
  if (!secret) return false;
  // Comparaison à temps constant (condensats de même longueur), comme api/mcp.js.
  const h = (x) => createHash('sha256').update(String(x)).digest();
  return timingSafeEqual(h(authorization || ''), h(`Bearer ${secret}`));
}

// inputs : entrées propres à cet envoi (remplacent celles de CALCULS).
export async function declencher(calcul, { token, lire = fetch, inputs } = {}) {
  const c = CALCULS[calcul];
  if (!c) return { status: 400, corps: { erreur: `Calcul inconnu : ${calcul}. Possibles : ${Object.keys(CALCULS).join(', ')}.` } };
  if (!token) return { status: 503, corps: { erreur: 'GITHUB_DISPATCH_TOKEN absent : calcul non lancé.' } };
  const url = `https://api.github.com/repos/${DEPOT_GITHUB}/actions/workflows/${c.workflow}/dispatches`;
  let r;
  try {
    r = await lire(url, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'crues22-mcp-declenchement',
      },
      body: JSON.stringify({ ref: BRANCHE, inputs: { ...c.inputs, ...inputs } }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    return { status: 502, corps: { erreur: `GitHub injoignable : ${e.message}`, calcul } };
  }
  // 204 : calcul mis en file. Sinon, le motif de GitHub (jeton expiré, droits…).
  if (r.status === 204 || r.status === 200) return { status: 200, corps: { lance: true, calcul, workflow: c.workflow, le: new Date().toISOString() } };
  const motif = await r.text().catch(() => '');
  return { status: 502, corps: { erreur: `GitHub a refusé (HTTP ${r.status})`, motif: motif.slice(0, 300), calcul } };
}
