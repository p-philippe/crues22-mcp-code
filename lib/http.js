// Réseau : budget de temps global + une relance sur 429/5xx ou coupure.

import { SITE } from './config.js';
import { VERSION } from './version.js';

export const UA = `Mozilla/5.0 (compatible; Crues22-MCP/${VERSION}; +${SITE})`;
const RETRY = new Set([429, 500, 502, 503, 504]);
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Part du budget laissée à la première tentative. Une réponse qui se fige
// (observé sur Hub'Eau le 01/12/2026 : 15 s sans réponse, puis 1,4 s à l'appel
// suivant) est abandonnée et relancée, au lieu de consommer tout le budget.
const PART_PREMIER_ESSAI = 0.45;
const MIN_ESSAI_MS = 3000;

// `ms` borne la durée TOTALE, relance comprise : une source lente ne peut pas
// retenir un outil plus longtemps que son budget (auparavant : jusqu'à 2 × ms).
// `corps4xx` : une réponse 4xx (hors 429) n'est pas une panne mais une réponse
// de la source (ex. Vigicrues : « pas une station de prévisions ») ; elle est
// rendue telle quelle, { status, corps }, sans relance.
async function request(url, accept, ms, lire, { corps4xx = false, entetes = {} } = {}) {
  const fin = Date.now() + ms;
  const host = new URL(url).host;
  let last = `délai de ${ms / 1000} s dépassé`;
  for (let essai = 0; essai < 2; essai++) {
    const reste = fin - Date.now();
    if (reste < 500) break;
    const limite = essai === 0 ? Math.min(reste, Math.max(ms * PART_PREMIER_ESSAI, MIN_ESSAI_MS)) : reste;
    let fige = false;
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept, ...entetes }, redirect: 'follow', signal: AbortSignal.timeout(limite) });
      if (r.ok) {
        try {
          return await lire(r);
        } catch (e) {
          if (e.name === 'TimeoutError' || e.name === 'AbortError') throw e;
          throw Object.assign(new Error(`${host} : réponse illisible (${e.message})`), { definitif: true });
        }
      }
      if (corps4xx && r.status >= 400 && r.status < 500 && r.status !== 429) {
        return { status: r.status, corps: await r.json().catch(() => null) };
      }
      last = `HTTP ${r.status}`;
      if (!RETRY.has(r.status)) break;
    } catch (e) {
      if (e.definitif) throw e;
      fige = e.name === 'TimeoutError' || e.name === 'AbortError';
      last = fige ? `délai de ${ms / 1000} s dépassé` : e.message;
    }
    // Après un délai dépassé, relance immédiate : le temps restant est compté.
    if (essai === 0 && !fige) await pause(Math.max(0, Math.min(1000, fin - Date.now() - 500)));
  }
  throw new Error(`${host} injoignable (${last})`);
}

// `entetes` : en-têtes en plus (ex. une clé d'API) ; jamais écrits dans un message d'erreur.
export function fetchJson(url, ms = 10000, entetes = {}) {
  return request(url, 'application/json', ms, (r) => r.json(), { entetes });
}

// Comme fetchJson, mais rend { status, corps } : 200 avec le JSON, ou une
// réponse 4xx de la source avec son corps JSON (null s'il est illisible).
export function fetchJsonStatut(url, ms = 10000) {
  return request(url, 'application/json', ms, async (r) => ({ status: r.status, corps: await r.json() }), { corps4xx: true });
}

export function fetchText(url, ms = 10000) {
  return request(url, 'text/html, */*', ms, (r) => r.text());
}

// Mémoïse une fonction asynchrone sans argument pendant `ttl` ms. Les appels
// concurrents partagent la même requête ; un échec n'est pas mis en cache.
// `ttl` peut dépendre de la valeur : (valeur) => ms.
export function memo(ttl, fn) {
  let at = 0; let value; let pending = null;
  const duree = () => (typeof ttl === 'function' ? ttl(value) : ttl);
  const lire = () => {
    if (value !== undefined && Date.now() - at < duree()) return Promise.resolve(value);
    if (!pending) {
      pending = fn()
        .then((v) => { value = v; at = Date.now(); return v; })
        .finally(() => { pending = null; });
    }
    return pending;
  };
  // Oublie la valeur gardée (tests).
  lire.vider = () => { at = 0; value = undefined; };
  return lire;
}
