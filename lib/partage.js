// Lecture partagée : une source lue une fois pour toutes les instances du
// connecteur, donc pour les outils MCP et pour les sites qui reprennent ses
// lectures (api/commun.js). La valeur est gardée dans le cache d'exécution de
// Vercel (commun aux instances, conservé d'une mise en ligne à l'autre), et en
// mémoire hors de Vercel (tests, essais).

const REESSAI_MS = 2 * 60 * 1000;

const magasin = process.env.VERCEL
  ? import('@vercel/functions').then((m) => m.getCache({ namespace: 'commun-v1' })).catch(() => null)
  : Promise.resolve(null);

// `perime(at, now)` : la valeur lue à `at` est à relire. Elle est alors attendue,
// pas resservie : tous les sites voient la même lecture. Si la relecture échoue,
// la précédente reste donnée tant qu'elle a moins de `garde` ms (elle est datée),
// et la source n'est pas redemandée avant deux minutes. `lire` reçoit la dernière
// valeur connue : une source lente peut n'être relue que pour ses nouveautés.
export function partage(cle, { perime, garde }, lire) {
  let entree = null; let echec = null; let pending = null;
  const valable = (e, now) => e && now - e.at < garde && e.at <= now + 60 * 1000;
  const relire = async () => {
    const m = await magasin;
    const commune = await Promise.resolve(m?.get(cle)).catch(() => null);
    if (commune?.at && (!entree || commune.at > entree.at)) entree = commune;
    const now = Date.now();
    if (valable(entree, now) && !perime(entree.at, now)) return entree.valeur;
    try {
      if (echec && now - echec.at < REESSAI_MS) throw echec.erreur;
      const valeur = await lire(entree?.valeur);
      entree = { at: Date.now(), valeur }; echec = null;
      await Promise.resolve(m?.set(cle, entree, { ttl: Math.ceil(garde / 1000) })).catch(() => {});
      return valeur;
    } catch (erreur) {
      if (echec?.erreur !== erreur) echec = { at: now, erreur };
      if (valable(entree, now)) return entree.valeur;
      throw erreur;
    }
  };
  const f = () => {
    const now = Date.now();
    if (valable(entree, now) && !perime(entree.at, now)) return Promise.resolve(entree.valeur);
    pending ??= relire().finally(() => { pending = null; });
    return pending;
  };
  // Oublie la valeur gardée (tests).
  f.vider = () => { entree = null; echec = null; };
  return f;
}

const H = 3600 * 1000;
const MINUTE = 5 * 60 * 1000;
// Une lecture par heure, à refaire dès HH:05.
export const depuisRelecture = (now) => (((now - MINUTE) % H) + H) % H;
export const parHeure = (at, now) => now - at > depuisRelecture(now);
