// Eau 22 et Ruissellement 22 : leurs résultats du jour, pour que le connecteur
// réponde aussi sur les nappes, la sécheresse, les restrictions d'eau et le
// ruissellement. Les calculs restent dans ces deux projets ; rien n'est refait ici.

import { fetchJson } from './http.js';
import { partage } from './partage.js';
import { LECTURE_SOLS, solCommune, solsDepartement } from './sols_sim2.js';
import { ToolError, norm } from './sources.js';

export const EAU22 = 'https://eau22.vercel.app';
export const RUISSELLEMENT22 = 'https://ruissellement22.vercel.app';
const H = 3600 * 1000;

export const lireEau22 = partage('eau22', { perime: (at, now) => now - at > H / 6, garde: 48 * H }, async () => {
  const d = await fetchJson(`${EAU22}/etat.json`, 12000);
  if (d?.version !== 1 || !d.communes || !d.departement || !d.nappes || !d.rivieres) throw new Error('eau22.vercel.app : résumé au format inattendu');
  return d;
});

export const lireRuissellement = partage('ruissellement22', { perime: (at, now) => now - at > 10 * 60 * 1000, garde: 3 * H }, async () => {
  const d = await fetchJson(`${RUISSELLEMENT22}/api/sols`, 25000);
  if (typeof d?.valeur !== 'number' || !Number.isFinite(d.jusqua)) throw new Error('ruissellement22.vercel.app : état des sols au format inattendu');
  return d;
});

const compte = (liste, cle) => liste.reduce((o, x) => { const k = cle(x) ?? 'non renseigné'; o[k] = (o[k] ?? 0) + 1; return o; }, {});
const bas = (x) => x.rang === 'très bas' || x.rang === 'bas';

export function commune(d, filtre) {
  const q = String(filtre).trim();
  if (d.communes[q]) return [q, d.communes[q]];
  const n = norm(q);
  if (!n) throw new ToolError('Filtre « commune » vide : donner un nom ou un code INSEE (22xxx).');
  const toutes = Object.entries(d.communes);
  const exact = toutes.filter(([, c]) => norm(c.nom) === n);
  const hits = exact.length ? exact : toutes.filter(([, c]) => norm(c.nom).includes(n));
  if (hits.length === 1) return hits[0];
  throw new ToolError(`Commune « ${q} » ${hits.length ? `ambiguë (${hits.slice(0, 6).map(([, c]) => c.nom).join(', ')})` : 'inconnue dans les Côtes-d’Armor'}.`);
}

const LECTURE = [
  'Sols : comparés à la saison (moyenne sur 30 jours), pas dans l’absolu ; un sol « bas » pour la saison peut être humide. L’état du jour : get_sols.',
  'rang : place de la valeur parmi les mêmes jours des années passées (très bas : moins de 10 % des années ; bas : moins de 30 % ; haut : plus de 70 % ; très haut : plus de 90 %).',
  'Nappes : niveau_moyen_30j_m, normale_30j_m et rang portent sur la moyenne des 30 derniers jours ; dernier_niveau_m est la mesure du jour mesure_le, en mètres d’altitude (null : pas de mesure depuis plus de 7 jours). Pour « où en est la nappe », donner la dernière mesure et dire que le rang compare la moyenne du mois à la saison.',
  'Nappe dans 3 mois : calcul d’Eau 22, pas une prévision officielle ; elle dépend de la pluie à venir, que personne ne connaît. risque_basse_pct : risque d’être basse, toutes pluies comptées.',
  'Restrictions : niveau de l’arrêté du préfet selon l’origine de l’eau (robinet, rivière, nappe), relevé le matin sur VigiEau ; l’arrêté et la mairie font foi. « non renseigné » ou null ne veut pas dire « aucune ».',
  'Une rivière sous un barrage (sous_barrage) n’a pas de rang : son débit dépend des lâchers.',
];

// Le résumé d'Eau 22 donne le niveau moyen sur 30 jours : le dire dans le nom, pour ne pas le
// prendre pour la mesure du jour « mesure_le ».
const nappe = ({ niveau_m, normale_m, dernier_niveau_m = null, ...x }) => ({ ...x, niveau_moyen_30j_m: niveau_m, normale_30j_m: normale_m, dernier_niveau_m });

export function reponseSecheresse(d, args = {}, now = Date.now()) {
  // Restrictions relevées chaque matin : au-delà de 30 h, la mise à jour a manqué.
  // restrictions_du : date écrite dans le fichier de VigiEau (depuis le 30/12/2026).
  const du = d.restrictions_du ?? d.restrictions_lues_avec;
  const age = Math.round((now - Date.parse(`${du}T05:00:00Z`)) / H);
  const commun = {
    donnees_au: d.date, rivieres_au: d.date_rivieres, ruisseaux_au: d.date_ruisseaux, restrictions_lues_le: du,
    ...(age > 30 ? { etat: 'ancien', avertissement: `Mise à jour d’Eau 22 en retard : dernières restrictions lues le ${du}, elles ont pu changer.` } : {}),
    ...(d.pluie_provisoire_apres ? { provisoire: `Pluie et sol provisoires après le ${d.pluie_provisoire_apres}.` } : {}),
    lecture: LECTURE,
    carte: EAU22, source: 'Eau 22, d’après Météo-France (pluie, sol), Hub’Eau (rivières, nappes, ruisseaux) et VigiEau (restrictions)',
  };
  if (args.commune != null && String(args.commune).trim() !== '') {
    const [code, c] = commune(d, args.commune);
    const { riviere_proche: r, nappe_proche: n, nom, ...reste } = c;
    return { commune: { code_insee: code, nom, ...reste, riviere_la_plus_proche: { code: r, ...d.rivieres[r] }, nappe_la_plus_proche: { code: n, ...nappe(d.nappes[n]) } }, ...commun };
  }
  const communes = Object.values(d.communes);
  const rivieres = Object.entries(d.rivieres).map(([code, x]) => ({ code, ...x }));
  const nappes = Object.entries(d.nappes).map(([code, x]) => ({ code, ...nappe(x) }));
  const classees = (l) => l.filter((x) => x.rang);
  return {
    resume: {
      rivieres_basses: `${classees(rivieres).filter(bas).length} sur ${classees(rivieres).length}`,
      nappes_basses: `${classees(nappes).filter(bas).length} sur ${classees(nappes).length}`,
      nappes_dans_3_mois_si_pluie_normale: compte(nappes.filter((x) => x.dans_3_mois), (x) => x.dans_3_mois.selon_la_pluie.normale.etat),
      ruisseaux: compte(d.ruisseaux, (x) => x.etat),
      pluie_30j_pct_normale: d.departement.pluie_30j_pct_normale, pluie_12mois_pct_normale: d.departement.pluie_12mois_pct_normale,
      sols_plus_secs_que_la_saison_pct: d.departement.sols_secs_pct,
      communes_par_restriction: Object.fromEntries(['robinet', 'riviere', 'nappe'].map((k) => [k, compte(communes, (c) => c.restrictions[k])])),
    },
    nappes, rivieres,
    ruisseaux_arretes: d.ruisseaux.filter((x) => x.etat === 'ne coule plus' || x.etat === 'à sec'),
    ...commun,
  };
}

// Mêmes mots et mêmes bornes que la page de Ruissellement 22.
const ETATS_HIVER = [[0.15, 'sec'], [0.38, 'plutôt sec'], [0.62, 'moyen'], [0.85, 'humide'], [Infinity, 'détrempé']];

export function reponseRuissellement(sols, meteo, now = Date.now()) {
  const h = meteo?.ville?.hourly;
  // Chaque heure est datée à sa fin : pluie des 48 prochaines heures.
  const suite = (h?.time ?? []).map((t, i) => ({ fin: t * 1000, mm: h.precipitation[i] })).filter((x) => x.fin > now && x.fin <= now + 48 * H);
  const complete = suite.length >= 47 && suite.every((x) => x.mm != null);
  const pic = complete ? suite.reduce((m, x) => (x.mm > m.mm ? x : m)) : null;
  return {
    lieu: 'Saint-Brieuc (seule commune étudiée)',
    sols: {
      ...(sols.indice != null ? { indice_meteo_france: sols.indice, jour_de_l_indice: sols.mesures } : { avertissement: 'Indice des sols de Météo-France non repris : réserve calculée d’après les mesures de pluie (secours).' }),
      place_parmi_les_hivers: sols.valeur, etat_face_aux_hivers: ETATS_HIVER.find(([max]) => sols.valeur < max)[1],
      pluie_comptee_jusqu_a: new Date(sols.jusqua).toISOString(),
      ...(now - sols.jusqua > 6 * H ? { retard: 'Dernières heures de pluie non comptées.' } : {}),
    },
    pluie_prevue_48h: complete
      ? { total_mm: +suite.reduce((s, x) => s + x.mm, 0).toFixed(1), heure_la_plus_forte: { fin: new Date(pic.fin).toISOString(), mm: pic.mm }, lue_le: meteo.lu_le }
      : { etat: 'indisponible', erreur: 'prévision de pluie incomplète ou non lue' },
    lecture: [
      'Sols : l’indice de Météo-France (le même que get_sols), suivi avec la pluie tombée depuis, puis placé parmi les hivers passés (0 = sec, 0,5 = hiver ordinaire, 1 = détrempé).',
      'La carte de Ruissellement 22 montre, rue par rue, où l’eau de pluie coule et s’accumule selon la pluie, l’état des sols et celui des égouts : renvoyer vers elle pour une rue ou un bâtiment, ne rien inventer ici.',
      'Le ruissellement vient surtout des averses courtes et fortes : regarder l’heure la plus forte plus que le total. À titre de repère, la carte simule des averses de 10 à 45 mm en une heure ; un orage très local peut manquer dans la prévision.',
      'Calcul jamais comparé à des inondations réelles : ordre de grandeur, pas une alerte. Ce n’est pas le débordement des rivières (get_summary).',
    ],
    carte: RUISSELLEMENT22, source: 'Ruissellement 22, d’après l’indice des sols de Météo-France (SIM2), pluie prévue Météo-France (AROME, ARPEGE), via Open-Meteo',
  };
}

// Lecture commune /commun/sols-comparaisons.json, pour l'onglet Sols du site
// Crues 22 : « Sols face à la saison » (Eau 22, chaque commune) et « Sols face
// aux hivers » (Ruissellement 22, Saint-Brieuc), avec leur date. Mêmes
// lectures que get_secheresse et get_ruissellement, rien n'est recalculé. Une
// source en panne est dite (erreur), l'autre reste donnée.
export async function solsComparaisons(now = Date.now()) {
  const [e, r] = await Promise.allSettled([lireEau22(), lireRuissellement()]);
  if (e.status === 'rejected' && r.status === 'rejected') throw new Error(`${e.reason.message} ; ${r.reason.message}`);
  const saison = e.status === 'fulfilled'
    ? {
      nom: 'Sols face à la saison', source: 'Eau 22, d’après Météo-France (SIM2)', carte: EAU22,
      donnees_au: e.value.date,
      ...(e.value.pluie_provisoire_apres ? { provisoire_apres: e.value.pluie_provisoire_apres } : {}),
      lecture: 'valeur : moyenne de l’indice d’humidité du sol (SWI) sur les 30 derniers jours ; normale : la même moyenne au même moment de l’année ; rang : place parmi les mêmes jours des années passées (très bas : moins de 10 % des années ; bas : moins de 30 % ; haut : plus de 70 % ; très haut : plus de 90 %).',
      communes: Object.fromEntries(Object.entries(e.value.communes).filter(([, c]) => c.sol_30j_indice).map(([code, c]) => [code, c.sol_30j_indice])),
    }
    : { nom: 'Sols face à la saison', erreur: e.reason.message };
  let hivers;
  if (r.status === 'fulfilled') {
    const s = r.value;
    hivers = {
      nom: 'Sols face aux hivers', source: s.indice ? 'Ruissellement 22, d’après l’indice des sols de Météo-France (SIM2) et la pluie tombée depuis' : `Ruissellement 22, d’après les mesures de Météo-France à ${s.poste} (indice des sols non lu)`, carte: RUISSELLEMENT22,
      lieu: 'Saint-Brieuc', code_insee: '22278',
      valeur: s.valeur, etat: ETATS_HIVER.find(([max]) => s.valeur < max)[1],
      echelle: 'réserve en eau du sol comparée aux hivers passés : 0 = sec, 1 = détrempé',
      pluie_comptee_jusqu_a: new Date(s.jusqua).toISOString(), mesures_jusqu_au: s.mesures,
      ...(now - s.jusqua > 6 * H ? { avertissement: 'Dernières heures de pluie non comptées.' } : {}),
    };
  } else hivers = { nom: 'Sols face aux hivers', erreur: r.reason.message };
  return { lu_le: new Date(now).toISOString(), face_a_la_saison: saison, face_aux_hivers: hivers, etats_des_sols: { attention: 'Un seul indice (Météo-France, SIM2) sous ces comparaisons : seule la question change, la saison ou les hivers passés.' } };
}

// État des sols : l'indice commun, une commune ou tout le département ; la
// comparaison à la saison vient d'Eau 22.
export function reponseSols(sols, eau22, args = {}, now = Date.now()) {
  const commun = { publie_le: sols.publie_le, lecture: LECTURE_SOLS, source: sols.source, carte: 'https://crues22.vercel.app' };
  if (args.commune != null && String(args.commune).trim() !== '') {
    if (!eau22) throw new ToolError('Liste des communes non lue (Eau 22 ne répond pas) : réessayer dans quelques minutes, ou demander tout le département.');
    const [code, c] = commune(eau22, args.commune);
    return { commune: { code_insee: code, nom: c.nom, sol: solCommune(sols, code, now), pour_la_saison: { moyenne_30_jours: c.sol_30j_indice.valeur, normale: c.sol_30j_indice.normale, rang: c.sol_30j_indice.rang } }, ...commun };
  }
  return { departement: { ...solsDepartement(sols), pour_la_saison: eau22 ? { surface_plus_seche_que_la_saison_pct: eau22.departement.sols_secs_pct } : { etat: 'indisponible', erreur: 'Eau 22 non lu' } }, ...commun };
}
