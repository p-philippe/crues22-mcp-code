// Pluie mesurée par les pluviomètres de Météo-France : tests hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SECTEURS, lireMeteo } from '../lib/meteo.js';
import { OBSERVATIONS_MF, POSTES, lirePluieMesuree, parsePluie, postesDuSecteur } from '../lib/pluie_mesuree.js';
import { handleRpc } from '../lib/rpc.js';

const NOW = Date.parse('2026-12-21T12:20:00Z');
const H = 3600 * 1000;
const FIN = Date.parse('2026-12-21T12:00:00Z');
const CLE = 'entete.contenu==.signature=='; // forme des vraies clés : base64 complété

const heure = (id, k, rr1) => ({ lat: 48.4, lon: -3.1, geo_id_insee: id, validity_time: new Date(FIN - k * H).toISOString().replace('.000Z', 'Z'), t: 284.1, rr1 });
const jour = (id, f) => Array.from({ length: 24 }, (_, k) => heure(id, k, f(k)));

async function meteo(args = {}) {
  const r = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_meteo', arguments: args } });
  return r.result;
}

// Open-Meteo répond toujours ; Météo-France répond par `mf`.
function simuler(t, cle, mf) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  lireMeteo.vider(); lirePluieMesuree.vider();
  if (cle == null) delete process.env.METEOFRANCE_API_KEY; else process.env.METEOFRANCE_API_KEY = cle;
  t.after(() => { delete process.env.METEOFRANCE_API_KEY; lireMeteo.vider(); lirePluieMesuree.vider(); });
  const appels = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (new URL(url).hostname === 'api.open-meteo.com') {
      return Response.json(SECTEURS.map(() => ({ hourly: { time: [NOW / 1000], precipitation: [1] }, daily: {} })));
    }
    if (String(url).includes('QUOT_SIM2')) return new Response('', { status: 503 }); // indice des sols : autre source, hors sujet ici
    appels.push({ url: String(url), init });
    return mf();
  });
  return appels;
}

test('postes : chacun rattaché à un secteur connu, aucun secteur sans poste', () => {
  const ids = SECTEURS.map((z) => z.id);
  assert.ok(Object.values(POSTES).every((p) => ids.includes(p.secteur)));
  assert.deepEqual(ids.filter((id) => !Object.values(POSTES).some((p) => p.secteur === id)), []);
});

test('lecture : valeurs absentes, aberrantes ou de postes inconnus écartées', () => {
  const m = parsePluie([
    heure('22092001', 0, 2.4), heure('22092001', 1, null), heure('22092001', 2, -1), heure('22092001', 3, 900),
    heure('22092001', 5, -0.1), heure('75106001', 0, 5), { ...heure('22092001', 4, 1), validity_time: '2026-12-21T08:06:00Z' }, null,
  ]);
  assert.deepEqual([...m.keys()], ['22092001']);
  assert.deepEqual([...m.get('22092001')], [[FIN, 2.4], [FIN - 5 * H, 0]], 'traces (-0,1) : 0 mm, pas un trou');
  assert.throws(() => parsePluie({ message: 'non' }), /format inattendu/);
});

test('cumuls : trous comptés, jamais lus comme 0 mm ; poste muet ou ancien dit', () => {
  const m = parsePluie([
    ...jour('22092001', (k) => (k === 3 ? null : 1)),
    ...jour('22108001', () => 2).slice(5),
  ]);
  const [lanleff, kerpert, ...muets] = postesDuSecteur(m, 'guingamp', NOW);
  assert.deepEqual(kerpert, { poste: 'Kerpert', jusqu_a: '2026-12-21T12:00:00Z', derniere_heure_mm: 1, dernieres_6h: { mm: 5, heures_manquantes: 1 }, dernieres_24h: { mm: 23, heures_manquantes: 1 } });
  assert.equal(lanleff.jusqu_a, '2026-12-21T07:00:00Z');
  assert.equal(lanleff.ancienne, true);
  assert.deepEqual(lanleff.dernieres_24h, { mm: 38, heures_manquantes: 5 });
  assert.ok(muets.length && muets.every((p) => p.etat === 'aucune mesure reçue'));
});

test('get_meteo : pluie mesurée à côté de la prévision, une seule requête gardée', async (t) => {
  const appels = simuler(t, `${CLE}\n`, () => Response.json(jour('22372001', () => 0.5)));
  const r = (await meteo({ secteur: 'Saint-Brieuc' })).structuredContent;
  const z = r.secteurs[0];
  assert.deepEqual(z.pluie_mesuree[0].dernieres_24h, { mm: 12 });
  assert.ok(r.pluie_mesuree.lue_le);
  await meteo();
  assert.equal(appels.length, 1);
  assert.equal(appels[0].url, OBSERVATIONS_MF);
  assert.equal(appels[0].init.headers.apikey, CLE);
});

test('get_meteo sans clé : prévision seule, dit, aucun appel à Météo-France', async (t) => {
  const appels = simuler(t, null, () => assert.fail('appel sans clé'));
  const r = (await meteo()).structuredContent;
  assert.equal(r.secteurs.length, 5);
  assert.match(r.pluie_mesuree.erreur, /non configurée/);
  assert.ok(r.secteurs.every((z) => !('pluie_mesuree' in z)));
  assert.equal(appels.length, 0);
});

test('clé incomplète ou refusée : dit en clair, la clé n’apparaît jamais', async (t) => {
  for (const [cle, attendu, nb] of [['entete-seul-secret', /incomplète/, 0], ['secret.a\nb.c', /incomplète/, 0], ['secret.b.c', /refusée/, 1]]) {
    await t.test(attendu.source + nb, async (s) => {
      const appels = simuler(s, cle, () => new Response('{}', { status: 401 }));
      const r = await meteo();
      assert.match(r.structuredContent.pluie_mesuree.erreur, attendu);
      assert.equal(r.structuredContent.secteurs.length, 5);
      assert.ok(!JSON.stringify(r).includes('secret'));
      assert.equal(appels.length, nb);
    });
  }
});
