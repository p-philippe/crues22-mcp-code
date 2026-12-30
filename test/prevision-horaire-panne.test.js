// Prévision horaire quand la pluie mesurée est en panne : réponse immédiate
// (Hub'Eau, inutile sans pluie, n'est pas attendu), et prévision de retour une
// minute après la fin de la panne, pas un quart d'heure. Hors réseau.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memo } from '../lib/http.js';
import { TTL_CALCUL_MS, TTL_PANNE_MS, previsionsHoraires } from '../lib/prevision_horaire.js';

const H = 3600 * 1000;
const CAS = JSON.parse(readFileSync(new URL('./donnees/prevision_horaire_cas.json', import.meta.url))).cas[0];
const t0 = Date.parse(CAS.t0);

test('pluie en panne : dite tout de suite, et la prévision revient après une minute', { timeout: 20000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: t0 + 10 * 60 * 1000 });
  process.env.METEOFRANCE_API_KEY = 'aaaa.bbbb.cccc';
  t.after(() => { delete process.env.METEOFRANCE_API_KEY; });
  let panne = true;
  let lecturesPluie = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = new URL(url);
    if (u.host === 'hubeau.eaufrance.fr') {
      if (panne) return new Promise(() => {}); // figé : ne doit pas retenir la réponse
      const code = u.searchParams.get('code_entite');
      return Response.json({ data: code === CAS.code ? CAS.serie.map((p) => ({ code_station: code, date_obs: p.date, resultat_obs: p.valeur * 1000 })) : [], next: null });
    }
    if (u.host === 'public-api.meteofrance.fr') {
      lecturesPluie++;
      if (panne) return new Response('', { status: 404 });
      return Response.json(Object.entries(CAS.mesures).flatMap(([id, l]) => l.map(([d, v]) => ({ geo_id_insee: id, validity_time: d, rr1: v }))));
    }
    if (u.host === 'api.open-meteo.com') {
      const time = CAS.pluie_prevue.map((_, k) => (t0 + (k + 1) * H) / 1000);
      return Response.json(u.searchParams.get('latitude').split(',').map(() => ({ hourly: { time, precipitation: CAS.pluie_prevue } })));
    }
    throw new Error(`hôte inattendu ${u.host}`);
  });

  const enPanne = await previsionsHoraires();
  const p = enPanne.stations[CAS.code];
  assert.equal(p.etat, 'indisponible');
  assert.match(p.motif, /pluie mesurée indisponible/);
  assert.equal(p.points, undefined, 'aucune hauteur inventée');

  panne = false;
  await previsionsHoraires();
  assert.equal(lecturesPluie, 1, 'dans la minute : pas de nouvelle lecture');

  t.mock.timers.tick(TTL_PANNE_MS + 1000);
  const retour = await previsionsHoraires();
  assert.equal(retour.stations[CAS.code].etat, 'prevision');

  t.mock.timers.tick(TTL_CALCUL_MS - 60 * 1000);
  assert.equal(await previsionsHoraires(), retour, 'calcul réussi gardé 15 min');
});

test('memo : durée selon la valeur', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  let n = 0;
  const lire = memo((v) => (v === 1 ? 1000 : 5000), async () => ++n);
  assert.equal(await lire(), 1);
  t.mock.timers.tick(1500);
  assert.equal(await lire(), 2);
  t.mock.timers.tick(1500);
  assert.equal(await lire(), 2);
});
