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

// Image couvrant la Bretagne au niveau 8 (x 126, y 88).
const BRETAGNE = { z: '8', x: '126', y: '88' };

test('tuiles : le connecteur ne relaie que la France et les deux couches connues', () => {
  assert.match(adresseTuile('fond', BRETAGNE), /data\.geopf\.fr.*TILEMATRIX=8&TILEROW=88&TILECOL=126$/);
  assert.match(adresseTuile('radar', { z: '7', x: '63', y: '44', id: 'a4ced2423f89' }), /\/v2\/radar\/a4ced2423f89\/256\/7\/63\/44\/2\/1_1\.png$/);
  assert.equal(adresseTuile('fond', { z: '8', x: '200', y: '88' }), null, 'hors de France');
  assert.equal(adresseTuile('fond', { z: '19', x: '1', y: '1' }), null);
  assert.equal(adresseTuile('radar', { ...BRETAGNE, id: 'a4ced2423f89' }), null, 'radar : niveau 7 au plus');
  assert.equal(adresseTuile('radar', { z: '7', x: '63', y: '44', id: '../x' }), null);
  assert.equal(adresseTuile('fond', { z: '8', x: '126&x=1', y: '88' }), null);
});

test('tuiles : image servie avec un cache long, panne dite sans cache', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([137, 80]), { headers: { 'content-type': 'image/png' } }));
  const ok = await appeler({ couche: 'fond', ...BRETAGNE });
  assert.equal(ok.statut, 200);
  assert.equal(ok.entetes['Content-Type'], 'image/png');
  assert.match(ok.entetes['Cache-Control'], /max-age=604800/);
  globalThis.fetch.mock.mockImplementation(async () => new Response('non', { status: 429, headers: { 'content-type': 'text/plain' } }));
  const ko = await appeler({ couche: 'fond', ...BRETAGNE });
  assert.equal(ko.statut, 502);
  assert.equal(ko.entetes['Cache-Control'], 'no-store');
  assert.equal((await appeler({ couche: 'autre', ...BRETAGNE })).statut, 404);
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
  for (const s of ['/tuiles/fond/:z/:x/:y.png', '/tuiles/radar/:id/:z/:x/:y.png']) assert.ok(v.rewrites.some((r) => r.source === s), s);
  assert.ok(v.headers.some((h) => h.source === '/carte/(.*)' && h.headers.some((x) => x.key === 'Access-Control-Allow-Origin')));
  const communes = JSON.parse(readFileSync(new URL('../public/carte/communes.json', import.meta.url), 'utf8'));
  assert.equal(communes.features.length, 344);
  assert.ok(JSON.parse(readFileSync(new URL('../public/carte/zones-ppr.json', import.meta.url), 'utf8')).features.length > 0);
});
