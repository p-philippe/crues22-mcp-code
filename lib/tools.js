// Outils MCP : définitions et exécution.

import { REGLE_SEUILS, getConfig, premierSeuil } from './config.js';
import {
  MARGE_SYNTHESE_M, aideDecision, etatBulletin, etatCarte, etatStations, verdict,
} from './decision.js';
import { fetchJson, memo } from './http.js';
import {
  APIC_NIV, ToolError, VF_NIV, communesDetail, derniers, echantillonner, ficheCommune, hubeauDernieres, hubeauSeries, loadCarte, loadVigilance, norm, resoudreCommunes, seuilAtteint, tendance,
} from './sources.js';
import { AVERTISSEMENTS, LECTURE, SIMULATION, calage, simuler } from './simulation.js';
import barrages from '../data/barrages.json' with { type: 'json' };
import {
  blocVigicrues, presenterPrevision, previsionIndisponible, previsionVigicrues, previsionsVigicrues, vigilanceTroncon,
} from './previsions_vigicrues.js';
import { previsionResume, previsionStation, previsionSynthese } from './prevision_j0.js';
import { LECTURE_PREVISION_HORAIRE, MODELE as MODELE_HORAIRE, SOURCES_PREVISION_HORAIRE, presenterStation, previsionsHoraires } from './prevision_horaire.js';
import { SOURCE_METEO, conditionsLittoral, lireMeteo, lireMeteoPluie, manquesMeteo, meteoCommune, resoudreSecteur, secteursMeteo } from './meteo.js';
import { SOURCE_PLUIE_MESUREE, lirePluieMesuree, postesDuSecteur } from './pluie_mesuree.js';
import { lireEau22, lireRuissellement, reponseRuissellement, reponseSecheresse, reponseSols } from './eau22.js';
import { LECTURE_SOLS, SOURCE_SOLS, solsCommunes } from './sols_sim2.js';
import { SOURCES_MAREES, TOUS_PORTS, lireMarees, resoudrePort } from './marees.js';
import { MAREGRAPHE, SOURCE_MESURES, SOURCE_SHOM, lireMesuresShom, lireSurcoteShom, resumeMesures, surcoteA } from './shom.js';
import { LECTURE_MODELE_SHOM, POINTS_SHOM, SOURCE_MODELE_SHOM, lireModeleShom, modeleAPleineMer, modeleShomDejaLu } from './shom_modele.js';
import { bulletinLocal } from './bulletin_spc.js';
import { REPERES, aSurveiller, heurePremierSeuil } from './surveillance.js';
import { PLANS, WEBCAMS, fichePlan, merFacePlan, resoudrePlans, webcams } from './littoral.js';
import {
  CATEGORIES, LECTURE_ENJEUX, REGLES_ENJEUX, SOURCES_ENJEUX, TRONCONS_RIC, communesDuTroncon, ficheEnjeu, infosReleve, libelleTroncon, selection,
} from './enjeux.js';

export { ToolError };

// Au-delà, la dernière mesure n'est plus « temps réel » pour une crue rapide.
const OBS_ANCIENNE_H = 2;
// Fenêtre de la tendance, identique pour le balayage et l'hydrogramme.
const TENDANCE_H = 3;

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const CODE = { type: 'string', description: 'Code Hub’Eau de la station (ex. J151301001) ou fragment de nom (ex. « Saint-Julien », « Gouët »).' };
const COMMUNE = { type: 'string', description: 'Filtre : code INSEE (22xxx) ou nom de commune des Côtes-d’Armor. Vide = toutes les communes en alerte.' };

export const TOOLS = [
  {
    name: 'get_summary', title: 'Synthèse Côtes-d’Armor',
    description: 'Synthèse du 22 en un appel : vigilance Vigicrues officielle des tronçons, stations au-dessus ou à moins de 20 cm de leur premier seuil (le plus bas des seuils publiés : s1, ou s2 quand s1 manque), APIC, Vigicrues Flash, verdict, sources manquantes ou anciennes (etat), vérifications (aide_decision), texte du bulletin local du service de prévision des crues (vigilance.bulletin_local), évolutions à surveiller d’ici 72 h d’après la météo, les sols et la mer (a_surveiller_72h) et signal de la prévision expérimentale du jour (previsions_experimentales). À appeler en premier.',
    inputSchema: { type: 'object', properties: {} }, annotations: RO,
  },
  {
    name: 'scan_stations', title: 'Balayage des stations',
    description: 'Dernière hauteur de toutes les stations du 22, écart au premier seuil, seuil atteint et tendance sur 3 h (cm/h). Les seuils sont les hauteurs de crues de référence datées (voir get_station). Retourne les stations au-dessus du premier seuil (ou à moins de marge_m) triées par écart, les 5 plus proches de leur premier seuil, celles en hausse, et celles sans donnée (avec la date et la hauteur de leur dernière mesure connue) ou à donnée ancienne (> 2 h). Pour une station à mesure récente en hausse : heure à laquelle elle atteindrait son premier seuil dans les 12 h au rythme des 3 dernières heures (premier_seuil_atteint_vers ; extrapolation, pas une prévision).',
    inputSchema: {
      type: 'object',
      properties: { marge_m: { type: 'number', minimum: 0, maximum: 2, description: 'Inclure aussi les stations à moins de N mètres de leur premier seuil (défaut 0).' } },
    },
    annotations: RO,
  },
  {
    name: 'list_stations', title: 'Catalogue des stations',
    description: 'Les stations hydrométriques suivies dans le 22 : code, nom, cours d’eau, bassin, tronçon Vigicrues officiel, seuils s1/s2/s3 en mètres (hauteurs des trois plus hautes crues de référence publiées par le SPC dans Hydroportail ; s1 absent si la station n’en a que deux).',
    inputSchema: { type: 'object', properties: { cours_eau: { type: 'string', description: 'Filtre sur le cours d’eau, le bassin ou le nom de station.' } } },
    annotations: RO,
  },
  {
    name: 'get_station', title: 'Fiche station',
    description: 'Fiche d’une station du 22 : seuils s1/s2/s3 avec la crue, l’indice de gravité et la date de mise à jour de chacun, règle et sources des seuils, toutes les crues de référence, maximum mesuré, tronçon Vigicrues officiel, bassin, coordonnées, commune, et prévision OFFICIELLE Vigicrues de la station (vigicrues_prevision : hauteur, débit, horizon, fourchette, commentaire du SPC ; ou la mention qu’il n’y en a pas ou qu’elle n’a pas pu être lue). Cette prévision officielle prime sur get_prevision (expérimentale).',
    inputSchema: { type: 'object', properties: { code: CODE }, required: ['code'] }, annotations: RO,
  },
  {
    name: 'get_observations', title: 'Hydrogramme',
    description: 'Hauteurs Hub’Eau temps réel d’une station sur N heures (m), débit courant (m³/s), tendance sur les 3 dernières heures (cm/h), maximum de la fenêtre et seuil atteint.',
    inputSchema: {
      type: 'object',
      properties: { code: CODE, heures: { type: 'integer', minimum: 1, maximum: 72, description: 'Fenêtre en heures (défaut 6, max 72).' } },
      required: ['code'],
    },
    annotations: RO,
  },
  {
    name: 'get_vigilance', title: 'Vigilance Vigicrues',
    description: 'Niveaux officiels Vigicrues (vert/jaune/orange/rouge) des tronçons couvrant le 22, avec les stations de chaque tronçon (rattachement officiel Vigicrues) et celles hors tronçon ; texte du bulletin local du service de prévision des crues Vilaine et côtiers bretons, repris tel quel (bulletin_local : commentaire général, commentaire par tronçon quand il dit autre chose, heure de publication et du prochain bulletin).',
    inputSchema: { type: 'object', properties: {} }, annotations: RO,
  },
  {
    name: 'get_apic_22', title: 'APIC — pluies intenses',
    description: 'Avertissements Pluies Intenses à l’échelle des Communes (Météo-France) dans le 22, au dernier créneau de la carte publique. Une commune inconnue est signalée en erreur.',
    inputSchema: { type: 'object', properties: { commune: COMMUNE } }, annotations: RO,
  },
  {
    name: 'get_vigicrues_flash_22', title: 'Vigicrues Flash',
    description: 'Alertes Vigicrues Flash (crues soudaines des petits cours d’eau non surveillés) dans le 22, au dernier créneau de la carte publique. Une commune inconnue est signalée en erreur.',
    inputSchema: { type: 'object', properties: { commune: COMMUNE } }, annotations: RO,
  },
  {
    name: 'simulate_flood', title: 'Inondation approchée',
    description: 'Ordre de grandeur des zones et hauteurs d’eau autour d’une station pour une hauteur lue à l’échelle : surface inondée ; bâtiments sous 0,5 m d’eau ou plus (seuil de danger pour les personnes), bâtiments atteints et leur répartition selon les classes de hauteur de la grille d’aléa des PPRi, par commune ; routes impraticables en voiture (30 cm ou plus) ; comparaison avec l’aléa du PPRi quand il existe. Pas de vitesse : ce n’est pas une qualification d’aléa. Sans hauteur_m ni niveau : tableau des scénarios actuelle, s1, s2, s3 et crue record (plus haute crue de référence). Simulation approchée précalculée (remplissage du fond de vallée), ni prévision ni zonage réglementaire : toujours citer le calage et les avertissements renvoyés.',
    inputSchema: {
      type: 'object',
      properties: {
        code: CODE,
        hauteur_m: { type: 'number', minimum: 0, maximum: 15, description: 'Hauteur à l’échelle de la station, en mètres (observée ou supposée).' },
        niveau: { type: 'string', enum: ['actuelle', 's1', 's2', 's3', 'record'], description: 'Niveau nommé, à la place de hauteur_m : dernière mesure, un seuil de la station ou sa plus haute crue de référence.' },
      },
      required: ['code'],
    },
    annotations: RO,
  },
  {
    name: 'get_enjeux_sensibles', title: 'Établissements sensibles exposés',
    description: 'Établissements sensibles des Côtes-d’Armor et leur exposition officielle aux inondations : santé (hôpitaux, dialyse), médico-social et social avec hébergement (EHPAD, MAS, FAM, IME, foyers), écoles, collèges, lycées, installations Seveso ou IED. Exposition établie par l’inclusion de l’établissement dans les zones réglementaires ou d’aléa des PPRi des Côtes-d’Armor ou dans l’Atlas des zones inondables : en zone, à moins de 50 m, non déterminable (localisation approximative) ou hors zones connues. Périmètre : une commune, un tronçon de vigilance Vigicrues (communes listées par le RIC) ou une station (son tronçon). Adresse et téléphone de l’établissement quand le registre public les donne (FINESS pour la santé et le social, annuaire de l’éducation pour les écoles, qui donne aussi le courriel ; Géorisques pour les sites industriels : adresse et numéro SIRET, sans téléphone) : coordonnées du standard, pouvant être anciennes, à donner telles quelles avec leur source. Par défaut, les établissements hors zones connues ne sont que comptés. Une liste vide ne veut pas dire « aucun enjeu » : rappeler les sources consultées.',
    inputSchema: {
      type: 'object',
      properties: {
        commune: { type: 'string', description: 'Code INSEE (22xxx) ou nom de commune des Côtes-d’Armor.' },
        troncon: { type: 'string', description: 'Code du tronçon Vigicrues (ex. BT14) ou fragment de son nom (ex. « Trieux »).' },
        station: CODE,
        categorie: { type: 'string', enum: Object.keys(CATEGORIES), description: 'Limiter à une catégorie.' },
        tous: { type: 'boolean', description: 'Lister aussi les établissements hors zones connues (défaut : seulement comptés).' },
      },
    },
    annotations: RO,
  },
  {
    name: 'get_commune', title: 'Population d’une commune',
    description: 'Population municipale, superficie et densité (hab/km²) d’une commune des Côtes-d’Armor, pour situer les enjeux humains. Une commune inconnue est signalée en erreur.',
    inputSchema: { type: 'object', properties: { commune: { type: 'string', description: 'Code INSEE (22xxx) ou nom de commune des Côtes-d’Armor.' } }, required: ['commune'] },
    annotations: RO,
  },
  {
    name: 'get_prevision', title: 'Prévision des crues demain et après-demain',
    description: 'Prévision expérimentale des crues pour DEMAIN et APRÈS-DEMAIN, émise aujourd’hui, par apprentissage automatique (arbres de décision boostés appris sur l’historique des 27 stations, chacune depuis le début de ses mesures de débit : 1972 à 2015 selon la station ; pluie à venir de l’historique = pluie observée, faute de prévisions archivées avant 2024) : débits d’hier (élaborés ou estimés en temps réel), pluies passées, humidité des sols, pluie prévue (Météo-France AROME/ARPEGE), pression et vent de mer prévus (surcote), marée, et leurs combinaisons. Pour chaque station et chaque jour : probabilité que le débit maximal dépasse le Q99 de la station, débit attendu (médiane, haut) et sa conversion en hauteur à l’échelle (courbe de tarage, jamais extrapolée) située par rapport aux seuils s1/s2/s3, facteurs défavorables réunis. Avec l’évaluation sur 2024-2026 (vraies prévisions) et un indicateur estuaire expérimental (rivière amont haute × pleine mer de vives-eaux × surcote). Calcul quotidien daté. À côté, lues à l’appel : la prévision OFFICIELLE Vigicrues (qui prime) et, pour une station, la vigilance de son tronçon. Sans code : toutes les stations, plus forte probabilité d’abord, les estuaires et les stations à prévision Vigicrues en cours.',
    inputSchema: { type: 'object', properties: { code: { ...CODE, description: `${CODE.description} Vide = résumé de toutes les stations et des estuaires.` } } },
    annotations: RO,
  },
  {
    name: 'get_prevision_horaire', title: 'Prévision heure par heure (là où Vigicrues ne publie rien)',
    description: 'Prévision EXPÉRIMENTALE du site Crues 22, heure par heure sur 48 h, de la hauteur d’eau aux stations du 22 où Vigicrues ne publie aucune prévision : toujours les 16 qu’il ne suit pas, et les 11 qu’il suit quand il n’a rien en cours. Ce n’est pas une prévision Vigicrues. Apprentissage automatique (arbres boostés) sur les hauteurs horaires des 27 stations depuis 2005 et la pluie horaire mesurée par Météo-France ; calcul à l’appel à partir des hauteurs des 7 derniers jours (Hub’Eau), de la pluie mesurée (Météo-France) et de la pluie prévue heure par heure (Météo-France AROME/ARPEGE via Open-Meteo). Pour chaque heure : hauteur centrale et fourchette basse–haute ; plus haute hauteur attendue située par rapport aux crues passées (s1/s2/s3) ; émission = heure de la dernière hauteur mesurée ; évaluation chiffrée sur sept. 2023 – déc. 2026. Sans code : toutes ces stations, la plus haute hauteur relative d’abord (sans les points heure par heure). Une station dont la prévision Vigicrues est en cours (ou n’a pas pu être lue) : renvoie vers sa prévision officielle (get_station), qui prime toujours.',
    inputSchema: { type: 'object', properties: { code: { ...CODE, description: `${CODE.description} Vide = toutes les stations où Vigicrues ne publie rien.` }, avec_points: { type: 'boolean', description: 'Sans code : garder les points heure par heure de chaque station (affichage du site).' }, avec_stations_vigicrues: { type: 'boolean', description: 'Calculer les 27 stations sans lire Vigicrues, pour un affichage ou une comparaison qui lit lui-même Vigicrues. Jamais à montrer à la place d’une prévision Vigicrues en cours. Défaut : non.' } } },
    annotations: RO,
  },
  {
    name: 'get_meteo', title: 'Météo prévue, pluie mesurée et humidité des sols',
    description: 'Météo prévue et humidité des sols des cinq secteurs des Côtes-d’Armor (Saint-Brieuc, Lannion, Guingamp, Loudéac, Dinan), avec les cours d’eau de chacun : pluie des 12 dernières heures, des 24 prochaines heures et de chaque jour sur 5 jours (jours de Paris, AAAA-MM-JJ), cumul sur 3 jours aujourd’hui compris ; rafale la plus forte et pression la plus basse sur 72 h ; humidité du sol à la ville du secteur (indice de Météo-France du dernier jour publié, la veille au mieux : 0 = sec, 1 = sol plein ; toute commune : get_sols). Avec les évolutions à surveiller d’ici 72 h qui en découlent (forte pluie, pluie sur sol plein, cumul sur 3 jours, dépression qui se creuse). Pluie, vent et pression sont une prévision de Météo-France (AROME, ARPEGE), via Open-Meteo, puis de modèles plus larges au-delà de 4 jours environ, pas une observation, y compris la pluie des 12 dernières heures (pluie.dernieres_12h_mm). À part, la pluie réellement MESURÉE par les pluviomètres de Météo-France (pluie_mesuree de chaque secteur : dernière heure, 6 et 24 dernières heures, jusqu’à l’heure jusqu_a) : pour dire ce qui est tombé, elle prime ; indisponible sans la clé Météo-France du connecteur (dit dans la réponse).',
    inputSchema: { type: 'object', properties: { secteur: { type: 'string', description: 'Ville, secteur ou cours d’eau (ex. « Guingamp », « Trégor », « Blavet »). Vide = les cinq secteurs.' } } },
    annotations: RO,
  },
  {
    name: 'get_secheresse', title: 'Nappes, sécheresse et restrictions d’eau',
    description: 'Manque d’eau dans les Côtes-d’Armor, résultats du jour du site Eau 22. Sans commune : combien de rivières et de nappes sont basses pour la saison, chaque nappe (niveau, normale, évolution sur 30 jours, état probable dans 3 mois selon que la pluie est faible, normale ou forte, pluie nécessaire pour redevenir normale), chaque rivière (débit du dernier jour face à la normale), ruisseaux qui ne coulent plus, part des sols plus secs que la saison, nombre de communes par niveau de restriction. Avec une commune : ses restrictions en vigueur (eau du robinet, prise en rivière, prise en nappe), sa pluie sur 30 jours et 12 mois face à la normale, ses sols face à la saison, la rivière et la nappe suivies les plus proches. Pour les crues : get_summary.',
    inputSchema: { type: 'object', properties: { commune: { type: 'string', description: 'Nom ou code INSEE (22xxx) d’une commune des Côtes-d’Armor. Vide = tout le département.' } } },
    annotations: RO,
  },
  {
    name: 'get_sols', title: 'État des sols',
    description: 'Humidité des sols par commune des Côtes-d’Armor : indice de Météo-France (SIM2), le seul utilisé par Crues 22, Eau 22 et Ruissellement 22 (0 = sec pour les plantes, 1 = sol plein, au-delà l’eau en trop s’écoule), son état en un mot (sec, assez sec, humide, très humide, plein, gorgé d’eau), son jour (la veille au mieux) et la comparaison à la saison. Avec une commune : sa valeur et son évolution sur 7 jours. Sans commune : nombre de communes par état. Pas une prévision : pour la pluie à venir, get_meteo.',
    inputSchema: { type: 'object', properties: { commune: { type: 'string', description: 'Nom ou code INSEE (22xxx) d’une commune des Côtes-d’Armor. Vide = tout le département.' } } },
    annotations: RO,
  },
  {
    name: 'get_ruissellement', title: 'Ruissellement à Saint-Brieuc',
    description: 'Ruissellement de la pluie en ville à Saint-Brieuc (seule commune étudiée) : état du sol en ce moment, d’après l’indice de Météo-France suivi avec la pluie tombée depuis, comparé aux hivers passés (sec à détrempé, site Ruissellement 22), pluie prévue sur 48 h et heure la plus forte, et lien vers la carte rue par rue. Ne donne pas de hauteur d’eau dans une rue : la carte le fait. Ce n’est pas le débordement des rivières.',
    inputSchema: { type: 'object', properties: {} }, annotations: RO,
  },
  {
    name: 'get_marees', title: 'Marées',
    description: 'Pleines et basses mers d’hier à dans 3 jours des ports des Côtes-d’Armor (Paimpol, Lézardrieux, Perros-Guirec, Locquémeau près de Lannion, Le Légué à Saint-Brieuc, Erquy, Saint-Cast) : heure, hauteur au-dessus du zéro des cartes, cote en m NGF, coefficient ; à chaque pleine mer à venir, surcote retenue (surcote_cm : ce que la mer prend en plus, ou en moins, de la marée calculée) et son origine (surcote_source : « shom_modele », prévue par le modèle du Shom au plus près du port, pression et vent compris, avec son niveau d’eau total au-dessus du niveau moyen (modele_shom) ; « shom », prévue par le Shom à Saint-Quay-Portrieux quand le modèle au port manque ; « pression », estimée par la pression seule quand le Shom manque, environ 1 cm par hPa sous 1013), pression prévue et rafales de vent de mer. Hauteurs et cotes : marée astronomique, surcote non ajoutée ; la houle n’est jamais comptée. Sans la clé du service de marées, Perros-Guirec seul, sans coefficient (dit dans la réponse). Avec la hauteur de la mer MESURÉE au marégraphe de Saint-Quay-Portrieux (mesure_en_direct : dernière mesure datée, si la mer monte ou descend, dernière pleine mer mesurée ; donnée brute), quel que soit le port demandé, et les évolutions à surveiller d’ici 72 h côté mer (grande marée, surcote, vent de mer).',
    inputSchema: { type: 'object', properties: { port: { type: 'string', description: 'Nom du port (ex. « Paimpol », « Légué »). Vide = tous.' } } },
    annotations: RO,
  },
  {
    name: 'get_submersion_marine', title: 'Mer haute et plans de prévention du littoral',
    description: 'Pour chacun des six plans de prévention des inondations où la mer joue (submersion marine : baie de Saint-Brieuc, Perros-Guirec, Erquy et Pléneuf-Val-André ; estuaires : Paimpol, Pontrieux, Plancoët) : les pleines mers des 72 h au port voisin, en m NGF, avec la surcote prévue (Shom, pression et vent compris ; à défaut, pression seule : surcote_source), comparées aux plus hautes eaux retenues par le plan (m NGF) ; ce que couvre la zone officielle (surface, bâtiments par classe d’aléa, routes) et les établissements sensibles qui y sont. Ordre de grandeur, pas une prévision de submersion : la houle n’est pas comptée ; le plan de prévention fait foi.',
    inputSchema: { type: 'object', properties: { secteur: { type: 'string', description: 'Plan ou commune (ex. « Perros », « Erquy », « Hillion »). Vide = les six.' } } },
    annotations: RO,
  },
  {
    name: 'get_plans_prevention', title: 'Plans de prévention des inondations',
    description: 'Les 11 plans de prévention des inondations des Côtes-d’Armor (débordement de cours d’eau et submersion marine) : communes couvertes, phénomène, et dans la zone d’aléa officielle la surface, les bâtiments (dont habitations) par classe d’aléa (faible, moyen, fort, très fort, zone d’expansion des crues), les routes, et les établissements sensibles en zone ou à moins de 50 m (avec leur liste quand un plan est demandé). Pour un plan du littoral, les plus hautes eaux retenues (m NGF). Une commune absente n’est pas pour autant sans risque : l’Atlas des zones inondables et Vigicrues Flash couvrent d’autres secteurs.',
    inputSchema: { type: 'object', properties: { plan: { type: 'string', description: 'Plan (ex. « Guingamp ») ou commune couverte. Vide = les 11, sans les listes.' } } },
    annotations: RO,
  },
  {
    name: 'get_webcams', title: 'Webcams du littoral et des rivières',
    description: 'Webcams publiques des Côtes-d’Armor (ports, plages, estuaires, quelques rivières), par secteur (Trégor, Goëlo, baie de Saint-Brieuc, Penthièvre, Rance et Côte d’Émeraude), avec le lien de la page qui les montre : pour voir l’état de la mer ou d’un estuaire. Images non vérifiées ; une caméra peut être arrêtée.',
    inputSchema: { type: 'object', properties: { secteur: { type: 'string', description: 'Secteur, commune ou lieu (ex. « Perros », « Baie »). Vide = toutes.' } } },
    annotations: RO,
  },
  {
    name: 'list_dams', title: 'Barrages',
    description: 'Barrages existants de 5 m de chute ou plus dans les Côtes-d’Armor (référentiel des obstacles à l’écoulement) : cours d’eau, commune, hauteur, usages, coordonnées. Les stations à l’aval voient leur niveau influencé par leur gestion.',
    inputSchema: { type: 'object', properties: { cours_eau: { type: 'string', description: 'Filtre sur le cours d’eau, la commune ou le nom du barrage.' } } },
    annotations: RO,
  },
];

// ── Aides ──────────────────────────────────────────────────────────────────

function fiche(st) {
  const { code, nom, cours_eau, bassin, troncon, seuils_m, principale } = st;
  return { code, nom, cours_eau, bassin, troncon, seuils_m, premier_seuil: premierSeuil(seuils_m)?.nom ?? null, principale };
}

// Écart signé au premier seuil défini (null si la station n'a aucun seuil).
function ecartPremier(h, seuils_m) {
  const p = premierSeuil(seuils_m);
  return h == null || !p ? null : +(h - p.hauteur_m).toFixed(3);
}

const parEcart = (a, b) => (b.ecart_premier_seuil_m ?? -Infinity) - (a.ecart_premier_seuil_m ?? -Infinity);

function nomStationNormalise(value) {
  return norm(String(value ?? '').replace(/\bsaint(e)?(?=$|[\s.-])/gi, 'st$1'));
}

// Accepte un code exact ou un fragment de nom / cours d'eau, s'il est univoque.
export function resolveStation(stations, q) {
  const raw = String(q || '').trim();
  if (!raw) throw new ToolError('Paramètre « code » requis (voir list_stations).');
  const code = raw.toUpperCase();
  if (stations[code]) return stations[code];
  const nq = nomStationNormalise(raw);
  const hits = nq ? Object.values(stations).filter((s) => nomStationNormalise(s.nom).includes(nq) || nomStationNormalise(s.cours_eau) === nq) : [];
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    throw new ToolError(`« ${raw} » désigne ${hits.length} stations : ${hits.map((s) => `${s.code} ${s.nom}`).join(' ; ')}. Préciser le code.`);
  }
  throw new ToolError(`Station « ${raw} » hors catalogue Crues 22 (voir list_stations).`);
}

function heuresDepuis(date) {
  return +((Date.now() - Date.parse(date)) / 3600000).toFixed(2);
}

function enMetres(serie) {
  return (serie || []).map((p) => ({ date: p.date, hauteur_m: +p.valeur.toFixed(3) }));
}

// ── Exécution ──────────────────────────────────────────────────────────────

// Lecture des 3 dernières heures de toutes les stations : l'appel le plus lent
// (Hub'Eau). Gardée 60 s, pour que la synthèse suivie d'un balayage ou d'une
// simulation « actuelle » ne la paie qu'une fois ; les stations ne publient
// au mieux que toutes les 5 minutes. `lu_le` date la lecture, pas la réponse.
export const BALAYAGE_CACHE_MS = 60 * 1000;
const balayage = memo(BALAYAGE_CACHE_MS, async () => {
  const { stations } = await getConfig();
  const series = await hubeauSeries(Object.keys(stations), TENDANCE_H);
  return { lu_le: new Date().toISOString(), series };
});

async function scanStations(marge = 0) {
  const { stations } = await getConfig();
  const codes = Object.keys(stations);
  const { lu_le, series } = await balayage();
  const lignes = codes.map((code) => {
    const st = stations[code];
    const pts = enMetres(series[code]);
    const last = pts[pts.length - 1];
    if (!last) return { code, nom: st.nom, hauteur_m: null, statut: `sans donnée sur ${TENDANCE_H} h` };
    const age = heuresDepuis(last.date);
    return {
      code, nom: st.nom, cours_eau: st.cours_eau, troncon: st.troncon,
      hauteur_m: last.hauteur_m, date: last.date, age_h: age, donnee_ancienne: age > OBS_ANCIENNE_H,
      seuils_m: st.seuils_m, seuil_atteint: seuilAtteint(last.hauteur_m, st.seuils_m),
      premier_seuil: premierSeuil(st.seuils_m)?.nom ?? null,
      ecart_premier_seuil_m: ecartPremier(last.hauteur_m, st.seuils_m),
      tendance: tendance(pts),
    };
  });
  // Au rythme des 3 dernières heures, premier seuil atteint dans les 12 h :
  // seulement sur une mesure récente (une hausse ancienne n'est pas en cours).
  for (const l of lignes) {
    if (l.hauteur_m == null || l.donnee_ancienne) continue;
    const vers = heurePremierSeuil({ hauteur_m: l.hauteur_m, date: l.date, cm_par_h: l.tendance.cm_par_h, premier_seuil_m: premierSeuil(l.seuils_m)?.hauteur_m });
    if (vers) l.premier_seuil_atteint_vers = vers;
  }
  const mesurees = lignes.filter((l) => l.hauteur_m != null);
  // Stations muettes : depuis quand, et à quelle hauteur à la dernière mesure.
  const muettes = lignes.filter((l) => l.hauteur_m == null);
  const connues = muettes.length ? await hubeauDernieres(muettes.map((l) => l.code)).catch(() => ({})) : {};
  const detailMuettes = muettes.map((l) => {
    const d = connues[l.code];
    if (!d) return { code: l.code, nom: l.nom, derniere_mesure: null };
    const h = +d.valeur.toFixed(3);
    const st = stations[l.code];
    return {
      code: l.code, nom: l.nom,
      derniere_mesure: { date: d.date, age_h: heuresDepuis(d.date), hauteur_m: h, ecart_premier_seuil_m: ecartPremier(h, st.seuils_m), seuil_atteint: seuilAtteint(h, st.seuils_m) },
    };
  });
  const enAlerte = mesurees.filter((l) => l.ecart_premier_seuil_m != null && l.ecart_premier_seuil_m >= -marge).sort(parEcart);
  return {
    consulte_le: lu_le,
    stations_interrogees: codes.length,
    marge_m: marge,
    nombre_en_alerte: enAlerte.length,
    en_alerte: enAlerte,
    plus_proches_du_premier_seuil: [...mesurees].sort(parEcart).slice(0, 5),
    sans_seuil: codes.filter((c) => !premierSeuil(stations[c].seuils_m)),
    // Une hausse lue sur une mesure ancienne n'est pas une hausse en cours : marquée.
    en_hausse: mesurees.filter((l) => l.tendance.label === 'hausse').map((l) => ({
      code: l.code, nom: l.nom, cm_par_h: l.tendance.cm_par_h,
      ...(l.premier_seuil_atteint_vers ? { premier_seuil_atteint_vers: l.premier_seuil_atteint_vers } : {}),
      ...(l.donnee_ancienne ? { donnee_ancienne: true } : {}),
    })),
    sans_donnee: muettes.map((l) => l.code),
    sans_donnee_detail: detailMuettes,
    donnees_anciennes: mesurees.filter((l) => l.donnee_ancienne).map((l) => ({ code: l.code, nom: l.nom, age_h: l.age_h })),
    regle_seuils: REGLE_SEUILS,
    source: "Hub'Eau hydrométrie temps réel",
  };
}

async function getObservations(args) {
  const { stations } = await getConfig();
  const st = resolveStation(stations, args.code);
  const heures = Math.min(Math.max(Math.round(Number(args.heures) || 6), 1), 72);
  const [h, q] = await Promise.all([
    hubeauSeries([st.code], heures),
    hubeauSeries([st.code], 3, 'Q').catch(() => ({})),
  ]);
  const pts = enMetres(h[st.code]);
  const last = pts[pts.length - 1] || null;
  const debits = q[st.code] || [];
  const debit = debits[debits.length - 1];
  return {
    station: fiche(st),
    fenetre_h: heures,
    derniere: last,
    age_derniere_h: last ? heuresDepuis(last.date) : null,
    donnee_ancienne: last ? heuresDepuis(last.date) > OBS_ANCIENNE_H : null,
    seuil_atteint: seuilAtteint(last?.hauteur_m, st.seuils_m),
    ecart_premier_seuil_m: last ? ecartPremier(last.hauteur_m, st.seuils_m) : null,
    // Toujours sur les 3 dernières heures : sur 72 h, « dernier − premier »
    // qualifierait de stable une crue montée puis redescendue.
    tendance: tendance(derniers(pts, TENDANCE_H)),
    max_fenetre: pts.length ? pts.reduce((a, b) => (b.hauteur_m > a.hauteur_m ? b : a)) : null,
    debit_m3s: debit ? { date: debit.date, valeur: +debit.valeur.toFixed(3) } : null,
    nb_points: pts.length,
    points: echantillonner(pts),
    source: "Hub'Eau hydrométrie temps réel",
  };
}

async function getStation(args) {
  const config = await getConfig();
  const { stations } = config;
  const st = resolveStation(stations, args.code);
  let commune = null;
  // Prévision officielle lue en parallèle ; une panne de Vigicrues est dite
  // (statut « indisponible »), jamais lue comme « pas de prévision ».
  const prevision = previsionVigicrues(st.code).catch((e) => previsionIndisponible(st.code, e));
  try {
    const [c] = await fetchJson(`https://geo.api.gouv.fr/communes?lat=${st.lat}&lon=${st.lon}&fields=nom,code,population,surface`, 5000);
    if (c) {
      const { nom, code_insee, ...reste } = ficheCommune(c);
      commune = { nom, code_insee, ...reste };
    }
  } catch { /* commune facultative */ }
  return {
    ...fiche(st), commune, lat: st.lat, lon: st.lon,
    troncon_libelle: st.troncon ? st.troncon_libelle : 'hors tronçon de vigilance Vigicrues',
    seuils: st.seuils,
    regle_seuils: REGLE_SEUILS,
    ...(st.seuils_m.s1 == null ? { seuils_incomplets: `Le SPC ne publie que ${st.crues_historiques.length} crue(s) de référence pour cette station : pas de ${['s1', 's2', 's3'].filter((k) => st.seuils_m[k] == null).join(', ')}.` } : {}),
    crues_historiques: st.crues_historiques,
    crue_record: crueRecord(st),
    maximum_mesure: st.maximum_mesure,
    simulation_disponible: Boolean(SIMULATION.stations[st.code]),
    vigicrues_prevision: presenterPrevision(await prevision),
    sources: {
      seuils: `https://www.hydro.eaufrance.fr/stationhydro/${st.code}/seuils`,
      maximum_mesure: `https://www.hydro.eaufrance.fr/stationhydro/${st.code}/synthese`,
      vigicrues: `https://www.vigicrues.gouv.fr/station/${st.code}`,
      releve_le: config.releve_le,
    },
  };
}

// Bulletin local : une panne est dite, elle ne fait pas échouer la vigilance.
const bulletinOuPanne = () => bulletinLocal().catch((e) => ({ etat: 'indisponible', erreur: e.message, source: 'https://www.vigicrues.gouv.fr/bulletin_local/8' }));

async function getVigilance() {
  const { stations, troncons } = await getConfig();
  const [v, bulletin] = await Promise.all([loadVigilance(troncons), bulletinOuPanne()]);
  for (const t of v.troncons) {
    t.stations = Object.values(stations).filter((s) => s.troncon === t.troncon).map((s) => ({ code: s.code, nom: s.nom }));
  }
  const hors = Object.values(stations).filter((s) => !s.troncon).map((s) => ({ code: s.code, nom: s.nom }));
  return {
    ...v,
    ...(({ etat }) => (etat === 'recent' ? {} : { etat }))(etatBulletin(v, Date.now())),
    ...(hors.length ? { stations_hors_troncon: hors, note_hors_troncon: 'Stations rattachées à aucun tronçon par Vigicrues : aucun niveau de vigilance ne les couvre.' } : {}),
    bulletin_local: bulletin,
    rappel: 'Seule source officielle du niveau de vigilance. Ne jamais l’extrapoler des hauteurs.',
  };
}

async function getCarte(mode, commune) {
  const data = await loadCarte(mode, commune);
  const base = mode === 'apic'
    ? { service: 'APIC', source: 'Météo-France — carte publique APIC-Vigicrues Flash', niveaux: APIC_NIV }
    : { service: 'Vigicrues Flash', source: 'Vigicrues / DGPR — carte publique APIC-Vigicrues Flash', niveaux: VF_NIV, rappel: 'VF ne couvre pas les cours d’eau déjà suivis par la vigilance crues réglementaire.' };
  const ou = data.communes_filtrees
    ? `pour ${data.communes_filtrees.slice(0, 5).map((c) => c.nom || c.code_insee).join(', ')}${data.nb_communes_filtrees > 5 ? '…' : ''}`
    : 'dans le 22';
  // « en cours » seulement si la carte est récente : un zéro d'une carte
  // ancienne ne dit rien de la situation actuelle.
  const etat = etatCarte(data);
  const vide = data.count_22 === 0
    ? { message: etat === 'recent' ? `Aucune alerte ${base.service} en cours ${ou}.` : `Aucune alerte ${base.service} au dernier créneau publié ${ou}.` }
    : {};
  const avertissement = etat === 'ancien'
    ? { avertissement: `Dernier créneau publié il y a ${data.age_echeance_min} min : situation actuelle inconnue.` }
    : etat === 'indisponible' ? { avertissement: 'Créneau non datable : situation actuelle inconnue.' } : {};
  return { ...base, ...data, ...(etat === 'recent' ? {} : { etat }), ...vide, ...avertissement };
}

// Dernière hauteur mesurée : fenêtre de 3 h, sinon dernière mesure connue.
async function derniereHauteur(code) {
  // Le balayage récent s'il existe ; sinon la station seule.
  const series = await balayage().then((b) => b.series, () => hubeauSeries([code], TENDANCE_H));
  const recent = enMetres(series[code]);
  let last = recent[recent.length - 1];
  if (!last) {
    const d = (await hubeauDernieres([code]))[code];
    if (d) last = { date: d.date, hauteur_m: +d.valeur.toFixed(3) };
  }
  if (!last) return null;
  const age = heuresDepuis(last.date);
  return { ...last, age_h: age, donnee_ancienne: age > OBS_ANCIENNE_H };
}

// Plus haute crue de référence de la station (seuils Hydroportail du SPC).
export function crueRecord(st) {
  return (st.crues_historiques || []).reduce((a, b) => (!a || b.hauteur_m > a.hauteur_m ? b : a), null);
}

async function simulateFlood(args) {
  const fourni = (x) => x != null && x !== '';
  if (fourni(args.hauteur_m) && fourni(args.niveau)) {
    throw new ToolError('Choisir soit « hauteur_m », soit « niveau ».');
  }
  const { stations } = await getConfig();
  const st = resolveStation(stations, args.code);
  const sim = SIMULATION.stations[st.code];
  if (!sim) throw new ToolError(`Pas de simulation précalculée pour ${st.nom} (${st.code}) : aucune estimation possible, ce qui ne dit rien du risque.`);
  const record = crueRecord(st);
  const base = {
    station: fiche(st),
    nature: 'Simulation approchée précalculée — ni prévision, ni zonage réglementaire.',
    secteur_km: sim.secteur_km,
    calage: calage(sim),
    lecture: LECTURE,
  };
  const fin = { avertissements: AVERTISSEMENTS, donnees_calculees_le: SIMULATION.genere_le, sources: SIMULATION.sources };
  const nomme = async (niveau) => {
    if (niveau === 'actuelle') {
      const last = await derniereHauteur(st.code).catch(() => null);
      if (!last) return { niveau, indisponible: 'aucune mesure Hub’Eau exploitable pour cette station' };
      const meta = { niveau, mesure_du: last.date, age_h: last.age_h, donnee_ancienne: last.donnee_ancienne };
      if (last.donnee_ancienne) {
        return { ...meta, indisponible: `dernière mesure trop ancienne (${last.date}, ${last.hauteur_m} m). Utiliser une hauteur explicite pour étudier un scénario daté` };
      }
      return { ...meta, hauteur: last.hauteur_m };
    }
    if (niveau === 'record') return record ? { niveau, hauteur: record.hauteur_m, evenement: record.evenement } : { niveau, indisponible: 'aucune crue de référence publiée pour cette station' };
    const s = st.seuils[niveau];
    return s ? { niveau, hauteur: s.hauteur_m, evenement: s.evenement } : { niveau, indisponible: `pas de seuil ${niveau} : le SPC ne publie que ${st.crues_historiques.length} crue(s) de référence pour cette station` };
  };
  const calculer = ({ hauteur, indisponible, ...meta }, detail) => (indisponible ? { ...meta, indisponible } : { ...meta, ...simuler(sim, hauteur, { detail }) });

  const brut = args.hauteur_m;
  if (brut != null && brut !== '') {
    const h = Number(brut);
    if (!Number.isFinite(h) || h < 0 || h > 15) throw new ToolError('« hauteur_m » doit être une hauteur à l’échelle entre 0 et 15 m.');
    return { ...base, scenario: calculer({ niveau: 'hauteur fournie', hauteur: h }, true), ...fin };
  }
  if (args.niveau != null && args.niveau !== '') {
    const niveau = String(args.niveau).toLowerCase();
    if (!['actuelle', 's1', 's2', 's3', 'record'].includes(niveau)) throw new ToolError('« niveau » attendu : actuelle, s1, s2, s3 ou record.');
    const n = await nomme(niveau);
    // La demande ne peut pas être servie telle quelle (pas de s1, pas de mesure) :
    // ce n'est pas une panne de source.
    if (n.indisponible) throw new ToolError(`Niveau « ${niveau} » indisponible : ${n.indisponible}.`);
    return { ...base, scenario: calculer(n, true), ...fin };
  }
  const niveaux = await Promise.all(['actuelle', 's1', 's2', 's3', 'record'].map(nomme));
  return { ...base, scenarios: niveaux.map((n) => calculer(n, false)), ...fin };
}

// Périmètre d'une station : les communes de son tronçon (RIC), plus la sienne
// quand le RIC ne la liste pas (station à l'amont du linéaire réglementaire,
// comme Plédran sur l'Urne) : l'échelle y mesure bien une crue.
export function perimetreStation(st) {
  const commune = st.commune_insee ? `${st.commune_nom || 'commune'} (${st.commune_insee})` : null;
  const duTroncon = st.troncon ? communesDuTroncon(st.troncon) : [];
  if (duTroncon.length) {
    const ajout = Boolean(st.commune_insee) && !duTroncon.includes(st.commune_insee);
    return {
      type: 'station', station: st.code, troncon: st.troncon,
      libelle: `${st.nom} : tronçon ${st.troncon} ${libelleTroncon(st.troncon) || st.troncon_libelle} (communes du RIC)`
        + (ajout ? `, plus la commune de la station, ${commune}, que le RIC ne liste pas` : ''),
      communes: ajout ? [...duTroncon, st.commune_insee] : duTroncon,
    };
  }
  if (!st.commune_insee) throw new ToolError(`${st.nom} : ni tronçon ni commune connus, préciser une commune.`);
  return {
    type: 'station', station: st.code,
    libelle: st.troncon
      ? `${st.nom} : tronçon ${st.troncon} ${st.troncon_libelle} sans commune des Côtes-d’Armor dans le RIC, commune de la station seulement, ${commune}`
      : `${st.nom} : hors tronçon de vigilance, commune de la station seulement, ${commune}`,
    communes: [st.commune_insee],
  };
}

// Périmètre demandé → { libelle, communes } (codes INSEE).
async function perimetreEnjeux(args) {
  const fournis = ['commune', 'troncon', 'station'].filter((k) => args[k] != null && String(args[k]).trim() !== '');
  if (fournis.length !== 1) throw new ToolError('Donner un et un seul périmètre : « commune », « troncon » ou « station ».');
  if (fournis[0] === 'troncon') {
    const q = String(args.troncon).trim();
    const code = q.toUpperCase();
    const troncons = TRONCONS_RIC;
    const hits = troncons[code] ? [code] : Object.keys(troncons).filter((t) => norm(troncons[t]).includes(norm(q)));
    // Tronçon bien réel (une station suivie y est rattachée) mais sans commune
    // du 22 dans le RIC : le dire, plutôt que « inconnu ».
    const { stations } = await getConfig();
    const nq = norm(q);
    const sansCommune = !hits.length && nq && Object.values(stations).find((s) => s.troncon === code || (s.troncon && norm(s.troncon_libelle).includes(nq)));
    if (sansCommune) {
      throw new ToolError(`Tronçon ${sansCommune.troncon} ${sansCommune.troncon_libelle} : l’annexe 8 du RIC n’y rattache aucune commune des Côtes-d’Armor. Interroger par station (${sansCommune.code} ${sansCommune.nom}) ou par commune.`);
    }
    if (hits.length !== 1) throw new ToolError(`Tronçon « ${q} » ${hits.length ? 'ambigu' : 'inconnu'} : ${Object.entries(troncons).map(([c, l]) => `${c} ${l}`).join(' ; ')}.`);
    return { type: 'troncon', troncon: hits[0], libelle: `tronçon ${hits[0]} ${troncons[hits[0]]} (communes du RIC)`, communes: communesDuTroncon(hits[0]) };
  }
  if (fournis[0] === 'station') {
    const { stations } = await getConfig();
    return perimetreStation(resolveStation(stations, args.station));
  }
  const detail = await communesDetail().catch(() => ({}));
  const noms = Object.fromEntries(Object.entries(detail).map(([code, c]) => [code, c.nom]));
  const codes = resoudreCommunes(noms, args.commune);
  return { type: 'commune', libelle: codes.map((c) => noms[c] || c).join(', '), communes: codes };
}

async function getEnjeux(args) {
  const categorie = args.categorie ? String(args.categorie) : null;
  if (categorie && !CATEGORIES[categorie]) throw new ToolError(`« categorie » attendue : ${Object.keys(CATEGORIES).join(', ')}.`);
  const p = await perimetreEnjeux(args);
  const sel = selection({ communes: p.communes, categorie, tous: Boolean(args.tous) });
  const releve = infosReleve();
  const sources = Object.values(SOURCES_ENJEUX).map((s) => s.split(' — ')[1] || s);
  return {
    perimetre: p.libelle,
    ...(p.troncon ? { troncon: p.troncon } : {}),
    communes: p.communes.length,
    ...(categorie ? { categorie: CATEGORIES[categorie] } : {}),
    etablissements_recenses: sel.total,
    comptes: sel.comptes,
    par_categorie: sel.par_categorie,
    etablissements: sel.etablissements.map(ficheEnjeu),
    ...(sel.total === 0 ? { message: `Aucun établissement sensible recensé dans ce périmètre par : ${sources.join(' ; ')}. Cela ne vaut pas absence d’enjeu (ERP, campings, crèches non couverts).` } : {}),
    ...(!args.tous && sel.comptes.hors_zones_connues ? { non_listes: `${sel.comptes.hors_zones_connues} établissement(s) hors zones connues, comptés mais non listés (tous: true pour les voir).` } : {}),
    lecture: LECTURE_ENJEUX,
    regles: REGLES_ENJEUX,
    non_couverts: 'ERP, campings, crèches et assistantes maternelles, établissements des plans communaux de sauvegarde : pas de donnée ouverte départementale fiable.',
    sources: SOURCES_ENJEUX,
    ...releve,
  };
}

// Enjeux d'un tronçon pour la synthèse : comptes seulement.
export function enjeuxTroncon(troncon) {
  const communes = communesDuTroncon(troncon);
  if (!communes.length) return null;
  const sel = selection({ communes });
  const exposes = sel.etablissements.filter((e) => ['en_zone_inondable', 'a_proximite'].includes(e.exposition.statut));
  return {
    en_zone_inondable: sel.comptes.en_zone_inondable,
    a_proximite: sel.comptes.a_proximite,
    non_determinable: sel.comptes.non_determinable,
    exposes: exposes.slice(0, 10).map((e) => ({ nom: e.nom, categorie: e.categorie, type: e.type, commune: e.commune, statut: e.exposition.statut })),
    detail: `get_enjeux_sensibles { troncon: "${troncon}" }`,
  };
}

async function getCommune(args) {
  const q = String(args.commune ?? '').trim();
  if (!q) throw new ToolError('Paramètre « commune » requis : nom ou code INSEE (22xxx).');
  const detail = await communesDetail();
  const noms = Object.fromEntries(Object.entries(detail).map(([code, c]) => [code, c.nom]));
  const codes = resoudreCommunes(noms, q);
  return {
    filtre: q, count: codes.length,
    communes: codes.slice(0, 20).map((c) => ficheCommune(detail[c])),
    ...(codes.length > 20 ? { tronque: `${codes.length} communes correspondent : préciser le nom.` } : {}),
    source: 'geo.api.gouv.fr — population municipale INSEE',
  };
}

export function listDams(filtre) {
  const q = norm(filtre);
  const liste = barrages.barrages.filter((b) => !q || [b.cours_eau, b.commune, b.nom].some((x) => norm(x).includes(q)));
  return {
    count: liste.length, barrages: liste,
    critere: barrages.critere, source: barrages.source, extrait_le: barrages.extrait_le,
    ...(q && !liste.length ? { message: `Aucun barrage de la liste ne correspond à « ${filtre} » : la liste ne retient que les ouvrages de 5 m de chute ou plus.` } : {}),
  };
}

// Carte de la synthèse : champs de 1.10 ; état et âge du créneau pour le verdict.
function carteSynthese(c) {
  return {
    etat: etatCarte(c), echeance_libelle: c.echeance_libelle, age_echeance_min: c.age_echeance_min, carte_ancienne: c.carte_ancienne,
    departement_22: c.departement_22, count_22: c.count_22, communes: c.communes_22,
  };
}

const ligneProche = ({ code, nom, hauteur_m, premier_seuil, ecart_premier_seuil_m, donnee_ancienne, tendance: t }) => ({
  code, nom, hauteur_m, premier_seuil, ecart_premier_seuil_m, tendance: t.label, cm_par_h: t.cm_par_h, ...(donnee_ancienne ? { donnee_ancienne } : {}),
});

async function getSummary() {
  const [config, vigi, scan, apic, vf, veille] = await Promise.allSettled([
    getConfig(),
    getVigilance(),
    scanStations(MARGE_SYNTHESE_M),
    getCarte('apic'),
    getCarte('vf'),
    surveillanceSynthese(),
  ]);
  // Source en échec : « indisponible », avec le motif ; jamais un zéro.
  const val = (r, f) => (r.status === 'fulfilled' ? f(r.value) : { etat: 'indisponible', erreur: r.reason?.message || String(r.reason) });
  const synthese = {
    genere_le: new Date().toISOString(),
    vigilance: val(vigi, (v) => ({
      ...etatBulletin(v, Date.now()), statut: v.statut, bulletin_le: v.bulletin_le, niveau_max: v.niveau_max,
      // Tronçons en vigilance jaune ou plus : établissements sensibles exposés.
      troncons: v.troncons.map(({ stations, ...t }) => (t.level >= 1 ? { ...t, enjeux_sensibles: enjeuxTroncon(t.troncon) } : t)),
      troncons_absents_du_flux: v.troncons_absents_du_flux,
      bulletin_local: v.bulletin_local.erreur
        ? v.bulletin_local
        : (({ publie_le, prochain_au_plus_tard, commentaire, troncons }) => ({ publie_le, prochain_au_plus_tard, commentaire, troncons }))(v.bulletin_local),
    })),
    stations: val(scan, (s) => ({
      etat: etatStations(s), marge_m: s.marge_m, nombre_en_alerte: s.nombre_en_alerte, en_alerte: s.en_alerte,
      plus_proches_du_premier_seuil: s.plus_proches_du_premier_seuil.map(ligneProche),
      sans_seuil: s.sans_seuil, en_hausse: s.en_hausse, sans_donnee: s.sans_donnee, sans_donnee_detail: s.sans_donnee_detail, donnees_anciennes: s.donnees_anciennes,
    })),
    apic_22: val(apic, carteSynthese),
    vigicrues_flash_22: val(vf, carteSynthese),
    a_surveiller_72h: val(veille, (x) => x),
    configuration: val(config, (c) => ({ source: c.source, stations: Object.keys(c.stations).length, releve_le: c.releve_le, age_releve_j: c.age_releve_j, ...(c.referentiels_anciens ? { referentiels_anciens: true } : {}), regle_seuils: REGLE_SEUILS })),
    enjeux_sensibles: infosReleve(),
    // Calcul du jour lu sur place : jamais une panne réseau, mais un fichier
    // illisible reste dit, pas remplacé par « aucun signal ».
    previsions_experimentales: (() => {
      try {
        return previsionSynthese(Date.now(), undefined, config.status === 'fulfilled' ? seuilsParStation(config.value.stations) : {});
      } catch (e) { return { etat: 'indisponible', erreur: e.message }; }
    })(),
  };
  // Les âges servent au verdict, qui les énonce ; les blocs gardent les dates
  // (bulletin_le, echeance_libelle, date de chaque mesure). « etat » n'est
  // donné que pour une source qui n'est pas récente.
  const { genere_le, ...sources } = synthese;
  const bloc = (o, ...cles) => Object.fromEntries(Object.entries(o).filter(([k, v]) => !cles.includes(k) && !(k === 'etat' && v === 'recent')));
  return {
    genere_le, verdict: verdict(synthese), aide_decision: aideDecision(synthese),
    ...sources,
    vigilance: bloc(sources.vigilance, 'bulletin_age_min'),
    stations: bloc(sources.stations),
    apic_22: bloc(sources.apic_22, 'age_echeance_min'),
    vigicrues_flash_22: bloc(sources.vigicrues_flash_22, 'age_echeance_min'),
  };
}

const seuilsParStation = (stations) => Object.fromEntries(Object.values(stations).map((s) => [s.code, s.seuils_m]));

// Prévision expérimentale (calcul quotidien) + prévision officielle et
// vigilance Vigicrues lues à l'appel. Une panne de Vigicrues est dite dans la
// réponse, elle ne la fait pas échouer.
async function getPrevision(args) {
  const { stations, troncons } = await getConfig();
  const seuils = seuilsParStation(stations);
  if (!String(args.code ?? '').trim()) {
    const previsions = await previsionsVigicrues(Object.keys(stations));
    return { ...previsionResume(Date.now(), undefined, seuils), vigicrues: blocVigicrues(previsions) };
  }
  const st = resolveStation(stations, args.code);
  const [prevision, vig] = await Promise.all([
    previsionVigicrues(st.code).catch((e) => previsionIndisponible(st.code, e)),
    loadVigilance(troncons).catch((e) => ({ erreur: e.message })),
  ]);
  const p = previsionStation(st.code, Date.now(), undefined, st.seuils_m);
  // Hauteur haute calculée : la simulation la traduit en zones et bâtiments.
  const hmax = [p.demain, p.apres_demain].map((j) => j?.hauteur_attendue?.haute?.m).filter((x) => x != null).sort((a, b) => b - a)[0];
  return {
    ...p,
    vigicrues_prevision: presenterPrevision(prevision),
    vigilance_troncon: vigilanceTroncon(vig, st),
    ...(hmax != null && SIMULATION.stations[st.code]
      ? { simulation: `simulate_flood { code: "${st.code}", hauteur_m: ${hmax} } : zones et bâtiments pour la plus haute hauteur haute attendue (ordre de grandeur).` }
      : {}),
  };
}


// Stations suivies par Vigicrues où rien n'est en cours de publication (lecture
// réussie seulement) ; une seule est lue quand l'appel nomme une station.
async function sansPublicationVigicrues(demandee) {
  const suivies = Object.keys(MODELE_HORAIRE.stations).filter((c) => MODELE_HORAIRE.stations[c].vigicrues);
  const codes = demandee ? suivies.filter((c) => c === demandee.code) : suivies;
  const lues = await previsionsVigicrues(codes);
  const sans = ['aucune_prevision_en_cours', 'prevision_echue', 'station_sans_prevision'];
  return new Set(codes.filter((c) => sans.includes(lues[c].statut)));
}

// Prévision horaire expérimentale (là où Vigicrues ne publie rien), calculée à l'appel.
async function getPrevisionHoraire(args) {
  const { stations } = await getConfig();
  const avecVig = args.avec_stations_vigicrues === true;
  const demandee = String(args.code ?? '').trim() ? resolveStation(stations, args.code) : null;
  // Une station que Vigicrues prévoit d'habitude reçoit le calcul du site quand
  // Vigicrues n'y publie rien : jamais quand il publie, ni quand on ne l'a pas lu.
  const muettes = avecVig ? new Set() : await sansPublicationVigicrues(demandee);
  const calc = await previsionsHoraires(avecVig || muettes.size > 0);
  const aMontrer = (code) => avecVig || !MODELE_HORAIRE.stations[code]?.vigicrues || muettes.has(code);
  const commun = {
    statut: 'EXPÉRIMENTALE — pas une prévision Vigicrues', lecture: LECTURE_PREVISION_HORAIRE, calcule_le: calc.calcule_le,
    modele: { appris_le: MODELE_HORAIRE.appris_le, donnees_jusqu_au: MODELE_HORAIRE.donnees_jusqu_au },
    evaluation: MODELE_HORAIRE.evaluation,
    // Pluie prévue : Open-Meteo, sinon le secours Météo-France, dit avec ses calculs.
    pluie_prevue: calc.pluie_prevue_secours
      ? { secours: true, lue_le: calc.pluie_prevue_lue_le, ...calc.pluie_prevue_secours }
      : { secours: false, lue_le: calc.pluie_prevue_lue_le, source: SOURCES_PREVISION_HORAIRE.pluie_prevue },
    sources: calc.pluie_prevue_secours ? { ...SOURCES_PREVISION_HORAIRE, pluie_prevue: calc.pluie_prevue_secours.source } : SOURCES_PREVISION_HORAIRE,
  };
  if (demandee) {
    const st = demandee;
    const p = aMontrer(st.code) ? calc.stations[st.code] : null;
    if (!p) return { ...commun, code: st.code, nom: st.nom, etat: 'station_vigicrues', motif: 'Station prévue par Vigicrues : voir sa prévision officielle (get_station, champ vigicrues_prevision). Pas de calcul du site tant que Vigicrues publie, ou tant que sa publication n’a pas pu être lue.' };
    return { ...commun, ...presenterStation(p, st) };
  }
  const liste = Object.values(calc.stations).filter((p) => aMontrer(p.code)).map((p) => presenterStation(p, stations[p.code]));
  const rang = (x) => (x.etat === 'prevision' && x.seuils_m?.s1 ? x.plus_haute.haute.m / x.seuils_m.s1 : -1);
  liste.sort((a, b) => rang(b) - rang(a));
  return { ...commun, stations: args.avec_points ? liste : liste.map(({ points, ...x }) => x) };
}

// ── Météo, marées, littoral ───────────────────────────────────────────────

const H = 3600 * 1000;

// Surcote prévue du Shom, ou { erreur } : jamais bloquante, la pression prend le relais.
const surcoteShom = () => lireSurcoteShom().catch((e) => ({ erreur: e.message }));

// Ce que dit la réponse quand le Shom n'a pas été lu, météo lue ou non.
const effetSansShom = (meteoLue) => (meteoLue ? 'surcote estimée par la pression seule, sans le vent : la mer peut monter plus haut' : 'surcote inconnue : la mer peut monter plus haut que la marée calculée');
const manqueShom = (shom, meteo) => (shom.erreur
  ? { surcote_shom: { etat: 'indisponible', erreur: shom.erreur, effet: effetSansShom(!meteo.erreur) } }
  : {});

// Modèle du Shom au port, ou { erreur } : jamais bloquant.
const modeleShom = () => lireModeleShom().catch((e) => ({ erreur: e.message }));
const manqueModele = (modele) => (modele?.erreur
  ? { modele_shom: { etat: 'indisponible', erreur: modele.erreur, effet: 'ni niveau total ni surcote du modèle au port : surcote prévue à Saint-Quay-Portrieux, ou par la pression seule' } }
  : modele?.ports
    ? { modele_shom: { lu_le: modele.lu_le, ...(modele.partiel ? { etat: 'partiel', avertissement: modele.partiel } : {}), ...(modele.erreurs ? { erreurs: modele.erreurs } : {}), source: SOURCE_MODELE_SHOM } }
    : {});

// Surcote retenue à une pleine mer : celle du modèle du Shom au port, sinon
// celle du Shom à Saint-Quay-Portrieux si elle couvre l'heure, sinon celle due
// à la pression ; null si aucune n'est connue.
function surcoteRetenue(shom, ms, barometrique, auPort) {
  if (auPort?.surcote_cm != null) return { surcote_cm: auPort.surcote_cm, surcote_source: 'shom_modele' };
  const cm = surcoteA(shom?.serie, ms);
  if (cm != null) return { surcote_cm: cm, surcote_source: 'shom' };
  return { surcote_cm: barometrique ?? null, surcote_source: barometrique == null ? null : 'pression' };
}

// Pleines mers à venir (72 h) d'un port, avec surcote, pression et vent de mer
// prévus à leur heure (secteurs littoraux) quand le Shom et la météo ont été lus.
// `modele` : lecture du modèle du Shom au port (lib/shom_modele.js), facultative.
function pleinesMersAVenir(port, meteo, shom, now = Date.now(), modele = null) {
  return port.extrema
    .filter((e) => e.type === 'pleine_mer' && Date.parse(e.a) > now && Date.parse(e.a) <= now + 72 * H)
    .map((e) => {
      const ms = Date.parse(e.a);
      const conditions = meteo?.meteo ? conditionsLittoral(meteo, ms) : {};
      const auPort = modeleAPleineMer(modele, port.id, e.a);
      return {
        port: port.nom, a: e.a, cote_m_ngf: e.cote_m_ngf, hauteur_m: e.hauteur_m,
        ...(e.coefficient != null ? { coefficient: e.coefficient } : {}),
        ...surcoteRetenue(shom, ms, conditions.surcote_barometrique_cm, auPort), ...conditions,
        ...(auPort ? { modele_shom: auPort } : {}),
      };
    });
}

// Port de référence des évolutions côté mer : Perros-Guirec (le seul lu sans
// clé), sinon le premier lu. Coefficients : les mêmes sur toute la côte.
const portReference = (m) => m.ports.perros ?? Object.values(m.ports)[0] ?? null;

const LECTURE_METEO = [
  'La pluie prévue est une prévision, pas une observation : elle peut changer d’un run à l’autre ; un orage très local peut y manquer.',
  'La pluie mesurée (pluie_mesuree) est ce qu’ont reçu les pluviomètres, mesures brutes : entre deux postes, il a pu tomber plus ou moins ; avec des heures manquantes, le cumul est un minimum ; un poste sans mesure ne veut pas dire « pas de pluie ».',
  ...LECTURE_SOLS,
  'Sur un sol plein (indice de 1 ou plus), la pluie ruisselle et les rivières montent plus vite : c’est le repère « pluie sur sol plein » (15 mm sur une journée).',
  'Les évolutions à surveiller sont des repères de lecture du site Crues 22, pas des seuils officiels : la vigilance ne vient que de Vigicrues.',
];

async function getMeteo(args) {
  const z = resoudreSecteur(args.secteur);
  const [brut, mesuree] = await Promise.all([lireMeteoPluie(), lirePluieMesuree()]);
  const tous = secteursMeteo(brut);
  const secteurs = z ? tous.filter((x) => x.id === z.id) : tous;
  const evolutions = aSurveiller({ secteurs, pleines_mers: [] });
  const manques = manquesMeteo(secteurs);
  return {
    prevision_lue_le: brut.lu_le,
    ...(brut.secours ? { pluie_prevue_secours: brut.secours } : {}),
    ...(manques.length ? { etat: 'partiel', avertissement: `Lecture incomplète : ${manques.join(' ; ')}. Une donnée manquante ne veut pas dire « pas de risque ».` } : {}),
    secteurs: secteurs.map((x) => ({
      ...x,
      ...(mesuree.erreur ? {} : { pluie_mesuree: postesDuSecteur(mesuree.mesures, x.id) }),
    })),
    pluie_mesuree: mesuree.erreur
      ? { etat: 'indisponible', erreur: mesuree.erreur, effet: 'pluie prévue seule : la pluie réellement tombée n’est pas connue ici' }
      : { lue_le: mesuree.lu_le, source: SOURCE_PLUIE_MESUREE },
    a_surveiller_72h: evolutions,
    ...(evolutions.length || manques.length ? {} : { message: 'Ni forte pluie, ni pluie sur sol plein, ni dépression marquée dans la prévision lue d’ici 72 h.' }),
    reperes: REPERES,
    lecture: LECTURE_METEO,
    source: `${brut.secours ? `${brut.secours.source} : pluie seule (ni vent, ni pression)` : SOURCE_METEO} ; sols : ${SOURCE_SOLS}`,
  };
}

async function getMarees(args) {
  const p = resoudrePort(args.port);
  const [m, meteo, shom, modele, mesures] = await Promise.all([lireMarees(), lireMeteo().catch((e) => ({ erreur: e.message })), surcoteShom(), modeleShom(), lireMesuresShom().catch((e) => ({ erreur: e.message }))]);
  const now = Date.now();
  const lus = Object.values(m.ports).filter((x) => !p || x.id === p.id);
  const ports = lus.map((x) => ({
    id: x.id, nom: x.nom, ...(x.deduit_de ? { deduit_de: x.deduit_de } : {}),
    ...(POINTS_SHOM[x.id] ? { point_shom: POINTS_SHOM[x.id] } : {}),
    pleines_et_basses_mers: x.extrema.filter((e) => Date.parse(e.a) >= now - 6 * H && Date.parse(e.a) <= now + 72 * H),
    pleines_mers_a_venir: pleinesMersAVenir(x, meteo, shom, now, modele),
  }));
  const ref = portReference(m);
  const evolutions = ref ? aSurveiller({ secteurs: [], pleines_mers: pleinesMersAVenir(ref, meteo, shom, now, modele) }, now) : [];
  return {
    marees_lues_le: m.lu_le,
    ...(m.avertissement ? { avertissement: m.avertissement } : {}),
    ...(m.erreurs ? { erreurs: m.erreurs } : {}),
    ...(meteo.erreur ? { meteo: { etat: 'indisponible', erreur: meteo.erreur, effet: 'pression et vent à pleine mer non lus' } } : {}),
    ...manqueShom(shom, meteo),
    ...manqueModele(modele),
    ...(p && !lus.length ? { indisponible: `Marée de ${p.nom} non lue : ${m.avertissement ?? 'source muette'}` } : {}),
    ports,
    mesure_en_direct: mesures.erreur ? { lieu: MAREGRAPHE.nom, etat: 'indisponible', erreur: mesures.erreur } : resumeMesures(mesures, now),
    a_surveiller_72h: evolutions,
    reperes: { coefficient_fort: REPERES.coefficient_fort, coefficient_vif: REPERES.coefficient_vif, surcote_forte_cm: REPERES.surcote_forte_cm, surcote_vif_cm: REPERES.surcote_vif_cm, rafale_mer_kmh: REPERES.rafale_mer_kmh },
    lecture: [
      'Heures en UTC. Hauteur au-dessus du zéro des cartes (celle des annuaires) ; cote en m NGF, comparable aux plans de prévention.',
      'Hauteurs et cotes : marée astronomique seule. La surcote (surcote_cm) s’y ajoute : prévue par le modèle du Shom au port (surcote_source « shom_modele »), sinon par le Shom à Saint-Quay-Portrieux (« shom »), pression et vent compris, ou estimée par la pression seule (« pression »). La houle n’est pas comptée.',
      ...LECTURE_MODELE_SHOM,
    ],
    ports_suivis: TOUS_PORTS.map((x) => x.nom),
    source: SOURCES_MAREES[m.source],
    ...(shom.serie ? { source_surcote: SOURCE_SHOM } : {}),
    ...(mesures.erreur ? {} : { source_mesure: SOURCE_MESURES }),
  };
}

async function getSubmersionMarine(args) {
  const plans = resoudrePlans(args.secteur).filter((x) => x.influence_mer);
  if (!plans.length) throw new ToolError(`« ${args.secteur} » : aucun plan de prévention du littoral ne correspond (${PLANS.plans.filter((x) => x.influence_mer).map((x) => x.nom).join(' ; ')}).`);
  const [m, meteo, shom, modele] = await Promise.all([
    lireMarees().catch((e) => ({ erreur: e.message, ports: {} })),
    lireMeteo().catch((e) => ({ erreur: e.message })),
    surcoteShom(),
    modeleShom(),
  ]);
  const now = Date.now();
  const secteurs = plans.map((plan) => {
    const port = m.ports[plan.port_maree];
    const fiche = fichePlan(plan);
    if (!port) return { ...fiche, mer: { indisponible: `marée de ${plan.port_maree} non lue${m.avertissement ? ` (${m.avertissement})` : m.erreur ? ` (${m.erreur})` : ''}` } };
    const pms = merFacePlan(plan, pleinesMersAVenir(port, meteo, shom, now, modele));
    const plusHaute = pms.reduce((a, x) => (x.niveau_approche_m_ngf != null && (!a || x.niveau_approche_m_ngf > a.niveau_approche_m_ngf) ? x : a), null);
    return { ...fiche, mer: { port: port.nom, ...(port.deduit_de ? { deduit_de: port.deduit_de } : {}), plus_haute_a_venir: plusHaute, pleines_mers_72h: pms } };
  });
  return {
    nature: 'Ordre de grandeur : marée astronomique plus surcote prévue (modèle du Shom au port, sinon Shom à Saint-Quay-Portrieux, pression et vent compris ; à défaut, pression seule : surcote_source), comparée aux plus hautes eaux retenues par chaque plan. Ni la houle ni le déferlement ne sont comptés, ni le vent quand surcote_source vaut « pression » ; ce n’est ni une prévision de submersion ni une carte officielle : le plan de prévention fait foi.',
    marees_lues_le: m.lu_le ?? null,
    ...(m.avertissement ? { avertissement: m.avertissement } : {}),
    ...(m.erreur ? { marees: { etat: 'indisponible', erreur: m.erreur } } : {}),
    ...(meteo.erreur ? { meteo: { etat: 'indisponible', erreur: meteo.erreur, effet: 'pression et vent à pleine mer non lus' } } : {}),
    ...manqueShom(shom, meteo),
    ...manqueModele(modele),
    secteurs,
    detail: 'get_plans_prevention { plan: "…" } : bâtiments par classe d’aléa et liste des établissements sensibles.',
    sources: { plans: PLANS.source, marees: m.source ? SOURCES_MAREES[m.source] : null, surcote: shom.serie ? SOURCE_SHOM : null, modele_shom: modele?.ports ? SOURCE_MODELE_SHOM : null, meteo: SOURCE_METEO, releve_plans_le: PLANS.releve_le },
  };
}

function getPlansPrevention(args) {
  const demande = String(args.plan ?? '').trim();
  const plans = resoudrePlans(demande);
  return {
    count: plans.length,
    plans: plans.map((x) => fichePlan(x, { detail: Boolean(demande) })),
    classes: PLANS.classes,
    lecture: 'Bâtiments et routes comptés dans la zone d’aléa officielle du plan (BD TOPO de l’IGN). Établissements sensibles : relevé du connecteur (santé, maisons de retraite, foyers, écoles, sites industriels à risque).',
    ...(demande ? {} : { non_couverts: 'Hors de ces plans, l’Atlas des zones inondables (get_enjeux_sensibles) et Vigicrues Flash couvrent d’autres secteurs : une commune absente n’est pas sans risque.' }),
    source: PLANS.source,
    releve_le: PLANS.releve_le,
  };
}

function getWebcams(args) {
  const liste = webcams(args.secteur);
  return {
    count: liste.length,
    webcams: liste,
    ...(liste.length ? {} : { message: `Aucune webcam de la liste ne correspond à « ${args.secteur} ».` }),
    secteurs: [...new Set(WEBCAMS.webcams.map((w) => w.secteur))],
    source: WEBCAMS.source,
  };
}

// Évolutions à surveiller d'ici 72 h pour la synthèse : météo et mer lues en
// parallèle ; une source muette est dite (etat, manques), jamais un « rien ».
async function surveillanceSynthese(now = Date.now()) {
  const [meteo, marees, shom] = await Promise.allSettled([lireMeteoPluie(now), lireMarees(), surcoteShom()]);
  const manques = [];
  const brut = meteo.status === 'fulfilled' ? meteo.value : null;
  if (!brut) manques.push(`météo et sols non lus (${meteo.reason?.message || meteo.reason})`);
  if (brut?.secours) manques.push(`Open-Meteo indisponible : pluie prévue du secours Météo-France (calcul AROME du ${brut.secours.calcul_arome}), sans vent ni pression`);
  // Pression et vent à pleine mer : jamais lus du secours, qui n'a que la pluie.
  const meteoMer = brut?.secours ? null : brut;
  const secteurs = brut ? secteursMeteo(brut, now) : [];
  manques.push(...manquesMeteo(secteurs));
  const m = marees.status === 'fulfilled' ? marees.value : null;
  if (!m) manques.push(`marées non lues (${marees.reason?.message || marees.reason})`);
  // Sans coefficient ou sans le Shom, la mer reste lue : des limites, pas une panne.
  const limites = m && m.source !== 'api-maree.fr' ? [m.avertissement] : [];
  if (m && shom.value.erreur) limites.push(`Surcote prévue du Shom non lue (${shom.value.erreur}) : ${effetSansShom(Boolean(meteoMer))}.`);
  const ref = m ? portReference(m) : null;
  // Modèle au port : seulement s'il est déjà lu (sa lecture prend jusqu'à 20 s) ;
  // sinon relu en arrière-plan, et la surcote de Saint-Quay-Portrieux sert.
  const modele = modeleShomDejaLu();
  if (!modele) modeleShom();
  const evolutions = aSurveiller({
    secteurs,
    pleines_mers: ref ? pleinesMersAVenir(ref, meteoMer, shom.value, now, modele) : [],
  }, now);
  const etat = !brut && !m ? 'indisponible' : manques.length ? 'partiel' : 'recent';
  return {
    ...(etat === 'recent' ? {} : { etat, manques }),
    evolutions,
    ...(limites.length ? { limites } : {}),
    ...(brut ? { meteo_lue_le: brut.lu_le } : {}),
    ...(brut?.secours ? { pluie_prevue_secours: brut.secours } : {}),
    ...(m ? { marees_lues_le: m.lu_le } : {}),
    reperes: 'Repères de lecture du site Crues 22 (pluie, sol, marée, pression, vent), pas des seuils officiels.',
  };
}

async function getRuissellement() {
  const [sols, meteo] = await Promise.all([lireRuissellement(), meteoCommune().catch(() => null)]);
  return reponseRuissellement(sols, meteo);
}

export async function callTool(name, args = {}) {
  switch (name) {
    case 'get_summary': return getSummary();
    case 'scan_stations': return scanStations(Math.min(Math.max(Number(args.marge_m) || 0, 0), 2));
    case 'list_stations': {
      const { stations, source, releve_le } = await getConfig();
      const q = norm(args.cours_eau);
      const liste = Object.values(stations)
        .filter((s) => !q || [s.cours_eau, s.nom, s.bassin].some((x) => norm(x).includes(q)))
        .map(fiche);
      return { count: liste.length, stations: liste, regle_seuils: REGLE_SEUILS, source_configuration: source, releve_le };
    }
    case 'get_station': return getStation(args);
    case 'get_observations': return getObservations(args);
    case 'get_vigilance': return getVigilance();
    case 'get_apic_22': return getCarte('apic', args.commune);
    case 'get_vigicrues_flash_22': return getCarte('vf', args.commune);
    case 'simulate_flood': return simulateFlood(args);
    case 'get_commune': return getCommune(args);
    case 'get_enjeux_sensibles': return getEnjeux(args);
    case 'list_dams': return listDams(args.cours_eau);
    case 'get_meteo': return getMeteo(args);
    case 'get_secheresse': return reponseSecheresse(await lireEau22(), args);
    case 'get_sols': {
      const [sols, eau] = await Promise.all([solsCommunes(), lireEau22().catch(() => null)]);
      return reponseSols(sols, eau, args);
    }
    case 'get_ruissellement': return getRuissellement();
    case 'get_marees': return getMarees(args);
    case 'get_submersion_marine': return getSubmersionMarine(args);
    case 'get_plans_prevention': return getPlansPrevention(args);
    case 'get_webcams': return getWebcams(args);
    case 'get_prevision': return getPrevision(args);
    case 'get_prevision_horaire': return getPrevisionHoraire(args);
    default: return undefined;
  }
}
