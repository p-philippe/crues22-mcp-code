// GET /api/declencher (tâches Vercel : calcul lu dans x-vercel-cron-schedule)
// ou /api/declencher?calcul=prevision (essai manuel).
// Appelée par les tâches planifiées Vercel (vercel.json, « schedules ») : lance le
// calcul GitHub correspondant. Protégée par CRON_SECRET ; le jeton GitHub
// (GITHUB_DISPATCH_TOKEN, droit « Actions » en écriture sur votre dépôt
// seulement) reste côté serveur. Voir lib/declenchement.js.

import { autorise, calculDemande, declencher } from '../lib/declenchement.js';

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const fin = (status, corps) => { res.statusCode = status; return res.end(JSON.stringify(corps)); };
  if (req.method !== 'GET') return fin(405, { erreur: 'GET seulement.' });
  if (!autorise(req.headers?.authorization, process.env.CRON_SECRET)) return fin(401, { erreur: 'Non autorisé.' });
  const calcul = calculDemande(req.headers?.['x-vercel-cron-schedule'], new URL(req.url, 'http://local').searchParams.get('calcul'));
  const { status, corps } = await declencher(calcul, { token: process.env.GITHUB_DISPATCH_TOKEN });
  // Trace dans les journaux Vercel : un échec (jeton expiré…) s'y lit.
  console[status === 200 ? 'log' : 'error'](JSON.stringify({ declenchement: calcul, status, ...corps }));
  return fin(status, corps);
}
