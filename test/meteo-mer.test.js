// Météo, sols, marées, bulletin local, évolutions à surveiller, plans de
// prévention et webcams : tests hors réseau (node --test).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { solsCommunes } from '../lib/sols_sim2.js';
import { reponseSim2 } from './donnees/sim2.js';
import { SECTEURS, conditionsLittoral, lireMeteo, manquesMeteo, meteoCommune, pluieCommunes, resoudreSecteur, ventCommunes, resumeSecteur, ventDeMer } from '../lib/meteo.js';
import { CALAGE_PERROS, PORTS, concordance, extremaModele, lireMarees, parseExtrema, portDeduit } from '../lib/marees.js';
import { MAREGRAPHE, lireMesuresShom, lireSurcoteShom, parseMesures, parseSurcote, resumeMesures, surcoteA } from '../lib/shom.js';
import { POINTS_SHOM, lireModeleShom, lireValeurShom, modeleAPleineMer, picParabole, shomAPleineMer, urlShom } from '../lib/shom_modele.js';
import { BULLETIN_NATIONAL, bulletinsCommuns, dateBulletin, lireBulletin } from '../lib/bulletin_spc.js';
import { REPERES, aSurveiller, heurePremierSeuil } from '../lib/surveillance.js';
import { PLANS, etablissementsDuPlan, fichePlan, merFacePlan, resoudrePlans, webcams } from '../lib/littoral.js';
import { handleRpc } from '../lib/rpc.js';
import communApi from '../api/commun.js';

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
  const z = resumeSecteur(SECTEURS[0], meteo, null, NOW);
  assert.equal(z.pluie.dernieres_12h_mm, 12);
  assert.equal(z.pluie.prochaines_24h_mm, 12);
  assert.deepEqual(z.pluie.par_jour.map((j) => j.date), ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']);
  assert.equal(z.pluie.cumul_3_jours_mm, 47);
  assert.equal(z.vent.rafale_max_72h_kmh, 95);
  assert.equal(z.vent.vent_de_mer, true);
  assert.equal(z.pression.min_72h_hpa, 988);
  assert.equal(z.sol.indice, null);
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

test('lecture commune : une fois par heure à partir de HH:05, gardée 3 h si la source tombe', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 10 * 60000 });
  t.after(() => lireMeteo.vider());
  lireMeteo.vider();
  const { time } = serie(6 * 24, () => 0);
  let mm = 1; let panne = false; let appels = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (panne) return new Response('', { status: 404 });
    if (!u.searchParams.get('latitude')) return Response.json({ last_run_initialisation_time: 42 });
    appels++;
    const n = u.searchParams.get('latitude').split(',').length;
    assert.equal(u.searchParams.get('models'), null, 'choix automatique : AROME, ARPEGE, puis modèles plus larges');
    return Response.json(Array.from({ length: n }, () => ({ hourly: { time, precipitation: time.map(() => mm) }, daily: {} })));
  });
  const a = await meteoCommune();
  assert.equal(appels, 2);
  assert.equal(a.meteo.length, SECTEURS.length);
  assert.deepEqual(a.sols, [], 'sols : /commun/sols-communes.json');
  assert.equal(a.ville.calcul, 42);
  assert.equal(a.lu_le, new Date(NOW + 10 * 60000).toISOString());
  // Même heure : rien de relu, et les outils prennent la même lecture que les sites.
  t.mock.timers.setTime(NOW + 64 * 60000);
  mm = 2;
  assert.equal((await lireMeteo()).meteo[0].hourly.precipitation[0], 1);
  assert.equal(appels, 2);
  // 13 h 05 passées : la nouvelle lecture est attendue, l'ancienne n'est pas resservie.
  t.mock.timers.setTime(NOW + 66 * 60000);
  assert.equal((await lireMeteo()).meteo[0].hourly.precipitation[0], 2);
  // Panne : la dernière lecture reste donnée, avec son heure, puis plus au-delà de 3 h.
  panne = true;
  t.mock.timers.setTime(NOW + 3 * 60 * 60000);
  assert.equal((await meteoCommune()).lu_le, new Date(NOW + 66 * 60000).toISOString());
  t.mock.timers.setTime(NOW + 5 * 60 * 60000);
  await assert.rejects(meteoCommune(), /404/);
});

test('pluie des communes : grille d’Eau 22, et point du secteur pour les cinq villes', async (t) => {
  t.after(() => lireMeteo.vider());
  lireMeteo.vider();
  const { time } = serie(6 * 24, () => 0);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const n = new URL(url).searchParams.get('latitude').split(',').length;
    const v = n === SECTEURS.length ? 1.24 : 0.5;
    return Response.json(Array.from({ length: n }, () => ({ hourly: { time, precipitation: time.map((_, i) => (i === 3 ? null : v)) }, daily: {} })));
  });
  const r = await pluieCommunes();
  assert.equal(r.points.length, 108);
  assert.equal(r.pluie.length, 108);
  assert.equal(r.pluie[0][0], 5);
  assert.equal(r.pluie[0][3], null, 'une heure inconnue n’est pas une heure sèche');
  assert.deepEqual(r.points[r.communes['22278']], [48.51, -2.77]);
  assert.equal(r.pluie[r.communes['22278']][0], 12);
});

test('vent des communes : mêmes points et heures que la pluie, lu dans la même demande', async (t) => {
  t.after(() => lireMeteo.vider());
  lireMeteo.vider();
  const { time } = serie(6 * 24, () => 0);
  const demandes = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    demandes.push(u.searchParams.get('hourly'));
    const n = u.searchParams.get('latitude').split(',').length;
    const v = n === SECTEURS.length ? 30.4 : 12.6;
    return Response.json(Array.from({ length: n }, () => ({
      hourly: { time, precipitation: time.map(() => 0), wind_speed_10m: time.map((_, i) => (i === 2 ? null : v)), wind_gusts_10m: time.map(() => v * 2), wind_direction_10m: time.map(() => 356) },
      daily: {},
    })));
  });
  const v = await ventCommunes();
  const p = await pluieCommunes();
  assert.equal(demandes.length, 2, 'pluie et vent : une seule lecture de la grille');
  assert.ok(demandes.some((h) => h === 'precipitation,wind_speed_10m,wind_gusts_10m,wind_direction_10m'));
  assert.deepEqual(v.points, p.points);
  assert.deepEqual(v.time, p.time);
  assert.deepEqual(v.communes, p.communes);
  assert.equal(v.vent[0][0], 13);
  assert.equal(v.vent[0][2], null, 'une heure inconnue n’est pas une heure calme');
  assert.equal(v.rafales[0][0], 25);
  assert.equal(v.direction[0][0], 0);
  assert.equal(v.vent[v.communes['22278']][0], 30);
});

test('vent des communes : lecture gardée d’avant le vent, séries nulles et jamais comblées', async (t) => {
  t.after(() => lireMeteo.vider());
  lireMeteo.vider();
  const { time } = serie(6 * 24, () => 0);
  t.mock.method(globalThis, 'fetch', async (url) => {
    const n = new URL(url).searchParams.get('latitude').split(',').length;
    return Response.json(Array.from({ length: n }, () => ({ hourly: { time, precipitation: time.map(() => 0) }, daily: {} })));
  });
  const v = await ventCommunes();
  assert.ok(v.vent.every((s) => s.every((x) => x == null)));
});

test('lecture commune publiée : GET seulement, CORS ouvert, cache jusqu’à la relecture', async (t) => {
  const appel = async (method, quoi) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; return this; } };
    await communApi({ method, url: `/api/commun?quoi=${quoi}`, query: { quoi } }, res);
    return res;
  };
  t.after(() => lireMeteo.vider());
  lireMeteo.vider();
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const panne = await appel('GET', 'meteo');
  assert.equal(panne.statusCode, 502);
  assert.equal(panne.headers['Cache-Control'], 'no-store');
  assert.equal((await appel('GET', 'inconnu')).statusCode, 404);
  assert.equal((await appel('POST', 'meteo')).statusCode, 405);
  assert.equal((await appel('OPTIONS', 'meteo')).headers['Access-Control-Allow-Origin'], '*');
  lireMeteo.vider();
  const { time } = serie(6 * 24, () => 0);
  t.mock.method(globalThis, 'fetch', async (url) => Response.json(Array.from({ length: (new URL(url).searchParams.get('latitude') ?? '').split(',').length }, () => ({ hourly: { time, precipitation: time.map(() => 1) }, daily: {} }))));
  const ok = await appel('GET', 'meteo');
  assert.equal(ok.statusCode, 200);
  assert.match(ok.headers['Cache-Control'], /s-maxage=\d+/);
  assert.equal(JSON.parse(ok.body).meteo.length, SECTEURS.length);
});

test('sols en panne : la pluie reste donnée, le manque est dit partout', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const m of [lireMeteo, lireMarees, lireSurcoteShom, lireModeleShom, lireMesuresShom, solsCommunes]) m.vider();
  t.after(() => { for (const m of [lireMeteo, lireMarees, lireSurcoteShom, lireModeleShom, lireMesuresShom]) m.vider(); });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (u.hostname !== 'api.open-meteo.com') return new Response('', { status: 404 });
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

test('à surveiller : pluie sur sol plein, forte pluie, cumul, mer, dépression', () => {
  const sec = (nom, mm, sol) => ({ nom, cours_eau: ['X'], pluie: { par_jour: mm.map((v, i) => ({ date: `2026-12-2${1 + i}`, mm: v })) }, sol: { indice: sol, jour: '2026-12-20' }, pression: { min_72h_hpa: 1010, a: '2026-12-22T00:00:00Z' } });
  const e = aSurveiller({ secteurs: [sec('A', [16, 0, 0], 1), sec('B', [26, 0, 0], 0.99), sec('C', [14, 14, 14], 0.6), sec('D', [10, 0, 0], 1.2), sec('E', [20, 0, 0], 0.99)], pleines_mers: [] }, NOW);
  assert.deepEqual(e.map((x) => [x.secteur, x.motifs, x.niveau]), [
    ['A', ['pluie_sur_sol_plein'], 'fort'],
    ['B', ['forte_pluie'], 'fort'],
    ['C', ['cumul_3_jours'], 'moyen'],
  ]);
  const pm = (h, o) => ({ port: 'Perros-Guirec', a: new Date(NOW + h * H * 1000).toISOString(), cote_m_ngf: 5, ...o });
  const mer = aSurveiller({ secteurs: [], pleines_mers: [
    pm(-1, { coefficient: 110 }), // passée : ignorée
    pm(3, { coefficient: 98, surcote_cm: 5, surcote_source: 'pression' }),
    pm(15, { coefficient: 85, surcote_cm: 12, surcote_source: 'pression', pression_hpa: 1001 }),
    pm(27, { coefficient: 60, rafale_kmh: 80, vent_de_mer: true }),
    pm(80, { coefficient: 115 }), // au-delà de 72 h
  ] }, NOW);
  assert.deepEqual(mer.map((x) => [x.motifs, x.niveau]), [
    [['grande_maree'], 'fort'],
    [['vives_eaux', 'basse_pression'], 'fort'],
  ], 'deux pleines mers au plus, les plus marquées');
  // Même mer, pression haute : la surcote du Shom (vent compris) est signalée.
  const [shom] = aSurveiller({ secteurs: [], pleines_mers: [pm(5, { coefficient: 60, surcote_cm: 45, surcote_source: 'shom', surcote_barometrique_cm: -3 })] }, NOW);
  assert.deepEqual(shom.motifs, ['surcote']);
  assert.match(shom.resume, /45 cm que la marée calculée \(prévision du Shom\)/);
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

test('marées sans clé : modèle recalé sur le Shom (avance de 3 min, + 6,00 m)', () => {
  const t0 = NOW / 1000;
  const time = Array.from({ length: 200 }, (_, i) => t0 + i * 900);
  const niveau = time.map((t) => +(2 * Math.cos((2 * Math.PI * (t - t0)) / (12 * H))).toFixed(4));
  const ext = extremaModele(time, niveau);
  const bm = ext.find((e) => e.type === 'basse_mer');
  assert.equal(bm.a, new Date((t0 + 6 * H) * 1000 + CALAGE_PERROS.avance_min * 60000).toISOString().replace('.000Z', 'Z'));
  assert.equal(bm.hauteur_m, 4);
  assert.equal(ext.find((e) => e.type === 'pleine_mer').hauteur_m, 8);
});

// Réponse du Shom, un point toutes les 10 minutes à partir de `debut` (ms).
const pointShom = (t, value, o = {}) => ({ idstation: 506, idsource: 9, value, timestamp: new Date(t).toISOString().slice(0, 19).replace(/-/g, '/').replace('T', ' '), ...o });
const serieShom = (debut, n, f) => ({ data: Array.from({ length: n }, (_, i) => pointShom(debut + i * 600000, f(i))) });

test('surcote du Shom : mètres et UTC, entrées douteuses écartées, trous non comblés', () => {
  const serie = parseSurcote({ data: [
    pointShom(NOW + 600000, 0.12),
    pointShom(NOW, -0.03),
    pointShom(NOW, 0.5, { idsource: 1 }), // hauteur mesurée, pas une surcote
    pointShom(NOW, 0.5, { idstation: 54 }),
    pointShom(NOW, 9.99),
    pointShom(NOW, null),
    pointShom(NOW, 0.5, { timestamp: 'hier' }),
    null,
  ] });
  assert.deepEqual(serie, [{ t: NOW, cm: -3 }, { t: NOW + 600000, cm: 12 }]);
  assert.equal(surcoteA(serie, NOW + 8 * 60000), 12);
  assert.equal(surcoteA(serie, NOW + 20 * 60000), 12);
  assert.equal(surcoteA(serie, NOW + 21 * 60000), null, 'au-delà de 10 minutes');
  assert.equal(surcoteA(undefined, NOW), null);
  assert.deepEqual(parseSurcote({ erreur: 'x' }), []);
});

// Marée de 5 m d'amplitude autour de 6,5 m, pleine mer à `pm`, une mesure par minute.
const mesuresShom = (fin, pm, n = 14 * 60) => ({ data: Array.from({ length: n + 1 }, (_, i) => {
  const t = fin - (n - i) * 60000;
  return pointShom(t, 6.5 + 5 * Math.cos((2 * Math.PI * (t - pm)) / (12.42 * H * 1000)), { idsource: 1 });
}) });

test('mer mesurée : sens, dernière pleine mer, mesure isolée ou ancienne', () => {
  const pm = NOW - 3 * H * 1000;
  const json = mesuresShom(NOW - 5 * 60000, pm);
  json.data[400].value = 15.9; // pic isolé
  const r = resumeMesures(parseMesures(json), NOW);
  assert.equal(r.tendance, 'descend');
  assert.equal(r.derniere.age_min, 5);
  assert.equal(r.derniere.cote_m_ngf, +(r.derniere.hauteur_m + MAREGRAPHE.zh).toFixed(2));
  assert.equal(r.derniere_pleine_mer.hauteur_m, 11.5, 'le pic isolé n’est pas une pleine mer');
  assert.ok(Math.abs(Date.parse(r.derniere_pleine_mer.a) - pm) <= 10 * 60000);
  assert.ok(!('etat' in r));
  // Pleine mer pas encore passée, fenêtre courte : rien d'inventé.
  const monte = resumeMesures(parseMesures(mesuresShom(NOW, NOW + 2 * H * 1000, 120)), NOW);
  assert.equal(monte.tendance, 'monte');
  assert.equal(monte.derniere_pleine_mer, null);
  assert.equal(resumeMesures(parseMesures(mesuresShom(NOW, NOW - 10 * 60000, 60)), NOW).tendance, 'étale');
  assert.equal(resumeMesures(parseMesures(mesuresShom(NOW, NOW, 5)), NOW).tendance, null, 'trop peu de mesures');
  assert.equal(resumeMesures(parseMesures(json), NOW + 2 * H * 1000).etat, 'ancien');
  // Deux pleines mers dans la fenêtre : la plus récente, même moins haute.
  const deux = mesuresShom(NOW, NOW - H * 1000);
  deux.data.slice(0, 120).forEach((x) => { x.value += 0.5; });
  assert.ok(Date.parse(resumeMesures(parseMesures(deux), NOW).derniere_pleine_mer.a) > NOW - 2 * H * 1000);
  // Mesures perdues autour du sommet : pas de pleine mer annoncée.
  const troue = mesuresShom(NOW, pm);
  troue.data = troue.data.filter((x) => Math.abs(Date.parse(`${x.timestamp.replace(/\//g, '-').replace(' ', 'T')}Z`) - pm) > 40 * 60000);
  assert.equal(resumeMesures(parseMesures(troue), NOW).derniere_pleine_mer, null);
  assert.deepEqual(parseMesures({ data: [pointShom(NOW, 0.2)] }), [], 'une surcote n’est pas une hauteur');
});

test('bulletin local : texte repris tel quel, heure de Paris en UTC', () => {
  const b = lireBulletin(readFileSync(new URL('./donnees/bulletin_local_8.html', import.meta.url), 'utf8'));
  assert.equal(b.publie_le, '2026-12-21T14:55:00Z');
  assert.equal(b.prochain_au_plus_tard, '2026-12-22T09:00:00Z');
  assert.ok(b.prochain_texte);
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

test('bulletins : lecture commune servie par son adresse, local et national', async (t) => {
  bulletinsCommuns.vider();
  t.after(() => bulletinsCommuns.vider());
  const page = readFileSync(new URL('./donnees/bulletin_local_8.html', import.meta.url), 'utf8');
  t.mock.method(globalThis, 'fetch', async (url) => new Response(String(url) === BULLETIN_NATIONAL ? `${page}<!-- Service central Vigicrues -->` : page));
  const res = { setHeader() {}, end(b) { this.body = b; return this; } };
  await communApi({ method: 'GET', url: '/api/commun?quoi=bulletins', query: { quoi: 'bulletins' } }, res);
  const b = JSON.parse(res.body);
  assert.equal(res.statusCode, 200, b.erreur);
  assert.ok(Date.parse(b.lu_le));
  assert.equal(b.local.publie_le, '2026-12-21T14:55:00Z');
  assert.equal(b.national.service, 'Service central Vigicrues');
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
  const [pm] = merFacePlan(perros, [{ a: 'x', coefficient: 100, cote_m_ngf: 4.5, surcote_cm: 20, surcote_source: 'shom' }]);
  assert.equal(pm.niveau_approche_m_ngf, 4.7);
  assert.equal(pm.sous_les_plus_hautes_eaux_du_plan_m, +(perros.plus_hautes_eaux_m_ngf - 4.7).toFixed(2));
  const [haute] = merFacePlan(perros, [{ a: 'x', cote_m_ngf: 4.5, surcote_cm: -10 }]);
  assert.equal(haute.niveau_approche_m_ngf, 4.5, 'pression haute : la mer n’est pas abaissée');
  assert.ok(webcams('Perros').length >= 4);
  assert.equal(webcams('zzz').length, 0);
});

test('outils météo et mer via MCP : sources simulées, panne dite', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const m of [lireMeteo, lireMarees, lireSurcoteShom, lireModeleShom, lireMesuresShom, solsCommunes]) m.vider();
  process.env.API_MAREE_KEY = 'cle-de-test';
  t.after(() => { delete process.env.API_MAREE_KEY; });
  const vus = [];
  // Le Shom répond d'abord (30 cm, puis 31), puis tombe en panne.
  let shom = () => Response.json(serieShom(NOW - H * 1000, 74 * 6, (i) => 0.3 + (i % 2) / 100));
  let mesures = () => Response.json(mesuresShom(NOW - 5 * 60000, NOW - 3 * H * 1000));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = new URL(url);
    vus.push(u.hostname);
    if (u.hostname === 'api.open-meteo.com') {
      const { time } = serie(6 * 24, () => 0);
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
    // Modèle du Shom au port muet ici : la surcote de Saint-Quay-Portrieux sert.
    if (u.hostname === 'services.data.shom.fr' && u.pathname === '/ncwms2/wms') return new Response('', { status: 404 });
    if (u.hostname === 'services.data.shom.fr') {
      assert.equal(u.pathname, '/maregraphie/observation/json/506');
      if (u.searchParams.get('sources') === '1') {
        assert.equal(u.searchParams.get('dtEnd'), '2026-12-21T12:00:00Z');
        return mesures();
      }
      assert.deepEqual(Object.fromEntries(u.searchParams), { sources: '9', dtStart: '2026-12-21T11:00:00Z', dtEnd: '2026-12-24T13:00:00Z' });
      return shom();
    }
    if (u.hostname === 'meteofrance.s3.sbg.io.cloud.ovh.net') return reponseSim2('2026-12-20', 1.02);
    throw new Error(`source inattendue ${u.hostname}`);
  });

  const meteo = (await appeler('get_meteo', { secteur: 'Guingamp' })).structuredContent;
  assert.equal(meteo.secteurs.length, 1);
  assert.equal(meteo.secteurs[0].sol.indice, 1.02);
  assert.equal(meteo.secteurs[0].sol.etat, 'plein');
  assert.equal(meteo.secteurs[0].sol.jour, '2026-12-20');
  assert.equal(meteo.a_surveiller_72h[0].sol_jour, '2026-12-20');
  assert.deepEqual(meteo.a_surveiller_72h.map((e) => e.motifs), [['pluie_sur_sol_plein']]);

  const marees = (await appeler('get_marees', {})).structuredContent;
  assert.ok(marees.erreurs.some((e) => /Erquy/.test(e)), 'port muet : dit');
  const paimpol = marees.ports.find((p) => p.id === 'paimpol');
  assert.equal(paimpol.pleines_mers_a_venir[0].coefficient, 96);
  assert.equal(paimpol.pleines_mers_a_venir[0].surcote_cm, 30);
  assert.equal(paimpol.pleines_mers_a_venir[0].surcote_source, 'shom');
  assert.equal(paimpol.pleines_mers_a_venir[0].surcote_barometrique_cm, 13, 'toujours donnée à côté');
  assert.match(marees.source_surcote, /Saint-Quay-Portrieux/);
  assert.ok(!('surcote_shom' in marees));
  assert.equal(marees.modele_shom.etat, 'indisponible', 'modèle au port muet : dit');
  assert.equal(paimpol.pleines_mers_a_venir[0].modele_shom, undefined, 'pas de valeur inventée');
  assert.equal(marees.ports.find((p) => p.id === 'lezardrieux').deduit_de, 'Paimpol');
  assert.deepEqual(marees.a_surveiller_72h[0].motifs, ['grande_maree', 'surcote']);
  assert.match((await appeler('get_marees', { port: 'Erquy' })).structuredContent.indisponible ?? '', /Erquy/);

  const sub = (await appeler('get_submersion_marine', {})).structuredContent;
  assert.equal(sub.secteurs.length, 6);
  const erquy = sub.secteurs.find((s) => s.code === 'PPRI_ERQUY');
  assert.match(erquy.mer.indisponible, /erquy non lue/);
  const perros = sub.secteurs.find((s) => s.code === 'PPRI_PERROS');
  assert.equal(perros.mer.plus_haute_a_venir.coefficient, 96);
  assert.ok(perros.mer.plus_haute_a_venir.sous_les_plus_hautes_eaux_du_plan_m > 0);
  assert.equal(perros.mer.plus_haute_a_venir.niveau_approche_m_ngf, +(perros.mer.plus_haute_a_venir.maree_m_ngf + 0.3).toFixed(2));
  assert.equal((await appeler('get_submersion_marine', { secteur: 'Guingamp' })).isError, true);

  // Shom en panne, muet ou figé : la pression prend le relais, et c'est dit.
  for (const panne of [
    () => new Response('', { status: 404 }),
    () => Response.json({ data: [] }),
    () => Response.json(serieShom(NOW - H * 1000, 74 * 6, () => 0)),
  ]) {
    shom = panne;
    lireSurcoteShom.vider();
    const m = (await appeler('get_marees', { port: 'Paimpol' })).structuredContent;
    assert.equal(m.ports[0].pleines_mers_a_venir[0].surcote_cm, 13);
    assert.equal(m.ports[0].pleines_mers_a_venir[0].surcote_source, 'pression');
    assert.equal(m.surcote_shom.etat, 'indisponible');
    assert.ok(!('source_surcote' in m));
    assert.deepEqual(m.a_surveiller_72h[0].motifs, ['grande_maree', 'basse_pression']);
    const p = (await appeler('get_submersion_marine', { secteur: 'Perros' })).structuredContent;
    assert.equal(p.surcote_shom.etat, 'indisponible');
    assert.equal(p.secteurs[0].mer.plus_haute_a_venir.surcote_source, 'pression');
  }
  // Série trop courte pour la pleine mer : la pression pour cette heure-là.
  shom = () => Response.json(serieShom(NOW - H * 1000, 12, (i) => i / 100));
  lireSurcoteShom.vider();
  const court = (await appeler('get_marees', { port: 'Paimpol' })).structuredContent;
  assert.equal(court.ports[0].pleines_mers_a_venir[0].surcote_source, 'pression');

  const conditions = conditionsLittoral(await lireMeteo(), NOW + 6 * H * 1000);
  assert.equal(conditions.pression_hpa, 1000);
  assert.ok(vus.includes('api-maree.fr'));
});

test('modèle du Shom au port : valeur, point à terre, heure hors du run', async () => {
  assert.equal(lireValeurShom('<FeatureInfoResponse><value>-0.0649</value></FeatureInfoResponse>'), -0.0649);
  assert.equal(lireValeurShom('<FeatureInfoResponse><longitude>-3.09</longitude></FeatureInfoResponse>'), null, 'à terre : pas de valeur');
  assert.equal(lireValeurShom('<ServiceExceptionReport><ServiceException code="InvalidDimensionValue">time 2027 not valid</ServiceException></ServiceExceptionReport>'), 'hors_echeance');
  assert.throws(() => lireValeurShom('<html>maintenance</html>'), /format inattendu/);
  const pic = picParabole(3.59, 3.73, 2.93);
  assert.ok(pic.decalage_h < 0 && pic.valeur > 3.73 && pic.valeur < 3.8);
  assert.match(urlShom('surge', 48.83, -3.43, Date.parse('2026-12-25T19:00:00Z')), /LAYERS=NIVEAUX_TOLOSA_R1130_ARMOR-200M%2Fsurge.*TIME=2026-12-25T19%3A00%3A00.000Z/);
  assert.deepEqual(Object.keys(POINTS_SHOM).sort(), PORTS.map((p) => p.id).concat('lezardrieux').sort(), 'un point par port suivi');
  // Pleine mer à 18 h 40 : heures 18, 19 et 20 ; la plus haute est 19 h.
  const lire = async (v, ms) => (v === 'surge' ? -0.07 : { 18: 3.59, 19: 3.73, 20: 2.93 }[new Date(ms).getUTCHours()]);
  const r = await shomAPleineMer(Date.parse('2026-12-25T18:40:00Z'), lire);
  assert.equal(r.surcote_cm, -7);
  assert.equal(r.pic_a.slice(0, 13), '2026-12-25T18');
  assert.deepEqual(await shomAPleineMer(0, async () => 'hors_echeance'), { indisponible: 'au-delà de l’échéance du run du Shom' });
  assert.deepEqual(await shomAPleineMer(0, async () => null), { indisponible: 'point du modèle sans valeur' });
  assert.equal(modeleAPleineMer({ ports: {} }, 'inconnu', 'x'), null, 'port sans point : rien');
  assert.deepEqual(modeleAPleineMer({ ports: {} }, 'perros', 'x'), { indisponible: 'pleine mer non lue au Shom' });
});

test('get_marees : surcote du modèle du Shom au port retenue d’abord, niveau total donné, pression en contrôle', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const m of [lireMeteo, lireMarees, lireSurcoteShom, lireModeleShom]) m.vider();
  process.env.API_MAREE_KEY = 'cle-de-test';
  t.after(() => { delete process.env.API_MAREE_KEY; for (const m of [lireMeteo, lireMarees, lireSurcoteShom, lireModeleShom]) m.vider(); });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (u.hostname === 'api.open-meteo.com') {
      const { time } = serie(6 * 24, () => 0);
      const un = {
        hourly: { time, precipitation: time.map(() => 0), wind_gusts_10m: time.map(() => 30), wind_direction_10m: time.map(() => 120), pressure_msl: time.map(() => 1000) },
        daily: { time: [0, 1, 2, 3, 4].map((i) => Date.parse('2026-12-20T23:00:00Z') / 1000 + i * 24 * H), precipitation_sum: [0, 0, 0, 0, 0] },
      };
      return Response.json(SECTEURS.map(() => un));
    }
    if (u.hostname === 'api-maree.fr') return Response.json({ data: [{ date: '2026-12-21', extrema: [{ type: 'PM', time: '18:00', height: 10.2, coef: 96 }] }] });
    if (u.pathname === '/ncwms2/wms') {
      // Niveau total : pic à 18 h 00 (4,00 m) ; surcote +25 cm.
      const dh = (Date.parse(u.searchParams.get('TIME')) - Date.parse('2026-12-21T18:00:00Z')) / 3600000;
      const v = u.searchParams.get('LAYERS').endsWith('/surge') ? 0.25 : 4 - 0.3 * dh * dh;
      return new Response(`<FeatureInfoResponse><Feature><FeatureInfo><value>${v}</value></FeatureInfo></Feature></FeatureInfoResponse>`);
    }
    if (u.pathname.startsWith('/maregraphie/')) return Response.json(serieShom(NOW - H * 1000, 74 * 6, () => 0.05));
    throw new Error(`source inattendue ${u.hostname}`);
  });
  const marees = (await appeler('get_marees', {})).structuredContent;
  const pm = marees.ports.find((p) => p.id === 'paimpol').pleines_mers_a_venir[0];
  assert.equal(pm.surcote_cm, 25);
  assert.equal(pm.surcote_source, 'shom_modele');
  assert.deepEqual(pm.modele_shom, { pic_a: '2026-12-21T18:00:00Z', niveau_total_m: 4, surcote_cm: 25 });
  assert.equal(pm.surcote_barometrique_cm, 13, 'pression : contrôle, toujours donnée à côté');
  assert.equal(marees.ports.find((p) => p.id === 'paimpol').point_shom.lieu, 'entrée de l’anse de Paimpol');
  const locquemeau = marees.ports.find((p) => p.id === 'locquemeau');
  assert.equal(locquemeau.deduit_de, undefined, 'marée lue, pas déduite');
  assert.equal(locquemeau.pleines_mers_a_venir[0].cote_m_ngf, 5.28);
  assert.equal(locquemeau.pleines_mers_a_venir[0].surcote_source, 'shom_modele');
  assert.equal((await appeler('get_marees', { port: 'Lannion' })).structuredContent.ports[0].id, 'locquemeau');
  assert.equal(marees.modele_shom.etat, undefined);
  assert.match(marees.modele_shom.source, /200 m/);
  assert.ok(marees.lecture.some((l) => /ne s’ajoute jamais/.test(l)));
  assert.deepEqual(marees.a_surveiller_72h[0].motifs, ['grande_maree', 'surcote']);
  const sub = (await appeler('get_submersion_marine', { secteur: 'Perros' })).structuredContent;
  const haute = sub.secteurs[0].mer.plus_haute_a_venir;
  assert.equal(haute.surcote_source, 'shom_modele');
  assert.equal(haute.niveau_approche_m_ngf, +(haute.maree_m_ngf + 0.25).toFixed(2));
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

test('sols publiés il y a plus de 7 jours : plus d’état du sol, le manque est dit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const m of [lireMeteo, solsCommunes]) m.vider();
  t.after(() => { for (const m of [lireMeteo, solsCommunes]) m.vider(); });
  const { time } = serie(6 * 24, () => 0);
  t.mock.method(globalThis, 'fetch', async (url) => (String(url).includes('SIM2')
    ? reponseSim2('2026-12-12', 1.2)
    : Response.json(SECTEURS.map(() => ({ hourly: { time, precipitation: time.map(() => 1), pressure_msl: time.map(() => 1010) }, daily: { time: [0, 1, 2].map((i) => Date.parse('2026-12-20T23:00:00Z') / 1000 + i * 24 * H), precipitation_sum: [20, 1, 1] } })))));
  const m = (await appeler('get_meteo', { secteur: 'Dinan' })).structuredContent;
  assert.equal(m.secteurs[0].sol.indice, null);
  assert.equal(m.secteurs[0].sol.jour, '2026-12-12');
  assert.deepEqual(m.a_surveiller_72h, []);
  assert.match(m.avertissement, /humidité des sols non lue/);
});
