import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/mcp.js';
import { getConfig } from '../lib/config.js';
import { AVANCE_HORLOGE_MIN, BULLETIN_ANCIEN_MIN, aideDecision, etatBulletin, etatCarte, etatStations, verdict } from '../lib/decision.js';
import { hubeauSeries } from '../lib/sources.js';
import { TOOLS } from '../lib/tools.js';
import { readFileSync } from 'node:fs';
import { lireMeteo } from '../lib/meteo.js';
import { lireMarees } from '../lib/marees.js';
import { lireSurcoteShom } from '../lib/shom.js';
import { lireModeleShom } from '../lib/shom_modele.js';
import { bulletinLocal } from '../lib/bulletin_spc.js';

const NOW = Date.parse('2026-12-07T15:20:00Z');
const ST_JULIEN = 'J151301001';
const BON_REPOS = 'J540212001';

// La prévision expérimentale vient du calcul du jour (data/prevision_j0.json),
// refait chaque matin juste avant les tests : son signal dépend du jour. Il est
// mis à part ici, après avoir vérifié qu'il vient en dernier et reprend le bloc
// previsions_experimentales de la synthèse.
function horsPrevision({ verifications }, pe) {
  const i = verifications.findIndex(({ type }) => type === 'prevision_experimentale');
  const signale = [...(pe?.stations_au_seuil_alerte ?? []), ...(pe?.stations_hauteur_haute_au_premier_seuil ?? []), ...(pe?.estuaires_facteurs_reunis ?? [])].length > 0;
  assert.equal(i >= 0, signale, 'signal de prévision expérimentale si et seulement si le calcul du jour en donne un');
  if (i >= 0) assert.equal(i, verifications.length - 1, 'prévision expérimentale en dernier');
  return verifications.filter(({ type }) => type !== 'prevision_experimentale');
}

// Météo calme (5 secteurs) et marée au modèle, autour de `t0` : rien à surveiller.
const BULLETIN_HTML = readFileSync(new URL('./donnees/bulletin_local_8.html', import.meta.url), 'utf8');
function meteoCalme(t0, sols = false) {
  const debut = Math.floor(t0 / 3600000) * 3600 - 24 * 3600;
  const time = Array.from({ length: 6 * 24 }, (_, i) => debut + i * 3600);
  const un = sols
    ? { hourly: Object.fromEntries([['time', time], ...['0_to_1', '1_to_3', '3_to_9', '9_to_27', '27_to_81'].map((k) => [`soil_moisture_${k}cm`, time.map(() => 0.25)])]) }
    : {
      hourly: { time, precipitation: time.map(() => 0), wind_speed_10m: time.map(() => 15), wind_gusts_10m: time.map(() => 30), wind_direction_10m: time.map(() => 180), pressure_msl: time.map(() => 1020) },
      daily: { time: Array.from({ length: 5 }, (_, i) => debut + 24 * 3600 * (i + 1)), precipitation_sum: [1, 1, 1, 1, 1] },
    };
  return Array.from({ length: 5 }, () => un);
}
function mareeModele(t0) {
  const debut = Math.floor(t0 / 900000) * 900 - 24 * 3600;
  const time = Array.from({ length: 5 * 96 }, (_, i) => debut + i * 900);
  return { minutely_15: { time, sea_level_height_msl: time.map((t) => +(3 * Math.sin((2 * Math.PI * t) / (12.42 * 3600))).toFixed(3)) } };
}
function sourcesCalmes(u, t0) {
  if (u.hostname === 'api.open-meteo.com') return Response.json(meteoCalme(t0, u.searchParams.get('hourly').startsWith('soil')));
  if (u.hostname === 'marine-api.open-meteo.com') return Response.json(mareeModele(t0));
  if (u.hostname === 'www.vigicrues.gouv.fr' && u.pathname.startsWith('/bulletin_local')) return new Response(BULLETIN_HTML, { headers: { 'Content-Type': 'text/html' } });
  return null;
}

async function appeler(name, args = {}) {
  const response = await handler(new Request('https://crues22.example/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  assert.equal(response.status, 200);
  return (await response.json()).result;
}

test('point de décision : signaux récents séparés des lacunes, via MCP HTTP', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    const calme = sourcesCalmes(u, NOW);
    if (calme) return calme;
    if (u.hostname === 'www.vigicrues.gouv.fr') {
      return Response.json({
        DtHrInfoVigiCru: '2026-12-07T14:55:00Z',
        features: [{ properties: { CdEntCru: 'BT14', NivInfViCr: 3, lbentcru: 'Trieux - Leff - Gouët' } }],
      });
    }
    if (u.hostname === 'hubeau.eaufrance.fr') {
      const codes = u.searchParams.get('code_entite').split(',');
      const data = codes.flatMap((code_station) => {
        if (code_station === ST_JULIEN) return [{ code_station, date_obs: '2026-12-07T15:15:00Z', resultat_obs: 3000 }];
        if (code_station === BON_REPOS) return [{ code_station, date_obs: '2026-12-07T12:50:00Z', resultat_obs: 3000 }];
        return [];
      });
      return Response.json({ data, next: null });
    }
    if (u.hostname === 'geo.api.gouv.fr') return Response.json([{ code: '22050', nom: 'Dinan' }]);
    if (u.pathname.endsWith('_reseaux.json')) {
      const date = u.pathname.includes('/apic/') ? '202612071200' : '202612071515';
      return Response.json({ reseaux: [{ date, date_str: 'Lundi 07 décembre' }] });
    }
    if (u.hostname === 'apic-vigicruesflash.fr') {
      const grains = u.pathname.includes('/vf/') ? { 22050: { alert_level: 1 } } : {};
      return Response.json({ grains, deps: {} });
    }
    throw new Error(`Source inattendue : ${u.hostname}`);
  });

  const { structuredContent: s } = await appeler('get_summary');
  assert.equal(s.vigilance.etat, 'partiel');
  assert.equal(s.vigilance.bulletin_le, '2026-12-07T14:55:00Z');
  assert.equal(s.vigilance.troncons.length, 1);
  assert.ok(s.vigilance.troncons_absents_du_flux.length > 0);
  assert.equal(s.vigilance.niveau_max.level, 2);
  assert.equal(s.stations.etat, 'partiel');
  assert.equal(s.stations.nombre_en_alerte, 2, 'le champ de 1.10 conserve les mesures datées');
  assert.equal(s.apic_22.etat, 'ancien');
  assert.equal(s.apic_22.carte_ancienne, true);
  assert.ok(!('etat' in s.vigicrues_flash_22), '« etat » donné seulement pour une source non récente');
  assert.equal(s.aide_decision.etat_sources, 'degradees');
  const n = s.configuration.stations;
  assert.equal(s.verdict, `Vigilance Orange — débordements importants sur 1/${1 + s.vigilance.troncons_absents_du_flux.length} tronçons (bulletin d’il y a 25 min) ; `
    + `1 station(s) au-dessus ou à moins de 20 cm de leur premier seuil (crue de référence) (${n - 1} sur ${n} sans donnée récente) ; `
    + '1 station(s) sans mesure récente dont la dernière l’était ; '
    + 'APIC : inconnue (carte d’il y a 3 h 20 : 0 commune(s)) ; Vigicrues Flash : 1 commune(s).');
  assert.deepEqual(horsPrevision(s.aide_decision, s.previsions_experimentales), [
    { type: 'vigilance_officielle', troncons: ['BT14'] },
    { type: 'avertissement_communal', source: 'vigicrues_flash_22', communes: 1 },
    // Saint-Julien, seule ligne de en_alerte sans donnee_ancienne.
    { type: 'mesures_hydrometriques', proches_repere: 1 },
    // Bon-Repos : mesure de 2 h 30 au-dessus de son repère, écartée du point
    // actuel mais gardée dans les vérifications.
    { type: 'mesures_anciennes_proches_repere', stations: [BON_REPOS] },
  ]);
  assert.deepEqual(s.aide_decision.a_confirmer, ['vigilance', 'stations', 'apic_22']);
  // Météo et mer calmes, lues : rien à surveiller, et rien n'est ajouté au verdict.
  assert.ok(!('etat' in s.a_surveiller_72h));
  assert.deepEqual(s.a_surveiller_72h.evolutions, []);
  assert.match(s.a_surveiller_72h.limites[0], /Clé api-maree\.fr non configurée/);
  assert.match(s.a_surveiller_72h.limites[1], /Surcote prévue du Shom non lue .* surcote estimée par la pression seule/);
  assert.equal(s.vigilance.bulletin_local.publie_le, '2026-12-21T14:55:00Z');
  assert.equal(s.vigilance.bulletin_local.commentaire, 'Pas de vigilance particulière requise.');
  // Ce que les vérifications désignent par code est décrit, daté, dans les blocs.
  const bonRepos = s.stations.en_alerte.find(({ code }) => code === BON_REPOS);
  assert.equal(bonRepos.date, '2026-12-07T12:50:00Z');
  assert.equal(bonRepos.donnee_ancienne, true);
  assert.deepEqual(s.vigicrues_flash_22.communes.map(({ code_insee }) => code_insee), ['22050']);
  assert.deepEqual(s.stations.en_alerte.filter((l) => !l.donnee_ancienne).map(({ code }) => code), [ST_JULIEN]);

  // Contrat de 1.10 : chaque champ de la synthèse publiée existe toujours, sous la même forme.
  assert.deepEqual(Object.keys(s).slice(0, 2), ['genere_le', 'verdict']);
  for (const k of ['vigilance', 'stations', 'apic_22', 'vigicrues_flash_22', 'configuration', 'enjeux_sensibles']) assert.ok(k in s, k);
  for (const k of ['statut', 'bulletin_le', 'niveau_max', 'troncons', 'troncons_absents_du_flux']) assert.ok(k in s.vigilance, k);
  for (const k of ['marge_m', 'nombre_en_alerte', 'en_alerte', 'plus_proches_du_premier_seuil', 'sans_seuil', 'en_hausse', 'sans_donnee', 'sans_donnee_detail', 'donnees_anciennes']) assert.ok(k in s.stations, k);
  for (const k of ['echeance_libelle', 'carte_ancienne', 'departement_22', 'count_22', 'communes']) assert.ok(k in s.apic_22, k);
  for (const k of ['code', 'nom', 'hauteur_m', 'premier_seuil', 'ecart_premier_seuil_m', 'tendance', 'cm_par_h']) assert.ok(k in s.stations.plus_proches_du_premier_seuil[0], k);
  assert.ok('regle_seuils' in s.configuration);
  assert.ok('maj_referentiel' in s.vigilance.troncons[0]);
  const carte = await appeler('get_apic_22');
  assert.doesNotMatch(carte.structuredContent.message, /en cours/);

  const alias = await appeler('get_station', { code: 'Saint-Julien' });
  assert.equal(alias.structuredContent.code, ST_JULIEN);
  // Prévision officielle illisible (flux de vigilance renvoyé ici) : dite indisponible, pas absente.
  assert.equal(alias.structuredContent.vigicrues_prevision.statut, 'indisponible');
  assert.ok('previsions_experimentales' in s);

  const ancien = await appeler('simulate_flood', { code: BON_REPOS, niveau: 'actuelle' });
  assert.equal(ancien.isError, true);
  assert.match(ancien.content[0].text, /dernière mesure trop ancienne/);
  const scenarios = await appeler('simulate_flood', { code: BON_REPOS });
  assert.ok(scenarios.structuredContent.scenarios[0].indisponible);
  const explicite = await appeler('simulate_flood', { code: BON_REPOS, hauteur_m: 3 });
  assert.equal(explicite.structuredContent.scenario.hauteur_station_m, 3);
  const ambigu = await appeler('simulate_flood', { code: BON_REPOS, hauteur_m: 3, niveau: 's3' });
  assert.equal(ambigu.isError, true);
  // Certains clients envoient '' pour un paramètre facultatif laissé vide.
  const videNiveau = await appeler('simulate_flood', { code: BON_REPOS, hauteur_m: 3, niveau: '' });
  assert.equal(videNiveau.structuredContent.scenario.hauteur_station_m, 3);
});

test('point de décision : une source mal formée ne produit pas un zéro confirmé', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 180000 });
  for (const m of [lireMeteo, lireMarees, lireSurcoteShom, lireModeleShom, bulletinLocal]) m.vider();
  const { troncons } = await getConfig();
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (u.hostname === 'www.vigicrues.gouv.fr') {
      return Response.json({
        DtHrInfoVigiCru: '2026-12-06T14:55:00Z',
        features: troncons.map((CdEntCru) => ({ properties: { CdEntCru, NivInfViCr: 1 } })),
      });
    }
    if (u.hostname === 'geo.api.gouv.fr') return Response.json([]);
    if (u.pathname.endsWith('_reseaux.json')) return Response.json({ reseaux: [{ date: '202612071515' }] });
    return Response.json({ erreur: 'flux inattendu' });
  });

  const { structuredContent: s } = await appeler('get_summary');
  assert.equal(s.vigilance.etat, 'ancien');
  assert.match(s.verdict, /^Vigilance Vert — pas de vigilance particulière \(bulletin ancien, d’il y a 24 h 28\) ; /);
  assert.match(s.verdict, / ; hauteurs indisponibles \(Hub’Eau : série hydrométrique au format inattendu\) ; APIC : indisponible ; Vigicrues Flash : indisponible\. À surveiller d’ici 72 h : inconnu \(météo et marées non lues\)\.$/);
  assert.equal(s.a_surveiller_72h.etat, 'indisponible');
  assert.deepEqual(s.a_surveiller_72h.evolutions, []);
  assert.equal(s.vigilance.bulletin_local.etat, 'indisponible');
  assert.equal(s.stations.etat, 'indisponible');
  assert.equal(s.apic_22.etat, 'indisponible');
  assert.equal(s.vigicrues_flash_22.etat, 'indisponible');
  assert.ok(!('count_22' in s.apic_22));
  assert.deepEqual(horsPrevision(s.aide_decision, s.previsions_experimentales), []);
  assert.deepEqual(s.aide_decision.a_confirmer, ['vigilance', 'stations', 'apic_22', 'vigicrues_flash_22', 'a_surveiller_72h']);
});

test('fraîcheur Vigicrues : l’origine et la date du niveau sont nécessaires', () => {
  const v = { troncons: [{}], troncons_absents_du_flux: [] };
  assert.equal(etatBulletin({ ...v, bulletin_le: null }, NOW).etat, 'indisponible');
  assert.equal(etatBulletin({ ...v, bulletin_le: '2026-12-08T00:00:00Z' }, NOW).etat, 'indisponible');
  const date = new Date(NOW - BULLETIN_ANCIEN_MIN * 60000).toISOString();
  assert.equal(etatBulletin({ ...v, bulletin_le: date }, NOW).etat, 'recent');
  assert.equal(etatBulletin({ ...v, bulletin_le: date }, NOW + 60000).etat, 'ancien');
});

test('fraîcheur Vigicrues : légère avance d’horloge tolérée', () => {
  const v = { troncons: [{}], troncons_absents_du_flux: [] };
  const avance = new Date(NOW + (AVANCE_HORLOGE_MIN - 1) * 60000).toISOString();
  assert.deepEqual(etatBulletin({ ...v, bulletin_le: avance }, NOW), { etat: 'recent', bulletin_age_min: 0 });
  assert.equal(etatBulletin({ ...v, bulletin_le: new Date(NOW + (AVANCE_HORLOGE_MIN + 1) * 60000).toISOString() }, NOW).etat, 'indisponible');
});

test('schémas d’entrée : pas de combinateur JSON Schema, refusés par certains clients MCP', () => {
  for (const { name, inputSchema } of TOOLS) {
    for (const k of ['not', 'oneOf', 'anyOf', 'allOf']) assert.ok(!(k in inputSchema), `${name} : ${k}`);
  }
});

const VERT = { level: 0, libelle: 'Vert — pas de vigilance particulière' };
const CALME = {
  vigilance: {
    etat: 'recent', statut: 'officiel', bulletin_le: '2026-12-07T14:55:00Z', bulletin_age_min: 194, niveau_max: VERT,
    troncons: ['BT2', 'BT5'].map((troncon) => ({ troncon, ...VERT })), troncons_absents_du_flux: [],
  },
  stations: {
    etat: 'recent', marge_m: 0.2,
    nombre_en_alerte: 0, en_alerte: [], en_hausse: [], sans_donnee: [], sans_donnee_detail: [], donnees_anciennes: [],
  },
  apic_22: { etat: 'recent', age_echeance_min: 14, count_22: 0, communes: [] },
  vigicrues_flash_22: { etat: 'recent', age_echeance_min: 14, count_22: 0, communes: [] },
  configuration: { stations: 27 }, enjeux_sensibles: {},
};

test('verdict : forme de 1.10, avec l’âge du bulletin', () => {
  // 1.10 : « Vigilance Vert — pas de vigilance particulière ; 0 station(s) … ; APIC : 0 commune(s) ; Vigicrues Flash : 0 commune(s). »
  assert.equal(verdict(CALME), 'Vigilance Vert — pas de vigilance particulière (bulletin d’il y a 3 h 14) ; '
    + '0 station(s) au-dessus ou à moins de 20 cm de leur premier seuil (crue de référence) ; APIC : 0 commune(s) ; Vigicrues Flash : 0 commune(s).');
  assert.deepEqual(aideDecision(CALME), { etat_sources: 'recentes', verifications: [] });
});

test('verdict : chaque panne dite avec son motif, jamais un zéro sans donnée', () => {
  const panne = {
    ...CALME,
    vigilance: { etat: 'indisponible', erreur: 'www.vigicrues.gouv.fr injoignable (HTTP 503)' },
    stations: { etat: 'indisponible', erreur: 'hubeau.eaufrance.fr injoignable (HTTP 503)' },
    apic_22: { etat: 'indisponible', erreur: 'Carte APIC / Vigicrues Flash au format inattendu' },
    vigicrues_flash_22: { etat: 'ancien', age_echeance_min: 200, count_22: 2, communes: [{}, {}] },
    configuration: { stations: 27, referentiels_anciens: true, releve_le: '2026-10-01' },
  };
  // 1.10 : « Vigilance inconnue (Vigicrues injoignable) ; hauteurs indisponibles (Hub’Eau injoignable) ; … »
  assert.equal(verdict(panne), 'Vigilance inconnue (Vigicrues injoignable (HTTP 503)) ; '
    + 'hauteurs indisponibles (Hub’Eau injoignable (HTTP 503)) ; APIC : indisponible ; '
    + 'Vigicrues Flash : inconnue (carte d’il y a 3 h 20 : 2 commune(s)). '
    + 'Attention : seuils relevés le 2026-10-01, relevé mensuel en retard.');
  assert.deepEqual(aideDecision(panne), {
    etat_sources: 'degradees',
    a_confirmer: ['vigilance', 'stations', 'apic_22', 'vigicrues_flash_22', 'referentiels'],
    verifications: [
      { type: 'avertissement_communal', source: 'vigicrues_flash_22', communes: 2, carte: 'ancien' },
    ],
  });
  const toutes = aideDecision({ ...panne, vigicrues_flash_22: { etat: 'indisponible', erreur: 'x' } });
  assert.equal(toutes.etat_sources, 'indisponibles');
  // Flux lu mais sans aucun tronçon du 22 : formulation de 1.10.
  const horsFlux = { etat: 'indisponible', statut: 'troncons_absents', niveau_max: { level: -1, libelle: 'N/A' }, troncons: [], troncons_absents_du_flux: ['BT2'] };
  assert.match(verdict({ ...CALME, vigilance: horsFlux }), /^Vigilance non publiée pour les tronçons du 22 ; /);
  // Toutes les mesures anciennes : formulation de 1.10.
  const muettes = { ...CALME.stations, etat: 'ancien', donnees_anciennes: Array(27).fill({}) };
  assert.match(verdict({ ...CALME, stations: muettes }), / ; aucune hauteur récente \(Hub’Eau sans donnée\) ; /);
});

test('aide à la décision : un signal ancien reste signalé, jamais écarté', () => {
  const ancien = {
    ...CALME,
    vigilance: { ...CALME.vigilance, etat: 'ancien', bulletin_age_min: 1300, niveau_max: { level: 2, libelle: 'Orange — débordements importants' }, troncons: [{ troncon: 'BT2', ...VERT }, { troncon: 'BT14', level: 2 }] },
    stations: {
      ...CALME.stations, etat: 'partiel', nombre_en_alerte: 1,
      // Mesure de 2 h 30 au-dessus du repère, et station muette depuis 5 h juste sous le repère (dans la marge).
      en_alerte: [{ code: 'A', date: '2026-12-07T12:50:00Z', donnee_ancienne: true }],
      en_hausse: [{ code: 'A', cm_par_h: 9, donnee_ancienne: true }, { code: 'C', cm_par_h: 4 }],
      sans_donnee: ['B'], sans_donnee_detail: [{ code: 'B', derniere_mesure: { date: '2026-12-07T10:00:00Z', ecart_premier_seuil_m: -0.1 } }],
      donnees_anciennes: [{ code: 'A' }],
    },
    vigicrues_flash_22: { etat: 'ancien', age_echeance_min: 200, count_22: 1, communes: [{}] },
  };
  const { verifications } = aideDecision(ancien);
  assert.deepEqual(verifications.slice(0, 4), [
    { type: 'vigilance_officielle', troncons: ['BT14'], bulletin: 'ancien' },
    { type: 'avertissement_communal', source: 'vigicrues_flash_22', communes: 1, carte: 'ancien' },
    // Une hausse lue sur une mesure ancienne n'est pas une hausse en cours.
    { type: 'mesures_hydrometriques', en_hausse: 1 },
    { type: 'mesures_anciennes_proches_repere', stations: ['A', 'B'] },
  ]);
  assert.match(verdict(ancien), /^Vigilance Orange — débordements importants \(bulletin ancien, d’il y a 21 h 40\) ; /);
  assert.match(verdict(ancien), / ; 2 station\(s\) sans mesure récente dont la dernière l’était ; /);
  // Date du bulletin illisible : le niveau lu reste signalé, marqué non daté.
  const nonDate = aideDecision({ ...ancien, vigilance: { ...ancien.vigilance, etat: 'indisponible', bulletin_age_min: null } });
  assert.deepEqual(nonDate.verifications[0], { type: 'vigilance_officielle', troncons: ['BT14'], bulletin: 'indisponible' });
  // Vigilance non lue : aucun tronçon inventé.
  assert.ok(!aideDecision({ ...ancien, vigilance: { etat: 'indisponible', erreur: 'x' } }).verifications.some(({ type }) => type === 'vigilance_officielle'));
});

test('états de source : carte non datable, mesures toutes anciennes, tronçon jaune', () => {
  // Créneau daté de plus de 5 min dans le futur : date non fiable.
  assert.equal(etatCarte({ age_echeance_min: -AVANCE_HORLOGE_MIN, carte_ancienne: false }), 'recent');
  assert.equal(etatCarte({ age_echeance_min: -AVANCE_HORLOGE_MIN - 1, carte_ancienne: false }), 'indisponible');
  assert.equal(etatCarte({ age_echeance_min: null, carte_ancienne: null }), 'indisponible');
  const st = (sans, anciennes) => ({ stations_interrogees: 27, sans_donnee: Array(sans).fill('x'), donnees_anciennes: Array(anciennes).fill({}) });
  assert.equal(etatStations(st(0, 0)), 'recent');
  assert.equal(etatStations(st(3, 2)), 'partiel');
  assert.equal(etatStations(st(10, 17)), 'ancien');
  assert.equal(etatStations(st(0, 27)), 'ancien');
  assert.equal(etatStations(st(27, 0)), 'indisponible');
  // Carte lue mais non datable : ses communes restent comptées, situation inconnue.
  const nonDatee = { etat: 'indisponible', age_echeance_min: null, count_22: 1, communes: [{}] };
  assert.match(verdict({ ...CALME, apic_22: nonDatee }), / ; APIC : inconnue \(créneau non daté : 1 commune\(s\)\) ; /);
  assert.deepEqual(aideDecision({ ...CALME, apic_22: nonDatee }).verifications,
    [{ type: 'avertissement_communal', source: 'apic_22', communes: 1, carte: 'indisponible' }]);
  // Vigilance jaune : premier niveau à vérifier.
  const jaune = { ...CALME.vigilance, niveau_max: { level: 1, libelle: 'Jaune — débordements possibles' }, troncons: [{ troncon: 'BT2', level: 1 }, { troncon: 'BT14', level: 0 }] };
  assert.deepEqual(aideDecision({ ...CALME, vigilance: jaune }).verifications, [{ type: 'vigilance_officielle', troncons: ['BT2'] }]);
});

test('fraîcheur : seuil de carte exact à la seconde, avance d’horloge tolérée sur Hub’Eau', async (t) => {
  // Créneau de 14 h 00, lu à 15 h 30 min 30 s : 90,5 min, au-delà des 90 min.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T15:30:30Z') });
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (u.hostname === 'geo.api.gouv.fr') return Response.json([]);
    if (u.pathname.endsWith('_reseaux.json')) return Response.json({ reseaux: [{ date: '202612071400' }] });
    if (u.hostname === 'apic-vigicruesflash.fr') return Response.json({ grains: {}, deps: {} });
    if (u.hostname === 'hubeau.eaufrance.fr') {
      return Response.json({ data: [
        { code_station: ST_JULIEN, date_obs: '2026-12-07T15:25:00Z', resultat_obs: 1000 },
        { code_station: ST_JULIEN, date_obs: '2026-12-07T15:32:30Z', resultat_obs: 1010 }, // +2 min : écart d'horloge
        { code_station: ST_JULIEN, date_obs: '2026-12-07T15:40:30Z', resultat_obs: 9999 }, // +10 min : date non fiable
      ], next: null });
    }
    throw new Error(`Source inattendue : ${u.hostname}`);
  });
  const { structuredContent: carte } = await appeler('get_apic_22');
  assert.equal(carte.age_echeance_min, 91);
  assert.equal(carte.carte_ancienne, true);
  assert.equal(carte.etat, 'ancien');
  const series = await hubeauSeries([ST_JULIEN], 3);
  assert.deepEqual(series[ST_JULIEN].map(({ valeur }) => valeur), [1, 1.01]);
});
