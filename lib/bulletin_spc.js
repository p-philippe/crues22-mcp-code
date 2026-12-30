// Bulletin local de vigilance crues du service de prévision des crues
// Vilaine et côtiers bretons (vigicrues.gouv.fr/bulletin_local/8) : le texte
// qui explique le niveau, repris tel quel. On n'écrit aucune phrase à sa place.
// Même lecture que le site Crues 22 (src/lib/crues/bulletin-page.mjs).

import { fetchText, memo } from './http.js';

export const BULLETIN_LOCAL = 'https://www.vigicrues.gouv.fr/bulletin_local/8';

// Tronçons du bulletin qui couvrent les Côtes-d'Armor.
const TRONCONS = [
  ['BT13', 'Leguer - Guindy - Jaudy'],
  ['BT14', 'Trieux - Leff - Gouët'],
  ['BT15', 'Gouessant - Arguenon - Rance'],
  ['BT2', 'Aulne'],
  ['BT5', 'Blavet'],
  ['BT7', 'Oust'],
];

const ENTITES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', ccedil: 'ç', ocirc: 'ô', icirc: 'î', ugrave: 'ù', oelig: 'œ' };

function texte(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&([a-z]+);/gi, (m, n) => ENTITES[n.toLowerCase()] ?? m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

const cle = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function paragraphesApres(html, titre) {
  const h2 = new RegExp(`<h2[^>]*>\\s*${titre}\\s*</h2>`, 'i').exec(html);
  if (!h2) return null;
  const reste = html.slice(h2.index + h2[0].length);
  const fin = reste.search(/<h2[\s>]|<\/main>/i);
  const bloc = fin < 0 ? reste : reste.slice(0, fin);
  const p = [...bloc.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => texte(m[1])).filter(Boolean);
  return p.length ? p.join(' ') : null;
}

function lignes(html) {
  const debut = html.search(/Situation hydrologique/i);
  if (debut < 0) return [];
  const fin = html.indexOf('</main>', debut);
  const out = [];
  for (const tr of html.slice(debut, fin < 0 ? html.length : fin).match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const c = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => texte(m[1]));
    if (c.length < 2 || /tronçon/i.test(c[0])) continue;
    out.push({ nom: c[0], niveau: c[1], commentaire: c.slice(2).join(' ') });
  }
  return out;
}

// « 21.12.2026 à 15h55 » (heure de Paris) → ISO UTC.
export function dateBulletin(s) {
  const m = String(s || '').match(/(\d{2})\.(\d{2})\.(\d{4})\s+à\s+(\d{1,2})h(\d{2})/);
  if (!m) return null;
  const [, d, mo, y, h, mi] = m;
  const hh = h.padStart(2, '0');
  for (const dec of ['+01:00', '+02:00']) {
    const t = new Date(`${y}-${mo}-${d}T${hh}:${mi}:00${dec}`);
    const lu = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t);
    if (lu === `${hh}:${mi}`) return t.toISOString().replace(/\.000Z$/, 'Z');
  }
  return null;
}

// Page du bulletin → { publie_le, prochain_au_plus_tard, niveau_max, commentaire, troncons }.
// Un tronçon vert dont le commentaire ne dit rien de plus que le général est omis.
export function lireBulletin(html) {
  if (!html || typeof html !== 'string') throw new Error('www.vigicrues.gouv.fr : bulletin local vide');
  const commentaire = paragraphesApres(html, 'Commentaire général sur la situation');
  const dates = [...html.matchAll(/<dd class="report-infos-def">\s*([\s\S]*?)\s*<\/dd>/g)].map((m) => texte(m[1]));
  const max = html.match(/<strong class="label[^"]*">\s*([\s\S]*?)\s*<\/strong>/);
  if (!commentaire || !dates[0]) throw new Error('www.vigicrues.gouv.fr : bulletin local illisible');
  const general = cle(commentaire);
  const vide = cle('Pas de vigilance particulière requise.');
  const troncons = [];
  for (const l of lignes(html)) {
    const t = TRONCONS.find(([, nom]) => cle(nom) === cle(l.nom));
    if (!t || !l.commentaire) continue;
    if (cle(l.niveau) === 'vert' && [general, vide].includes(cle(l.commentaire))) continue;
    troncons.push({ troncon: t[0], libelle: t[1], niveau: l.niveau.toLowerCase(), commentaire: l.commentaire });
  }
  return {
    service: 'Service de prévision des crues Vilaine et côtiers bretons',
    publie_le: dateBulletin(dates[0]),
    publie_le_texte: dates[0],
    prochain_au_plus_tard: dateBulletin(dates[1]) ?? null,
    prochain_texte: dates[1] || null,
    niveau_max: max ? texte(max[1]).toLowerCase() : null,
    commentaire,
    troncons,
    source: BULLETIN_LOCAL,
  };
}

// Publié deux fois par jour (vers 10 h et 16 h) : 10 min de cache.
export const bulletinLocal = memo(10 * 60 * 1000, async () => lireBulletin(await fetchText(BULLETIN_LOCAL, 15000)));

export const BULLETIN_NATIONAL = 'https://www.vigicrues.gouv.fr/bulletin_national';
const bulletinNational = memo(10 * 60 * 1000, async () => {
  const html = await fetchText(BULLETIN_NATIONAL, 15000);
  if (!/Service central Vigicrues/.test(html)) throw new Error('www.vigicrues.gouv.fr : page nationale inattendue');
  return { ...lireBulletin(html), service: 'Service central Vigicrues', source: BULLETIN_NATIONAL };
});

// Lecture commune /commun/bulletins.json : bulletins local et national, textes
// repris tels quels. L'un en panne est dit (erreur), l'autre reste donné.
export async function bulletinsCommuns(now = Date.now()) {
  const [l, n] = await Promise.allSettled([bulletinLocal(), bulletinNational()]);
  if (l.status === 'rejected' && n.status === 'rejected') throw new Error(l.reason.message);
  const lu = (r) => (r.status === 'fulfilled' ? r.value : { erreur: r.reason.message });
  return { lu_le: new Date(now).toISOString(), local: lu(l), national: lu(n) };
}
bulletinsCommuns.vider = () => { bulletinLocal.vider?.(); bulletinNational.vider?.(); };
