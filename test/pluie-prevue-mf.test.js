// Secours Météo-France de la pluie prévue : relevé publié, lecture aux points,
// garde d'âge, bascule depuis Open-Meteo, format des secteurs. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SECTEURS, lireMeteo, lireMeteoPluie, resumeSecteur } from '../lib/meteo.js';
import { AGE_MAX_SECOURS_H, SOURCE_SECOURS, avecSecours, indexer, pluieAuxPoints, secteursAuFormatOpenMeteo, utiliserReleve } from '../lib/pluie_prevue_mf.js';

const H = 3600 * 1000;
const lire = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const PUBLIE = lire('../data/pluie_prevue_mf.json');
const MODELE = lire('../data/prevision_horaire.json');
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

// Relevé synthétique : calcul AROME à `calcul`, 24 h passées et 96 h à venir, `mm(k)` à l'heure k.
function releve(calcul, mm = () => 1.2, points = [[48.51, -2.77], [48.73, -3.46]]) {
  const t0 = calcul - 24 * H;
  return {
    genere_utc: iso(calcul + 3 * H), calculs: { arome: iso(calcul), arpege: iso(calcul - 6 * H) },
    arome_jusqu_a: iso(calcul + 51 * H), premiere_heure: iso(t0 + H), unite: 'dixièmes de mm',
    points, pluie: points.map(() => Array.from({ length: 120 }, (_, k) => { const v = mm(k); return v == null ? null : Math.round(v * 10); })),
  };
}

test('relevé publié : tous les points de la prévision horaire et des secteurs, séries complètes', () => {
  const cles = new Set(PUBLIE.points.map(([a, o]) => `${a.toFixed(4)},${o.toFixed(4)}`));
  for (const [a, o] of MODELE.points_prevus) assert.ok(cles.has(`${a.toFixed(4)},${o.toFixed(4)}`), `${a}, ${o}`);
  for (const z of SECTEURS) assert.ok(cles.has(`${z.lat.toFixed(4)},${z.lon.toFixed(4)}`), z.nom);
  assert.equal(PUBLIE.unite, 'dixièmes de mm');
  const n = PUBLIE.pluie[0].length;
  assert.ok(PUBLIE.pluie.every((l) => l.length === n && l.every((v) => v == null || (Number.isInteger(v) && v >= 0))));
  // AROME puis ARPEGE : au moins 48 h devant le calcul AROME, heures passées comprises.
  assert.ok(Date.parse(PUBLIE.premiere_heure) + (n - 1) * H >= Date.parse(PUBLIE.calculs.arome) + 48 * H);
  assert.ok(Date.parse(PUBLIE.arome_jusqu_a) > Date.parse(PUBLIE.calculs.arome));
});

test('lecture aux points : millimètres, heure manquante absente, point inconnu et âge refusés', (t) => {
  const calcul = Date.parse('2026-12-27T06:00:00Z');
  const x = indexer(releve(calcul, (k) => (k === 30 ? null : k / 10)));
  const [m] = pluieAuxPoints([[48.51, -2.77]], calcul + 4 * H, x);
  const t1 = Date.parse(x.r.premiere_heure);
  assert.equal(m.get(t1 + 5 * H), 0.5);
  assert.equal(m.has(t1 + 30 * H), false, 'une heure inconnue n’est pas une heure sèche');
  assert.throws(() => pluieAuxPoints([[48.0, -2.0]], calcul, x), /absent du relevé/);
  assert.throws(() => pluieAuxPoints([[48.51, -2.77]], calcul + (AGE_MAX_SECOURS_H + 1) * H, x), /trop ancien/);
  assert.throws(() => pluieAuxPoints([[48.51, -2.77]], calcul - 3 * H, x), /postérieur/);
});

test('bascule : Open-Meteo d’abord, secours dit avec ses calculs, double panne dite', async () => {
  const calcul = Date.now() - 4 * H;
  utiliserReleve(releve(calcul));
  try {
    const pts = [[48.51, -2.77]];
    const om = await avecSecours(async () => [new Map([[1, 2]])], pts);
    assert.equal(om.secours, undefined);
    const s = await avecSecours(async () => { throw new Error('api.open-meteo.com : HTTP 429'); }, pts);
    assert.equal(s.secours.source, SOURCE_SECOURS);
    assert.equal(s.secours.calcul_arome, iso(calcul));
    assert.match(s.secours.pourquoi, /Open-Meteo indisponible \(api\.open-meteo\.com : HTTP 429\)/);
    assert.equal([...s.parPoint[0].values()][0], 1.2);
    utiliserReleve(releve(Date.now() - 30 * H));
    await assert.rejects(avecSecours(async () => { throw new Error('HTTP 429'); }, pts), /HTTP 429 ; secours Météo-France trop ancien/);
  } finally {
    utiliserReleve(PUBLIE);
  }
});

test('secteurs au format Open-Meteo : jours de Paris complets seulement, lus par resumeSecteur', () => {
  const calcul = Date.parse('2026-12-27T06:00:00Z');
  utiliserReleve(releve(calcul, () => 0.5, SECTEURS.map((z) => [z.lat, z.lon])));
  try {
    const now = calcul + 3 * H;
    const [z] = secteursAuFormatOpenMeteo(SECTEURS, now);
    // Relevé du 26/12 07 h UTC au 31/12 06 h UTC : le 26/12 (Paris) est incomplet, le 27 complet (24 h × 0,5 mm).
    assert.equal(z.daily.precipitation_sum[0], null);
    assert.equal(z.daily.precipitation_sum[1], 12);
    const r = resumeSecteur(SECTEURS[0], z, undefined, now);
    assert.equal(r.pluie.prochaines_24h_mm, 12);
    assert.deepEqual(r.pluie.par_jour.slice(0, 3), [{ date: '2026-12-27', mm: 12 }, { date: '2026-12-28', mm: 12 }, { date: '2026-12-29', mm: 12 }]);
    assert.equal(r.vent, null);
    assert.equal(r.pression, null);
  } finally {
    utiliserReleve(PUBLIE);
  }
});

test('get_meteo, Open-Meteo et lecture commune en panne : pluie du secours, manques dits', async (t) => {
  const calcul = Date.now() - 4 * H;
  utiliserReleve(releve(calcul, () => 0.5, SECTEURS.map((z) => [z.lat, z.lon])));
  t.after(() => { utiliserReleve(PUBLIE); lireMeteo.vider(); });
  lireMeteo.vider();
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  const b = await lireMeteoPluie();
  assert.equal(b.secours.calcul_arome, iso(calcul));
  await assert.rejects(lireMeteo(), /429/, 'les outils de la mer ne prennent pas le secours (ni pression ni vent)');
  const { callTool } = await import('../lib/tools.js');
  const r = await callTool('get_meteo', {});
  assert.equal(r.pluie_prevue_secours.calcul_arome, iso(calcul));
  assert.match(r.source, /^Météo-France en direct \(secours d’Open-Meteo\).*pluie seule/);
  assert.match(r.avertissement, /pression prévue non lue \(tous les secteurs\)/);
  assert.match(r.avertissement, /humidité des sols non lue/);
  assert.equal(r.secteurs[0].pluie.prochaines_24h_mm, 12);
});

import pluieMfApi from '../api/pluie-mf.js';

test('relevé public /pluie-mf.json : GET seulement, CORS ouvert, relevé entier', async () => {
  const appel = (method) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; return this; } };
    pluieMfApi({ method }, res);
    return res;
  };
  const ok = appel('GET');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['Access-Control-Allow-Origin'], '*');
  const r = JSON.parse(ok.body);
  assert.equal(r.points.length, r.pluie.length);
  assert.ok(r.calculs.arome && r.premiere_heure && r.source);
  assert.equal(appel('POST').statusCode, 405);
  assert.equal(appel('OPTIONS').statusCode, 204);
});
