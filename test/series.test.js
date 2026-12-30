// Longues séries d'Eau 22 : lecture complète, derniers mois, corrections, pannes. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import api from '../api/commun.js';
import { compacte, debitsParJour, deplie, niveauxParJour, serieJournaliere } from '../lib/series.js';

const J = 86400000;
const NOW = Date.parse('2026-12-30T08:00:00Z');
const jour = (t) => new Date(t).toISOString().slice(0, 10);

// Hub'Eau simulé : une rivière et une nappe, 400 jours de mesures jusqu'à la veille.
function hubeau(t) {
  const etat = { panne: null, appels: [], debits: new Map(), direct: true };
  for (let k = 400; k >= 1; k--) etat.debits.set(jour(NOW - k * J), 1000 + k);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url); const p = u.searchParams;
    const rendre = (data) => Response.json({ count: data.length, next: null, data });
    if (u.pathname.endsWith('referentiel/stations')) return rendre([{ code_site: 'J1', type_station: 'STD', inutile: 1 }]);
    if (u.pathname.endsWith('niveaux_nappes/stations')) return rendre([{ code_bss: '0/PZ', nom_commune: 'X' }]);
    const depuis = p.get('date_debut_obs_elab') ?? p.get('date_debut_mesure');
    etat.appels.push([u.pathname.split('/').at(-1), depuis]);
    if (etat.panne?.(depuis, u)) return new Response('', { status: 404 });
    if (u.pathname.endsWith('chroniques_tr')) return rendre([{ date_mesure: '2026-12-30T01:00:00Z', niveau_eau_ngf: 5, profondeur_nappe: 2 }]);
    const lus = [...etat.debits].filter(([d]) => !depuis || d >= depuis);
    return rendre(lus.map(([d, v]) => (u.pathname.endsWith('obs_elab') ? { code_station: null, date_obs_elab: d, resultat_obs_elab: v } : { date_mesure: d, niveau_nappe_eau: v, profondeur_nappe: 1 })));
  });
  serieJournaliere.vider();
  t.after(serieJournaliere.vider);
  return etat;
}

test('débits : la série du site passe avant celle de ses stations, une case par jour', () => {
  const l = (c, d, v) => ({ code_station: c, date_obs_elab: d, resultat_obs_elab: v });
  const m = debitsParJour([l('A', '2026-01-01', 1), l('B', '2026-01-01', 2), l(null, '2026-01-01', 3), l('A', '2026-01-04', 4), l(null, '2026-01-04', null)]);
  const x = compacte(m, 1);
  assert.deepEqual(x, { debut: '2026-01-01', valeurs: [[3, null, null, 4]] });
  assert.deepEqual(deplie(x), new Map([['2026-01-01', [3]], ['2026-01-04', [4]]]));
  assert.deepEqual(deplie(compacte(new Map(), 1)), new Map());
});

test('nappes : moyenne du jour, profondeur manquante laissée nulle', () => {
  const l = (d, n, p) => ({ date_mesure: d, niveau_nappe_eau: n, profondeur_nappe: p });
  assert.deepEqual([...niveauxParJour([l('2026-01-01', 2, 4), l('2026-01-01', 4, null), l('2026-01-02', 1, null), l('2026-01-03', null, 3)])],
    [['2026-01-01', [3, 4]], ['2026-01-02', [1, null]]]);
});

test('tout une fois par semaine, sinon les derniers mois ; les corrections passent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const h = hubeau(t);
  const a = await serieJournaliere('debit', 'J1');
  assert.deepEqual(h.appels, [['obs_elab', null]]);
  assert.equal(a.valeurs[0].length, 400);
  await serieJournaliere('debit', 'J1');
  assert.equal(h.appels.length, 1, 'une heure au moins entre deux lectures');

  // Le lendemain : une valeur récente corrigée, une retirée, une ancienne corrigée (vue seulement à la relecture complète).
  t.mock.timers.tick(J);
  h.debits.set('2026-12-01', 7); h.debits.delete('2026-12-02'); h.debits.set('2025-12-25', 9);
  const b = deplie(await serieJournaliere('debit', 'J1'));
  assert.deepEqual(h.appels.at(-1), ['obs_elab', jour(NOW + J - 120 * J)]);
  assert.deepEqual([b.get('2026-12-01'), b.has('2026-12-02'), b.get('2025-12-25'), b.size], [[7], false, [1000 + 370], 399]);

  // Une semaine après : relecture complète en panne, les derniers mois restent lus ; puis tout est relu.
  t.mock.timers.tick(7 * J);
  h.panne = (depuis) => !depuis;
  const c = await serieJournaliere('debit', 'J1');
  assert.equal(c.lu_le, new Date(Date.now()).toISOString());
  assert.equal(c.complet_le, a.complet_le);
  h.panne = null;
  t.mock.timers.tick(2 * 3600000);
  const d = await serieJournaliere('debit', 'J1');
  assert.deepEqual([d.complet_le, deplie(d).get('2025-12-25')], [d.lu_le, [9]]);

  // Source muette ou soudain vide : la lecture précédente reste, avec sa date.
  h.debits.clear();
  t.mock.timers.tick(2 * 3600000);
  assert.equal((await serieJournaliere('debit', 'J1')).lu_le, d.lu_le);
});

test('nappe : mesures en direct jointes ; illisibles, elles valent null', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const h = hubeau(t);
  const a = await serieJournaliere('nappe', '0/PZ');
  assert.deepEqual(a.direct, [['2026-12-30T01:00:00Z', 5, 2]]);
  assert.deepEqual(h.appels.at(-1), ['chroniques_tr', '2026-12-19']);
  assert.equal(a.valeurs.length, 2);
  h.panne = (_, u) => u.pathname.endsWith('chroniques_tr');
  t.mock.timers.tick(2 * 3600000);
  assert.equal((await serieJournaliere('nappe', '0/PZ')).direct, null);
});

test('adresse : station hors du département ou type inconnu refusés, rien d’autre demandé à Hub’Eau', async (t) => {
  const h = hubeau(t);
  const appeler = async (query) => {
    const r = { entetes: {}, setHeader(k, v) { this.entetes[k] = v; }, end(x) { this.corps = JSON.parse(x); } };
    await api({ method: 'GET', url: '/', query }, r);
    return r;
  };
  assert.equal((await appeler({ quoi: 'serie', type: 'debit', code: 'K9' })).statusCode, 404);
  assert.equal((await appeler({ quoi: 'serie', type: 'autre', code: 'J1' })).statusCode, 400);
  assert.equal((await appeler({ quoi: 'sim2-mois', annee: '1800' })).statusCode, 400);
  assert.equal(h.appels.length, 0);
  const ok = await appeler({ quoi: 'serie', type: 'debit', code: 'J1' });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.corps.valeurs[0].length, 400);
  assert.deepEqual((await appeler({ quoi: 'series-stations' })).corps.rivieres[0].inutile, undefined);
});
