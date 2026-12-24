// Météo, sols, marées, bulletin local, évolutions à surveiller, plans de
// prévention et webcams : tests hors réseau (node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SECTEURS, conditionsLittoral, etatSol, lireMeteo, manquesMeteo, resoudreSecteur, resumeSecteur, solA, ventDeMer } from '../lib/meteo.js';
import { CALAGE_PERROS, PORTS, concordance, extremaModele, lireMarees, parseExtrema, portDeduit } from '../lib/marees.js';
import { dateBulletin, lireBulletin } from '../lib/bulletin_spc.js';
import { REPERES, aSurveiller, heurePremierSeuil } from '../lib/surveillance.js';
import { PLANS, etablissementsDuPlan, fichePlan, merFacePlan, resoudrePlans, webcams } from '../lib/littoral.js';
import { handleRpc } from '../lib/rpc.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const H = 3600;

async function appeler(name, args = {}) {
  const r = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return r.result;
}

// Série horaire d'Open-Meteo (temps Unix) autour de NOW.
function serie(n, f) {
  const debut = NOW / 1000 - 24 * H;
  const time = Array.from({ length: n }, (_, i) => debut + i * H);
  return { time, valeurs: time.map(f) };
}

test('sol : indice pondéré des cinq tranches, jamais comblé', () => {
  const plein = Object.fromEntries(['0_to_1', '1_to_3', '3_to_9', '9_to_27', '27_to_81'].map((k) => [`soil_moisture_${k}cm`, [0.44]]));
  assert.equal(solA(plein, 0).indice_pct, 100);
  assert.equal(solA(plein, 0).etat, 'saturé');
  const sec = Object.fromEntries(Object.entries(plein).map(([k]) => [k, [0.1]]));
  assert.equal(solA(sec, 0).indice_pct, 0);
  const trou = { ...plein, soil_moisture_27_to_81cm: [null] };
  assert.equal(solA(trou, 0).indice_pct, null, 'une tranche manquante : pas d’indice');
  assert.equal(etatSol(76), 'très humide');
  assert.equal(etatSol(null), null);
});

test('météo : pluie passée et à venir, jours de Paris, rafale et pression sur 72 h', () => {
  const { time } = serie(6 * 24, () => 0);
  const meteo = {
    hourly: {
      time,
      precipitation: time.map((t) => (t * 1000 < NOW ? 1 : t * 1000 < NOW + 24 * H * 1000 ? 0.5 : 0)),
      wind_gusts_10m: time.map((t) => (t * 1000 === NOW + 30 * H * 1000 ? 95 : 40)),
      wind_direction_10m: time.map(() => 300),
      pressure_msl: time.map((t) => (t * 1000 === NOW + 40 * H * 1000 ? 988 : 1010)),
    },
    // Minuit à Paris (23 h UTC la veille) : 21, 22, 23, 24, 25 décembre.
    daily: { time: [0, 1, 2, 3, 4].map((i) => Date.parse('2026-12-20T23:00:00Z') / 1000 + i * 24 * H), precipitation_sum: [12, 30, 5, 0, 0] },
  };
  const z = resumeSecteur(SECTEURS[0], meteo, { hourly: { time } }, NOW);
  assert.equal(z.pluie.dernieres_12h_mm, 12);
  assert.equal(z.pluie.prochaines_24h_mm, 12);
  assert.deepEqual(z.pluie.par_jour.map((j) => j.date), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
  assert.equal(z.pluie.cumul_3_jours_mm, 47);
  assert.equal(z.vent.rafale_max_72h_kmh, 95);
  assert.equal(z.vent.vent_de_mer, true);
  assert.equal(z.pression.min_72h_hpa, 988);
  assert.equal(z.sol.indice_pct, null);
  assert.ok(ventDeMer(20) && ventDeMer(260) && !ventDeMer(180) && !ventDeMer(null));
  assert.equal(resoudreSecteur('blavet').id, 'loudeac');
  assert.equal(resoudreSecteur(''), null);
  assert.throws(() => resoudreSecteur('Paris'), /inconnu/);
});

test('météo : une pluie manquante n’est jamais lue comme 0 mm', () => {
  const { time } = serie(6 * 24, () => 0);
  const jours = [0, 1, 2].map((i) => Date.parse('2026-12-20T23:00:00Z') / 1000 + i * 24 * H);
  const resume = (precipitation, precipitation_sum, t = time) => resumeSecteur(SECTEURS[0], { hourly: { time: t, precipitation }, daily: { time: jours, precipitation_sum } }, null, NOW);

  const vide = resume(time.map(() => null), [null, null, null]);
  assert.equal(vide.pluie.prochaines_24h_mm, null);
  assert.equal(vide.pluie.prochaines_24h_heures_manquantes, 24);
  assert.equal(vide.pluie.cumul_3_jours_mm, null);
  assert.deepEqual(manquesMeteo([vide]), ['pluie prévue non lue ou incomplète (Saint-Brieuc)', 'humidité des sols non lue (Saint-Brieuc)', 'pression prévue non lue (Saint-Brieuc)']);

  // Quatre heures sans valeur : le cumul lu reste donné, le trou est dit.
  const trou = resume(time.map((x) => (x * 1000 >= NOW && x * 1000 < NOW + 4 * H * 1000 ? null : 1)), [20, null, 5]);
  assert.equal(trou.pluie.prochaines_24h_mm, 20);
  assert.equal(trou.pluie.prochaines_24h_heures_manquantes, 4);
  assert.equal(trou.pluie.cumul_3_jours_mm, 25);
  assert.equal(trou.pluie.cumul_3_jours_jours_manquants, 1);

  // Prévision périmée (toutes les heures passées) : rien à venir, pas le passé.
  const vieille = time.map((x) => x - 10 * 24 * H);
  assert.equal(resume(vieille.map(() => 1), [0, 0, 0], vieille).pluie.prochaines_24h_mm, null);
});

test('sols en panne : la pluie reste donnée, le manque est dit partout', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const m of [lireMeteo, lireMarees]) m.vider();
  t.after(() => { for (const m of [lireMeteo, lireMarees]) m.vider(); });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (u.hostname !== 'api.open-meteo.com' || u.searchParams.get('hourly').startsWith('soil')) return new Response('', { status: 404 });
    const { time } = serie(6 * 24, () => 0);
    const un = {
      hourly: { time, precipitation: time.map(() => 0.5), wind_gusts_10m: time.map(() => 30), wind_direction_10m: time.map(() => 200), pressure_msl: time.map(() => 1015) },
      daily: { time: [0, 1, 2].map((i) => Date.parse('2026-12-20T23:00:00Z') / 1000 + i * 24 * H), precipitation_sum: [12, 12, 12] },
    };
    return Response.json(SECTEURS.map(() => un));
  });
  const meteo = (await appeler('get_meteo', {})).structuredContent;
  assert.equal(meteo.secteurs[0].pluie.prochaines_24h_mm, 12);
  assert.equal(meteo.etat, 'partiel');
  assert.match(meteo.avertissement, /humidité des sols non lue \(tous les secteurs\)/);
  assert.ok(!('message' in meteo), 'pas de « ni forte pluie… » sur une lecture incomplète');

  const s = (await appeler('get_summary', {})).structuredContent;
  assert.equal(s.a_surveiller_72h.etat, 'partiel');
  assert.match(s.verdict, /humidité des sols non lue/);
  assert.ok(s.aide_decision.a_confirmer.includes('a_surveiller_72h'));
});

test('à surveiller : pluie sur sol très humide, forte pluie, cumul, mer, dépression', () => {
  const sec = (nom, mm, sol) => ({ nom, cours_eau: ['X'], pluie: { par_jour: mm.map((v, i) => ({ date: `2026-12-2${1 + i}`, mm: v })) }, sol: { indice_pct: sol }, pression: { min_72h_hpa: 1010, a: '2026-12-22T00:00:00Z' } });
  const e = aSurveiller({ secteurs: [sec('A', [16, 0, 0], 80), sec('B', [26, 0, 0], 50), sec('C', [14, 14, 14], 50), sec('D', [10, 0, 0], 80)], pleines_mers: [] }, NOW);
  assert.deepEqual(e.map((x) => [x.secteur, x.motifs, x.niveau]), [
    ['A', ['pluie_sur_sol_tres_humide'], 'fort'],
    ['B', ['forte_pluie'], 'fort'],
    ['C', ['cumul_3_jours'], 'moyen'],
  ]);
  const pm = (h, o) => ({ port: 'Perros-Guirec', a: new Date(NOW + h * H * 1000).toISOString(), cote_m_ngf: 5, ...o });
  const mer = aSurveiller({ secteurs: [], pleines_mers: [
    pm(-1, { coefficient: 110 }), // passée : ignorée
    pm(3, { coefficient: 98, surcote_barometrique_cm: 5 }),
    pm(15, { coefficient: 85, surcote_barometrique_cm: 12, pression_hpa: 1001 }),
    pm(27, { coefficient: 60, rafale_kmh: 80, vent_de_mer: true }),
    pm(80, { coefficient: 115 }), // au-delà de 72 h
  ] }, NOW);
  assert.deepEqual(mer.map((x) => [x.motifs, x.niveau]), [
    [['grande_maree'], 'fort'],
    [['vives_eaux', 'basse_pression'], 'fort'],
  ], 'deux pleines mers au plus, les plus marquées');
  const creux = aSurveiller({ secteurs: [{ ...sec('E', [0], 50), pression: { min_72h_hpa: 990, a: '2026-12-22T06:00:00Z' } }], pleines_mers: [] }, NOW);
  assert.equal(creux[0].type, 'depression');
  assert.equal(REPERES.creusement_hpa, 995);
});

test('premier seuil : heure au rythme actuel, dans les 12 h seulement', () => {
  const base = { hauteur_m: 1.5, date: '2026-12-21T12:00:00Z', premier_seuil_m: 1.8 };
  assert.equal(heurePremierSeuil({ ...base, cm_par_h: 5 }), '2026-12-21T18:00:00Z');
  assert.equal(heurePremierSeuil({ ...base, cm_par_h: 2 }), null, '15 h : au-delà de l’horizon');
  assert.equal(heurePremierSeuil({ ...base, cm_par_h: -1 }), null);
  assert.equal(heurePremierSeuil({ ...base, hauteur_m: 1.9, cm_par_h: 5 }), null, 'déjà atteint');
  assert.equal(heurePremierSeuil({ ...base, premier_seuil_m: undefined, cm_par_h: 5 }), null);
});

test('marées : api-maree.fr en UTC, cote NGF, port déduit par concordance', () => {
  const perros = PORTS.find((p) => p.id === 'perros');
  const ext = parseExtrema({ data: [{ date: '2026-12-21', extrema: [
    { type: 'PM', time: '05:10', height: 9.1, coef: 98 },
    { type: 'BM', time: '11:30', height: 1.2 },
    { type: 'XX', time: '12:00', height: 3 },
    { type: 'PM', time: '17:40', height: 30 },
  ] }] }, perros.zh);
  assert.deepEqual(ext, [
    { type: 'pleine_mer', a: '2026-12-21T05:10:00Z', hauteur_m: 9.1, cote_m_ngf: 4.11, coefficient: 98 },
    { type: 'basse_mer', a: '2026-12-21T11:30:00Z', hauteur_m: 1.2, cote_m_ngf: -3.79 },
  ]);
  assert.deepEqual(parseExtrema({ autre: 1 }, 0), []);
  const de = PORTS.find((p) => p.id === 'paimpol');
  const vers = { nm: 5.9, pmve: 10.55, zh: -5.469 };
  assert.equal(concordance(de.nm, de, vers), vers.nm, 'niveau moyen sur niveau moyen');
  assert.equal(portDeduit([{ type: 'pleine_mer', a: 'x', hauteur_m: de.pmve, cote_m_ngf: 0 }], de, vers)[0].hauteur_m, vers.pmve);
});

test('marées sans clé : modèle recalé sur le Shom (avance de 39 min, + 6,00 m)', () => {
  const t0 = NOW / 1000;
  const time = Array.from({ length: 200 }, (_, i) => t0 + i * 900);
  const niveau = time.map((t) => +(2 * Math.cos((2 * Math.PI * (t - t0)) / (12 * H))).toFixed(4));
  const ext = extremaModele(time, niveau);
  const bm = ext.find((e) => e.type === 'basse_mer');
  assert.equal(bm.a, new Date((t0 + 6 * H) * 1000 + CALAGE_PERROS.avance_min * 60000).toISOString().replace('.000Z', 'Z'));
  assert.equal(bm.hauteur_m, 4);
  assert.equal(ext.find((e) => e.type === 'pleine_mer').hauteur_m, 8);
});

test('bulletin local : texte repris tel quel, heure de Paris en UTC', () => {
  const b = lireBulletin(readFileSync(new URL('./donnees/bulletin_local_8.html', import.meta.url), 'utf8'));
  assert.equal(b.publie_le, '2026-12-21T14:55:00Z');
  assert.equal(b.prochain_au_plus_tard, '2026-12-22T09:00:00Z');
  assert.equal(b.niveau_max, 'vert');
  assert.equal(b.commentaire, 'Pas de vigilance particulière requise.');
  assert.deepEqual(b.troncons, [], 'tronçons verts sans rien de plus : omis');
  assert.equal(dateBulletin('15.07.2026 à 9h05'), '2026-07-15T07:05:00Z', 'heure d’été');
  assert.throws(() => lireBulletin('<html></html>'), /illisible/);
  const html = '<h2>Commentaire général sur la situation</h2><p>Crue en cours sur le Trieux.</p><dl><dd class="report-infos-def">21.12.2026 à 10h00</dd></dl>'
    + '<h2>Situation hydrologique</h2><table><tr><th>Tronçon</th><th>Niveau</th></tr><tr><td>Trieux - Leff - Gouët</td><td>Jaune</td><td>Montée lente à Guingamp.</td></tr>'
    + '<tr><td>Blavet</td><td>Vert</td><td>Pas de vigilance particulière requise.</td></tr></table></main>';
  assert.deepEqual(lireBulletin(html).troncons, [{ troncon: 'BT14', libelle: 'Trieux - Leff - Gouët', niveau: 'jaune', commentaire: 'Montée lente à Guingamp.' }]);
});

test('plans de prévention : 11 plans, six où joue la mer, établissements rattachés', () => {
  assert.equal(PLANS.plans.length, 11);
  assert.deepEqual(PLANS.plans.filter((p) => p.influence_mer).map((p) => p.port_maree).sort(), ['erquy', 'legue', 'lezardrieux', 'paimpol', 'perros', 'saint-cast']);
  const gouessant = PLANS.plans.find((p) => p.code === 'PPRI_GOUESSANT');
  const e = etablissementsDuPlan(gouessant);
  assert.ok(e.en_zone.some((x) => x.nom === 'SARL MAJINE'));
  assert.equal(fichePlan(gouessant).etablissements_sensibles.en_zone, e.en_zone.length);
  assert.deepEqual(resoudrePlans('Hillion').map((p) => p.code).sort(), ['PPRI_BAIESB', 'PPRI_GOUESSANT']);
  assert.throws(() => resoudrePlans('Rostrenen'), /ne veut pas dire/);
  const perros = PLANS.plans.find((p) => p.code === 'PPRI_PERROS');
  const [pm] = merFacePlan(perros, [{ a: 'x', coefficient: 100, cote_m_ngf: 4.5, surcote_barometrique_cm: 20 }]);
  assert.equal(pm.niveau_approche_m_ngf, 4.7);
  assert.equal(pm.sous_les_plus_hautes_eaux_du_plan_m, +(perros.plus_hautes_eaux_m_ngf - 4.7).toFixed(2));
  const [haute] = merFacePlan(perros, [{ a: 'x', cote_m_ngf: 4.5, surcote_barometrique_cm: -10 }]);
  assert.equal(haute.niveau_approche_m_ngf, 4.5, 'pression haute : la mer n’est pas abaissée');
  assert.ok(webcams('Perros').length >= 4);
  assert.equal(webcams('zzz').length, 0);
});

test('outils météo et mer via MCP : sources simulées, panne dite', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const m of [lireMeteo, lireMarees]) m.vider();
  process.env.API_MAREE_KEY = 'cle-de-test';
  t.after(() => { delete process.env.API_MAREE_KEY; });
  const vus = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = new URL(url);
    vus.push(u.hostname);
    if (u.hostname === 'api.open-meteo.com') {
      const { time } = serie(6 * 24, () => 0);
      if (u.searchParams.get('hourly').startsWith('soil')) {
        const un = { hourly: Object.fromEntries([['time', time], ...['0_to_1', '1_to_3', '3_to_9', '9_to_27', '27_to_81'].map((k) => [`soil_moisture_${k}cm`, time.map(() => 0.4)])]) };
        return Response.json(SECTEURS.map(() => un));
      }
      const un = {
        hourly: { time, precipitation: time.map(() => 0.2), wind_gusts_10m: time.map(() => 50), wind_direction_10m: time.map(() => 300), pressure_msl: time.map(() => 1000) },
        daily: { time: [0, 1, 2, 3, 4].map((i) => Date.parse('2026-12-20T23:00:00Z') / 1000 + i * 24 * H), precipitation_sum: [20, 3, 1, 0, 0] },
      };
      return Response.json(SECTEURS.map(() => un));
    }
    if (u.hostname === 'api-maree.fr') {
      assert.equal(init.headers.Authorization, 'Bearer cle-de-test');
      if (u.searchParams.get('site') === 'erquy') return new Response('', { status: 401 });
      return Response.json({ data: [{ date: '2026-12-21', extrema: [{ type: 'PM', time: '18:00', height: 10.2, coef: 96 }, { type: 'BM', time: '23:50', height: 1.5 }] }] });
    }
    throw new Error(`source inattendue ${u.hostname}`);
  });

  const meteo = (await appeler('get_meteo', { secteur: 'Guingamp' })).structuredContent;
  assert.equal(meteo.secteurs.length, 1);
  assert.equal(meteo.secteurs[0].sol.etat, 'très humide');
  assert.deepEqual(meteo.a_surveiller_72h.map((e) => e.motifs), [['pluie_sur_sol_tres_humide']]);

  const marees = (await appeler('get_marees', {})).structuredContent;
  assert.ok(marees.erreurs.some((e) => /Erquy/.test(e)), 'port muet : dit');
  const paimpol = marees.ports.find((p) => p.id === 'paimpol');
  assert.equal(paimpol.pleines_mers_a_venir[0].coefficient, 96);
  assert.equal(paimpol.pleines_mers_a_venir[0].surcote_barometrique_cm, 13);
  assert.equal(marees.ports.find((p) => p.id === 'lezardrieux').deduit_de, 'Paimpol');
  assert.deepEqual(marees.a_surveiller_72h[0].motifs, ['grande_maree', 'basse_pression']);
  assert.match((await appeler('get_marees', { port: 'Erquy' })).structuredContent.indisponible ?? '', /Erquy/);

  const sub = (await appeler('get_submersion_marine', {})).structuredContent;
  assert.equal(sub.secteurs.length, 6);
  const erquy = sub.secteurs.find((s) => s.code === 'PPRI_ERQUY');
  assert.match(erquy.mer.indisponible, /erquy non lue/);
  const perros = sub.secteurs.find((s) => s.code === 'PPRI_PERROS');
  assert.equal(perros.mer.plus_haute_a_venir.coefficient, 96);
  assert.ok(perros.mer.plus_haute_a_venir.sous_les_plus_hautes_eaux_du_plan_m > 0);
  assert.equal((await appeler('get_submersion_marine', { secteur: 'Guingamp' })).isError, true);

  const conditions = conditionsLittoral(await lireMeteo(), NOW + 6 * H * 1000);
  assert.equal(conditions.pression_hpa, 1000);
  assert.ok(vus.includes('api-maree.fr'));
});

test('outils sans réseau : plans de prévention et webcams', async () => {
  const tous = (await appeler('get_plans_prevention', {})).structuredContent;
  assert.equal(tous.count, 11);
  assert.ok(!('liste_en_zone' in tous.plans[0].etablissements_sensibles));
  const un = (await appeler('get_plans_prevention', { plan: 'Gouessant' })).structuredContent;
  assert.ok(un.plans[0].etablissements_sensibles.liste_en_zone.length > 0);
  assert.ok('par_classe_d_alea' in un.plans[0].zone_officielle);
  const w = (await appeler('get_webcams', { secteur: 'Baie' })).structuredContent;
  assert.ok(w.count > 0 && w.webcams.every((x) => x.secteur === 'Baie de Saint-Brieuc'));
});
