// Prévision horaire quand Open-Meteo refuse (429) : même calcul avec la pluie
// prévue du secours Météo-France, source et calculs dits. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SOURCE_SECOURS, utiliserReleve } from '../lib/pluie_prevue_mf.js';

const H = 3600 * 1000;
const lire = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const CAS = lire('./donnees/prevision_horaire_cas.json').cas[0];
const MODELE = lire('../data/prevision_horaire.json');
const t0Cas = Date.parse(CAS.t0);
const t0 = Math.floor(Date.now() / H) * H - H;
const decale = (iso) => new Date(Date.parse(iso) - t0Cas + t0).toISOString().replace('.000Z', 'Z');
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

// Relevé du secours : la pluie prévue du cas aux 49 points, calcul AROME 3 h avant l'émission.
const debut = t0 - 23 * H;
utiliserReleve({
  genere_utc: iso(t0), calculs: { arome: iso(t0 - 3 * H), arpege: iso(t0 - 6 * H) }, arome_jusqu_a: iso(t0 + 48 * H),
  premiere_heure: iso(debut), unite: 'dixièmes de mm', points: MODELE.points_prevus,
  pluie: MODELE.points_prevus.map(() => Array.from({ length: 23 + 49 }, (_, k) => {
    const h = k - 23; // heures après t0
    return h >= 1 && h <= 48 ? Math.round(CAS.pluie_prevue[h - 1] * 10) : 0;
  })),
});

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
    return new Response('{"error":true,"reason":"Daily API request limit exceeded"}', { status: 429 });
  } else throw new Error(`hôte inattendu ${u.host}`);
  return new Response(JSON.stringify(corps), { status: 200, headers: { 'content-type': 'application/json' } });
};

const { callTool } = await import('../lib/tools.js');

test('get_prevision_horaire, Open-Meteo en 429 : courbe calculée avec le secours Météo-France, dit', async () => {
  const r = await callTool('get_prevision_horaire', { avec_points: true });
  assert.ok(appels.includes('api.open-meteo.com'), 'Open-Meteo essayé d’abord');
  assert.equal(r.pluie_prevue.secours, true);
  assert.equal(r.pluie_prevue.source, SOURCE_SECOURS);
  assert.equal(r.pluie_prevue.calcul_arome, iso(t0 - 3 * H));
  assert.match(r.pluie_prevue.pourquoi, /Open-Meteo indisponible \(.*429/);
  assert.equal(r.sources.pluie_prevue, SOURCE_SECOURS);
  const s = r.stations.find((x) => x.code === CAS.code);
  assert.equal(s.etat, 'prevision');
  assert.equal(s.points.length, 48);
  // Même pluie (au dixième de mm) que le cas rejoué avec Open-Meteo : même courbe, aux mêmes tolérances.
  for (const e of CAS.attendu) {
    const p = s.points[e.h - 1];
    assert.ok(Math.abs(p.centrale - e.centrale) < 0.2, `${e.h} h : ${p.centrale} / ${e.centrale}`);
  }
});
