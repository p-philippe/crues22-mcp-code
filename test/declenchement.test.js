// Tests hors réseau : déclenchement des calculs par les tâches Vercel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CALCULS, PLANNING, autorise, calculDemande, declencher } from '../lib/declenchement.js';
import { faireCalcul, pluieManquante } from '../scripts/garde-calcul.js';
import handler from '../api/declencher.js';

test('autorise : refus sans CRON_SECRET, jeton exact exigé', () => {
  assert.equal(autorise('Bearer x', undefined), false);
  assert.equal(autorise('Bearer x', ''), false);
  assert.equal(autorise(undefined, 's3cret'), false);
  assert.equal(autorise('Bearer autre', 's3cret'), false);
  assert.equal(autorise('Bearer s3cret', 's3cret'), true);
});

test('declencher : calcul inconnu, jeton absent', async () => {
  assert.equal((await declencher('rm -rf', { token: 't' })).status, 400);
  assert.equal((await declencher('prevision', {})).status, 503);
  // Calcul retiré (analogues) : refusé comme inconnu.
  assert.equal((await declencher('analogues', { token: 't' })).status, 400);
  assert.equal((await declencher('archive-pluie', { token: 't' })).status, 400);
});

test('declencher : appelle workflow_dispatch sur main avec les bons paramètres', async () => {
  const appels = [];
  const lire = async (url, opts) => { appels.push({ url, opts }); return { status: 204, text: async () => '' }; };
  for (const calcul of Object.keys(CALCULS)) {
    const r = await declencher(calcul, { token: 'jeton', lire });
    assert.equal(r.status, 200);
    assert.equal(r.corps.lance, true);
  }
  assert.equal(appels.length, 5);
  // Archive Vigicrues : même workflow, relevé passé dans « donnees » (vide pour les mesures).
  const arch = appels.filter((x) => x.url.endsWith('/archive-vigicrues.yml/dispatches'));
  assert.equal(arch.length, 2);
  for (const x of arch) assert.deepEqual(JSON.parse(x.opts.body), { ref: 'main', inputs: { donnees: '' } });
  const avecDonnees = [];
  await declencher('archive_vigicrues', { token: 'jeton', lire: async (url, opts) => { avecDonnees.push(JSON.parse(opts.body)); return { status: 204, text: async () => '' }; }, inputs: { donnees: 'abc' } });
  assert.deepEqual(avecDonnees, [{ ref: 'main', inputs: { donnees: 'abc' } }]);
  const v = appels.find((x) => x.url.endsWith('/verification.yml/dispatches'));
  assert.equal(v.url, 'https://api.github.com/repos/p-philippe/crues22-mcp-code/actions/workflows/verification.yml/dispatches');
  assert.deepEqual(JSON.parse(v.opts.body), { ref: 'main', inputs: {} });
  const a = appels.find((x) => x.url.endsWith('/prevision.yml/dispatches'));
  assert.equal(a.url, 'https://api.github.com/repos/p-philippe/crues22-mcp-code/actions/workflows/prevision.yml/dispatches');
  assert.equal(a.opts.method, 'POST');
  assert.equal(a.opts.headers.Authorization, 'Bearer jeton');
  assert.deepEqual(JSON.parse(a.opts.body), { ref: 'main', inputs: { automatique: 'true' } });
});

test('declencher : refus de GitHub (jeton expiré) remonté, jamais masqué', async () => {
  const lire = async () => ({ status: 401, text: async () => '{"message":"Bad credentials"}' });
  const r = await declencher('prevision', { token: 'vieux', lire });
  assert.equal(r.status, 502);
  assert.match(r.corps.erreur, /HTTP 401/);
  assert.match(r.corps.motif, /Bad credentials/);
  const coupe = await declencher('prevision', { token: 't', lire: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(coupe.status, 502);
});

test('api/declencher : 401 sans le secret, 405 hors GET', async () => {
  const appel = (req) => new Promise((ok) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { ok({ status: this.statusCode, corps: JSON.parse(b) }); } };
    handler(req, res);
  });
  const avant = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'abc';
  try {
    assert.equal((await appel({ method: 'GET', url: '/api/declencher?calcul=prevision', headers: {} })).status, 401);
    assert.equal((await appel({ method: 'POST', url: '/api/declencher', headers: { authorization: 'Bearer abc' } })).status, 405);
    assert.equal((await appel({ method: 'GET', url: '/api/declencher?calcul=inconnu', headers: { authorization: 'Bearer abc' } })).status, 400);
    // Tâche Vercel sans jeton GitHub configuré : 503, calcul identifié par l'en-tête.
    const sansJeton = await appel({ method: 'GET', url: '/api/declencher', headers: { authorization: 'Bearer abc', 'x-vercel-cron-schedule': '5 8 * * *' } });
    assert.equal(sansJeton.status, 503);
  } finally {
    if (avant === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = avant;
  }
});

test('garde : pas de calcul avant 07 h UTC ni deux fois le même jour', () => {
  const t = (iso) => Date.parse(iso);
  // Passage GitHub en retard, la nuit : rien.
  assert.equal(faireCalcul('2026-12-12T08:20:00Z', t('2026-12-13T00:51:00Z')).faire, false);
  // Matin, calcul d'hier : calcul.
  assert.equal(faireCalcul('2026-12-12T08:20:00Z', t('2026-12-13T08:05:00Z')).faire, true);
  // Déjà fait ce matin par l'autre lancement : rien.
  assert.equal(faireCalcul('2026-12-13T08:05:00Z', t('2026-12-13T08:40:00Z')).faire, false);
  // Passage GitHub en retard le soir, calcul du jour déjà publié : rien.
  assert.equal(faireCalcul('2026-12-13T08:05:00Z', t('2026-12-13T22:46:00Z')).faire, false);
  // Calcul du jour fait avant 07 h UTC (passage de nuit d'une ancienne version) : refait.
  assert.equal(faireCalcul('2026-12-13T00:52:00Z', t('2026-12-13T08:10:00Z')).faire, true);
  // Fichier sans date : calcul.
  assert.equal(faireCalcul(null, t('2026-12-13T08:10:00Z')).faire, true);
});

test('garde : calcul parti avant les pluies mesurées, refait une fois publiées', () => {
  const t = (iso) => Date.parse(iso);
  const doc = (completee) => ({ stations: {
    A: { situation: { pluie_tombee_mm: {} } },
    B: { situation: completee ? { pluie_completee_par_la_prevision: ['2026-12-11'] } : {} },
    C: {},
  } });
  assert.equal(pluieManquante(doc(true)), 1);
  assert.equal(pluieManquante(doc(false)), 0);
  assert.equal(pluieManquante(null), 0);
  // Premier passage sans la dernière pluie : le second refait le calcul.
  const r = faireCalcul('2026-12-13T07:15:00Z', t('2026-12-13T08:10:00Z'), pluieManquante(doc(true)));
  assert.equal(r.faire, true);
  assert.match(r.motif, /pluies mesurées/);
  // Premier passage complet : le second ne fait rien.
  assert.equal(faireCalcul('2026-12-13T07:15:00Z', t('2026-12-13T08:10:00Z'), pluieManquante(doc(false))).faire, false);
  // Jamais avant 07 h UTC, même incomplet.
  assert.equal(faireCalcul('2026-12-12T07:15:00Z', t('2026-12-13T00:51:00Z'), 1).faire, false);
});

test('calculDemande : planning Vercel d’abord, ?calcul= pour un essai', () => {
  assert.equal(calculDemande('0 8 * * *', null), '');
  assert.equal(calculDemande('5 7 * * *', 'autre'), 'prevision');
  assert.equal(calculDemande('5 8 * * *', null), 'prevision');
  // Tâches retirées (archive des pluies, analogues) : plus de calcul associé.
  assert.equal(calculDemande('17 21 * * *', null), '');
  assert.equal(calculDemande(undefined, 'prevision'), 'prevision');
  assert.equal(calculDemande('43 9 * * *', null), 'verification');
  assert.equal(calculDemande('1 2 * * *', null), '');
});

test('vercel.json : tâches planifiées valides sur l’offre Hobby, conformes au planning', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url)));
  // Anciens « crons » retirés : gardés à côté de « schedules », ils lanceraient tout deux fois.
  assert.equal(config.crons, undefined);
  const crons = Object.values(config.schedules);
  assert.ok(crons.length <= 100);
  // Expressions toutes différentes : chacune désigne un seul calcul.
  assert.equal(new Set(crons.map((c) => c.schedule)).size, crons.length);
  assert.deepEqual(crons.map((c) => c.schedule).sort(), Object.keys(PLANNING).sort());
  for (const c of crons) {
    assert.equal(c.path, '/api/declencher');
    // Sans requestMethod, Vercel appelle en POST, que la route refuse ; l'heure est en UTC.
    assert.equal(c.requestMethod, 'GET');
    assert.equal(c.timezone, undefined);
    // Une fois par jour : minute et heure fixes.
    const [min, heure, ...reste] = c.schedule.split(' ');
    assert.match(min, /^\d+$/, c.schedule);
    assert.match(heure, /^\d+$/, c.schedule);
    assert.deepEqual(reste, ['*', '*', '*'], c.schedule);
    assert.ok(CALCULS[PLANNING[c.schedule]], c.schedule);
  }
  const heures = (calcul) => crons.filter((c) => PLANNING[c.schedule] === calcul).map((c) => Number(c.schedule.split(' ')[1]));
  // Prévision : juste après la publication des pluies (07 h UTC), puis second passage.
  assert.deepEqual(heures('prevision').sort(), [7, 8]);
  // Vérification : après la prévision, chaque matin.
  assert.deepEqual(heures('verification'), [9]);
  // Archive Vigicrues : un relevé à chaque heure, mesures et bilan une fois par jour.
  assert.deepEqual(heures('archive_vigicrues').sort((a, b) => a - b), Array.from({ length: 24 }, (_, h) => h));
  assert.deepEqual(heures('archive_vigicrues_mesures'), [4]);
  // Secours pluie Météo-France : après chaque calcul AROME/ARPEGE de 00, 06, 12, 18 h UTC.
  assert.deepEqual(heures('pluie_mf').sort((a, b) => a - b), [3, 9, 15, 21]);
});
