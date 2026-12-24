// Lecture opérationnelle des sources déjà collectées par get_summary : état de
// chaque source, verdict et vérifications à mener.
//
// Les vérifications désignent par leur code ce qui est déjà décrit dans le bloc
// de la source (tronçons, stations, communes) : en crue, recopier ces listes
// alourdissait la réponse de près de moitié. L'action attendue pour chaque
// type de vérification est décrite dans le README.

// Règle de fraîcheur interne laissant une marge entre deux bulletins usuels
// (publication vers 10 h et 16 h).
export const BULLETIN_ANCIEN_MIN = 20 * 60;

// Tolérance d'horloge : une date de quelques minutes dans le futur reste
// exploitable ; au-delà, elle n'est pas fiable.
export const AVANCE_HORLOGE_MIN = 5;

// Marge de la synthèse autour du premier seuil (repère historique).
export const MARGE_SYNTHESE_M = 0.2;

export function etatBulletin(vigilance, now) {
  const age = (now - Date.parse(vigilance.bulletin_le)) / 60000;
  const bulletin_age_min = Number.isFinite(age) && age >= -AVANCE_HORLOGE_MIN ? Math.max(0, Math.floor(age)) : null;
  let etat = 'recent';
  if (!vigilance.troncons.length || bulletin_age_min == null) etat = 'indisponible';
  else if (age > BULLETIN_ANCIEN_MIN) etat = 'ancien';
  else if (vigilance.troncons_absents_du_flux.length) etat = 'partiel';
  return { etat, bulletin_age_min };
}

export function etatCarte({ age_echeance_min, carte_ancienne }) {
  if (age_echeance_min == null || age_echeance_min < -AVANCE_HORLOGE_MIN) return 'indisponible';
  return carte_ancienne ? 'ancien' : 'recent';
}

export function etatStations(s) {
  const sansRecente = s.sans_donnee.length + s.donnees_anciennes.length;
  if (s.sans_donnee.length >= s.stations_interrogees) return 'indisponible';
  if (sansRecente >= s.stations_interrogees) return 'ancien';
  return sansRecente ? 'partiel' : 'recent';
}

// « etat » n'est donné que pour une source qui n'est pas récente.
const etatDe = (bloc) => bloc.etat ?? 'recent';

// « 194 » → « 3 h 14 ».
export function duree(min) {
  if (min == null) return 'durée inconnue';
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${String(min % 60).padStart(2, '0')}` : ''}`;
}

// Stations à signaler, à partir des champs du balayage (mêmes formes qu'en 1.10).
export function stationsASignaler(stations) {
  const enAlerte = stations.en_alerte ?? [];
  return {
    proches: enAlerte.filter((l) => !l.donnee_ancienne).map((l) => l.code),
    enHausse: (stations.en_hausse ?? []).filter((l) => !l.donnee_ancienne).map((l) => l.code),
    // Premier seuil atteint dans les 12 h au rythme actuel (mesure récente).
    seuilSous12h: (stations.en_hausse ?? []).filter((l) => !l.donnee_ancienne && l.premier_seuil_atteint_vers).map((l) => l.code),
    // Dernière mesure ancienne mais proche ou au-dessus d'un repère : station
    // devenue muette pendant une montée possible. Jamais écartée.
    muettes: [
      ...enAlerte.filter((l) => l.donnee_ancienne).map((l) => l.code),
      ...(stations.sans_donnee_detail ?? [])
        .filter(({ derniere_mesure: m }) => m?.ecart_premier_seuil_m != null && m.ecart_premier_seuil_m >= -(stations.marge_m ?? MARGE_SYNTHESE_M))
        .map((l) => l.code),
    ],
  };
}

// Motif d'erreur, hôtes nommés comme dans le verdict de 1.10 (« Vigicrues injoignable »).
const HOTES = { 'www.vigicrues.gouv.fr': 'Vigicrues', 'hubeau.eaufrance.fr': 'Hub’Eau', 'apic-vigicruesflash.fr': 'carte APIC / Vigicrues Flash' };
const motif = (erreur) => Object.entries(HOTES).reduce((m, [hote, nom]) => m.replace(hote, nom), erreur);

function phraseVigilance(v) {
  if (v.erreur) return `Vigilance inconnue (${motif(v.erreur)})`;
  if (v.statut === 'troncons_absents') return 'Vigilance non publiée pour les tronçons du 22';
  const niveau = v.niveau_max.libelle;
  if (v.etat === 'indisponible') return `Vigilance ${niveau}, bulletin non daté`;
  if (v.etat === 'ancien') return `Vigilance ${niveau} (bulletin ancien, d’il y a ${duree(v.bulletin_age_min)})`;
  const recus = v.troncons.length;
  const couverture = v.etat === 'partiel' ? ` sur ${recus}/${recus + v.troncons_absents_du_flux.length} tronçons` : '';
  return `Vigilance ${niveau}${couverture} (bulletin d’il y a ${duree(v.bulletin_age_min)})`;
}

// Nombre de stations interrogées : celles du catalogue (configuration.stations).
function phraseStations(s, interrogees) {
  if (s.erreur) return `hauteurs indisponibles (${motif(s.erreur)})`;
  const { proches, muettes } = stationsASignaler(s);
  const sansRecente = s.sans_donnee.length + s.donnees_anciennes.length;
  const alerte = muettes.length
    ? ` ; ${muettes.length} station(s) sans mesure récente dont la dernière l’était`
    : '';
  if (sansRecente >= interrogees) return `aucune hauteur récente (Hub’Eau sans donnée)${alerte}`;
  return `${proches.length} station(s) au-dessus ou à moins de ${Math.round(s.marge_m * 100)} cm de leur premier seuil (crue de référence)`
    + (sansRecente ? ` (${sansRecente} sur ${interrogees} sans donnée récente)` : '')
    + alerte;
}

function phraseCarte(c) {
  if (c.erreur) return 'indisponible';
  if (c.etat === 'indisponible') return `inconnue (créneau non daté : ${c.count_22} commune(s))`;
  if (c.etat === 'ancien') return `inconnue (carte d’il y a ${duree(c.age_echeance_min)} : ${c.count_22} commune(s))`;
  return `${c.count_22} commune(s)`;
}

// Phrase de synthèse. Tout ce qui manque ou date y figure : un zéro obtenu sans
// donnée récente ne doit pas se lire comme une situation calme.
export function verdict({ vigilance, stations, apic_22, vigicrues_flash_22, configuration, a_surveiller_72h }) {
  const refs = configuration?.referentiels_anciens
    ? ` Attention : seuils relevés le ${configuration.releve_le || 'date inconnue'}, relevé mensuel en retard.`
    : '';
  return `${phraseVigilance(vigilance)} ; ${phraseStations(stations, configuration?.stations)} ; APIC : ${phraseCarte(apic_22)} ; Vigicrues Flash : ${phraseCarte(vigicrues_flash_22)}.${phraseSurveillance(a_surveiller_72h)}${refs}`;
}

// Évolutions à surveiller d'ici 72 h (météo, sols, mer) : dites seulement si
// le bloc existe ; une source muette l'est aussi, jamais lue comme un calme.
const TYPES_72H = { pluie: 'pluie', pleine_mer: 'mer', depression: 'dépression' };
function phraseSurveillance(b) {
  if (!b) return '';
  if (b.erreur || b.etat === 'indisponible') return ' À surveiller d’ici 72 h : inconnu (météo et marées non lues).';
  const n = b.evolutions?.length ?? 0;
  const quoi = [...new Set((b.evolutions ?? []).map((e) => TYPES_72H[e.type] ?? e.type))].join(', ');
  const manque = b.etat === 'partiel' ? ` (${b.manques.join(' ; ')})` : '';
  return n ? ` À surveiller d’ici 72 h : ${n} évolution(s) (${quoi})${manque}.` : (manque ? ` À surveiller d’ici 72 h : rien de lu${manque}.` : '');
}

const SOURCES = ['vigilance', 'stations', 'apic_22', 'vigicrues_flash_22'];

// Vérifications des signaux, par ordre de priorité. Le détail de chaque
// élément est dans le bloc de sa source.
export function aideDecision(synthese) {
  const { vigilance, stations, configuration, enjeux_sensibles } = synthese;
  const verifications = [];
  // Un niveau publié reste affiché, même d'un bulletin ancien ou non daté :
  // l'écarter ferait disparaître le secteur du point de situation.
  const troncons = (vigilance.troncons ?? []).filter((t) => t.level >= 1)
    .sort((a, b) => b.level - a.level)
    .map(({ troncon }) => troncon);
  if (troncons.length) {
    verifications.push({
      type: 'vigilance_officielle', troncons,
      ...(['recent', 'partiel'].includes(etatDe(vigilance)) ? {} : { bulletin: vigilance.etat }),
    });
  }
  for (const source of ['apic_22', 'vigicrues_flash_22']) {
    const c = synthese[source];
    if (c.count_22) {
      verifications.push({
        type: 'avertissement_communal', source,
        communes: c.count_22, ...(etatDe(c) === 'recent' ? {} : { carte: c.etat }),
      });
    }
  }
  // Stations à mesure récente : comptes ; ce sont les lignes de en_alerte et
  // en_hausse sans donnee_ancienne. Les stations muettes sont nommées.
  const { proches, enHausse, seuilSous12h, muettes } = stationsASignaler(stations);
  if (proches.length || enHausse.length) {
    verifications.push({
      type: 'mesures_hydrometriques',
      ...(proches.length ? { proches_repere: proches.length } : {}),
      ...(enHausse.length ? { en_hausse: enHausse.length } : {}),
      ...(seuilSous12h.length ? { premier_seuil_sous_12h: seuilSous12h } : {}),
    });
  }
  if (muettes.length) verifications.push({ type: 'mesures_anciennes_proches_repere', stations: muettes });
  // Météo, sols et mer d'ici 72 h : après les mesures, avant la prévision expérimentale.
  const evol = synthese.a_surveiller_72h?.evolutions ?? [];
  if (evol.length) {
    const pluie = [...new Set(evol.filter((e) => e.type === 'pluie').map((e) => e.secteur))];
    const mer = evol.filter((e) => e.type === 'pleine_mer').length;
    verifications.push({
      type: 'evolution_a_surveiller',
      ...(pluie.length ? { pluie } : {}),
      ...(mer ? { pleines_mers: mer } : {}),
      ...(evol.some((e) => e.type === 'depression') ? { depression: true } : {}),
      ...(evol.some((e) => e.niveau === 'fort') ? { niveau: 'fort' } : {}),
    });
  }
  // Prévision expérimentale du jour : en dernier, après tout signal officiel ou mesuré.
  const pe = synthese.previsions_experimentales;
  const pStations = [...new Set([...(pe?.stations_au_seuil_alerte ?? []), ...(pe?.stations_hauteur_haute_au_premier_seuil ?? [])].map((l) => l.code))];
  const pEstuaires = [...new Set((pe?.estuaires_facteurs_reunis ?? []).map((e) => e.nom))];
  if (pStations.length || pEstuaires.length) {
    verifications.push({
      type: 'prevision_experimentale',
      ...(pStations.length ? { stations: pStations } : {}),
      ...(pEstuaires.length ? { estuaires: pEstuaires } : {}),
      ...(pe.releve_ancien ? { calcul: 'ancien' } : {}),
    });
  }
  // Sources anciennes, partielles ou indisponibles (leur « etat » et leurs
  // manques sont dans leur bloc), et référentiels en retard.
  const aConfirmer = SOURCES.filter((source) => etatDe(synthese[source]) !== 'recent');
  const veille = synthese.a_surveiller_72h;
  if (veille && (veille.erreur || (veille.etat && veille.etat !== 'recent'))) aConfirmer.push('a_surveiller_72h');
  if (configuration.erreur || configuration.referentiels_anciens || enjeux_sensibles?.releve_ancien) aConfirmer.push('referentiels');
  const etats = SOURCES.map((source) => etatDe(synthese[source]));
  const etat_sources = etats.every((e) => e === 'indisponible') ? 'indisponibles' : (aConfirmer.length ? 'degradees' : 'recentes');
  return { etat_sources, ...(aConfirmer.length ? { a_confirmer: aConfirmer } : {}), verifications };
}
