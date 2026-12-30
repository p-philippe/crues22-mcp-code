// Prévision horaire : calcul complet à l'appel, sources simulées (Hub'Eau, Météo-France,
// Open-Meteo) à partir d'une crue réelle décalée à aujourd'hui. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const H = 3600 * 1000;
const CAS = JSON.parse(readFileSync(new URL('./donnees/prevision_horaire_cas.json', import.meta.url))).cas[0];
const t0Cas = Date.parse(CAS.t0);
const t0 = Math.floor(Date.now() / H) * H - H; // dernière heure ronde passée
const decale = (iso) => new Date(Date.parse(iso) - t0Cas + t0).toISOString().replace('.000Z', 'Z');
const appels = [];

process.env.METEOFRANCE_API_KEY = 'aaaa.bbbb.cccc';
globalThis.fetch = async (url) => {
  const u = new URL(url);
  appels.push(u.host);
  let corps;
  if (u.host === 'hubeau.eaufrance.fr') {
    const code = u.searchParams.get('code_entite');
    corps = { data: code === CAS.code ? CAS.serie.map((p) => ({ code_station: code, date_obs: decale(p.date), resultat_obs: p.valeur * 1000 })) : [], next: null };
  } else if (u.host === 'public-api.meteofrance.fr') {
    corps = Object.entries(CAS.mesures).flatMap(([id, l]) => l.map(([t, v]) => ({ geo_id_insee: id, validity_time: decale(t), rr1: v })));
  } else if (u.host === 'api.open-meteo.com') {
    const n = u.searchParams.get('latitude').split(',').length;
    const time = CAS.pluie_prevue.map((_, k) => (t0 + (k + 1) * H) / 1000);
    corps = Array.from({ length: n }, () => ({ hourly: { time, precipitation: CAS.pluie_prevue } }));
  } else throw new Error(`hôte inattendu ${u.host}`);
  return new Response(JSON.stringify(corps), { status: 200, headers: { 'content-type': 'application/json' } });
};

const { callTool } = await import('../lib/tools.js');

test('get_prevision_horaire : courbe de la station rejouée, motif pour les autres, Vigicrues à part', async () => {
  const r = await callTool('get_prevision_horaire', { avec_points: true });
  assert.match(r.statut, /pas une prévision Vigicrues/);
  // Open-Meteo a répondu : pas de secours, sa source est dite.
  assert.equal(r.pluie_prevue.secours, false);
  assert.match(r.pluie_prevue.source, /^Météo-France .*via Open-Meteo/);
  assert.equal(r.stations.length, 16);
  const s = r.stations.find((x) => x.code === CAS.code);
  assert.equal(s.etat, 'prevision');
  assert.equal(s.emission, new Date(t0).toISOString().replace('.000Z', 'Z'));
  assert.equal(s.points.length, 48);
  // Proche du calcul Python de la même crue : seule la saison change (crue de janvier rejouée aujourd'hui) ;
  // la parité exacte est vérifiée dans prevision-horaire.test.js.
  assert.ok(s.points.every((p) => p.basse <= p.centrale && p.centrale <= p.haute));
  for (const e of CAS.attendu) {
    const p = s.points[e.h - 1];
    assert.ok(Math.abs(p.centrale - e.centrale) < 0.2, `${e.h} h : ${p.centrale} / ${e.centrale}`);
  }
  assert.equal(s.hauteur_depart_m, +CAS.variables.h0.toFixed(2));
  assert.ok(r.stations.filter((x) => x.code !== CAS.code).every((x) => x.etat === 'sans_hauteur' && x.motif));
  assert.equal(r.stations[0].code, CAS.code); // la plus haute d'abord
  const v = await callTool('get_prevision_horaire', { code: 'J151301001' });
  assert.equal(v.etat, 'station_vigicrues');
  const n = appels.filter((h) => h === 'api.open-meteo.com').length;
  const a = await callTool('get_prevision_horaire', { avec_stations_vigicrues: true });
  assert.equal(a.stations.length, 27);
  assert.ok(a.stations.find((x) => x.code === 'J151301001').station_prevue_par_vigicrues);
  assert.equal(appels.filter((h) => h === 'api.open-meteo.com').length, n + 1); // une lecture à part, points en plus
});
