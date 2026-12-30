// Réponses tirées d'Eau 22 et de Ruissellement 22, sources simulées.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reponseRuissellement, reponseSecheresse, reponseSols } from '../lib/eau22.js';

const NOW = Date.parse('2026-12-29T14:00:00Z');
const m = (rang) => ({ valeur: 1, normale: 2, rang });
const D = {
  version: 1, date: '2026-12-28', date_rivieres: '2026-12-28', date_ruisseaux: '2026-11-23', restrictions_lues_avec: '2026-12-29', pluie_provisoire_apres: null,
  departement: { pluie_30j_pct_normale: 77, pluie_12mois_pct_normale: 96, sols_secs_pct: 43 },
  communes: {
    22278: { nom: 'Saint-Brieuc', sol_30j_indice: m('normal'), restrictions: { robinet: 'alerte', riviere: 'crise', nappe: null }, riviere_proche: 'R1', nappe_proche: 'N1' },
    22281: { nom: 'Saint-Carné', sol_30j_indice: m('bas'), restrictions: { robinet: 'aucune', riviere: 'crise', nappe: null }, riviere_proche: 'R1', nappe_proche: 'N1' },
  },
  rivieres: { R1: { nom: 'A', rang: 'bas' }, R2: { nom: 'B', rang: null, sous_barrage: true } },
  nappes: { N1: { nom: 'C', niveau_m: 237.11, normale_m: 244, dernier_niveau_m: 242.42, mesure_le: '2026-12-21', rang: 'très bas', dans_3_mois: { selon_la_pluie: { normale: { etat: 'incertaine' } } } }, N2: { nom: 'D', rang: 'normal', dans_3_mois: null } },
  ruisseaux: [{ nom: 'x', etat: 'coule' }, { nom: 'y', etat: 'à sec' }],
};

test('sécheresse : département, comptes sans les stations sous barrage', () => {
  const r = reponseSecheresse(D, {}, NOW);
  assert.equal(r.resume.rivieres_basses, '1 sur 1');
  assert.equal(r.resume.nappes_basses, '1 sur 2');
  // La moyenne sur 30 jours ne se fait pas passer pour la dernière mesure.
  assert.equal(r.nappes[0].niveau_moyen_30j_m, 237.11);
  assert.equal(r.nappes[0].dernier_niveau_m, 242.42);
  assert.ok(!('niveau_m' in r.nappes[0]));
  assert.equal(r.nappes[1].dernier_niveau_m, null);
  assert.deepEqual(r.resume.communes_par_restriction.nappe, { 'non renseigné': 2 });
  assert.equal(r.resume.sols_plus_secs_que_la_saison_pct, 43);
  assert.deepEqual(r.ruisseaux_arretes.map((x) => x.nom), ['y']);
  assert.equal(r.etat, undefined);
});

test('sécheresse : commune par nom ou code, inconnue ou ambiguë dite, retard dit', () => {
  const r = reponseSecheresse(D, { commune: 'saint brieuc' }, NOW + 30 * 3600000);
  assert.equal(r.commune.restrictions.robinet, 'alerte');
  assert.equal(r.commune.nappe_la_plus_proche.nom, 'C');
  assert.match(r.avertissement, /en retard/);
  assert.equal(reponseSecheresse(D, { commune: '22281' }, NOW).commune.nom, 'Saint-Carné');
  assert.throws(() => reponseSecheresse(D, { commune: 'Saint' }, NOW), /ambiguë/);
  assert.throws(() => reponseSecheresse(D, { commune: 'Brest' }, NOW), /inconnue/);
});

test('ruissellement : 48 h à venir, prévision trouée dite indisponible', () => {
  const time = Array.from({ length: 96 }, (_, i) => NOW / 1000 + (i - 24) * 3600);
  const precipitation = time.map((_, i) => (i === 30 ? 7 : 0.5));
  const sols = { valeur: 0.37, jusqua: NOW, mesures: '2026-12-27', poste: 'P', indice: 0.88 };
  const r = reponseRuissellement(sols, { lu_le: 'x', ville: { hourly: { time, precipitation } } }, NOW);
  assert.equal(r.sols.etat_face_aux_hivers, 'plutôt sec');
  assert.deepEqual(r.pluie_prevue_48h.heure_la_plus_forte, { fin: '2026-12-29T20:00:00.000Z', mm: 7 });
  assert.equal(r.pluie_prevue_48h.total_mm, 30.5);
  precipitation[40] = null;
  assert.equal(reponseRuissellement(sols, { ville: { hourly: { time, precipitation } } }, NOW).pluie_prevue_48h.etat, 'indisponible');
  assert.equal(reponseRuissellement(sols, null, NOW).pluie_prevue_48h.etat, 'indisponible');
});

test('sols : un seul indice, daté, avec son mot ; jour vide jamais comblé', () => {
  const jours = Array.from({ length: 10 }, (_, i) => `2026-12-${19 + i}`);
  const sols = { jusqua: '2026-12-28', publie_le: 'x', source: 's', jours, swi: [[...Array(9).fill(0.9), 1], [...Array(9).fill(0.6), null]], communes: { 22278: 0, 22281: 1 } };
  const c = (commune, now = NOW) => reponseSols(sols, D, { commune }, now).commune;
  assert.deepEqual(c('Saint-Brieuc').sol, { indice: 1, etat: 'plein', jour: '2026-12-28', evolution_7_jours: 0.1 });
  assert.equal(c('Saint-Brieuc').pour_la_saison.rang, 'normal');
  assert.deepEqual([c('22281').sol.indice, c('22281').sol.jour], [0.6, '2026-12-27']);
  assert.match(c('Saint-Brieuc', NOW + 3 * 86400000).sol.avertissement, /depuis 4 jours/);
  const d = reponseSols(sols, null, {}, NOW).departement;
  assert.equal(d.communes_par_etat.plein, 1);
  assert.equal(d.communes_sans_valeur, 1);
  assert.equal(d.pour_la_saison.etat, 'indisponible');
  assert.throws(() => reponseSols(sols, null, { commune: 'Saint-Brieuc' }, NOW), /Eau 22/);
});
