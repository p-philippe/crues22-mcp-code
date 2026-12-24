// Réseau des scripts de relevé : relances espacées et cache de développement.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fetchJson as getJson, fetchText as getText } from '../lib/http.js';

const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Les serveurs publics répondent parfois 503 sous la charge : jusqu'à quatre
// essais espacés. RELEVE_CACHE=<dossier> garde les réponses sur disque
// (développement uniquement, pour ne pas solliciter les serveurs à chaque essai).
async function lire(url, ms, json) {
  const cache = process.env.RELEVE_CACHE;
  const fichier = cache && new URL(`${createHash('sha1').update(url).digest('hex')}.txt`, `file://${cache.replace(/\/?$/, '/')}`);
  if (fichier && existsSync(fichier)) {
    const brut = readFileSync(fichier, 'utf8');
    return json ? JSON.parse(brut) : brut;
  }
  let derniere;
  for (const attente of [0, 5000, 15000, 30000]) {
    if (attente) await pause(attente);
    try {
      const r = json ? await getJson(url, ms) : await getText(url, ms);
      if (fichier) {
        mkdirSync(new URL('.', fichier), { recursive: true });
        writeFileSync(fichier, json ? JSON.stringify(r) : r);
      }
      return r;
    } catch (e) {
      derniere = e;
      if (!/HTTP (429|5\d\d)|délai|injoignable \((?!HTTP 4)/.test(e.message)) break;
    }
  }
  throw derniere;
}
export const fetchJson = (url, ms) => lire(url, ms, true);
export const fetchText = (url, ms) => lire(url, ms, false);
