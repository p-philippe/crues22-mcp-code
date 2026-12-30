// Restrictions (VigiEau), ruisseaux (ONDE), seuils (DREAL) et pluie des stations : sources simulées, hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { mesuresStations, restrictionsCommunes, restrictionsDe, ruisseauxOnde, seuilsDe } from '../lib/secheresse_sources.js';

const commune = (code, jours) => ({ commune: { code, nom: `L'${code} [é]` }, restrictions: jours.map(([date, AEP, SUP = null, SOU = null]) => ({ AEP, SOU, SUP, date })) });
const morceaux = (texte, n) => { const b = Buffer.from(texte); return Array.from({ length: Math.ceil(b.length / n) }, (_, i) => b.subarray(i * n, (i + 1) * n)); };

test('restrictions : dernier jour de chaque commune du département, quel que soit le découpage', async () => {
  const texte = JSON.stringify([commune('01001', [['2026-12-30', 'crise']]), commune('22001', [['2026-12-29', 'crise'], ['2026-12-30', 'alerte', 'crise']]),
    commune('22278', [['2026-12-30', null]]), commune('23001', [['2026-12-30', 'alerte']])]);
  for (const n of [7, 100, 100000]) {
    const r = await restrictionsDe(morceaux(texte, n));
    assert.deepEqual(Object.keys(r), ['22001', '22278']);
    assert.deepEqual([r['22001'].AEP, r['22001'].SUP, r['22278'].AEP], ['alerte', 'crise', null]);
  }
  // Département en fin de fichier, puis fichier coupé.
  assert.deepEqual(Object.keys(await restrictionsDe(morceaux(JSON.stringify([commune('22001', [['2026-12-30', 'crise']])]), 50))), ['22001']);
  await assert.rejects(restrictionsDe(morceaux(texte.slice(0, -30), 50)), /coupé/);
});

test('restrictions : rechargées seulement si le fichier change, jamais gardées plus de deux heures', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T06:00:00Z') });
  restrictionsCommunes.vider(); t.after(restrictionsCommunes.vider);
  let jour = '2026-12-30'; let panne = false; let charges = 0;
  const zip = () => {
    const nom = Buffer.from('r.json'); const tete = Buffer.alloc(30);
    tete.writeUInt32LE(0x04034b50, 0); tete.writeUInt16LE(8, 8); tete.writeUInt16LE(nom.length, 26);
    const codes = Array.from({ length: 348 }, (_, i) => String(22001 + i));
    // Une commune arrêtée la veille : donnée avec sa date.
    return Buffer.concat([tete, nom, deflateRawSync(JSON.stringify(codes.map((c, i) => commune(c, [[i ? jour : '2026-12-01', 'alerte']])))), Buffer.from('PK\x01\x02suite')]);
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (panne) return new Response('', { status: 404 });
    if (String(url).includes('/api/1/datasets/')) return Response.json({ resources: [{ title: 'Autre' }, { title: 'Communes en restrictions - 2026', url: `https://static.data.gouv.fr/${jour}.zip`, last_modified: `${jour}T05:02:11+00:00` }] });
    charges++; return new Response(zip());
  });
  const a = await restrictionsCommunes();
  assert.deepEqual([a.jour, a.communes['22002'], a.communes['22001'].jour], ['2026-12-30', { AEP: 'alerte', SUP: null, SOU: null }, '2026-12-01']);
  t.mock.timers.tick(3600000);
  assert.equal((await restrictionsCommunes()).jour, '2026-12-30');
  assert.equal(charges, 1);
  jour = '2026-12-31';
  t.mock.timers.tick(23 * 3600000);
  assert.equal((await restrictionsCommunes()).jour, '2026-12-31');
  panne = true;
  t.mock.timers.tick(3600000);
  assert.equal((await restrictionsCommunes()).jour, '2026-12-31');
  t.mock.timers.tick(2 * 3600000);
  await assert.rejects(restrictionsCommunes());
});

test('ruisseaux : une observation par point, la plus récente', async (t) => {
  ruisseauxOnde.vider(); t.after(ruisseauxOnde.vider);
  const o = (code_station, date_observation, libelle_ecoulement) => ({ code_station, date_observation, libelle_ecoulement });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ count: 3, next: null, data: [o('A', '2026-11-23', 'Assec'), o('A', '2026-10-01', 'x'), o('B', '2025-09-01', 'y')] }));
  assert.deepEqual((await ruisseauxOnde()).observations.map((x) => [x.code_station, x.date_observation]), [['A', '2026-11-23'], ['B', '2025-09-01']]);
});

test('seuils : lus dans le graphique, crochets et guillemets compris', () => {
  const page = '<script>Plotly.newPlot("id", [{"name":"Débit [m3] \\"brut\\"","y":[1,2]},{"line":{"w":[2]},"name":"VCN3 5 ans","y":[0.12,0.12]},{"name":"VCN3 10 ans","y":[0.05]}], {"a":[1]})</script>';
  assert.deepEqual(seuilsDe(page), { 5: 0.12, 10: 0.05 });
});

test('stations : 30 jours, case vide écartée, en-tête vérifié', async () => {
  const l = ['NUM_POSTE;NOM;LAT;LON;AAAAMMJJ;RR;QRR', '22005003;X;48.5;-3.4;20261101;9;1', '22005003;X;48.5;-3.4;20261229;2.5;1', '22005003;X;48.5;-3.4;20261230;;1'];
  const r = await mesuresStations([l], 'AAAAMMJJ', 'RR', '20261201');
  assert.deepEqual([r.postes, r.dates, [...r.lus.get('22005003')]], [{ 22005003: [48.5, -3.4] }, ['20261229'], [['20261229', 2.5]]]);
  await assert.rejects(mesuresStations([['A;B']], 'AAAAMMJJ', 'RR', '0'), /en-tête/);
});
