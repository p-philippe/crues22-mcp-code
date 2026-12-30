// Humidité des sols par commune (SIM2 de Météo-France) : carrés des communes,
// lecture du fichier, valeurs absentes, relecture conditionnelle. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { CARRES, solsCommunes, solsDe } from '../lib/sols_sim2.js';
import { MAILLES, URL_SIM2, extraire, lignes as parLignes, sim2JoursDuMois, sim2Mois } from '../lib/sim2.js';

const ENTETE = 'LAMBX;LAMBY;DATE;PRENEI;PRELIQ;T;FF;Q;DLI;SSI;HU;EVAP;ETP;PE;SWI;SSWI_10J;DRAINC';
const ligne = (x, y, d, swi, liq = 1.5, nei = 0) => `${x};${y};${d};${nei};${liq};10;3;6;2930;649;89;0.7;1.2;-0.5;${swi};-1.5;0.2`;
const jour = (k) => { const t = new Date(Date.UTC(2026, 10, 1 + k)); return t.toISOString().slice(0, 10).replaceAll('-', ''); };

test('carrés : chaque commune des Côtes-d’Armor a un carré de la liste, en Bretagne', () => {
  const codes = Object.keys(CARRES.communes);
  assert.equal(codes.length, 344);
  assert.ok(codes.every((c) => /^22\d{3}$/.test(c)));
  for (const i of Object.values(CARRES.communes)) assert.ok(Number.isInteger(i) && CARRES.carres[i], i);
  for (const [x, y, la, lo] of CARRES.carres) {
    assert.ok(Number.isInteger(x) && Number.isInteger(y), `${x};${y}`);
    assert.ok(la > 47.9 && la < 49 && lo > -4 && lo < -1.8, `${x};${y}`);
  }
  // Toutes les communes ne tombent pas dans le même carré (8 km).
  assert.ok(CARRES.carres.length > 100);
  assert.notEqual(CARRES.communes['22113'], CARRES.communes['22070']);
});

test('carrés des communes : tous parmi les carrés lus', () => {
  const lus = new Set(MAILLES.map(String));
  assert.ok(CARRES.carres.every(([x, y]) => lus.has(`${x},${y}`)));
  assert.equal(lus.size, MAILLES.length);
});

test('lecture : carrés du département seuls, valeur absente laissée nulle, mois choisi', async () => {
  const mailles = [[100, 200], [180, 200]];
  const texte = [ENTETE];
  for (let k = 0; k < 40; k++) {
    texte.push(ligne(100, 200, jour(k), (0.5 + k / 100).toFixed(3), 2, 0.5));
    if (k !== 39) texte.push(ligne(180, 200, jour(k), k === 38 ? '' : '0.9'));
    texte.push(ligne(900, 200, jour(k), '0.1'));
  }
  const x = await extraire(texte, ['SWI', 'PRELIQ'], mailles);
  assert.equal(x.dates.length, 40);
  assert.equal(x.colonnes.SWI[0].at(-1), 0.89);
  assert.equal(x.colonnes.PRELIQ[0].at(-1), 2);
  // Jour absent, ou case vide : nul, ni comblé par la veille ni pris pour zéro.
  assert.deepEqual(x.colonnes.SWI[1].slice(-3), [0.9, null, null]);
  // Le même fichier reçu en morceaux coupés n'importe où, limité à décembre.
  const brut = Buffer.from(`${texte.join('\r\n')}\r\n`);
  const morceaux = Array.from({ length: Math.ceil(brut.length / 37) }, (_, i) => brut.subarray(i * 37, (i + 1) * 37));
  const dec = await extraire(parLignes(morceaux), ['SWI'], mailles, '202612');
  assert.deepEqual([dec.dates[0], dec.dates.length], ['20261201', 10]);
  assert.deepEqual(dec.colonnes.SWI[0], x.colonnes.SWI[0].slice(-10));
});

test('sols : 30 derniers jours, pluie et neige additionnées', () => {
  const dates = Array.from({ length: 40 }, (_, k) => jour(k));
  const plein = (v) => MAILLES.map(() => dates.map(() => v));
  const x = solsDe({ lu_le: 'x', publie_le: 'y', dates, colonnes: { SWI: plein(1.0204), PRELIQ: plein(2), PRENEI: plein(0.5) } });
  assert.deepEqual([x.jours.length, x.jours[0], x.jusqua], [30, '2026-11-11', '2026-12-10']);
  assert.deepEqual([x.swi.length, x.swi[0][0], x.pluie[0][0]], [CARRES.carres.length, 1.02, 2.5]);
});

test('lecture : en-tête inattendu, fichier vide ou aucun carré du département refusés', async () => {
  await assert.rejects(extraire(['A;B;C', ligne(1, 2, '20261201', 1)], ['SWI'], [[1, 2]]), /en-tête inattendu/);
  await assert.rejects(extraire([ENTETE, ligne(5, 5, '20261201', 1)], ['SWI'], [[1, 2]]), /aucun carré/);
  await assert.rejects(extraire([], ['SWI'], [[1, 2]]), /vide/);
});

test('années et mois hors limites refusés sans rien télécharger', (t) => {
  const f = t.mock.method(globalThis, 'fetch', async () => { throw new Error('appel'); });
  const now = Date.parse('2026-12-30T08:00:00Z');
  for (const a of [null, '1990', '2027', '1995;', '../x']) assert.throws(() => sim2Mois(a, now), { statut: 400 });
  for (const m of [null, '2025-09', '2027-01', '2026-13', '202612']) assert.throws(() => sim2JoursDuMois(m, now), { statut: 400 });
  assert.equal(f.mock.callCount(), 0);
});

test('relecture : fichier gzip lu, puis 304 garde les valeurs et relit seulement', async (t) => {
  const [x, y] = CARRES.carres[CARRES.communes['22278']];
  const corps = gzipSync(`${[ENTETE, ...Array.from({ length: 5 }, (_, k) => ligne(x, y, jour(k), '1.020'))].join('\n')}\n`);
  const appels = [];
  t.mock.method(globalThis, 'fetch', async (url, o) => {
    appels.push({ url, ims: o.headers['If-Modified-Since'] });
    if (o.headers['If-Modified-Since']) return new Response(null, { status: 304 });
    return new Response(corps, { headers: { 'Last-Modified': 'Tue, 29 Dec 2026 08:03:21 GMT' } });
  });
  solsCommunes.vider();
  const a = await solsCommunes();
  assert.equal(appels[0].url, URL_SIM2);
  assert.equal(a.publie_le, '2026-12-29T08:03:21.000Z');
  assert.equal(a.jusqua, '2026-11-05');
  const i = a.communes['22278'];
  assert.deepEqual(a.swi[i], [1.02, 1.02, 1.02, 1.02, 1.02]);
  assert.ok(a.swi.every((s, k) => k === i || s.every((v) => v == null)));
  // Une heure plus tard : demande conditionnelle, 304, mêmes valeurs.
  t.mock.method(Date, 'now', () => Date.parse(a.lu_le) + 2 * 3600 * 1000);
  const b = await solsCommunes();
  assert.equal(appels.length, 2);
  assert.equal(appels[1].ims, 'Tue, 29 Dec 2026 08:03:21 GMT');
  assert.deepEqual(b.swi, a.swi);
  solsCommunes.vider();
});
