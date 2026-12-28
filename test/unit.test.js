// Tests hors réseau : node --test
import test from 'node:test';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { REFERENTIELS_ANCIENS_J, construireConfig, getConfig, maximumMesure, premierSeuil, seuilsDepuisCrues } from '../lib/config.js';
import {
  ageCarteMin, derniers, officialLevel, parseCarte, parseVigilance, resoudreCommunes, seuilAtteint, tendance, isoCarte, echantillonner,
} from '../lib/sources.js';
import { resolveStation, ToolError } from '../lib/tools.js';
import { handleRpc, LOT_MAX, VERSION } from '../lib/rpc.js';
import { fetchJson } from '../lib/http.js';
import handler, { debit } from '../api/mcp.js';
import { isoTU, libelleCrue, parseMaxHauteur, parseSeuilsHydroportail } from '../scripts/sync-referentiels.js';

// Référentiels au format de data/referentiels.json : trois crues (St-Julien),
// deux crues de même hauteur (Bon-Repos), deux crues seulement et hors
// tronçon (Kerlouët).
const crue = (evenement, hauteur_m, indice_gravite = 50) => ({ evenement, hauteur_m, indice_gravite, publication: 'Public hautes eaux', mis_a_jour_le: '2022-03-17T09:28Z' });
const SUIVIES = { stations: {
  J151301001: { bassin: 'Gouët · Ic', principale: true },
  J540212001: { bassin: 'Blavet · Hyère · Sulon', principale: true },
  J520211001: { bassin: 'Blavet · Hyère · Sulon', principale: false },
} };
const REFS = {
  releve_le: '2026-11-21',
  stations: {
    J151301001: {
      nom: 'St-Julien [La Saudraie]', cours_eau: 'Gouët', troncon: 'BT14', troncon_libelle: 'Trieux - Leff - Gouët', lat: 48.44, lon: -2.83,
      crues_reference: [crue('Crue du 19/02/2026', 1.95, 42), crue('Crues du 06/02/2014 et du 28/02/2010', 2.24, 55), crue('Crue du 01/05/2001', 2.18, 52)],
      reference_altimetrique_depuis: '1978-12-01', maximum_mesure: { hauteur_m: 2.68, date: '1974-02-11T13:35Z' },
    },
    J540212001: {
      nom: 'Plélauff [Bon-Repos]', cours_eau: 'Blavet', troncon: 'BT5', troncon_libelle: 'Blavet', lat: 48.21, lon: -3.13,
      crues_reference: [crue('Crue A', 1.53), crue('Crue B', 1.53), crue('Crue C', 1.67), crue('Crue D', 1.2)],
      reference_altimetrique_depuis: null, maximum_mesure: { hauteur_m: 1.669, date: '2026-02-18T10:00Z' },
    },
    J520211001: {
      nom: 'Kerien [Kerlouët]', cours_eau: 'Blavet', troncon: null, troncon_libelle: null, lat: 48.39, lon: -3.25,
      crues_reference: [crue('Crue du 28/02/2010', 2.17), crue('Crue du 12/02/1988', 2.12)],
      reference_altimetrique_depuis: '1972-01-03', maximum_mesure: { hauteur_m: 2.174, date: '2010-02-28T13:21Z' },
    },
  },
};
const NOW = Date.parse('2026-11-22T12:00:00Z');

test('seuils : les trois plus hautes crues de référence, s3 la plus haute', () => {
  const { stations, troncons } = construireConfig(SUIVIES, REFS, NOW);
  assert.deepEqual(troncons, ['BT14', 'BT5']);
  const s = stations.J151301001;
  assert.deepEqual(s.seuils_m, { s1: 1.95, s2: 2.18, s3: 2.24 });
  assert.equal(s.seuils.s3.evenement, 'Crues du 06/02/2014 et du 28/02/2010');
  assert.equal(s.seuils.s1.indice_gravite, 42);
  assert.deepEqual(s.crues_historiques.map((c) => c.hauteur_m), [2.24, 2.18, 1.95]);
  // Quatre crues : la plus basse n'est pas un seuil ; égalité acceptée.
  assert.deepEqual(stations.J540212001.seuils_m, { s1: 1.53, s2: 1.53, s3: 1.67 });
  // Deux crues seulement : pas de s1, jamais comblé.
  assert.deepEqual(stations.J520211001.seuils_m, { s1: null, s2: 2.12, s3: 2.17 });
  assert.equal(stations.J520211001.troncon, null);
  assert.deepEqual(seuilsDepuisCrues([]).seuils_m, { s1: null, s2: null, s3: null });
});

test('premier seuil et seuil atteint avec un seuil absent', () => {
  assert.deepEqual(premierSeuil({ s1: 1, s2: 2, s3: 3 }), { nom: 's1', hauteur_m: 1 });
  assert.deepEqual(premierSeuil({ s1: null, s2: 2.12, s3: 2.17 }), { nom: 's2', hauteur_m: 2.12 });
  assert.equal(premierSeuil({ s1: null, s2: null, s3: null }), null);
  const j = { s1: null, s2: 2.12, s3: 2.17 };
  assert.equal(seuilAtteint(2.0, j), 'sous_s2');
  assert.equal(seuilAtteint(2.15, j), 's2');
  assert.equal(seuilAtteint(3, j), 's3');
  assert.equal(seuilAtteint(1, { s1: null, s2: null, s3: null }), null);
  assert.equal(seuilAtteint(1.53, { s1: 1.53, s2: 1.53, s3: 1.67 }), 's2');
});

test('maximum mesuré : non comparable s’il précède la référence altimétrique', () => {
  const { stations } = construireConfig(SUIVIES, REFS, NOW);
  assert.equal(stations.J151301001.maximum_mesure.comparable, false);
  assert.match(stations.J151301001.maximum_mesure.note, /1978-12-01/);
  assert.equal(stations.J520211001.maximum_mesure.comparable, true);
  assert.equal(maximumMesure({ maximum_mesure: { hauteur_m: 1, date: '2000-01-01' }, reference_altimetrique_depuis: null }).comparable, true);
});

test('configuration : incohérences bruyantes, relevé ancien signalé', () => {
  assert.throws(() => construireConfig({ stations: {} }, REFS), /aucune station/);
  assert.throws(() => construireConfig({ stations: { ...SUIVIES.stations, J999: {} } }, REFS), /Référentiels manquants pour J999/);
  assert.equal(construireConfig(SUIVIES, REFS, NOW).referentiels_anciens, undefined);
  assert.equal(construireConfig(SUIVIES, REFS, Date.parse('2026-11-21') + 62 * 86400000).referentiels_anciens, undefined);
  const vieux = construireConfig(SUIVIES, REFS, Date.parse('2026-11-21') + (REFERENTIELS_ANCIENS_J + 1) * 86400000);
  assert.equal(vieux.referentiels_anciens, true);
  assert.equal(construireConfig(SUIVIES, { ...REFS, releve_le: undefined }, NOW).referentiels_anciens, true);
});

test('données livrées : chaque station suivie a ses référentiels et des seuils sourcés', async () => {
  const { stations, releve_le } = await getConfig();
  assert.match(releve_le, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Object.keys(stations).length >= 27);
  for (const s of Object.values(stations)) {
    assert.match(s.code, /^J\w{9}$/);
    assert.ok(s.nom && s.cours_eau, s.code);
    assert.ok(Number.isFinite(s.lat) && Number.isFinite(s.lon), s.code);
    assert.match(s.commune_insee, /^\d{5}$/, `${s.code} sans commune`);
    assert.ok(s.commune_nom, `${s.code} sans nom de commune en vigueur`);
    assert.ok(s.seuils_m.s3 != null, `${s.code} sans aucune crue de référence`);
    for (const k of ['s1', 's2', 's3']) {
      if (s.seuils_m[k] == null) continue;
      assert.ok(s.seuils[k].evenement, `${s.code} ${k} sans crue`);
      assert.equal(s.seuils[k].hauteur_m, s.seuils_m[k]);
    }
  }
});

// Extraits au format des pages Hydroportail (onglet Seuils, fiche de synthèse).
const blocSeuil = (libelle, gravite, lignes) => `<a>${libelle}</a><dl><dt>Description</dt><dt>Type de seuil</dt><dd>Seuil absolu </dd>`
  + `<dt>Nature de seuil</dt><dd>Valeur historique - valeur forte - pic d&#039;un événement historique daté </dd>`
  + `<dt>Type de publication</dt><dd>Public hautes eaux </dd><dt>Indice de gravité</dt><dd>${gravite} </dd>`
  + `<dt>Date de dernière mise à jour</dt><dd>17/03/2022 09:28 TU</dd><dt>Valeurs de seuil de débit</dt><dd>Aucune valeur de seuil de débit </dd>`
  + `<dt>Valeurs de seuil de hauteur</dt><table><tr><th>Station</th><th>Valeur en hauteur</th><th>Tolérance</th><th>Date d&#039;activation</th><th>Date de désactivation</th></tr>`
  + lignes.map(([v, a, d]) => `<tr><td>J813 3010 01</td><td>${v}</td><td>0</td><td>${a}</td><td>${d}</td></tr>`).join('') + '</table></dl>';
const PAGE_SEUILS = `<h2>Listes des différents seuils</h2><ul><li>Autre (Crue du 05/01/2001)</li></ul>`
  + blocSeuil('Autre (Crue du 05/01/2001)', 54, [['2340', '17/03/2022 09:28 TU', 'Non renseigné(e)']])
  + blocSeuil('Autre (Crues du 12/02/1988 et du 04/10/2020)', 60, [['2.43', '12/04/2021 08:53 TU', '12/04/2021 08:53 TU'], ['2430', '12/04/2021 08:53 TU', 'Non renseigné(e)']])
  + '<footer>Mentions légales</footer>';

test('sync-referentiels : lecture des seuils Hydroportail, valeur active seulement', () => {
  const s = parseSeuilsHydroportail(PAGE_SEUILS, 'J813301001');
  assert.equal(s.length, 2);
  assert.equal(s[0].libelle, 'Autre (Crue du 05/01/2001)');
  assert.equal(s[0].hauteur_m, 2.34);
  assert.equal(s[0].indice_gravite, 54);
  assert.match(s[0].nature, /^Valeur historique/);
  // Saisie décimale désactivée, remplacée par la valeur en mm.
  assert.equal(s[1].hauteur_m, 2.43);
  assert.equal(s[1].valeurs.length, 2);
  assert.equal(s[1].ambigu, false);
  assert.equal(libelleCrue(s[1].libelle), 'Crues du 12/02/1988 et du 04/10/2020');
  // Deux valeurs actives : ambigu, rien n'est retenu.
  const double = PAGE_SEUILS.replace('12/04/2021 08:53 TU</td></tr><tr>', 'Non renseigné(e)</td></tr><tr>');
  assert.equal(parseSeuilsHydroportail(double, 'J813301001')[1].ambigu, true);
  assert.throws(() => parseSeuilsHydroportail('<html></html>', 'J1'), /format inattendu/);
});

test('sync-referentiels : maximum mesuré de la fiche de synthèse', () => {
  const html = '<th>Hi<br/><span>Hauteur instantanée (en mm)</span></th><td>\n -357 mm <br/><time>05/10/2026 à 17:00 TU</time></td>'
    + '<td>\n 2 174 mm\n<br/><time>28/02/2010 à 13:21 TU</time></td><h3>Débits caractéristiques</h3>';
  assert.deepEqual(parseMaxHauteur(html, 'J110301001'), { hauteur_m: 2.174, date: '2010-02-28T13:21Z' });
  assert.throws(() => parseMaxHauteur('<p></p>', 'J1'), /introuvables/);
  assert.equal(isoTU('30/04/2026 13:08 TU'), '2026-04-30T13:08Z');
  assert.equal(isoTU('Non renseigné(e)'), null);
});

test('tendance : une montée est une hausse', () => {
  const t = tendance([
    { date: '2026-10-20T06:00:00Z', hauteur_m: 1.0 },
    { date: '2026-10-20T07:00:00Z', hauteur_m: 1.1 },
    { date: '2026-10-20T08:00:00Z', hauteur_m: 1.3 },
  ]);
  assert.equal(t.label, 'hausse');
  assert.equal(t.delta_m, 0.3);
  assert.equal(t.cm_par_h, 15);
  assert.equal(tendance([{ date: '2026-10-20T06:00:00Z', hauteur_m: 2 }, { date: '2026-10-20T07:00:00Z', hauteur_m: 1.5 }]).label, 'baisse');
  assert.equal(tendance([{ date: '2026-10-20T06:00:00Z', hauteur_m: 1 }]).label, 'insuffisant');
});

test('derniers : la tendance d’une longue fenêtre porte sur les 3 dernières heures', () => {
  // Montée puis décrue sur 12 h : « dernier − premier » dirait stable.
  const pts = [1.0, 1.5, 2.0, 2.4, 2.6, 2.5, 2.3, 2.0, 1.7, 1.4, 1.2, 1.1, 1.0]
    .map((h, i) => ({ date: new Date(Date.UTC(2026, 9, 20, i)).toISOString(), hauteur_m: h }));
  assert.equal(tendance(pts).label, 'stable');
  const t = tendance(derniers(pts, 3));
  assert.equal(t.label, 'baisse');
  assert.equal(t.fenetre_h, 3);
  assert.equal(derniers(pts, 3).length, 4);
  assert.deepEqual(derniers([], 3), []);
});

test('seuilAtteint (trois seuils)', () => {
  const s = { s1: 1, s2: 1.5, s3: 2 };
  assert.equal(seuilAtteint(0.99, s), 'sous_s1');
  assert.equal(seuilAtteint(1, s), 's1');
  assert.equal(seuilAtteint(1.7, s), 's2');
  assert.equal(seuilAtteint(2.5, s), 's3');
  assert.equal(seuilAtteint(null, s), null);
});

test('officialLevel ramène Vigicrues 1..4 en 0..3 et rejette le reste', () => {
  assert.equal(officialLevel(1), 0);
  assert.equal(officialLevel('4'), 3);
  assert.equal(officialLevel(0), 0);
  assert.equal(officialLevel(null), null);
  assert.equal(officialLevel(''), null);
  assert.equal(officialLevel(7), null);
});

test('parseVigilance : niveau max et tronçons absents du flux', () => {
  const geo = { features: [
    { properties: { CdEntCru: 'BT14', NivInfViCr: 2, lbentcru: 'Trieux' } },
    { properties: { CdEntCru: 'XX1', NivInfViCr: 4 } },
  ] };
  const v = parseVigilance(geo, ['BT14', 'BT5']);
  assert.equal(v.statut, 'officiel');
  assert.equal(v.niveau_max.level, 1);
  assert.deepEqual(v.troncons_absents_du_flux, ['BT5']);
  assert.equal(parseVigilance({ features: [] }, ['BT5']).niveau_max.level, -1);
  assert.equal(parseVigilance({ ...geo, DtHrInfoVigiCru: '2026-11-11T08:55:05+00:00' }, ['BT14']).bulletin_le, '2026-11-11T08:55:05+00:00');
});

test('resoudreCommunes : une commune inconnue est une erreur, pas « aucune alerte »', () => {
  const noms = { 22278: 'Saint-Brieuc', 22113: 'Lannion', 22360: 'Trégueux', 22277: 'Saint-Brandan' };
  assert.deepEqual(resoudreCommunes(noms, 'lannion'), ['22113']);
  assert.deepEqual(resoudreCommunes(noms, ' Tregueux '), ['22360']);
  assert.deepEqual(resoudreCommunes(noms, '22278'), ['22278']);
  assert.deepEqual(resoudreCommunes(noms, 'saint br').sort(), ['22277', '22278']);
  assert.throws(() => resoudreCommunes(noms, 'Lanion'), (e) => e instanceof ToolError && /inconnue/.test(e.message));
  assert.throws(() => resoudreCommunes(noms, '22999'), ToolError);
  assert.throws(() => resoudreCommunes(noms, '--'), ToolError);
  // Référentiel indisponible : un code passe, un nom ne peut pas être vérifié.
  assert.deepEqual(resoudreCommunes({}, '22113'), ['22113']);
  assert.throws(() => resoudreCommunes({}, 'Lannion'), /indisponible/);
});

test('parseCarte lit alert_level, trie par niveau et garde le résumé départemental', () => {
  const payload = {
    grains: {
      22278: { alert_level: 1, date_frst_alrt: '202610200800', date_alrt_inc: '202610200815', proba_1h1: '3/5', proba_2h: '2/5' },
      22113: { alert_level: 2, date_frst_alrt: '202610200700', date_alrt_inc: '202610200830' },
      13001: { alert_level: 2 },
    },
    deps: { 22: { alert_level: '2', nb_new_alerts: 1, date_first_alert: '202610200700', date_last_alert: '202610200830' }, 13: { alert_level: '1' } },
  };
  const { departement_22, communes_22 } = parseCarte(payload, { 22278: 'Saint-Brieuc', 22113: 'Lannion' });
  assert.deepEqual(communes_22.map((c) => [c.nom, c.niveau]), [['Lannion', 2], ['Saint-Brieuc', 1]]);
  assert.equal(communes_22[1].proba_1h, '3/5');
  assert.equal(communes_22[0].premiere_alerte, '2026-10-20T07:00Z');
  assert.deepEqual(departement_22, { niveau: 2, nouvelles_alertes: 1, premiere_alerte: '2026-10-20T07:00Z', derniere_alerte: '2026-10-20T08:30Z' });
  assert.equal(parseCarte({ grains: {}, deps: {} }).departement_22, null);
});

test('isoCarte et echantillonner', () => {
  assert.equal(isoCarte('202610200830'), '2026-10-20T08:30Z');
  assert.equal(ageCarteMin('202610200830', Date.parse('2026-10-20T10:00Z')), 90);
  assert.equal(ageCarteMin('n/a'), null);
  const pts = Array.from({ length: 100 }, (_, i) => i);
  const e = echantillonner(pts, 10);
  assert.ok(e.length <= 11);
  assert.equal(e[e.length - 1], 99);
});

test('resolveStation : code, fragment de nom, ambiguïté', () => {
  const { stations } = construireConfig(SUIVIES, REFS, NOW);
  assert.equal(resolveStation(stations, 'j151301001').code, 'J151301001');
  assert.equal(resolveStation(stations, 'St Julien').code, 'J151301001');
  assert.equal(resolveStation(stations, 'Saint-Julien').code, 'J151301001');
  assert.equal(resolveStation(stations, 'gouet').code, 'J151301001');
  assert.equal(resolveStation(stations, 'Bon-Repos').code, 'J540212001');
  assert.throws(() => resolveStation(stations, 'Blavet'), (e) => e instanceof ToolError && /2 stations/.test(e.message));
  assert.throws(() => resolveStation(stations, 'J999'), /hors catalogue/);
});

test('JSON-RPC : initialize, notification, outil inconnu, méthode inconnue', async () => {
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const old = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(old.result.protocolVersion, '2025-06-18');
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.ok(list.result.tools.every((t) => t.annotations.readOnlyHint));
  const bad = await handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope' } });
  assert.equal(bad.error.code, -32602);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 5, method: 'foo' })).error.code, -32601);
  assert.equal((await handleRpc({ id: 6 })).error.code, -32600);
  // Réponse d'un client à une requête serveur : ignorée, pas d'erreur.
  assert.equal(await handleRpc({ jsonrpc: '2.0', id: 7, result: {} }), null);
  const ping = (n) => Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }));
  assert.equal((await handleRpc(ping(LOT_MAX))).length, LOT_MAX);
  assert.equal((await handleRpc(ping(LOT_MAX + 1))).error.code, -32600, 'un lot trop long est refusé en bloc');
  assert.equal(init.result.serverInfo.version, VERSION);
  assert.equal(VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
  // Règles transverses données au modèle : ne pas rassurer à tort, heures de Paris, ordre des prévisions.
  const { instructions } = init.result;
  assert.match(instructions, /Réponses courtes, en mots simples/);
  assert.match(instructions, /assistant IA spécialisé dans le suivi des crues/);
  assert.match(instructions, /Ne jamais rassurer à tort/);
  assert.match(instructions, /heure de Paris/);
  assert.match(instructions, /vigicrues_prevision/);
  assert.match(instructions, /get_prevision_horaire.*pas de Vigicrues/);
});

test('fetchJson : relance sur 503, budget global, réponse illisible', async (t) => {
  const reponses = [];
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    const r = reponses.shift();
    if (r === 'lent') {
      // Le minuteur d'AbortSignal.timeout ne retient pas la boucle d'événements : on la garde en vie.
      const garde = setTimeout(() => {}, 5000);
      return new Promise((_, ko) => signal.addEventListener('abort', () => { clearTimeout(garde); ko(signal.reason); }));
    }
    return r;
  });
  reponses.push(new Response('', { status: 503 }), Response.json({ ok: 1 }));
  assert.deepEqual(await fetchJson('https://exemple.test/a', 5000), { ok: 1 });
  reponses.push(new Response('', { status: 404 }), Response.json({ ok: 1 }));
  await assert.rejects(fetchJson('https://exemple.test/a', 5000), /exemple\.test injoignable \(HTTP 404\)/);
  reponses.length = 0;
  reponses.push(new Response('<html>', { status: 200 }));
  await assert.rejects(fetchJson('https://exemple.test/a', 5000), /réponse illisible/);
  // Une source lente est coupée au budget, sans le doubler par la relance.
  reponses.push('lent', 'lent');
  const t0 = Date.now();
  await assert.rejects(fetchJson('https://exemple.test/a', 700), /délai de 0\.7 s dépassé/);
  assert.ok(Date.now() - t0 < 1200);
  // Une réponse figée est abandonnée avant la fin du budget, puis relancée.
  reponses.length = 0;
  reponses.push('lent', Response.json({ ok: 2 }));
  const t1 = Date.now();
  assert.deepEqual(await fetchJson('https://exemple.test/a', 6000), { ok: 2 });
  assert.ok(Date.now() - t1 < 4000, 'première tentative coupée à 3 s, pas à 6 s');
});

test('adaptateur HTTP : GET, SSE refusé, POST, JSON illisible, jeton', async (t) => {
  const req = (method, { headers = {}, body } = {}) => new Request('https://mcp.test/mcp', { method, headers, body });
  const info = await handler(req('GET'));
  assert.equal(info.status, 200);
  assert.equal((await info.json()).version, VERSION);
  const sse = await handler(req('GET', { headers: { Accept: 'text/event-stream' } }));
  assert.equal(sse.status, 405);
  assert.match(sse.headers.get('allow'), /POST/);
  assert.equal((await handler(req('OPTIONS'))).status, 204);
  assert.equal((await handler(req('DELETE'))).status, 405);
  const ping = await handler(req('POST', { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }));
  assert.deepEqual(await ping.json(), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal((await handler(req('POST', { body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }))).status, 202);
  const bad = await handler(req('POST', { body: '{' }));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);

  // Signature Node (req, res) de Vercel.
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
  await handler({ method: 'POST', headers: {}, body: { jsonrpc: '2.0', id: 2, method: 'ping' } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.result, {});

  // Limitation de débit : 60 requêtes par minute et par IP, puis 429.
  assert.equal(debit('ip-a', 0).ok, true);
  for (let i = 0; i < 59; i++) debit('ip-a', 1000);
  assert.deepEqual(debit('ip-a', 30000), { ok: false, attendre_s: 30 });
  assert.equal(debit('ip-b', 30000).ok, true, 'une autre IP n’est pas pénalisée');
  assert.equal(debit('ip-a', 60000).ok, true, 'nouvelle fenêtre');
  process.env.MCP_RATE_LIMIT = '2';
  t.after(() => { delete process.env.MCP_RATE_LIMIT; });
  const ip = { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' };
  assert.equal((await handler(req('GET', { headers: ip }))).status, 200);
  assert.equal((await handler(req('OPTIONS', { headers: ip }))).status, 204, 'le préflight CORS n’est pas compté');
  assert.equal((await handler(req('GET', { headers: ip }))).status, 200);
  const trop = await handler(req('POST', { headers: ip, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }));
  assert.equal(trop.status, 429);
  assert.ok(Number(trop.headers.get('retry-after')) >= 1);
  assert.equal((await trop.json()).error.code, -32000);
  process.env.MCP_RATE_LIMIT = '0';
  assert.equal((await handler(req('GET', { headers: ip }))).status, 200, '0 désactive');
  delete process.env.MCP_RATE_LIMIT;

  process.env.MCP_TOKEN = 'secret';
  t.after(() => { delete process.env.MCP_TOKEN; });
  const refus = await handler(req('GET'));
  assert.equal(refus.status, 401);
  assert.equal(refus.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await handler(req('GET', { headers: { Authorization: 'Bearer faux' } }))).status, 401);
  assert.equal((await handler(req('GET', { headers: { Authorization: 'Bearer secret' } }))).status, 200);
  assert.equal((await handler(req('OPTIONS'))).status, 204);
});

// ── Simulation approchée, communes, barrages ───────────────────────────────

import { SIMULATION, calage, montee, simuler } from '../lib/simulation.js';
import { crueRecord, listDams } from '../lib/tools.js';
import { ficheCommune } from '../lib/sources.js';
import { TOOLS } from '../lib/tools.js';

// Station fictive : pas de 2 cm. Trois bâtiments, sous l'eau à partir d'une
// montée de 0,20 m, 0,60 m et 1,00 m (b_u), plancher à 0,10 / 0,50 / 0,90 m (b_h).
const STATION = {
  mode: 'abs', zero_ngf: 10, lit_ngf: 10.5, h_ref: 0.5, ecart_calage_m: 0,
  secteur_km: [3.3, 3.3], lit: 10,
  aire: Object.assign(new Array(251).fill(0), { 10: 100, 50: 300 }),
  routes: Object.assign(new Array(256).fill(0), { 30: 250 }),
  ppri: { nom: 'PPRi test', cellules: 200, aire: Object.assign(new Array(251).fill(0), { 0: 10, 10: 90 }), batiments: 2 },
  communes: [{ nom: 'A', batiments: 5 }, { nom: 'B', batiments: 4 }],
  bat_total: 9, bat_res_total: 6,
  b_u: [10, 30, 50], b_h: [5, 25, 45], b_c: [0, 0, 1], b_r: [1, 0, 1],
};

test('simulation : montée absolue ou relative selon le calage', () => {
  assert.equal(montee(STATION, 1.5), 1); // 10 + 1,5 − 10,5
  assert.equal(montee({ ...STATION, mode: 'rel' }, 1.5), 1); // 1,5 − 0,5
  assert.equal(calage(STATION).mode, 'absolu');
  const rel = calage({ ...STATION, mode: 'rel', zero_ngf: null, ecart_calage_m: null }, '2026-11-14');
  assert.equal(rel.fiabilite, 'faible');
  assert.match(rel.detail, /Aucune cote de zéro/);
});

test('simulation : surfaces, bâtiments par profondeur et par commune, routes, PPRi', () => {
  const r = simuler(STATION, 1.2, { pas: 0.02 }); // montée 0,70 m → indice 35
  assert.equal(r.montee_au_dessus_du_lit_m, 0.7);
  assert.equal(r.cote_eau_station_m_ngf, 11.2);
  assert.equal(r.surface_inondee_hors_lit_ha, 1); // 100 cellules de 100 m²
  assert.equal(r.routes_impraticables_m, 250);
  // Hauteurs au pied : 0,70 − 0,10 = 0,60 m (résidentiel) et 0,70 − 0,50 = 0,20 m.
  assert.equal(r.batiments.atteints, 2);
  assert.equal(r.batiments.atteints_residentiels, 1);
  assert.equal(r.batiments.sous_0_5_m_ou_plus, 1);
  assert.equal(r.batiments.dont_residentiels, 1);
  assert.deepEqual(r.batiments.par_hauteur_au_pied, { moins_de_0_5_m: 1, de_0_5_a_1_m: 1, de_1_a_2_m: 0, '2_m_et_plus': 0 });
  assert.equal(r.batiments.hauteur_max_m, 0.6);
  assert.equal(r.comparaison_ppri.enveloppe_alea_couverte_pct, 50);
  assert.deepEqual(r.par_commune.map((c) => [c.commune, c.sous_0_5_m_ou_plus, c.atteints]), [['A', 1, 2], ['B', 0, 0]]);
});

test('simulation : classes de la grille PPRi jusqu’à plus de 2 m', () => {
  const r = simuler(STATION, 3.2, { pas: 0.02, detail: false }); // montée 2,70 m
  // Hauteurs au pied : 2,60 m, 2,20 m et 1,80 m.
  assert.deepEqual(r.batiments.par_hauteur_au_pied, { moins_de_0_5_m: 0, de_0_5_a_1_m: 0, de_1_a_2_m: 1, '2_m_et_plus': 2 });
  assert.equal(r.batiments.sous_0_5_m_ou_plus, 3);
  assert.equal(r.batiments.dont_residentiels, 2);
});

test('simulation : sous le lit relevé, rien n’est inondé et aucune erreur', () => {
  const r = simuler(STATION, 0.1, { pas: 0.02 }); // montée −0,40 m
  assert.equal(r.surface_inondee_hors_lit_ha, 0);
  assert.equal(r.batiments.atteints, 0);
  assert.equal(r.batiments.sous_0_5_m_ou_plus, 0);
  assert.equal(r.batiments.hauteur_mediane_m, null);
  assert.equal(r.routes_impraticables_m, 0);
});

test('simulation : les tables livrées sont cohérentes', () => {
  const stations = Object.entries(SIMULATION.stations);
  assert.ok(stations.length >= 27);
  for (const [code, s] of stations) {
    assert.match(code, /^J\w+$/);
    assert.ok(['abs', 'rel'].includes(s.mode), code);
    if (s.mode === 'abs') assert.ok(s.zero_ngf != null && Math.abs(s.ecart_calage_m) <= 0.6, code);
    assert.equal(s.b_u.length, s.b_h.length, code);
    assert.equal(s.b_u.length, s.b_c.length, code);
    assert.ok(s.b_c.every((i) => i < s.communes.length), code);
    assert.equal(s.aire.length, 251, code);
    // La surface inondée ne peut que croître avec la hauteur.
    const bas = simuler(s, 1, { detail: false }); const haut = simuler(s, 3, { detail: false });
    assert.ok(haut.surface_inondee_hors_lit_ha >= bas.surface_inondee_hors_lit_ha, code);
    assert.ok(haut.batiments.atteints >= bas.batiments.atteints, code);
    assert.ok(haut.batiments.sous_0_5_m_ou_plus >= bas.batiments.sous_0_5_m_ou_plus, code);
    assert.ok(haut.routes_impraticables_m >= bas.routes_impraticables_m, code);
  }
});

test('crueRecord : plus haute crue connue ; outils déclarés', () => {
  assert.equal(crueRecord({ crues_historiques: [{ evenement: 'a', hauteur_m: 1 }, { evenement: 'b', hauteur_m: 2 }] }).evenement, 'b');
  assert.equal(crueRecord({ crues_historiques: [] }), null);
  for (const nom of ['simulate_flood', 'get_commune', 'list_dams']) assert.ok(TOOLS.some((t) => t.name === nom), nom);
});

test('ficheCommune et listDams', () => {
  assert.deepEqual(ficheCommune({ code: '22084', nom: 'Jugon-les-Lacs', population: 2500, surface: 5000 }), {
    code_insee: '22084', nom: 'Jugon-les-Lacs', population: 2500, superficie_km2: 50, densite_hab_km2: 50,
  });
  assert.equal(ficheCommune({ code: '22001', nom: 'X', population: 10, surface: 0 }).densite_hab_km2, null);
  const tous = listDams();
  assert.ok(tous.count >= 15 && tous.barrages.every((b) => b.nom && b.lat && b.lon));
  assert.ok(listDams('blavet').barrages.some((b) => /Guerlédan/.test(b.nom)));
  const vide = listDams('zzz');
  assert.equal(vide.count, 0);
  assert.match(vide.message, /5 m de chute/);
});

// ── Établissements sensibles ───────────────────────────────────────────────

import {
  analyseurCsv, couchesGeoIdeDepuisCsw, telephone, adresseFiness, adresseEducation, adresseIcpe, dansGeometrie, decodeXml, depuisEducation, depuisFiness, depuisIcpe, distanceGeometrie, entitesGml, exposition, libelleZone,
  NIV_COVADIS, nomPprGeoIde, zonesDuPoint,
} from '../scripts/sync-enjeux.js';
import { ENJEUX_ANCIENS_J, STATUTS, enjeux as ENJEUX, infosReleve, selection } from '../lib/enjeux.js';

const carre = (x0, y0, c) => ({ type: 'Polygon', coordinates: [[[x0, y0], [x0 + c, y0], [x0 + c, y0 + c], [x0, y0 + c], [x0, y0]]] });
const entite = (geom, props, ppri) => ({ geom, props, ppri, bbox: [geom.coordinates[0][0][0], geom.coordinates[0][0][1], geom.coordinates[0][2][0], geom.coordinates[0][2][1]] });

test('enjeux : géométrie (point dans polygone avec trou, distance)', () => {
  const troue = { type: 'Polygon', coordinates: [...carre(0, 0, 100).coordinates, carre(40, 40, 20).coordinates[0]] };
  assert.equal(dansGeometrie([10, 10], troue), true);
  assert.equal(dansGeometrie([50, 50], troue), false, 'dans le trou');
  assert.equal(dansGeometrie([150, 50], troue), false);
  assert.equal(dansGeometrie([150, 50], { type: 'MultiPolygon', coordinates: [carre(0, 0, 10).coordinates, carre(140, 40, 20).coordinates] }), true);
  assert.equal(Math.round(distanceGeometrie([130, 50], carre(0, 0, 100))), 30);
});

test('enjeux : exposition en zone, à proximité, hors zone, non déterminable', () => {
  const zonages = {
    ppri_reglementaire: [entite(carre(0, 0, 100), { CODEZONE: 'Zone rouge', NOM: 'Zone d’aléa fort' }, 'PPRi de Test')],
    ppri_alea: [entite(carre(0, 0, 100), { NIVALEA: 'F' }, 'PPRi de Test')],
    azi: [entite(carre(1000, 0, 100), { Nom_AZI: 'TRIEUX', NIVEAU_ALE: 'faible', Date_prod: '2004' })],
  };
  const base = { epsg: 2154, localisation_fiable: true };
  const dedans = exposition({ ...base, x: 50, y: 50 }, zonages);
  assert.equal(dedans.statut, 'en_zone_inondable');
  assert.deepEqual(dedans.ppri_zone_reglementaire, [{ ppri: 'PPRi de Test', zone: 'Zone rouge' }]);
  assert.deepEqual(dedans.ppri_alea, [{ ppri: 'PPRi de Test', alea: 'fort' }]);
  const proche = exposition({ ...base, x: 130, y: 50 }, zonages);
  assert.equal(proche.statut, 'a_proximite');
  assert.equal(proche.distance_min_m, 30);
  assert.equal(exposition({ ...base, x: 500, y: 500 }, zonages).statut, 'hors_zones_connues');
  assert.equal(exposition({ ...base, x: 1050, y: 50 }, zonages).azi[0].cours_eau, 'TRIEUX');
  const approx = exposition({ ...base, x: 50, y: 50, localisation_fiable: false, localisation: 'Ville' }, zonages);
  assert.equal(approx.statut, 'non_determinable', 'jamais « hors zone » faute de localisation');
  assert.equal(exposition({ ...base, x: null, y: null }, zonages).statut, 'non_determinable');
  assert.equal(zonesDuPoint([50, 50], zonages.azi).length, 0);
});

test('enjeux : libellé des zones réglementaires selon les champs du PPRi', () => {
  assert.deepEqual(libelleZone({ CODEZONE: 'Zone bleu', NOM: 'La zone bleue (B) est une zone où la crue centennale s’étend sans présenter de risques majeurs' }), { zone: 'Zone bleu', description: 'La zone bleue (B) est une zone où la crue centennale s’étend sans présenter de risques majeurs' });
  assert.deepEqual(libelleZone({ CODEZONE: '', NOM: 'Rouge tramé' }), { zone: 'Rouge tramé' });
  assert.deepEqual(libelleZone({ CODEZONE: 'PPRL-i de la Baie de Saint-Brieuc', NOM: 'Baie de Saint-Brieuc', Zonage: 'Non constructible R' }), { zone: 'Non constructible R' });
  assert.deepEqual(libelleZone({ CODEZONE: 'PPRL-i de la Baie de Saint-Brieuc', NOM: 'Baie de Saint-Brieuc' }), { zone: 'Baie de Saint-Brieuc' });
});

test('enjeux : PPR Géo-IDE, découverte dans le catalogue GéoBretagne', () => {
  const ide = 'https://ogc.geo-ide.developpement-durable.gouv.fr/wxs?map=/opt/data/carto/geoide-catalogue/1.4/org_37982/abc.internet.map';
  const csw = `<csw:GetRecordsResponse><csw:SearchResults>
    <csw:Record><dc:title>Zones réglementaires du plan de prévention des risques inondation de Perros-Guirec</dc:title>
      <dc:URI protocol="OGC:WMS" name="pprn_22ddtm20230153_zonereglementaireurba_S" description="v">${ide}</dc:URI>
      <dc:URI protocol="OGC:WFS" name="pprn_22ddtm20230153_zonereglementaireurba_S" description="t">${ide}</dc:URI></csw:Record>
    <csw:Record><dc:title>Zones d&apos;aléas par submersion marine du plan de prévention des risques naturels de Perros-Guirec</dc:title>
      <dc:URI protocol="OGC:WFS" name="pprn_22ddtm20230153_zonealeareference_117_S" description="t">${ide}</dc:URI></csw:Record>
    <csw:Record><dc:title>Ailleurs</dc:title>
      <dc:URI protocol="OGC:WFS" name="pprn_22ddtm1_zonereglementaireurba_S" description="t">https://exemple.org/wfs?map=x</dc:URI></csw:Record>
  </csw:SearchResults></csw:GetRecordsResponse>`;
  const c = couchesGeoIdeDepuisCsw(csw);
  assert.deepEqual(c.map((x) => [x.nom, x.nature, x.gaspar]), [
    ['pprn_22ddtm20230153_zonereglementaireurba_S', 'REG', '20230153'],
    ['pprn_22ddtm20230153_zonealeareference_117_S', 'ALEA', '20230153'],
  ], 'WMS ignoré, hors Géo-IDE ignoré');
  assert.equal(c[0].url, ide);
  assert.equal(nomPprGeoIde('20230153', c[0].titre), 'PPRi-sm de Perros-Guirec');
  assert.equal(nomPprGeoIde('99', 'Zones réglementaires du plan de prévention des risques inondation de Plérin'), 'PPR de Plérin');
  assert.equal(decodeXml('d&#39;eau &amp; mer'), 'd\'eau & mer');
});

test('enjeux : PPR Géo-IDE, lecture GML et standard COVADIS', () => {
  const pos = (x0, y0, c) => `${x0} ${y0} ${x0 + c} ${y0} ${x0 + c} ${y0 + c} ${x0} ${y0 + c} ${x0} ${y0}`;
  const gml = `<wfs:FeatureCollection><gml:featureMember><ms:z><ms:geometry><gml:MultiSurface srsName="EPSG:2154"><gml:surfaceMember><gml:Polygon>
    <gml:exterior><gml:LinearRing><gml:posList srsDimension="2">${pos(0, 0, 100)}</gml:posList></gml:LinearRing></gml:exterior>
    <gml:interior><gml:LinearRing><gml:posList srsDimension="2">${pos(40, 40, 20)}</gml:posList></gml:LinearRing></gml:interior>
    </gml:Polygon></gml:surfaceMember></gml:MultiSurface></ms:geometry>
    <ms:libellezon>R + Zone portuaire</ms:libellezon><ms:typereg>04</ms:typereg><ms:descriptio>Inondation par débordement de cours d&#39;eau</ms:descriptio></ms:z></gml:featureMember></wfs:FeatureCollection>`;
  const [e] = entitesGml(gml, 'test');
  assert.equal(e.geom.type, 'MultiPolygon');
  assert.equal(dansGeometrie([10, 10], e.geom), true);
  assert.equal(dansGeometrie([50, 50], e.geom), false, 'dans le trou');
  assert.deepEqual(e.bbox, [0, 0, 100, 100]);
  assert.equal(e.props.descriptio, 'Inondation par débordement de cours d\'eau');
  assert.deepEqual(libelleZone(e.props), { zone: 'R + Zone portuaire', reglement: 'interdiction stricte' });
  assert.throws(() => entitesGml(gml.replace('EPSG:2154', 'EPSG:4326'), 'test'), /projection/);
  assert.deepEqual([NIV_COVADIS['01'], NIV_COVADIS['02'], NIV_COVADIS['04'], NIV_COVADIS['06']], ['faible', 'moyen', 'fort', 'très fort']);
  const zonages = {
    ppri_reglementaire: [{ ...e, ppri: 'PPRi-sm de Test' }],
    ppri_alea: [{ ...e, ppri: 'PPRi-sm de Test', alea: 'très fort', phenomene: 'Inondation par submersion marine' }],
    azi: [],
  };
  const x = exposition({ epsg: 2154, localisation_fiable: true, x: 10, y: 10 }, zonages);
  assert.deepEqual(x.ppri_zone_reglementaire, [{ ppri: 'PPRi-sm de Test', zone: 'R + Zone portuaire', reglement: 'interdiction stricte' }]);
  assert.deepEqual(x.ppri_alea, [{ ppri: 'PPRi-sm de Test', alea: 'très fort', phenomene: 'Inondation par submersion marine' }]);
  const proche = exposition({ epsg: 2154, localisation_fiable: true, x: 50, y: 50 }, zonages);
  assert.equal(proche.statut, 'a_proximite', 'dans le trou, à 10 m du bord');
  assert.ok(proche.zones_proches.some((z) => z.phenomene === 'Inondation par submersion marine'));
});

test('enjeux : règles de sélection FINESS, éducation, Géorisques', () => {
  const f = { finess: '220000001', rs: 'EHPAD X', categ_lib: 'EHPAD', categ_niv2_lib: 'Etablissements pour Personnes Agées', categ_domaine: 'Médico-social', categ_code: '500', com_code: '22070', adresse_lib_routage: 'GUINGAMP', esms_capaInternat_inst: '80', esms_capaTot_inst: '85', geoloc_legal_x: '246000', geoloc_legal_y: '6846000', geoloc_legal_projection: 'EPSG:2154 RGF93 / Lambert-93 (Métropole)', geoloc_4326_lat: '48.5', geoloc_4326_long: '-3.1', geoloc_precision: '1-Précision parcelle, housenumber' };
  const e = depuisFiness(f);
  assert.equal(e.categorie, 'medico_social');
  assert.equal(e.capacite_hebergement, 80);
  assert.equal(e.telephone, undefined, 'sans numéro : pas de champ');
  assert.equal(depuisFiness({ ...f, telephone: '0296441010' }).telephone, '02 96 44 10 10');
  assert.equal(telephone('02 96 28 41 37'), '02 96 28 41 37');
  assert.equal(telephone('+33 2 96 28 41 37'), '02 96 28 41 37');
  assert.equal(telephone('296'), null, 'numéro incomplet : écarté, jamais complété');
  assert.equal(telephone(null), null);
  assert.equal(adresseFiness({ ...f, adresse_num_voie: '2', adresse_type_voie: 'R', adresse_nom_voie: 'DE LA GARE', adresse_code_postal: '22200' }), '2 rue DE LA GARE, 22200 GUINGAMP');
  assert.equal(adresseFiness({}), null);
  assert.equal(e.localisation_fiable, true);
  assert.equal(depuisFiness({ ...f, esms_capaInternat_inst: '.' }), null, 'sans hébergement : pas retenu');
  assert.equal(depuisFiness({ ...f, esms_capaInternat_inst: '.', categ_niv2_lib: 'Etablissements Hospitaliers' }).categorie, 'sante');
  assert.equal(depuisFiness({ ...f, geoloc_precision: '4-Précision mairie' }).localisation_fiable, false);
  const ecole = { identifiant_de_l_etablissement: '0220001A', type_etablissement: 'Ecole', etat: 'OUVERT', nom_etablissement: 'École', code_commune: '22070', nom_commune: 'Guingamp', coordx_origine: 246000, coordy_origine: 6846000, epsg_origine: 'EPSG:2154', precision_localisation: 'Numéro de rue', hebergement: 0 };
  assert.equal(depuisEducation(ecole).localisation_fiable, true);
  const ec = depuisEducation({ ...ecole, telephone: '02 96 28 41 37', adresse_1: '20 rue Nationale', adresse_2: 'BP 2', code_postal: '22230', mail: 'ce.0220149T@ac-rennes.fr' });
  assert.equal(ec.telephone, '02 96 28 41 37');
  assert.equal(ec.adresse, '20 rue Nationale, BP 2, 22230 Guingamp');
  assert.equal(ec.courriel, 'ce.0220149T@ac-rennes.fr');
  assert.equal(depuisEducation({ ...ecole, mail: 'pas un courriel' }).courriel, undefined);
  assert.equal(adresseEducation({}), null);
  assert.equal(depuisEducation({ ...ecole, precision_localisation: 'Ville' }).localisation_fiable, false);
  assert.equal(depuisEducation({ ...ecole, type_etablissement: 'Service Administratif' }), null);
  assert.equal(depuisEducation({ ...ecole, etat: 'FERME' }), null);
  const icpe = { codeAIOT: '1', raisonSociale: 'Usine', statutSeveso: 'Seveso seuil haut', ied: false, etatActivite: 'En exploitation avec titre', codeInsee: '22070', commune: 'Guingamp', coordonneeXAIOT: 1, coordonneeYAIOT: 2, systemeCoordonneesAIOT: '2154' };
  assert.equal(depuisIcpe(icpe).type, 'Seveso seuil haut');
  const ic = depuisIcpe({ ...icpe, adresse1: '48 RUE PRINCIPALE', codePostal: '22160', siret: '35151645500018' });
  assert.equal(ic.adresse, '48 RUE PRINCIPALE, 22160 Guingamp');
  assert.equal(ic.siret, '35151645500018');
  assert.equal(depuisIcpe(icpe).adresse, undefined, 'sans rue : pas d’adresse');
  assert.equal(depuisIcpe({ ...icpe, siret: '123' }).siret, undefined);
  assert.equal(adresseIcpe({}), null);
  assert.equal(depuisIcpe({ ...icpe, statutSeveso: 'Non Seveso' }), null);
  assert.equal(depuisIcpe({ ...icpe, statutSeveso: null, ied: true }).type, 'IED');
  assert.equal(depuisIcpe({ ...icpe, etatActivite: "En fin d'exploitation" }), null);
});

test('enjeux : analyse CSV en flux (guillemets, virgules, retours à la ligne)', () => {
  const lignes = [];
  const csv = analyseurCsv((c) => lignes.push(c));
  csv.pousser('a,"b,1","c ""x"""\n"multi\nligne",');
  csv.pousser('"",z\r\n');
  csv.finir();
  assert.deepEqual(lignes, [['a', 'b,1', 'c "x"'], ['multi\nligne', '', 'z']]);
});

test('enjeux : sélection par communes, tri par exposition, comptes', () => {
  const E = [
    { id: 'a', nom: 'B', categorie: 'sante', commune_insee: '22070', exposition: { statut: 'hors_zones_connues' } },
    { id: 'b', nom: 'A', categorie: 'enseignement', commune_insee: '22070', exposition: { statut: 'a_proximite' } },
    { id: 'c', nom: 'C', categorie: 'sante', commune_insee: '22070', exposition: { statut: 'en_zone_inondable' } },
    { id: 'd', nom: 'D', categorie: 'sante', commune_insee: '22113', exposition: { statut: 'en_zone_inondable' } },
  ];
  const s = selection({ communes: ['22070'] }, E);
  assert.equal(s.total, 3);
  assert.deepEqual(s.etablissements.map((e) => e.id), ['c', 'b'], 'hors zone compté, pas listé');
  assert.deepEqual(s.comptes, { en_zone_inondable: 1, a_proximite: 1, non_determinable: 0, hors_zones_connues: 1 });
  assert.equal(selection({ communes: ['22070'], tous: true }, E).etablissements.length, 3);
  assert.equal(selection({ communes: ['22070'], categorie: 'sante' }, E).total, 2);
});

test('enjeux : données livrées cohérentes', () => {
  assert.match(ENJEUX.releve_le, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(ENJEUX.etablissements.length > 1000);
  const ids = new Set();
  for (const e of ENJEUX.etablissements) {
    assert.ok(!ids.has(e.id), `doublon ${e.id}`); ids.add(e.id);
    assert.ok(STATUTS.includes(e.exposition.statut), e.id);
    assert.match(e.commune_insee, /^22\d{3}$/, e.id);
    if (e.exposition.statut === 'en_zone_inondable') assert.ok(e.exposition.ppri_zone_reglementaire || e.exposition.ppri_alea || e.exposition.azi, e.id);
  }
  assert.ok(ENJEUX.etablissements.some((e) => e.exposition.statut === 'en_zone_inondable'));
  // Relevé mensuel : un relevé manqué (62 jours au plus) n'alerte pas, deux oui.
  assert.equal(infosReleve(Date.parse(ENJEUX.releve_le) + 62 * 86400000).releve_ancien, undefined);
  assert.equal(infosReleve(Date.parse(ENJEUX.releve_le) + (ENJEUX_ANCIENS_J + 1) * 86400000).releve_ancien, true);
});

import { enjeuxTroncon } from '../lib/tools.js';

test('synthèse : enjeux d’un tronçon en vigilance', () => {
  const t = enjeuxTroncon('BT14');
  assert.ok(t.en_zone_inondable >= 1);
  assert.ok(t.exposes.every((e) => ['en_zone_inondable', 'a_proximite'].includes(e.statut)));
  assert.match(t.detail, /BT14/);
  assert.equal(enjeuxTroncon('BT99'), null, 'tronçon sans commune du RIC');
});

// ── Catalogue public ───────────────────────────────────────────────────────

import { SCHEMA, catalogue } from '../lib/catalogue.js';
import stationsApi from '../api/stations.js';

test('catalogue public : stations, seuils sourcés, schéma', async () => {
  const c = await catalogue();
  assert.equal(c.schema, SCHEMA);
  assert.match(c.releve_le, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(c.stations.length, 27);
  const jugon = c.stations.find((s) => s.code === 'J110301001');
  assert.equal(jugon.seuils_m.s1, null);
  assert.equal(jugon.seuils.s1, null);
  const andel = c.stations.find((s) => s.code === 'J131301001');
  assert.equal(andel.crue_record.hauteur_m, 3.43);
  assert.equal(andel.seuils.s3.hauteur_m, 3.43);
  assert.equal(c.stations.find((s) => s.code === 'J161401002').troncon, null);
});

test('catalogue public : GET seulement, CORS ouvert', async () => {
  const appel = async (method) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; return this; } };
    await stationsApi({ method }, res);
    return res;
  };
  const ok = await appel('GET');
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(JSON.parse(ok.body).stations.length, 27);
  assert.equal((await appel('OPTIONS')).statusCode, 204);
  assert.equal((await appel('POST')).statusCode, 405);
});

// ── Version 1.9 : lots Hub'Eau, balayage réutilisé, périmètre des stations ──

import { LOT_HUBEAU, hubeauSeries, lots } from '../lib/sources.js';
import { perimetreStation } from '../lib/tools.js';
import { communeActuelle } from '../scripts/sync-referentiels.js';

// Hub'Eau simulé : une mesure récente par station demandée.
function fauxHubeau(t, { panne } = {}) {
  const appels = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const codes = new URL(url).searchParams.get('code_entite').split(',');
    appels.push(codes);
    if (panne && codes.includes(panne)) return new Response('indisponible', { status: 404 });
    const date_obs = new Date(Date.now() - 600000).toISOString();
    return Response.json({ data: codes.map((code_station) => ({ code_station, date_obs, resultat_obs: 500 })), next: null });
  });
  return appels;
}

test('Hub’Eau : lecture par lots parallèles, tout ou rien', async (t) => {
  assert.deepEqual(lots([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  const codes = Array.from({ length: 2 * LOT_HUBEAU + 1 }, (_, i) => `J${String(i).padStart(9, '0')}`);
  const appels = fauxHubeau(t);
  const series = await hubeauSeries(codes, 3);
  assert.equal(appels.length, 3, 'trois lots pour 19 stations');
  assert.ok(appels.every((lot) => lot.length <= LOT_HUBEAU));
  assert.equal(Object.keys(series).length, codes.length, 'aucune station perdue entre les lots');
  assert.equal(series[codes[0]][0].valeur, 0.5, 'millimètres convertis en mètres');
  t.mock.restoreAll();
  fauxHubeau(t, { panne: codes[codes.length - 1] });
  await assert.rejects(hubeauSeries(codes, 3), /injoignable/, 'un lot en échec ne donne pas des stations « sans donnée »');
});

test('balayage : la synthèse puis un balayage ne lisent Hub’Eau qu’une fois', async (t) => {
  const appels = fauxHubeau(t);
  const appeler = async (marge_m) => (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scan_stations', arguments: { marge_m } } })).result.structuredContent;
  const a = await appeler(0);
  const lus = appels.length;
  assert.equal(lus, Math.ceil(a.stations_interrogees / LOT_HUBEAU));
  assert.equal(a.sans_donnee.length, 0);
  const b = await appeler(2);
  assert.equal(appels.length, lus, 'second balayage servi par la lecture précédente');
  assert.equal(b.consulte_le, a.consulte_le, 'la date annoncée est celle de la lecture, pas de la réponse');
  assert.equal(b.marge_m, 2, 'la marge reste propre à chaque appel');
});

test('enjeux par station : la commune de la station est toujours dans le périmètre', async () => {
  const { stations } = await getConfig();
  const pledran = perimetreStation(stations.J140531001);
  assert.ok(pledran.communes.includes(stations.J140531001.commune_insee), 'Plédran, absente du RIC, est ajoutée');
  assert.match(pledran.libelle, /que le RIC ne liste pas/);
  assert.equal(new Set(pledran.communes).size, pledran.communes.length);
  const julien = perimetreStation(stations.J151301001);
  assert.doesNotMatch(julien.libelle, /ne liste pas/, 'Saint-Julien figure déjà au RIC');
  assert.equal(pledran.communes.length, julien.communes.length + 1);
  const binic = perimetreStation(stations.J161401002);
  assert.deepEqual(binic.communes, ['22055'], 'Binic-Étables-sur-Mer, pas le code d’avant fusion (22007)');
  assert.ok(selection({ communes: binic.communes }).total > 0, 'les écoles et résidences de la commune sont retrouvées');
  assert.match(binic.libelle, /hors tronçon de vigilance/);
  const trebrivan = perimetreStation(stations.J371301001);
  assert.match(trebrivan.libelle, /tronçon BT2 .* sans commune des Côtes-d’Armor dans le RIC/, 'rattachée à un tronçon : pas « hors tronçon »');
  assert.throws(() => perimetreStation({ nom: 'X', troncon: null, commune_insee: null }), ToolError);
});

test('erreurs de demande, pas de source : niveau absent, tronçon sans commune au RIC', async () => {
  const appeler = async (name, args) => (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  const s1 = await appeler('simulate_flood', { code: 'J110301001', niveau: 's1' });
  assert.equal(s1.isError, true);
  assert.match(s1.content[0].text, /^Niveau « s1 » indisponible/, 'Jugon-les-Lacs n’a pas de s1 : ce n’est pas une panne');
  const bt2 = await appeler('get_enjeux_sensibles', { troncon: 'BT2' });
  assert.match(bt2.content[0].text, /^Tronçon BT2 Aulne : l’annexe 8 du RIC n’y rattache aucune commune .*J371301001/);
  const inconnu = await appeler('get_enjeux_sensibles', { troncon: 'BT99' });
  assert.match(inconnu.content[0].text, /^Tronçon « BT99 » inconnu/);
});

test('sync-referentiels : commune fusionnée remplacée par la commune en vigueur', async () => {
  const actuelles = { 22055: 'Binic-Étables-sur-Mer', 22307: 'Saint-Julien' };
  const jamais = async () => { throw new Error('recherche par coordonnées inutile'); };
  assert.deepEqual(await communeActuelle('J151301001', '22307', actuelles, jamais), { commune_insee: '22307', commune: 'Saint-Julien' });
  assert.deepEqual(
    await communeActuelle('J161401002', '22007', actuelles, async () => ({ code: '22055', nom: 'Binic-Étables-sur-Mer' })),
    { commune_insee: '22055', commune: 'Binic-Étables-sur-Mer', commune_insee_referentiel: '22007' },
  );
  await assert.rejects(communeActuelle('J161401002', '22007', actuelles, async () => undefined), /aucune commune trouvée/);
});

// ── Prévisions officielles Vigicrues ───────────────────────────────────────

import {
  assemblerPrevision, blocVigicrues, parseSerie, presenterPrevision, previsionVigicrues, previsionsVigicrues, viderCachePrevisions, vigilanceTroncon,
} from '../lib/previsions_vigicrues.js';
import { fetchJsonStatut } from '../lib/http.js';

const VIGI = JSON.parse(readFileSync(new URL('./donnees/vigicrues_previsions.json', import.meta.url)));
const T_VIGI = Date.parse('2026-12-10T07:00:00Z');
const ok200 = (corps) => ({ status: 200, corps });

const prevEnCours = (avecQ = true) => assemblerPrevision('J151301001', parseSerie(ok200(VIGI.H), 'H'), avecQ ? parseSerie(ok200(VIGI.Q), 'Q') : null, T_VIGI);

test('Vigicrues prévisions : lecture des trois réponses du service', () => {
  const H = parseSerie(ok200(VIGI.H), 'H');
  assert.equal(H.unite, 'm');
  assert.equal(H.points.length, 48);
  assert.equal(H.produite_le, '2026-12-10T05:30:00+00:00');
  assert.match(H.commentaire, /tendance haute/);
  assert.equal(parseSerie(ok200(VIGI.vide), 'H'), null);
  // « Pas une station de prévisions » : en 200 avec error_msg (observé) ou en 400.
  assert.equal(parseSerie(ok200(VIGI.pas_station_prevision), 'H').sans_prevision, true);
  assert.equal(parseSerie({ status: 400, corps: VIGI.pas_station_prevision }, 'Q').sans_prevision, true);
  assert.throws(() => parseSerie(ok200({ autre: 1 }), 'H'), /format inattendu/);
  // Une réponse d'une autre grandeur que celle demandée n'est pas prise pour elle.
  assert.equal(parseSerie(ok200(VIGI.H), 'Q'), null);
});

test('Vigicrues prévisions : statut explicite, horizon, fourchette, source', () => {
  const v = prevEnCours();
  assert.equal(v.statut, 'prevision_en_cours');
  assert.equal(v.horizon.fin, '2026-12-11T23:00:00.000Z');
  assert.equal(v.horizon.heures_restantes, 40);
  const p = presenterPrevision(v);
  assert.equal(p.debit_m3s.maximum_prevu.valeur, 15);
  assert.deepEqual(p.debit_m3s.maximum_prevu.fourchette, [12.75, 18]);
  assert.equal(p.debit_m3s.maximum_fourchette_haute.valeur, 18);
  assert.ok(p.hauteur_m.points.length <= 25 && p.produite_le && p.commentaire_spc && /Vigicrues/.test(p.source));
  const vide = assemblerPrevision('J151301001', null, null, T_VIGI);
  assert.equal(vide.statut, 'aucune_prevision_en_cours');
  assert.match(vide.libelle, /^Aucune prévision Vigicrues/);
  const sans = assemblerPrevision('J061161001', parseSerie(ok200(VIGI.pas_station_prevision), 'H'), parseSerie(ok200(VIGI.pas_station_prevision), 'Q'), T_VIGI);
  assert.equal(sans.statut, 'station_sans_prevision');
  assert.match(sans.libelle, /^Aucune prévision Vigicrues/);
  assert.equal(assemblerPrevision('X', parseSerie(ok200(VIGI.H), 'H'), null, Date.parse('2026-12-13T00:00:00Z')).statut, 'prevision_echue');
});

test('Vigicrues prévisions : mémorisées, panne dite « indisponible », jamais « sans prévision »', async () => {
  viderCachePrevisions();
  let appels = 0;
  const lire = async (url) => { appels++; return ok200(url.includes('GrdSimul=H') ? VIGI.H : VIGI.Q); };
  assert.equal((await previsionVigicrues('J151301001', { now: T_VIGI, lire })).statut, 'prevision_en_cours');
  await previsionVigicrues('J151301001', { now: T_VIGI + 60000, lire });
  assert.equal(appels, 2, 'H et Q lus une fois, puis mémorisés');
  const panne = async () => { throw new Error('www.vigicrues.gouv.fr injoignable (HTTP 503)'); };
  const r = await previsionsVigicrues(['J110301001'], { now: T_VIGI, lire: panne });
  assert.equal(r.J110301001.statut, 'indisponible');
  assert.match(r.J110301001.erreur, /503/);
  viderCachePrevisions();
});

test('fetchJsonStatut : corps d’une réponse 4xx rendu sans relance', async (t) => {
  const reponses = [Response.json(VIGI.pas_station_prevision, { status: 400 }), Response.json({ ok: 1 })];
  t.mock.method(globalThis, 'fetch', async () => reponses.shift());
  assert.deepEqual(await fetchJsonStatut('https://exemple.test/p', 3000), { status: 400, corps: VIGI.pas_station_prevision });
  assert.deepEqual(await fetchJsonStatut('https://exemple.test/p', 3000), { status: 200, corps: { ok: 1 } });
});


test('get_prevision : bloc Vigicrues du résumé, station non lue jamais « sans prévision »', () => {
  const b = blocVigicrues({
    J151301001: prevEnCours(),
    J110301001: assemblerPrevision('J110301001', null, null, T_VIGI),
    J061161001: { code: 'J061161001', statut: 'indisponible', libelle: 'non lue' },
  });
  assert.deepEqual(b.stations_avec_prevision_en_cours.map((x) => x.code), ['J151301001']);
  assert.equal(b.stations_avec_prevision_en_cours[0].maximum_prevu.debit_m3s.valeur, 15);
  assert.deepEqual(b.stations_prevision_non_lue, ['J061161001']);
  assert.ok(!b.message);
  assert.match(blocVigicrues({ J110301001: assemblerPrevision('J110301001', null, null, T_VIGI) }).message, /Aucune prévision Vigicrues en cours/);
});

test('vigilanceTroncon : tronçon de la station, ou motif', () => {
  const vig = { bulletin_le: 'b', troncons: [{ troncon: 'BT14', libelle: 'Trieux', level: 1, libelle_niveau: 'Jaune' }] };
  assert.equal(vigilanceTroncon(vig, { troncon: 'BT14' }).level, 1);
  assert.match(vigilanceTroncon(vig, { troncon: null }).motif, /hors tronçon/);
  assert.match(vigilanceTroncon({ erreur: 'HTTP 503' }, { troncon: 'BT14' }).motif, /non lue/);
});

// ── Prévision demain / après-demain ────────────────────────────────────────

import { RELEVE_ANCIEN_H as PREV_ANCIEN_H, previsionResume, previsionStation, previsionSynthese, situerHauteur } from '../lib/prevision_j0.js';
import { aideDecision } from '../lib/decision.js';
import docPrevision from '../data/prevision_j0.json' with { type: 'json' };

const DOC_PREV = {
  genere_utc: '2026-12-12T08:30:00Z', emission: '2026-12-12',
  jours: { hier: '2026-12-11', aujourdhui: '2026-12-12', demain: '2026-12-13', apres_demain: '2026-12-14' },
  methode: {}, mer: {}, evaluation: {}, avertissements: ['a'], sources: ['s'], estuaires: [],
  stations: {
    A: { nom: 'Calme', disponible: true, q99_m3s: 10, situation: { debits: [{ date: '2026-12-11', q_max_m3s: 1, origine: 'élaboré' }] },
      pluie_prevue_mm: {}, demain: { jour: '2026-12-13', probabilite_depassement_q99: 0.02 }, apres_demain: { jour: '2026-12-14', probabilite_depassement_q99: 0.05 } },
    B: { nom: 'Haute', disponible: true, q99_m3s: 10, situation: { debits: [{ date: '2026-12-11', q_max_m3s: 8, origine: 'estimé temps réel' }] },
      pluie_prevue_mm: {}, demain: { jour: '2026-12-13', probabilite_depassement_q99: 0.6 }, apres_demain: { jour: '2026-12-14', probabilite_depassement_q99: 0.4 } },
    C: { nom: 'Vide', disponible: false, motif: 'entrées manquantes : rr_d1' },
  },
};

test('get_prevision : demain et après-demain datés depuis aujourd’hui, ancienneté signalée', () => {
  const t = Date.parse('2026-12-12T10:00:00Z');
  const a = previsionStation('B', t, DOC_PREV);
  assert.equal(a.emission, '2026-12-12');
  assert.equal(a.demain.jour, '2026-12-13');
  assert.ok(!a.releve_ancien);
  assert.match(a.lecture, /n’est pas une absence de risque/);
  assert.match(a.lecture, /ne jamais présenter une hauteur prévue comme un maximum/);
  // Le lendemain sans nouveau calcul : « demain » n'est plus celui d'aujourd'hui, c'est dit.
  assert.match(previsionStation('B', Date.parse('2026-12-13T09:00:00Z'), DOC_PREV).releve_ancien, /pas d’aujourd’hui/);
  assert.ok(previsionStation('B', t + (PREV_ANCIEN_H + 1) * 36e5, DOC_PREV).releve_ancien);
  assert.equal(previsionStation('Z', t, DOC_PREV).disponible, false);
  const r = previsionResume(t, DOC_PREV);
  assert.deepEqual(r.stations.map((s) => s.code), ['B', 'A', 'C']);
  assert.equal(r.stations[0].debit_hier_origine, 'estimé temps réel');
  assert.equal(r.stations[2].motif, 'entrées manquantes : rr_d1');
  assert.ok(TOOLS.some((x) => x.name === 'get_prevision'));
});

test('get_summary : signal de la prévision expérimentale, en dernière vérification', () => {
  const t = Date.parse('2026-12-12T10:00:00Z');
  const doc = { ...DOC_PREV, estuaires: [{ nom: 'Trieux à Pontrieux', demain: { jour: '2026-12-13', facteurs: ['rivière haute', 'surcote'], niveau: 'concomitance à surveiller' }, apres_demain: { jour: '2026-12-14', facteurs: ['surcote'], niveau: 'un facteur' } }] };
  const p = previsionSynthese(t, doc);
  // Seuil par défaut 30 % : B demain (60 %) et après-demain (40 %), pas A.
  assert.equal(p.seuil_alerte, 0.3);
  assert.deepEqual(p.stations_au_seuil_alerte.map((l) => [l.code, l.echeance]), [['B', 'demain'], ['B', 'apres_demain']]);
  assert.deepEqual(p.estuaires_facteurs_reunis.map((e) => [e.nom, e.echeance]), [['Trieux à Pontrieux', 'demain']]);
  assert.equal(p.probabilite_max.code, 'B');
  assert.match(p.nature, /EXPÉRIMENTALE/);
  assert.ok(!p.releve_ancien);
  const base = {
    vigilance: { troncons: [] }, stations: { en_alerte: [], en_hausse: [], sans_donnee_detail: [] },
    apic_22: {}, vigicrues_flash_22: {}, configuration: {},
  };
  const v = aideDecision({ ...base, previsions_experimentales: p }).verifications;
  assert.deepEqual(v.at(-1), { type: 'prevision_experimentale', stations: ['B'], estuaires: ['Trieux à Pontrieux'] });
  // Calcul d'un autre jour : signalé ancien.
  const vieux = aideDecision({ ...base, previsions_experimentales: previsionSynthese(Date.parse('2026-12-14T10:00:00Z'), doc) }).verifications;
  assert.equal(vieux.at(-1).calcul, 'ancien');
  // Rien au seuil : pas de vérification.
  const calme = { ...DOC_PREV, stations: { A: DOC_PREV.stations.A } };
  assert.ok(!aideDecision({ ...base, previsions_experimentales: previsionSynthese(t, calme) }).verifications.length);
});

test('get_prevision : hauteur attendue située par rapport aux seuils, borne basse prudente', () => {
  const seuils = { s1: 1.95, s2: 2.18, s3: 2.24 };
  assert.equal(situerHauteur({ m: 0.68 }, seuils).seuil_atteint, 'sous_s1');
  assert.equal(situerHauteur({ m: 2.2 }, seuils).seuil_atteint, 's2');
  // Débit au-delà de la courbe : borne basse 1,85 m, sous s1 → on ne conclut pas.
  assert.equal(situerHauteur({ m: null, superieure_a_m: 1.85 }, seuils).seuil_atteint, 'indetermine');
  assert.equal(situerHauteur({ m: null, superieure_a_m: 2.0 }, seuils).seuil_atteint, 'au_moins_s1');
  assert.equal(situerHauteur({ m: 1 }, { s1: null, s2: 2.12, s3: 2.17 }).seuil_atteint, 'sous_s2');

  const t = Date.parse('2026-12-12T10:00:00Z');
  const doc = structuredClone(DOC_PREV);
  doc.stations.A.demain.hauteur_attendue = { mediane: { m: 0.5, courbe: 'recente' }, haute: { m: 2.0, courbe: 'recente' } };
  const a = previsionStation('A', t, doc, seuils);
  assert.equal(a.demain.hauteur_attendue.haute.seuil_atteint, 's1');
  assert.equal(a.demain.hauteur_attendue.mediane.seuil_atteint, 'sous_s1');
  assert.ok(!a.apres_demain.hauteur_attendue); // ancien calcul sans hauteur : rien d'inventé
  assert.equal(previsionResume(t, doc, { A: seuils }).stations.find((s) => s.code === 'A').demain.hauteur_attendue.haute.seuil_atteint, 's1');
  // Synthèse : A n'atteint pas 30 % mais sa hauteur haute atteint s1 → signalée.
  const p = previsionSynthese(t, doc, { A: seuils });
  assert.deepEqual(p.stations_hauteur_haute_au_premier_seuil.map((l) => [l.code, l.seuil_atteint]), [['A', 's1']]);
  const v = aideDecision({
    vigilance: { troncons: [] }, stations: { en_alerte: [], en_hausse: [], sans_donnee_detail: [] },
    apic_22: {}, vigicrues_flash_22: {}, configuration: {}, previsions_experimentales: p,
  }).verifications;
  assert.deepEqual(v.at(-1).stations, ['B', 'A']);
  // Sans seuils connus : pas de signal de hauteur.
  assert.equal(previsionSynthese(t, doc).stations_hauteur_haute_au_premier_seuil.length, 0);
});

test('data/prevision_j0.json : 27 stations, deux échéances datées après l’émission, estuaires', () => {
  const d = docPrevision;
  assert.equal(Object.keys(d.stations).length, 27);
  assert.ok(d.jours.demain > d.emission && d.jours.apres_demain > d.jours.demain);
  for (const s of Object.values(d.stations).filter((x) => x.disponible)) {
    for (const k of ['demain', 'apres_demain']) {
      assert.equal(s[k].jour, d.jours[k]);
      assert.ok(s[k].probabilite_depassement_q99 >= 0 && s[k].probabilite_depassement_q99 <= 1);
    }
  }
  assert.ok(d.estuaires.length >= 5);
  assert.ok(d.avertissements.some((a) => /Vigicrues/.test(a)));
});
