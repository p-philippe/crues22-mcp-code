// Fichier SIM2 simulé : le même indice pour tous les carrés, du jour `jour` et de la veille.
import { gzipSync } from 'node:zlib';
import { CARRES } from '../../lib/sols_sim2.js';

export function reponseSim2(jour, swi) {
  const j = (k) => new Date(Date.parse(`${jour}T00:00:00Z`) - k * 86400000).toISOString().slice(0, 10).replaceAll('-', '');
  const lignes = CARRES.carres.flatMap(([x, y]) => [1, 0].map((k) => `${x};${y};${j(k)};0;1;0.5;${swi};0`));
  return new Response(gzipSync(`LAMBX;LAMBY;DATE;PRENEI;PRELIQ;ETP;SWI;SSWI_10J\n${lignes.join('\n')}\n`), { headers: { 'Last-Modified': 'Mon, 21 Dec 2026 08:00:00 GMT' } });
}
