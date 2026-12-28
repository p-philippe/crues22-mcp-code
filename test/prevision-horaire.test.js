// Prévision horaire expérimentale : fonctions pures, parité avec Python (hors réseau).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluerArbre } from '../lib/arbres.js';
import {
  MODELE, classeFourchette, codesCalcules, hauteursHoraires, parsePluiePrevue, pluieBassin, pointsUtiles, predire, prevoirStation,
  sommets, urlPluiePrevue, variables,
} from '../lib/prevision_horaire.js';

const H = 3600 * 1000;
const CAS = JSON.parse(readFileSync(new URL('./donnees/prevision_horaire_cas.json', import.meta.url)));

test('arbre : seuil, valeur manquante selon LightGBM', () => {
  // nœud 0 : x0 <= 1 ? feuille 1 : feuille 2 ; manquante → côté par défaut (droite)
  const a = { f: [0, -1, -1], t: [1, 0, 0], l: [1, -1, -1], r: [2, -1, -1], m: [1, 0, 0], d: [0, 0, 0], v: [0, 10, 20] };
  assert.equal(evaluerArbre(a, [0.5]), 10);
  assert.equal(evaluerArbre(a, [1]), 10);
  assert.equal(evaluerArbre(a, [2]), 20);
  assert.equal(evaluerArbre(a, [Number.NaN]), 20);
  // manquante lue comme 0 (missing_type None)
  assert.equal(evaluerArbre({ ...a, m: [0, 0, 0] }, [Number.NaN]), 10);
});

test('hauteurs à l’heure ronde : interpolation et trous', () => {
  const p = (iso, v) => ({ date: iso, valeur: v });
  const h = hauteursHoraires([p('2026-01-01T00:30:00Z', 1), p('2026-01-01T01:30:00Z', 2), p('2026-01-01T20:00:00Z', 2.5)]);
  assert.equal(h.get(Date.parse('2026-01-01T01:00:00Z')), 1.5);
  // 18 h 30 entre deux mesures qui diffèrent de 50 cm : heures sans valeur
  assert.equal(h.has(Date.parse('2026-01-01T10:00:00Z')), false);
  // écart de 30 h, hauteur stable (1 cm) : interpolée
  const s = hauteursHoraires([p('2026-01-01T00:00:00Z', 1), p('2026-01-02T06:00:00Z', 1.01)]);
  assert.ok(Math.abs(s.get(Date.parse('2026-01-01T15:00:00Z')) - 1.005) < 1e-9);
});

test('pluie du bassin : poids renormalisés sur les postes qui ont mesuré', () => {
  const cfg = { points: [[1, [['A', 1], ['B', 3]]], [1, [['C', 1]]]] };
  const t = Date.parse('2026-01-01T05:00:00Z');
  const m = new Map([['A', new Map([[t, 4]])], ['B', new Map([[t, 0]])], ['C', new Map([[t, 2]])]]);
  assert.equal(pluieBassin(cfg, m, t), (1 + 2) / 2);
  m.delete('B');
  assert.equal(pluieBassin(cfg, m, t), (4 + 2) / 2);
  m.delete('C'); // moitié du poids sans valeur : pas plus de la moitié → aucune pluie
  assert.equal(pluieBassin(cfg, m, t), null);
});

test('pluie prévue Open-Meteo : un objet par point, heures en temps Unix', () => {
  const pts = [[48, -3], [48.1, -3]];
  const j = [{ hourly: { time: [3600, 7200], precipitation: [0.5, null] } }, { hourly: { time: [3600], precipitation: [1] } }];
  const r = parsePluiePrevue(j, pts);
  assert.equal(r[0].get(3600 * 1000), 0.5);
  assert.equal(r[0].has(7200 * 1000), false);
  assert.throws(() => parsePluiePrevue([j[0]], pts), /nombre de points/);
});

test('classe de la fourchette : pluie prévue sur 48 h, montée prévue', () => {
  assert.equal(classeFourchette(0, 0), 0);
  assert.equal(classeFourchette(6, 0), 1);
  assert.equal(classeFourchette(20, 0.2), 3);
  assert.equal(classeFourchette(40, 0.5), 3);
  assert.equal(classeFourchette(Number.NaN, 0), 0);
});

test('modèle exporté : 16 stations calculées par défaut, les 11 de Vigicrues sur demande, 3 quantiles', () => {
  assert.equal(Object.keys(MODELE.stations).length, 27);
  assert.equal(codesCalcules().length, 16);
  assert.equal(codesCalcules(true).length, 27);
  assert.deepEqual(Object.keys(MODELE.quantiles).sort(), ['q10', 'q50', 'q90']);
  for (const code of ['J110301001', 'J151301001', 'J540212001']) {
    assert.equal(MODELE.stations[code].vigicrues, true);
    assert.ok(!codesCalcules().includes(code));
  }
  // Pluie prévue : seuls les points utiles sont lus (moins d'appels Open-Meteo par défaut).
  const p16 = pointsUtiles(codesCalcules());
  assert.ok(p16.length < pointsUtiles(codesCalcules(true)).length);
  assert.equal(pointsUtiles(codesCalcules(true)).length, MODELE.points_prevus.length);
  assert.ok(urlPluiePrevue(p16.map((i) => MODELE.points_prevus[i])).split('latitude=')[1].split('&')[0].split('%2C').length === p16.length);
});

for (const c of CAS.cas) {
  test(`parité Python ↔ JS : ${c.code} émise ${c.t0}`, () => {
    const t0 = Date.parse(c.t0);
    const mesures = new Map(Object.entries(c.mesures).map(([id, l]) => [id, new Map(l.map(([t, v]) => [Date.parse(t), v]))]));
    const prevus = MODELE.points_prevus.map(() => new Map());
    for (const [i] of MODELE.stations[c.code].prevus) c.pluie_prevue.forEach((v, k) => prevus[i].set(t0 + (k + 1) * H, v));
    const h = hauteursHoraires(c.serie);
    const r = new Map(); const rf = new Map();
    for (let k = 0; k < 72; k++) r.set(t0 - k * H, pluieBassin(MODELE.stations[c.code].pluie, mesures, t0 - k * H));
    c.pluie_prevue.forEach((v, k) => rf.set(t0 + (k + 1) * H, v));
    const lignes = variables(MODELE.stations[c.code], t0, h, r, rf);
    for (const [nom, attendu] of Object.entries(c.variables)) {
      const v = lignes[0][nom];
      if (attendu == null) assert.ok(Number.isNaN(v) || v == null, nom);
      else assert.ok(Math.abs(v - attendu) < 1e-6, `${nom} : ${v} au lieu de ${attendu}`);
    }
    const ech = predire(lignes);
    c.attendu.forEach((e, i) => {
      for (const k of ['basse', 'centrale', 'haute']) assert.ok(Math.abs(ech[i][k] - e[k]) < 1e-6, `${k} à ${e.h} h : ${ech[i][k]} au lieu de ${e[k]}`);
    });
    // Station complète (lecture des séries, courbe heure par heure)
    const p = prevoirStation(c.code, c.serie, null, mesures, prevus, t0 + 30 * 60 * 1000);
    assert.equal(p.etat, 'prevision');
    assert.equal(p.emission, c.t0.replace('.000Z', 'Z'));
    assert.equal(p.points.length, 48);
    assert.ok(p.points.every((x) => x.basse <= x.centrale && x.centrale <= x.haute));
    const s = sommets(p.points);
    assert.ok(s.haute.m >= s.centrale.m);
  });
}

test('pas de prévision sans hauteur récente', () => {
  const code = codesCalcules()[0];
  const vieux = [{ date: '2026-01-01T00:00:00Z', valeur: 1 }, { date: '2026-01-01T01:00:00Z', valeur: 1 }];
  const p = prevoirStation(code, vieux, null, new Map(), [], Date.parse('2026-01-02T00:00:00Z'));
  assert.equal(p.etat, 'hauteur_ancienne');
  assert.equal(prevoirStation(code, [], null, new Map(), [], Date.now()).etat, 'sans_hauteur');
});

test('outil get_prevision_horaire déclaré, lecture prudente', async () => {
  const { TOOLS } = await import('../lib/tools.js');
  const t = TOOLS.find((x) => x.name === 'get_prevision_horaire');
  assert.ok(t);
  assert.match(t.description, /pas une prévision Vigicrues/);
  assert.equal(t.inputSchema.properties.avec_stations_vigicrues.type, 'boolean');
  assert.equal(t.annotations.readOnlyHint, true);
});

test('fiche de station : sommets et seuil atteint, motif sinon', async () => {
  const { presenterStation } = await import('../lib/prevision_horaire.js');
  const code = Object.keys(MODELE.stations)[0];
  const points = [{ date: '2026-01-01T01:00Z', basse: 1, centrale: 1.2, haute: 1.5 }, { date: '2026-01-01T02:00Z', basse: 1.1, centrale: 1.3, haute: 1.4 }];
  const r = presenterStation({ code, etat: 'prevision', emission: '2026-01-01T00:00Z', hauteur_depart_m: 1, points }, { nom: 'X', seuils_m: { s1: 1.25, s2: 2, s3: 3 } });
  assert.equal(r.statut, 'experimentale_crues22');
  assert.equal(r.station_prevue_par_vigicrues, undefined);
  const vig = presenterStation({ code: 'J151301001', etat: 'prevision', emission: '2026-01-01T00:00Z', hauteur_depart_m: 1, points }, { nom: 'Y' });
  assert.equal(vig.station_prevue_par_vigicrues, true);
  assert.equal(r.plus_haute.centrale.m, 1.3);
  assert.equal(r.plus_haute.haute.m, 1.5);
  const v = presenterStation({ code, etat: 'hauteur_ancienne', motif: 'm' }, { nom: 'X' });
  assert.deepEqual([v.etat, v.motif, v.points], ['hauteur_ancienne', 'm', undefined]);
});
