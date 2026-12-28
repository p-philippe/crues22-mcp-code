// Archive des prévisions Vigicrues et du site (lib/archive_vigicrues.js,
// scripts/archive-vigicrues.js) : tout hors réseau.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  CODES, FENETRE_NOUVELLE_H, TAILLE_MAX_ENTREE, bilan, couper, decoder, encoder, hauteursVigicrues, heuresRondes,
  lancerArchive, modeleAuMemeInstant, paquets, productionsRecentes, relever,
} from '../lib/archive_vigicrues.js';
import { MODELE, prevoirStation } from '../lib/prevision_horaire.js';
import { assemblerPrevision, parseSerie } from '../lib/previsions_vigicrues.js';
import { ajouterReleve, heuresAMesurer } from '../scripts/archive-vigicrues.js';

const H = 3600 * 1000;
const FIXTURE = JSON.parse(readFileSync(new URL('./donnees/vigicrues_previsions.json', import.meta.url)));
const CAS = JSON.parse(readFileSync(new URL('./donnees/prevision_horaire_cas.json', import.meta.url)));
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

// Prévision Vigicrues réelle par sa forme (fixture), produite à `production`.
function vigicrues(code, production, now) {
  const rep = structuredClone(FIXTURE.H);
  rep.Simul.CdStationHydro = code;
  rep.Simul.DtProdSimul = production;
  return assemblerPrevision(code, parseSerie({ status: 200, corps: rep }, 'H'), null, now);
}

test('heuresRondes : heures postérieures à la production, interpolées, bornes absentes gardées nulles', () => {
  const serie = { points: [
    { date: '2026-12-10T04:00:00Z', basse: 0.8, centrale: 1, haute: 1.2 },
    { date: '2026-12-10T06:00:00Z', basse: 1, centrale: 1.2, haute: 1.4 },
    { date: '2026-12-10T07:30:00Z', basse: null, centrale: 1.5, haute: 1.7 },
    // Trou de plus de 3 h : aucune heure inventée entre les deux.
    { date: '2026-12-10T12:00:00Z', basse: 1, centrale: 1.1, haute: 1.2 },
  ] };
  const h = heuresRondes(serie, '2026-12-10T05:30:00Z');
  assert.deepEqual(h, [
    ['2026-12-10T06:00:00Z', 1, 1.2, 1.4],
    ['2026-12-10T07:00:00Z', null, 1.4, 1.6],
    ['2026-12-10T12:00:00Z', 1, 1.1, 1.2],
  ]);
  assert.deepEqual(heuresRondes({ points: [] }, '2026-12-10T05:30:00Z'), []);
});

test('productionsRecentes : seulement les prévisions en cours publiées depuis moins de 3 h', () => {
  const now = Date.parse('2026-12-10T07:00:00Z');
  const p = {
    J151301001: vigicrues('J151301001', '2026-12-10T05:30:00+00:00', now),
    J171171001: vigicrues('J171171001', '2026-12-10T02:00:00+00:00', now),
    J180301001: { code: 'J180301001', statut: 'aucune_prevision_en_cours' },
    J203401001: { code: 'J203401001', statut: 'indisponible' },
  };
  const r = productionsRecentes(p, now);
  assert.equal(FENETRE_NOUVELLE_H, 3);
  assert.deepEqual(r.map((x) => x.code), ['J151301001']);
  assert.equal(r[0].production, '2026-12-10T05:30:00Z');
  assert.match(r[0].commentaire, /9 chances sur 10/);
  assert.ok(r[0].vigicrues.length > 0);
  assert.ok(r[0].vigicrues.every(([d]) => Date.parse(d) > Date.parse(r[0].production)));
});

test('modeleAuMemeInstant : rien de ce qui est mesuré après la production n’entre dans le calcul', () => {
  const c = CAS.cas[0];
  const t0 = Date.parse(c.t0);
  const production = iso(t0 + 30 * 60 * 1000);
  const mesures = new Map(Object.entries(c.mesures).map(([id, l]) => [id, new Map(l.map(([t, v]) => [Date.parse(t), v]))]));
  const prevus = MODELE.points_prevus.map(() => new Map());
  for (const [i] of MODELE.stations[c.code].prevus) c.pluie_prevue.forEach((v, k) => prevus[i].set(t0 + (k + 1) * H, v));
  const attendu = prevoirStation(c.code, c.serie, null, mesures, prevus, Date.parse(production));
  assert.equal(attendu.etat, 'prevision');
  // Mesures arrivées après la production : une hauteur de 5 m et 50 mm de pluie.
  const serieFuture = [...c.serie, { date: iso(t0 + 2 * H), valeur: 5 }, { date: iso(t0 + 3 * H), valeur: 5.2 }];
  const mesuresFutures = new Map([...mesures].map(([id, m]) => [id, new Map([...m, [t0 + 2 * H, 50], [t0 + 3 * H, 50]])]));
  const p = modeleAuMemeInstant(c.code, production, { series: { [c.code]: serieFuture }, mesures: mesuresFutures, prevus });
  assert.equal(p.etat, 'prevision');
  assert.equal(p.emission, attendu.emission);
  assert.deepEqual(p.points, attendu.points.map((x) => [x.date, x.basse, x.centrale, x.haute]));
  assert.equal(couper(serieFuture, Date.parse(production)).length, c.serie.length);
  // Station hors du modèle, ou entrées indisponibles : dit, jamais inventé.
  assert.equal(modeleAuMemeInstant('X000000000', production, {}).etat, 'hors_modele');
  assert.equal(modeleAuMemeInstant(c.code, production, { erreur: 'pluie mesurée indisponible' }).etat, 'indisponible');
});

test('hauteursVigicrues : hauteur seule, station en panne sautée sans bloquer les autres', async () => {
  const now = Date.parse('2026-12-10T07:00:00Z');
  const urls = [];
  const lire = async (url) => {
    urls.push(url);
    if (url.includes('J171171001')) throw new Error('délai dépassé');
    const rep = structuredClone(FIXTURE.H);
    rep.Simul.DtProdSimul = '2026-12-10T05:30:00+00:00';
    return { status: 200, corps: rep };
  };
  const r = await hauteursVigicrues(['J151301001', 'J171171001'], { now, lire });
  assert.ok(urls.every((u) => u.includes('GrdSimul=H')));
  assert.equal(r.J151301001.statut, 'prevision_en_cours');
  assert.equal(r.J171171001.statut, 'indisponible');
  assert.deepEqual(productionsRecentes(r, now).map((x) => x.code), ['J151301001']);
});

test('relever : sans production récente, ni pluie ni hauteurs lues', async () => {
  let lues = 0;
  const r = await relever({
    now: Date.parse('2026-12-27T12:00:00Z'),
    lireVigicrues: async (codes) => { assert.deepEqual(codes, CODES); return Object.fromEntries(codes.map((c) => [c, { code: c, statut: 'aucune_prevision_en_cours' }])); },
    entrees: async () => { lues += 1; return {}; },
  });
  assert.deepEqual(r.productions, []);
  assert.equal(lues, 0);
  assert.equal(CODES.length, 27);
});

test('relever puis lancerArchive : un envoi GitHub par paquet, rien sans production', async () => {
  const now = Date.parse('2026-12-10T07:00:00Z');
  const releve = () => relever({
    now,
    lireVigicrues: async () => ({ J151301001: vigicrues('J151301001', '2026-12-10T05:30:00+00:00', now) }),
    entrees: async () => ({ erreur: 'pluie mesurée indisponible (essai)' }),
  });
  const r = await releve();
  assert.equal(r.productions.length, 1);
  assert.ok(['hors_modele', 'indisponible'].includes(r.productions[0].modele.etat));
  const envois = [];
  const ok = await lancerArchive({ now, releve, envoyer: async (d) => { envois.push(decoder(d)); return { status: 200, corps: {} }; } });
  assert.equal(ok.status, 200);
  assert.equal(ok.corps.lance, true);
  assert.equal(envois.length, 1);
  assert.equal(envois[0].productions[0].code, 'J151301001');
  const rien = await lancerArchive({ now, releve: async () => ({ productions: [] }), envoyer: async () => assert.fail('aucun envoi attendu') });
  assert.equal(rien.corps.lance, false);
  const refus = await lancerArchive({ now, releve, envoyer: async () => ({ status: 502, corps: { erreur: 'GitHub a refusé (HTTP 401)' } }) });
  assert.equal(refus.status, 502);
  const panne = await lancerArchive({ now, releve: async () => { throw new Error('Vigicrues injoignable'); } });
  assert.equal(panne.status, 502);
});

test('paquets : chaque envoi tient dans la limite de GitHub, rien de perdu', () => {
  // Onze stations réelles tiennent en moins de 2 000 caractères ; ici, des
  // valeurs au hasard (peu compressibles) pour forcer plusieurs envois.
  const pts = () => Array.from({ length: 72 }, (_, k) => [iso(Date.parse('2026-12-10T06:00:00Z') + k * H), Math.random(), Math.random(), Math.random()]);
  const productions = Array.from({ length: 60 }, (_, i) => ({ code: `J${i}`, production: '2026-12-10T05:30:00Z', commentaire: 'x', vigicrues: pts(), modele: { etat: 'prevision', points: pts().slice(0, 48) } }));
  const r = { v: 1, releve_le: '2026-12-10T07:00:00Z', productions };
  const p = paquets(r);
  assert.ok(p.length > 1);
  assert.ok(p.every((x) => x.length <= TAILLE_MAX_ENTREE));
  assert.deepEqual(p.flatMap((x) => decoder(x).productions.map((y) => y.code)), productions.map((y) => y.code));
  assert.deepEqual(decoder(encoder(r)), r);
});

test('ajouterReleve : la première version d’une production reste, jamais réécrite', () => {
  const productions = []; const previsions = [];
  const releve = (c) => ({ releve_le: '2026-12-10T07:25:00Z', productions: [{
    code: 'J151301001', production: '2026-12-10T05:30:00Z', commentaire: 'c',
    vigicrues: [['2026-12-10T06:00:00Z', 1, c, 1.4], ['2026-12-10T07:00:00Z', 1.1, c, 1.5]],
    modele: { etat: 'prevision', emission: '2026-12-10T05:00:00Z', points: [['2026-12-10T06:00:00Z', 0.9, 1.1, 1.3]] },
  }] });
  assert.equal(ajouterReleve(productions, previsions, releve(1.2)), 1);
  assert.equal(ajouterReleve(productions, previsions, releve(9)), 0);
  assert.equal(productions.length, 1);
  assert.deepEqual(productions[0].modele, { etat: 'prevision', emission: '2026-12-10T05:00:00Z' });
  assert.deepEqual(previsions.map((p) => [p.source, p.echeance_h, p.centrale]), [['vigicrues', 0.5, 1.2], ['vigicrues', 1.5, 1.2], ['modele', 0.5, 1.1]]);
  // Hauteurs à lire : heures prévues passées et heure de production.
  const now = Date.parse('2026-12-10T09:00:00Z');
  const h = heuresAMesurer(productions, previsions, [], now);
  assert.deepEqual([...h.get('J151301001')].sort(), ['2026-12-10T05:00:00Z', '2026-12-10T06:00:00Z', '2026-12-10T07:00:00Z']);
  // Une heure lue depuis longtemps n'est plus relue.
  const tard = Date.parse('2026-12-20T09:00:00Z');
  const lues = ['05', '06', '07'].map((x) => ({ code: 'J151301001', date: `2026-12-10T${x}:00:00Z`, hauteur_m: '1' }));
  assert.equal(heuresAMesurer(productions, previsions, lues, tard).size, 0);
});

test('bilan : mêmes heures pour les deux, fourchette, écart, biais, montées et pic', () => {
  const prod = '2026-12-10T05:30:00Z';
  const prevs = [];
  const mesures = new Map([['A|2026-12-10T05:00:00Z', 1]]);
  for (let k = 1; k <= 12; k++) {
    const date = iso(Date.parse('2026-12-10T05:00:00Z') + k * H);
    const m = 1 + 0.05 * k;
    mesures.set(`A|${date}`, m);
    prevs.push({ source: 'vigicrues', code: 'A', production: prod, date, echeance_h: k - 0.5, basse: m + 0.05, centrale: m + 0.1, haute: m + 0.2 });
    prevs.push({ source: 'modele', code: 'A', production: prod, date, echeance_h: k - 0.5, basse: m - 0.1, centrale: m - 0.02, haute: m + 0.1 });
  }
  // Heure sans prévision du site : comptée pour Vigicrues seul, pas dans la comparaison.
  const seule = iso(Date.parse('2026-12-10T05:00:00Z') + 13 * H);
  mesures.set(`A|${seule}`, 1.7);
  prevs.push({ source: 'vigicrues', code: 'A', production: prod, date: seule, echeance_h: 12.5, basse: 1.6, centrale: 1.7, haute: 1.8 });
  const b = bilan(prevs, mesures, [{ code: 'A', production: prod }], Date.parse('2026-12-11T00:00:00Z'));
  assert.equal(b.productions_comparees, 1);
  assert.match(b.avertissement, /Trop peu/);
  assert.equal(b.comparaison.n_heures, 12);
  assert.deepEqual(b.comparaison.ensemble.vigicrues, { n: 12, dans_fourchette_pct: 0, au_dessus_fourchette_pct: 0, ecart_moyen_cm: 10, biais_cm: 10 });
  assert.deepEqual(b.comparaison.ensemble.modele, { n: 12, dans_fourchette_pct: 100, au_dessus_fourchette_pct: 0, ecart_moyen_cm: 2, biais_cm: -2 });
  assert.deepEqual(Object.keys(b.comparaison.par_echeance.vigicrues), ['1 à 6 h', '7 à 12 h']);
  // Montée d'au moins 25 cm depuis l'heure de production : à partir de k = 5.
  assert.equal(b.comparaison.pendant_les_montees.vigicrues.n, 8);
  assert.deepEqual(b.comparaison.pics, [{
    code: 'A', production: prod, mesure: { m: 1.6, date: '2026-12-10T17:00:00Z' },
    vigicrues: { m: 1.7, date: '2026-12-10T17:00:00Z' }, modele: { m: 1.58, date: '2026-12-10T17:00:00Z' },
  }]);
  assert.equal(b.vigicrues_toutes_productions.ensemble.n, 13);
});
