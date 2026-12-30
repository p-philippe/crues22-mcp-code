// Lectures communes des rivières et des marées, sources simulées.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getConfig } from '../lib/config.js';
import { lireMarees, mareesCommunes } from '../lib/marees.js';
import { debitsCommuns, fusionner, previsionsCommunes, rivieresCommunes, vigilanceCommune } from '../lib/rivieres.js';
import { lireEau22 } from '../lib/eau22.js';
import { vigicrues22 } from '../lib/sources.js';
import { viderCachePrevisions } from '../lib/previsions_vigicrues.js';
import { LECTURES } from '../api/commun.js';
import vercel from '../vercel.json' with { type: 'json' };

const NOW = Date.parse('2026-12-29T14:00:00Z');

test('chaque lecture commune a son adresse', () => {
  for (const q of Object.keys(LECTURES)) assert.ok(vercel.rewrites.some((r) => r.source === `/commun/${q}.json` && r.destination === `/api/commun?quoi=${q}`), q);
});

test('rivières : lot en échec nommé, station muette avec sa dernière mesure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  rivieresCommunes.vider();
  const codes = Object.keys((await getConfig()).stations);
  const muette = codes[1];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const p = new URL(url).searchParams;
    const demandes = p.get('code_entite').split(',');
    if (p.get('size') === '1') return Response.json({ data: demandes[0] === muette ? [{ code_station: muette, date_obs: '2026-12-20T08:00:00Z', resultat_obs: 512 }] : [] });
    if (demandes.includes(codes.at(-1))) return new Response('', { status: 404 });
    return Response.json({ data: demandes.filter((c) => c !== muette).map((c) => ({ code_station: c, date_obs: '2026-12-29T13:50:00Z', resultat_obs: 1234 })) });
  });
  const r = await rivieresCommunes();
  assert.deepEqual(r.hauteurs[codes[0]], [[Date.parse('2026-12-29T13:50:00Z') / 1000, 1234]]);
  assert.deepEqual(r.dernieres, { [muette]: [Date.parse('2026-12-20T08:00:00Z') / 1000, 512] });
  assert.ok(r.non_lues.includes(codes.at(-1)) && !r.non_lues.includes(muette));
  rivieresCommunes.vider();
});

test('rivières : entre deux lectures complètes, seules les dernières heures sont demandées', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  rivieresCommunes.vider();
  const depuis = [];
  let panne = false;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const p = new URL(url).searchParams;
    if (panne) return new Response('', { status: 404 });
    if (p.get('grandeur_hydro') === 'H') depuis.push(Date.parse(p.get('date_debut_obs')));
    return Response.json({ data: p.get('code_entite').split(',').map((c) => ({ code_station: c, date_obs: new Date(Date.now()).toISOString(), resultat_obs: 100 })) });
  });
  const premiere = await rivieresCommunes();
  assert.equal(depuis.at(-1), NOW - 50 * 3600000);
  t.mock.timers.tick(3 * 60000);
  const suite = await rivieresCommunes();
  assert.equal(depuis.at(-1), NOW + 3 * 60000 - 4 * 3600000);
  assert.equal(Object.values(suite.hauteurs)[0].length, 2, 'les mesures déjà lues restent');
  assert.equal(suite.complet_le, premiere.lu_le);
  panne = true;
  t.mock.timers.tick(3 * 60000);
  assert.equal((await rivieresCommunes()).lu_le, suite.lu_le, 'source muette : la lecture précédente, datée');
  assert.deepEqual(fusionner([[0, 1], [3600, 2]], [[3600, 3], [7200, 4]], 1, 7200000), [[3600, 3], [7200, 4]]);
  rivieresCommunes.vider();
});

test('vigilance : tronçons du 22 seulement, tracé compris ; en panne, 10 min au plus', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  vigicrues22.vider();
  const [troncon] = (await getConfig()).troncons;
  let panne = false;
  t.mock.method(globalThis, 'fetch', async () => (panne ? new Response('', { status: 404 }) : Response.json({
    DtHrInfoVigiCru: '2026-12-29T13:00:00Z',
    features: [troncon, 'ZZ99'].map((c) => ({ type: 'Feature', properties: { CdEntCru: c, NivInfViCr: 2 }, geometry: { type: 'LineString', coordinates: [[-3, 48], [-3, 49]] } })),
  })));
  const v = await vigilanceCommune();
  assert.deepEqual(v.features.map((f) => [f.properties.CdEntCru, f.geometry.type]), [[troncon, 'LineString']]);
  panne = true;
  t.mock.timers.tick(5 * 60000);
  assert.equal((await vigilanceCommune()).lu_le, v.lu_le);
  t.mock.timers.tick(6 * 60000);
  await assert.rejects(vigilanceCommune());
  vigicrues22.vider();
});

test('prévisions Vigicrues : points, et panne dite station par station', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  previsionsCommunes.vider(); viderCachePrevisions();
  const codes = Object.keys((await getConfig()).stations);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const p = new URL(url).searchParams;
    if (p.get('CdStationHydro') === codes[1]) return Response.json({ error_msg: 'non' }, { status: 200 });
    if (p.get('CdStationHydro') === codes[2]) throw new TypeError('coupure');
    const g = p.get('GrdSimul');
    return Response.json({ Simul: { GrdSimul: g, DtProdSimul: '2026-12-29T12:00:00Z', Prevs: g === 'H' ? [{ DtPrev: '2026-12-29T15:00:00Z', ResMinPrev: 1, ResMoyPrev: 1.2, ResMaxPrev: 1.5 }] : [] } });
  });
  const { stations } = await previsionsCommunes();
  assert.deepEqual(stations[codes[0]].points, [['2026-12-29T15:00:00Z', 1, 1.2, 1.5]]);
  assert.equal(stations[codes[1]].statut, 'station_sans_prevision');
  assert.equal(stations[codes[2]].statut, 'indisponible');
  previsionsCommunes.vider(); viderCachePrevisions();
});

test('marées : 8 jours pour le site, 3 pour les outils, lecture gardée si la source se tait', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  lireMarees.vider();
  process.env.API_MAREE_KEY = 'cle-de-test';
  t.after(() => { delete process.env.API_MAREE_KEY; lireMarees.vider(); });
  let panne = false;
  t.mock.method(globalThis, 'fetch', async () => (panne ? new Response('', { status: 404 }) : Response.json({ data: ['2026-12-29', '2027-01-01', '2027-01-06'].map((date) => ({ date, extrema: [{ type: 'PM', time: '10:00', height: 9, coef: 70 }] })) })));
  assert.equal((await mareesCommunes()).ports.perros.extrema.length, 3);
  assert.equal((await lireMarees()).ports.perros.extrema.length, 2);
  panne = true;
  t.mock.timers.tick(3 * 3600000);
  assert.equal((await mareesCommunes()).source, 'api-maree.fr');
});

test('débits : stations suivies reprises, petits cours d’eau d’Eau 22 demandés à part', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const vider = () => { debitsCommuns.vider(); lireEau22.vider(); };
  vider(); t.after(vider);
  const suivie = Object.keys((await getConfig()).stations)[0];
  const seuls = [];
  let panne = false;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url); const p = u.searchParams;
    if (u.hostname === 'eau22.vercel.app') return Response.json({ version: 1, communes: {}, departement: {}, nappes: {}, rivieres: { [suivie.slice(0, 8)]: {}, J2314910: {} } });
    if (p.get('size') === '1' && p.get('grandeur_hydro') === 'Q') {
      seuls.push(p.get('code_entite'));
      return panne ? new Response('', { status: 404 }) : Response.json({ data: [{ date_obs: '2026-12-29T13:45:00Z', resultat_obs: 210 }] });
    }
    return Response.json({ data: p.get('code_entite').split(',').map((c) => ({ code_station: c, date_obs: '2026-12-29T13:50:00Z', resultat_obs: 1234 })) });
  });
  const d = await debitsCommuns();
  assert.deepEqual(d.debits[suivie.slice(0, 8)], [Date.parse('2026-12-29T13:50:00Z') / 1000, 1234]);
  assert.deepEqual(d.debits.J2314910, [Date.parse('2026-12-29T13:45:00Z') / 1000, 210]);
  assert.deepEqual(seuls, ['J2314910']);
  vider(); panne = true;
  const sans = await debitsCommuns();
  assert.ok(sans.debits[suivie.slice(0, 8)] && !('J2314910' in sans.debits), 'non lu : absent, les autres restent');
});
