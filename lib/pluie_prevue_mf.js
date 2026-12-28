// Pluie prévue Météo-France lue en direct : secours d'Open-Meteo.
//
// Open-Meteo reste la source principale de la pluie prévue (prévision horaire,
// météo par secteur). S'il refuse (quota, 429) ou ne répond pas, le connecteur
// prend cette lecture faite à l'avance (ml/pluie_prevue_mf.py, tâche
// « pluie-mf » quatre fois par jour) : la pluie de chaque heure des MÊMES
// modèles de Météo-France, AROME 0,025° puis ARPEGE 0,1°, lue à la source
// (« Données PNT », data.gouv.fr), aux points des bassins et des secteurs.
// Valeurs datées à la fin de l'heure, comme Open-Meteo.
//
// Le secours n'est jamais pris en silence : sa source, l'heure de ses calculs
// et la raison du secours accompagnent chaque réponse qui l'utilise.

import releve from '../data/pluie_prevue_mf.json' with { type: 'json' };

const H = 3600 * 1000;
// Lecture faite toutes les 6 h, sur un calcul AROME publié 2 à 3 h après son
// heure : jusqu'à ~10 h d'âge en temps normal. Au-delà de 18 h (deux passages
// manqués), il n'est plus servi.
export const AGE_MAX_SECOURS_H = 18;

export const SOURCE_SECOURS = 'Météo-France en direct (secours d’Open-Meteo) : modèles AROME 0,025° puis ARPEGE 0,1°, '
  + '« Données PNT » sur data.gouv.fr (licence ouverte), lus à l’avance aux points des bassins';

const cle = (lat, lon) => `${(+lat).toFixed(4)},${(+lon).toFixed(4)}`;

// Relevé brut (tests : un autre relevé).
export function indexer(r) {
  const t0 = Date.parse(r.premiere_heure);
  const parCle = new Map(r.points.map((p, n) => [cle(p[0], p[1]), n]));
  return { r, t0, parCle };
}
let courant = indexer(releve);
export function utiliserReleve(r) { courant = indexer(r); }

// Description du secours pour les réponses : source, calculs, motif.
export function infoSecours(motif, x = courant) {
  return {
    source: SOURCE_SECOURS,
    calcul_arome: x.r.calculs.arome, calcul_arpege: x.r.calculs.arpege,
    arome_jusqu_a: x.r.arome_jusqu_a, lu_le: x.r.genere_utc,
    ...(motif ? { pourquoi: `Open-Meteo indisponible (${motif})` } : {}),
  };
}

// Pluie prévue aux points : Map heure (ms, fin d'heure) → mm, comme parsePluiePrevue.
// Lève une erreur si le relevé est trop ancien ou si un point n'y est pas.
export function pluieAuxPoints(points, now = Date.now(), x = courant) {
  const calcul = Date.parse(x.r.calculs.arome);
  const age = (now - calcul) / H;
  if (age < -1) throw new Error(`secours Météo-France postérieur à l’heure demandée (calcul AROME du ${x.r.calculs.arome})`);
  if (!(age <= AGE_MAX_SECOURS_H)) {
    throw new Error(`secours Météo-France trop ancien (calcul AROME du ${x.r.calculs.arome}, ${Math.round(age)} h)`);
  }
  return points.map(([lat, lon]) => {
    const n = x.parCle.get(cle(lat, lon));
    if (n == null) throw new Error(`secours Météo-France : point ${cle(lat, lon)} absent du relevé`);
    const m = new Map();
    x.r.pluie[n].forEach((v, k) => { if (v != null) m.set(x.t0 + k * H, v / 10); });
    return m;
  });
}

// Lecture Open-Meteo, puis secours : { parPoint, lu_le, secours? }.
export async function avecSecours(lireOpenMeteo, points, now = Date.now()) {
  try {
    return { parPoint: await lireOpenMeteo(), lu_le: new Date(now).toISOString() };
  } catch (e) {
    let parPoint;
    try {
      parPoint = pluieAuxPoints(points, now);
    } catch (e2) {
      throw new Error(`${e.message} ; ${e2.message}`);
    }
    return { parPoint, lu_le: courant.r.genere_utc, secours: infoSecours(e.message) };
  }
}

// Jour de Paris (AAAA-MM-JJ) d'un instant.
const jourParis = (ms) => new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date(ms));

// Secteurs météo au format d'une réponse Open-Meteo (pluie seule) : heures en
// temps Unix (fin d'heure), cumul de chaque jour de Paris complet (sinon null :
// une journée en partie couverte n'est pas une journée sèche).
export function secteursAuFormatOpenMeteo(secteurs, now = Date.now()) {
  const series = pluieAuxPoints(secteurs.map((z) => [z.lat, z.lon]), now);
  return series.map((m) => {
    const heures = [...m.keys()].sort((a, b) => a - b);
    const parJour = new Map();
    for (const t of heures) {
      const j = jourParis(t - H / 2); // l'heure qui finit à minuit appartient à la veille
      const a = parJour.get(j) ?? { mm: 0, n: 0 };
      a.mm += m.get(t); a.n += 1;
      parJour.set(j, a);
    }
    const jours = [...parJour.entries()];
    return {
      hourly: { time: heures.map((t) => t / 1000), precipitation: heures.map((t) => m.get(t)) },
      daily: {
        // Midi UTC du jour : resumeSecteur reprend le jour de Paris à +12 h du début du jour.
        time: jours.map(([j]) => Date.parse(`${j}T00:00:00Z`) / 1000),
        // 23 à 25 heures selon le changement d'heure.
        precipitation_sum: jours.map(([, a]) => (a.n >= 23 ? +a.mm.toFixed(1) : null)),
      },
    };
  });
}
