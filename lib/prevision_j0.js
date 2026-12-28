// Prévision des crues de DEMAIN et d'APRÈS-DEMAIN, à partir d'aujourd'hui
// (data/prevision_j0.json, calculé chaque matin par ml/prevision_du_jour.py).
// Apprentissage automatique (arbres boostés) sur débits, pluies passées et
// prévues, sols, pression, vent, marée ; une probabilité par jour de dépasser
// le Q99 de la station, débit attendu, facteurs réunis ; indicateur estuaire
// expérimental. Un calcul ancien est signalé, jamais présenté comme frais.

import releve from '../data/prevision_j0.json' with { type: 'json' };
import { seuilAtteint } from './sources.js';

// La tâche tourne une fois par jour : au-delà de 36 h, un passage a manqué.
export const RELEVE_ANCIEN_H = 36;

export const LECTURE_PREVISION = 'Prévision EXPÉRIMENTALE par apprentissage automatique, émise le jour « emission » (aujourd’hui) '
  + 'pour « demain » et « apres_demain » (jours datés). Pour chaque station : probabilité que le débit maximal du jour dépasse '
  + 'le Q99 de la station (repère statistique, pas un seuil de débordement), débit maximal attendu (médiane et haut à 90 %), '
  + 'facteurs défavorables réunis, entrées datées (débits d’hier élaborés ou estimés en temps réel, pluie prévue, sols). '
  + '« hauteur_attendue » : ces débits convertis en hauteur à l’échelle (courbe de tarage empirique, jamais extrapolée : '
  + 'au-delà du plus fort couple connu, seulement une borne basse « superieure_a_m ») et situés par rapport aux seuils s1/s2/s3 '
  + '(repères historiques) ; « indetermine » quand la borne ne permet pas de conclure ; « prolongee » : niveau de très forte crue, '
  + 'lu sur des débits que Hub’Eau classe douteux, moins sûr et parfois trop haut (le dire). Mettre en avant la hauteur haute. '
  + 'Au test, quand la rivière montait vite, l’eau est souvent montée plus haut que prévu (evaluation.hauteurs), et des montées '
  + 'n’ont pas été vues venir, même par la hauteur haute : '
  + 'ne jamais présenter une hauteur prévue comme un maximum. '
  + 'Restituer les deux échéances, la pluie prévue, le statut expérimental et l’évaluation (une part des débuts de crue '
  + 'n’a pas été annoncée au test : evaluation.debuts_de_crue_annonces) ; une probabilité faible n’est pas une absence de risque. « estuaires » : indicateur de concomitance '
  + '(rivière amont haute, pleine mer de vives-eaux, surcote), non évalué. Le niveau de vigilance ne vient que de Vigicrues '
  + '(get_vigilance) ; la prévision officielle Vigicrues (champ vigicrues_prevision, aussi dans get_station) prime.';

const jourUTC = (t) => new Date(t).toISOString().slice(0, 10);

function etat(doc, now) {
  const age_h = Math.max(0, Math.round((now - Date.parse(doc.genere_utc)) / 36e5));
  const aujourdhui = jourUTC(now);
  return {
    calcule_le: doc.genere_utc, age_h, emission: doc.emission, jours: doc.jours,
    ...(age_h > RELEVE_ANCIEN_H || doc.emission < aujourdhui
      ? { releve_ancien: `Prévision émise le ${doc.emission} (calcul vieux de ${age_h} h) : « demain » et « après-demain » sont ceux du ${doc.emission}, pas d’aujourd’hui.` }
      : {}),
  };
}

// Hauteur attendue (calcul du jour) située par rapport aux seuils de la station.
// Une borne basse (débit au-delà de la courbe) ne conclut que si elle atteint déjà un seuil.
export function situerHauteur(x, seuils_m) {
  if (!x) return x;
  if (x.m != null) return { ...x, seuil_atteint: seuilAtteint(x.m, seuils_m) };
  if (x.superieure_a_m != null) {
    const s = seuilAtteint(x.superieure_a_m, seuils_m);
    return { ...x, seuil_atteint: s == null ? null : (s.startsWith('sous_') ? 'indetermine' : `au_moins_${s}`) };
  }
  return x;
}

function avecReperes(jour, seuils_m) {
  if (!jour?.hauteur_attendue || !seuils_m) return jour;
  const { mediane, haute } = jour.hauteur_attendue;
  return { ...jour, hauteur_attendue: { mediane: situerHauteur(mediane, seuils_m), haute: situerHauteur(haute, seuils_m), seuils_m } };
}

// Hauteur haute (ou sa borne) a-t-elle atteint au moins le premier seuil ?
const atteintSeuil = (x) => typeof x?.seuil_atteint === 'string' && !x.seuil_atteint.startsWith('sous_') && x.seuil_atteint !== 'indetermine';

const commun = (doc) => ({
  lecture: LECTURE_PREVISION, methode: doc.methode, mer: doc.mer, evaluation: doc.evaluation,
  avertissements: doc.avertissements, sources: doc.sources,
  // Pluie prévue lue au secours Météo-France ce matin-là (Open-Meteo indisponible).
  ...(doc.pluie_prevue_secours ? { pluie_prevue_secours: doc.pluie_prevue_secours } : {}),
  // Pression et vent côtiers lus au secours ECMWF en direct.
  ...(doc.cote_prevue_secours ? { cote_prevue_secours: doc.cote_prevue_secours } : {}),
});

export function previsionStation(code, now = Date.now(), doc = releve, seuils_m = null) {
  const s = doc.stations[code];
  if (!s) return { code, disponible: false, motif: 'Station absente du calcul de la prévision.', ...etat(doc, now), ...commun(doc) };
  const jours = Object.fromEntries(['demain', 'apres_demain'].filter((k) => s[k]).map((k) => [k, avecReperes(s[k], seuils_m)]));
  return { code, ...s, ...jours, ...etat(doc, now), ...commun(doc) };
}

const pmax = (s) => Math.max(s.demain?.probabilite_depassement_q99 ?? -1, s.apres_demain?.probabilite_depassement_q99 ?? -1);

export function previsionResume(now = Date.now(), doc = releve, seuils = {}) {
  const stations = Object.entries(doc.stations).map(([code, s]) => ({
    code, nom: s.nom, cours_eau: s.cours_eau, disponible: s.disponible,
    ...(s.disponible
      ? {
        q99_m3s: s.q99_m3s,
        debit_hier_m3s: s.situation.debits[0]?.q_max_m3s ?? null, debit_hier_origine: s.situation.debits[0]?.origine ?? null,
        pluie_prevue_mm: s.pluie_prevue_mm, demain: avecReperes(s.demain, seuils[code]), apres_demain: avecReperes(s.apres_demain, seuils[code]),
      }
      : { motif: s.motif }),
  }));
  // Plus forte probabilité d'abord ; stations sans calcul gardées avec leur motif.
  stations.sort((a, b) => pmax(b) - pmax(a));
  return {
    ...etat(doc, now), count: stations.length, stations, estuaires: doc.estuaires,
    detail: 'get_prevision avec un code de station donne les entrées datées (débits, pluies, sols) et les facteurs réunis.',
    ...commun(doc),
  };
}

// Signal de la prévision pour get_summary : stations dont la probabilité de
// dépasser le Q99 atteint le seuil d'alerte de l'évaluation (30 %), et
// estuaires où au moins deux facteurs sont réunis. Lu dans le calcul du jour,
// sans appel réseau. Une liste vide ne vaut pas absence de risque.
export function previsionSynthese(now = Date.now(), doc = releve, seuils = {}) {
  const seuil = doc.evaluation?.debuts_de_crue_annonces?.seuil_probabilite ?? 0.3;
  const stations = [];
  const hauteurs = [];
  let max = null;
  for (const [code, s] of Object.entries(doc.stations)) {
    if (!s.disponible) continue;
    for (const cle of ['demain', 'apres_demain']) {
      const j = s[cle];
      const p = j?.probabilite_depassement_q99;
      if (p == null) continue;
      if (!max || p > max.probabilite_depassement_q99) max = { code, nom: s.nom, jour: j.jour, probabilite_depassement_q99: p };
      if (p >= seuil) stations.push({ code, nom: s.nom, echeance: cle, jour: j.jour, probabilite_depassement_q99: p, classe: j.classe });
      const haute = avecReperes(j, seuils[code])?.hauteur_attendue?.haute;
      if (atteintSeuil(haute)) {
        hauteurs.push({ code, nom: s.nom, echeance: cle, jour: j.jour, hauteur_haute_m: haute.m ?? null, ...(haute.m == null ? { superieure_a_m: haute.superieure_a_m } : {}), seuil_atteint: haute.seuil_atteint });
      }
    }
  }
  stations.sort((a, b) => b.probabilite_depassement_q99 - a.probabilite_depassement_q99);
  const estuaires = (doc.estuaires ?? []).flatMap((e) => ['demain', 'apres_demain']
    .filter((cle) => (e[cle]?.facteurs?.length ?? 0) >= 2)
    .map((cle) => ({ nom: e.nom, echeance: cle, jour: e[cle].jour, facteurs: e[cle].facteurs, niveau: e[cle].niveau })));
  const { calcule_le, age_h, emission, jours, releve_ancien } = etat(doc, now);
  return {
    nature: 'EXPÉRIMENTALE (apprentissage automatique) : ne remplace ni la vigilance ni les prévisions officielles Vigicrues.',
    emission, demain: jours?.demain, apres_demain: jours?.apres_demain, calcule_le, age_h,
    ...(releve_ancien ? { releve_ancien } : {}),
    seuil_alerte: seuil,
    stations_au_seuil_alerte: stations,
    stations_hauteur_haute_au_premier_seuil: hauteurs,
    estuaires_facteurs_reunis: estuaires,
    probabilite_max: max,
    detail: 'get_prevision : détail par station, avec la prévision officielle Vigicrues, qui prime.',
  };
}
