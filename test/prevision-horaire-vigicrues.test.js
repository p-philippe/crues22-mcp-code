// Stations suivies par Vigicrues : calcul du site seulement quand Vigicrues n'y
// publie rien. Mêmes sources simulées que prevision-horaire-calcul.test.js.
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
  if (u.host === 'www.vigicrues.gouv.fr') {
    // Mégrit publie en ce moment ; les autres stations suivies n'ont rien.
    const enCours = u.searchParams.get('CdStationHydro') === 'J111401001';
    const date = new Date(t0 + 12 * H).toISOString();
    corps = { Simul: { GrdSimul: u.searchParams.get('GrdSimul'), DtProdSimul: enCours ? new Date(t0).toISOString() : [], Prevs: enCours ? [{ DtPrev: date, ResMinPrev: 1, ResMoyPrev: 1.1, ResMaxPrev: 1.2 }] : [] } };
  } else if (u.host === 'hubeau.eaufrance.fr') {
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

test('Vigicrues muet : la station suivie reçoit le calcul du site ; Vigicrues publie : renvoi vers lui', async () => {
  const r = await callTool('get_prevision_horaire', {});
  assert.equal(r.stations.length, 26);
  assert.equal(r.stations.find((x) => x.code === 'J111401001'), undefined);
  assert.ok(r.stations.find((x) => x.code === 'J151301001').station_prevue_par_vigicrues);
  assert.equal((await callTool('get_prevision_horaire', { code: 'J111401001' })).etat, 'station_vigicrues');
  assert.notEqual((await callTool('get_prevision_horaire', { code: 'J151301001' })).etat, 'station_vigicrues');
});
