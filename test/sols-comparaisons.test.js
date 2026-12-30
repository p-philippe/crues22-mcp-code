// Lecture commune /commun/sols-comparaisons.json : Eau 22 et Ruissellement 22
// repris avec leur date, une source en panne dite sans cacher l'autre. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lireEau22, lireRuissellement, solsComparaisons } from '../lib/eau22.js';

const NOW = Date.parse('2026-12-29T18:30:00Z');
const EAU22 = {
  version: 1, date: '2026-12-28', pluie_provisoire_apres: null, departement: {}, rivieres: {}, nappes: {}, ruisseaux: [],
  communes: {
    22002: { nom: 'Andel', sol_30j_indice: { valeur: 0.55, normale: 0.78, rang: 'bas' } },
    22999: { nom: 'Sans sol' },
  },
};
const RUISS = { valeur: 0.37, date: '2026-12-29', jusqua: NOW - 30 * 60000, mesures: '2026-12-27', poste: 'Saint-Brieuc–Trémuson' };

function sources(t, { eau = true, ruiss = true } = {}) {
  lireEau22.vider(); lireRuissellement.vider();
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.startsWith('https://eau22.vercel.app/etat.json')) return eau ? Response.json(EAU22) : new Response('', { status: 404 });
    if (u.startsWith('https://ruissellement22.vercel.app/api/sols')) return ruiss ? Response.json(RUISS) : new Response('', { status: 404 });
    throw new Error(`inattendu : ${u}`);
  });
}

test('sols comparés : saison par commune et hivers à Saint-Brieuc, avec leurs dates', async (t) => {
  sources(t);
  const r = await solsComparaisons(NOW);
  assert.equal(r.face_a_la_saison.nom, 'Sols face à la saison');
  assert.equal(r.face_a_la_saison.donnees_au, '2026-12-28');
  assert.deepEqual(r.face_a_la_saison.communes, { 22002: { valeur: 0.55, normale: 0.78, rang: 'bas' } });
  assert.equal(r.face_aux_hivers.nom, 'Sols face aux hivers');
  assert.equal(r.face_aux_hivers.code_insee, '22278');
  assert.equal(r.face_aux_hivers.etat, 'plutôt sec');
  assert.equal(r.face_aux_hivers.mesures_jusqu_au, '2026-12-27');
  assert.equal(r.face_aux_hivers.avertissement, undefined);
  assert.ok(r.etats_des_sols.attention);
});

test('sols comparés : une source en panne est dite, l’autre reste ; les deux en panne : erreur', async (t) => {
  sources(t, { ruiss: false });
  const r = await solsComparaisons(NOW);
  assert.match(r.face_aux_hivers.erreur, /ruissellement22/);
  assert.equal(r.face_a_la_saison.donnees_au, '2026-12-28');
  sources(t, { eau: false, ruiss: false });
  await assert.rejects(solsComparaisons(NOW), /eau22.*ruissellement22/s);
  lireEau22.vider(); lireRuissellement.vider();
});
