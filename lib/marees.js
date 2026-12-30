// Marées des ports des Côtes-d'Armor : pleines et basses mers, hauteur au-dessus
// du zéro des cartes, cote en m NGF et coefficient. Mêmes sources et mêmes
// conversions que le site Crues 22 (src/lib/crues/maree-ngf.ts, tide-coeff.ts).
//
// - Avec la clé gratuite d'api-maree.fr (variable API_MAREE_KEY) : six ports
//   et Lézardrieux, déduit de Paimpol ; coefficients lus (harmoniques Ifremer /
//   PREVIMER, CC BY 4.0), jamais calculés.
// - Sans clé, ou si api-maree.fr ne répond pas : Perros-Guirec seul, modèle
//   Open-Meteo Marine recalé sur l'annuaire du Shom (heures à ± 10 min, hauteurs
//   à ± 0,4 m), sans coefficient. C'est dit dans la réponse.
//
// Marée astronomique seule : la surcote due au vent et à la pression n'y est
// pas ; elle est donnée à part à chaque pleine mer (Shom, lib/shom.js ; sinon
// baromètre inversé, lib/meteo.js).

import { fetchJson, memo } from './http.js';
import { partage } from './partage.js';
import { ToolError, norm } from './sources.js';

const API_MAREE = 'https://api-maree.fr/tide-extrema';
export const OPEN_METEO_MARINE = 'https://marine-api.open-meteo.com/v1/marine';

// zh : cote du zéro hydrographique dans l'IGN69 ; nm : niveau moyen ; pmve :
// pleine mer de vive-eau moyenne (m au-dessus du zéro hydrographique).
// Références Altimétriques Maritimes du Shom, lues le 7 décembre 2026
// (Locquémeau : le 25 décembre 2026).
export const PORTS = [
  { id: 'paimpol', site: 'paimpol', nom: 'Paimpol', zh: -5.649, nm: 6.21, pmve: 10.95, lat: 48.783, lon: -3.04 },
  { id: 'perros', site: 'perros-guirec', nom: 'Perros-Guirec', zh: -4.989, nm: 5.52, pmve: 9.35, lat: 48.825, lon: -3.44 },
  { id: 'erquy', site: 'erquy', nom: 'Erquy', zh: -5.829, nm: 6.33, pmve: 11.4, lat: 48.645, lon: -2.475 },
  { id: 'saint-cast', site: 'saint-cast', nom: 'Saint-Cast', zh: -6.264, nm: 6.64, pmve: 12.1, lat: 48.645, lon: -2.26 },
  { id: 'legue', site: 'baie-de-saint-brieuc-le-legue', nom: 'Le Légué (Saint-Brieuc)', zh: -5.946, nm: 6.46, pmve: 11.5, lat: 48.53, lon: -2.73 },
  { id: 'locquemeau', site: 'locquemeau', nom: 'Locquémeau (Lannion)', zh: -4.923, nm: 5.38, pmve: 9.15, lat: 48.735, lon: -3.575 },
];
// Lézardrieux (estuaire du Trieux) n'a pas de site api-maree.fr : marée déduite
// de Paimpol par concordance des marnages du Shom, heure de Paimpol.
export const PORTS_DEDUITS = [{ id: 'lezardrieux', nom: 'Lézardrieux', depuis: 'paimpol', zh: -5.469, nm: 5.9, pmve: 10.55 }];

// Recalage du modèle Open-Meteo Marine sur l'annuaire du Shom de Perros-Guirec.
// Refait le 29/12/2026 (26 pleines et basses mers du 29/12 au 04/01, maree.info) :
// modèle en avance de 3 min (il l'était de 39 min début décembre : Open-Meteo a
// changé depuis). Cote = niveau du modèle + 6,00 m ; ce niveau suit aussi la
// pression et le vent, d'où la marge (0,6 m d'écart un jour de tempête).
export const CALAGE_PERROS = { avance_min: 3, zero_cartes_m: 6.0, marge_min: 10, marge_m: 0.4 };

const r2 = (v) => Math.round(v * 100) / 100;
const isoZ = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// Réponse /tide-extrema demandée en UTC :
// { data: [{ date: "2026-12-07", extrema: [{ type: "PM", time: "01:04", height: 6.967, coef: 83 }] }] }.
// Entrée illisible ignorée ; autre forme → liste vide.
export function parseExtrema(json, zh) {
  const data = json?.data;
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const d of data) {
    if (typeof d?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Array.isArray(d.extrema)) continue;
    for (const x of d.extrema) {
      if ((x?.type !== 'PM' && x?.type !== 'BM') || typeof x.time !== 'string' || !/^\d{2}:\d{2}$/.test(x.time)) continue;
      if (typeof x.height !== 'number' || !Number.isFinite(x.height) || x.height < -1 || x.height > 16) continue;
      const t = Date.parse(`${d.date}T${x.time}:00Z`);
      if (!Number.isFinite(t)) continue;
      const e = { type: x.type === 'PM' ? 'pleine_mer' : 'basse_mer', a: isoZ(t), hauteur_m: r2(x.height), cote_m_ngf: r2(x.height + zh) };
      if (Number.isInteger(x.coef) && x.coef >= 20 && x.coef <= 120) e.coefficient = x.coef;
      out.push(e);
    }
  }
  return out.sort((a, b) => Date.parse(a.a) - Date.parse(b.a));
}

// Port déduit : même écart au niveau moyen, au prorata des marnages de vive-eau moyenne.
export function concordance(h, de, vers) {
  return vers.nm + ((h - de.nm) * (vers.pmve - vers.nm)) / (de.pmve - de.nm);
}

export function portDeduit(extrema, de, vers) {
  return extrema.map((e) => {
    const h = concordance(e.hauteur_m, de, vers);
    return { ...e, hauteur_m: r2(h), cote_m_ngf: r2(h + vers.zh) };
  });
}

// Extremums d'une série au quart d'heure (Open-Meteo Marine, temps Unix) ;
// sommet affiné par une parabole sur 3 points, puis recalé sur le Shom.
export function extremaModele(time, niveau, calage = CALAGE_PERROS, zh = PORTS[1].zh) {
  const out = [];
  for (let i = 1; i < niveau.length - 1; i++) {
    const [a, b, c] = [niveau[i - 1], niveau[i], niveau[i + 1]];
    if (a == null || b == null || c == null) continue;
    const haute = b >= a && b > c;
    const basse = b <= a && b < c;
    if (!haute && !basse) continue;
    const den = a - 2 * b + c;
    const dec = den === 0 ? 0 : Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
    const h = b - 0.25 * (a - c) * dec + calage.zero_cartes_m;
    const t = Math.round((time[i] * 1000 + dec * 15 * 60 * 1000 + calage.avance_min * 60 * 1000) / 60000) * 60000;
    out.push({ type: haute ? 'pleine_mer' : 'basse_mer', a: isoZ(t), hauteur_m: r2(h), cote_m_ngf: r2(h + zh) });
  }
  return out;
}

const jour = (ms, n) => new Date(ms + n * 86400000).toISOString().slice(0, 10);

// Jours lus d'avance : ceux du site Crues 22. Les outils en donnent trois.
const JOURS = 8;

async function lireApiMaree(cle, now) {
  const erreurs = [];
  const ports = {};
  await Promise.all(PORTS.map(async (p) => {
    const url = `${API_MAREE}?site=${p.site}&from=${jour(now, -1)}&to=${jour(now, JOURS)}&tz=UTC`;
    try {
      const ext = parseExtrema(await fetchJson(url, 12000, { Authorization: `Bearer ${cle}` }), p.zh);
      if (!ext.length) throw new Error('réponse sans pleine ni basse mer lisible');
      ports[p.id] = { id: p.id, nom: p.nom, extrema: ext };
    } catch (e) {
      erreurs.push(`${p.nom} : ${e.message}`);
    }
  }));
  for (const d of PORTS_DEDUITS) {
    const de = PORTS.find((p) => p.id === d.depuis);
    if (ports[d.depuis]) ports[d.id] = { id: d.id, nom: d.nom, extrema: portDeduit(ports[d.depuis].extrema, de, d), deduit_de: de.nom };
  }
  return { ports, erreurs };
}

async function lireModelePerros() {
  const p = PORTS[1];
  const d = await fetchJson(`${OPEN_METEO_MARINE}?latitude=${p.lat}&longitude=${p.lon}&minutely_15=sea_level_height_msl&timeformat=unixtime&past_days=1&forecast_days=${JOURS}`, 12000);
  const t = d?.minutely_15?.time;
  const n = d?.minutely_15?.sea_level_height_msl;
  if (!Array.isArray(t) || !Array.isArray(n)) throw new Error('marine-api.open-meteo.com : réponse au format inattendu');
  const ext = extremaModele(t, n);
  if (!ext.length) throw new Error('marine-api.open-meteo.com : aucune pleine ni basse mer');
  return { perros: { id: 'perros', nom: p.nom, extrema: ext } };
}

// Lecture de toutes les marées, gardée une heure : la marée astronomique ne
// change pas, seule la lecture peut manquer.
const UNE_HEURE = 60 * 60 * 1000;
const apiMaree = partage('marees', { perime: (at, now) => now - at > UNE_HEURE, garde: 36 * UNE_HEURE }, async () => {
  const now = Date.now();
  const { ports, erreurs } = await lireApiMaree(process.env.API_MAREE_KEY, now);
  if (!Object.keys(ports).length) throw new Error(erreurs.join(' ; '));
  return { lu_le: isoZ(now), source: 'api-maree.fr', ports, ...(erreurs.length ? { erreurs } : {}) };
});

// Toute la lecture (site Crues 22) : hier à dans 8 jours.
export const mareesCommunes = memo((v) => (v.source === 'api-maree.fr' ? 10 * 60 * 1000 : UNE_HEURE), async () => {
  const now = Date.now();
  const cle = process.env.API_MAREE_KEY;
  let erreur = '';
  if (cle) {
    try {
      return await apiMaree();
    } catch (e) {
      erreur = e.message;
    }
  }
  const ports = await lireModelePerros();
  return {
    lu_le: isoZ(now),
    source: 'modele_recale',
    ports,
    avertissement: cle
      ? `api-maree.fr n’a pas répondu (${erreur}) : Perros-Guirec seul, par le modèle recalé, sans coefficient.`
      : 'Clé api-maree.fr non configurée sur le connecteur : Perros-Guirec seul, par le modèle recalé, sans coefficient.',
  };
});

// Lecture des outils : hier à dans 3 jours.
export async function lireMarees() {
  const m = await mareesCommunes();
  const fin = `${jour(Date.now(), 4)}T00:00:00Z`;
  return { ...m, ports: Object.fromEntries(Object.entries(m.ports).map(([k, p]) => [k, { ...p, extrema: p.extrema.filter((e) => e.a < fin) }])) };
}
lireMarees.vider = () => { apiMaree.vider(); mareesCommunes.vider(); };

export const SOURCES_MAREES = {
  'api-maree.fr': 'api-maree.fr (harmoniques Ifremer / PREVIMER, CC BY 4.0), hauteurs au-dessus du zéro hydrographique ; cote NGF (IGN69) par le zéro hydrographique du Shom (Références Altimétriques Maritimes).',
  modele_recale: `Open-Meteo Marine recalé sur l’annuaire du Shom de Perros-Guirec : heures à ± ${CALAGE_PERROS.marge_min} min, hauteurs à ± ${CALAGE_PERROS.marge_m} m ; pas de coefficient.`,
};

export const TOUS_PORTS = [...PORTS.map((p) => ({ id: p.id, nom: p.nom })), ...PORTS_DEDUITS.map((p) => ({ id: p.id, nom: p.nom }))];

export function resoudrePort(q) {
  const n = norm(q);
  if (!n) return null;
  const hits = TOUS_PORTS.filter((p) => norm(p.id).includes(n) || norm(p.nom).includes(n));
  if (hits.length === 1) return hits[0];
  throw new ToolError(`Port « ${q} » ${hits.length ? 'ambigu' : 'inconnu'} : ${TOUS_PORTS.map((p) => p.nom).join(', ')}.`);
}
