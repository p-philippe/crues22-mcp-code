import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import api from '../api/tuiles.js';
import { adresseTuile, lireRadar } from '../lib/tuiles.js';

const appeler = async (query) => {
  const entetes = {};
  const res = { setHeader: (k, v) => { entetes[k] = v; }, end(corps) { this.corps = corps; } };
  await api({ method: 'GET', url: '/api/tuiles', query }, res);
  return { statut: res.statusCode, entetes, corps: res.corps };
};

// Image couvrant la Bretagne au niveau 7 (x 63, y 44).
const BRETAGNE = { z: '7', x: '63', y: '44', id: 'a4ced2423f89' };

test('tuiles : le connecteur ne relaie que le radar sur l’Europe de l’Ouest', () => {
  assert.match(adresseTuile(BRETAGNE), /\/v2\/radar\/a4ced2423f89\/256\/7\/63\/44\/2\/1_1\.png$/);
  assert.equal(adresseTuile({ ...BRETAGNE, x: '100' }), null, 'hors d’Europe');
  assert.equal(adresseTuile({ ...BRETAGNE, z: '8', x: '126', y: '88' }), null, 'radar : niveau 7 au plus');
  assert.equal(adresseTuile({ ...BRETAGNE, id: '../x' }), null);
  assert.equal(adresseTuile({ ...BRETAGNE, x: '63&x=1' }), null);
});

test('tuiles : image servie avec un cache, panne dite sans cache', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([137, 80]), { headers: { 'content-type': 'image/png' } }));
  const ok = await appeler(BRETAGNE);
  assert.equal(ok.statut, 200);
  assert.equal(ok.entetes['Content-Type'], 'image/png');
  assert.match(ok.entetes['Cache-Control'], /max-age=3600/);
  globalThis.fetch.mock.mockImplementation(async () => new Response('non', { status: 429, headers: { 'content-type': 'text/plain' } }));
  const ko = await appeler(BRETAGNE);
  assert.equal(ko.statut, 502);
  assert.equal(ko.entetes['Cache-Control'], 'no-store');
  assert.equal((await appeler({ ...BRETAGNE, id: '' })).statut, 404);
});

test('radar : images datées, sans adresse de la source', async (t) => {
  lireRadar.vider();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ radar: { past: [{ time: 1798879200, path: '/v2/radar/a4ced2423f89' }], nowcast: [] } }));
  const r = await lireRadar();
  assert.deepEqual(r.images, [{ time: 1798879200, id: 'a4ced2423f89' }]);
  assert.equal(r.tuiles, '/tuiles/radar/{id}/{z}/{x}/{y}.png');
  lireRadar.vider();
});

test('tuiles et fichiers de carte : adresses publiées par Vercel', () => {
  const v = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(v.rewrites.some((r) => r.source === '/tuiles/radar/:id/:z/:x/:y.png'));
  // Les pages du site restées ouvertes demandent encore le fond ici : renvoyées à l'IGN.
  const fond = v.redirects.find((r) => r.source === '/tuiles/fond/:z/:x/:y.png');
  assert.match(fond.destination, /^https:\/\/data\.geopf\.fr\/.*TILEMATRIX=:z&TILEROW=:y&TILECOL=:x$/);
  assert.ok(v.headers.some((h) => h.source === '/carte/(.*)' && h.headers.some((x) => x.key === 'Access-Control-Allow-Origin')));
  const communes = JSON.parse(readFileSync(new URL('../public/carte/communes.json', import.meta.url), 'utf8'));
  assert.equal(communes.features.length, 344);
  assert.ok(JSON.parse(readFileSync(new URL('../public/carte/zones-ppr.json', import.meta.url), 'utf8')).features.length > 0);
});
