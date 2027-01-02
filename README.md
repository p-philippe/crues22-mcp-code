# crues22-mcp

MCP lecture seule — vigilance crues Côtes-d'Armor (Crues 22).

Endpoint public : https://crues22-mcp-git.vercel.app/mcp

Le connecteur est mis en ligne depuis ce dépôt : chaque envoi sur `main` part en production sur Vercel,
et les calculs quotidiens (prévision, vérification, archive Vigicrues, pluie de secours) tournent ici.

Dans Claude ou Mistral : déclarer l’URL comme connecteur MCP personnalisé (serveur MCP distant). Pas d’authentification
(sauf si la variable `MCP_TOKEN` est définie : `Authorization: Bearer <jeton>`).

Limitation de débit : 60 requêtes par minute et par adresse IP, puis `429` avec
`Retry-After` (`MCP_RATE_LIMIT` règle le seuil, `0` désactive). Le compteur vit
en mémoire de chaque instance Vercel : c’est un garde-fou contre un client qui
boucle, pas une protection contre une attaque répartie.

**Lectures communes** : le connecteur lit la météo une fois par heure (dès HH:05,
Open-Meteo en choix automatique : AROME, ARPEGE, puis modèles plus larges) pour ses
outils et pour les sites Crues 22, Ruissellement 22 et Eau 22, qui affichent ainsi
les mêmes chiffres. `/commun/meteo.json` : cinq secteurs, Saint-Brieuc ;
`/commun/pluie-communes.json` : pluie de chaque commune pour Eau 22 et la carte Météo
de Crues 22 ; `/commun/vent-communes.json` : vent et rafales aux mêmes points, lus dans la
même demande (aucun appel de plus à Open-Meteo). Le secours Météo-France
(`/pluie-mf.json`) donne aussi la pluie à ces points. Valeurs gardées
dans le cache d’exécution de Vercel (`lib/partage.js`), données 3 h au plus si
Open-Meteo ne répond plus ; ensuite chaque site a son propre secours.
`/commun/sols-communes.json` : humidité du sol (indice SWI du modèle SIM2 de
Météo-France, data.gouv.fr) des 30 derniers jours publiés, au carré de 8 km de chaque
commune, pour l’onglet Sols de Crues 22 ; fichier « latest » de Météo-France relu
chaque heure par demande conditionnelle (rechargé seulement s’il a changé, une fois
par jour vers 8 h UTC), carrés des communes dans `data/sols_communes_sim2.json`
(`scripts/sync-sols-carres.js`). `/commun/sols-comparaisons.json` : « Sols face à la
saison » (Eau 22, chaque commune : moyenne sur 30 jours, normale, rang) et « Sols face
aux hivers » (Ruissellement 22, Saint-Brieuc), mêmes lectures que `get_secheresse` et
`get_ruissellement`, avec leur date ; une source en panne est dite, l’autre reste.
De même pour Crues 22 : `/commun/rivieres.json` (Hub’Eau, relu après 2 min),
`/commun/debits.json` (dernier débit des 31 rivières d’Eau 22), `/commun/vigilance.json` (tronçons du flux Vigicrues, 2 min), `/commun/bulletins.json` (textes des bulletins local et national de Vigicrues, 10 min),
`/commun/previsions.json`
(prévisions Vigicrues, 5 min), `/commun/marees.json` (sept ports, d’hier à dans 8 jours).

**Longues séries d’Eau 22** (`lib/series.js`, `lib/sim2.js`) : lues et gardées ici, reprises par Eau 22, qui ne lit
la source lui-même qu’en secours. `/commun/series-stations.json` : rivières et nappes suivies ;
`/commun/serie.json?type=debit&code=J1813010` et `?type=nappe&code=…` : une valeur par jour depuis la première mesure
(Hub’Eau), et pour une nappe ses dernières mesures en direct. Tout l’historique est relu une fois par semaine, les 120
derniers jours entre-temps, une fois par heure au plus et seulement à la demande. `/commun/sim2-recent.json` (deux derniers
mois, jour par jour), `/commun/sim2-mois.json?annee=1995` (totaux mensuels depuis 1991), `/commun/sim2-jours.json?mois=2025-12`
(pluie de chaque jour d’un mois passé) : SIM2 de Météo-France aux 128 carrés de `data/mailles_sim2.json`, rechargé seulement si
le fichier a changé. Tout est dans le cache d’exécution de Vercel : ni stockage Blob, ni passage GitHub.

**Images et fichiers de carte du site Crues 22** (`lib/tuiles.js`) : `/commun/radar.json` puis `/tuiles/radar/{id}/{z}/{x}/{y}.png` (radar de pluie RainViewer, usage personnel et
éducatif, source à citer). Le fond de carte (Plan IGN) n’est pas une donnée du connecteur : le site le lit en direct à la
Géoplateforme, et `/tuiles/fond/` y renvoie les pages restées ouvertes. Fichiers fixes sous `public/carte/` : `zones-ppr.json` (zones d’aléa, `scripts/ppr-zones.py`),
`communes.json` (contours et point de pluie de chaque commune, `scripts/communes-meteo.py`) et `simulation/<code>.json`
(secteurs de la simulation, `scripts/relief-ppr.py`).
La liste des webcams (`data/webcams.json`) est publiée sous `/commun/webcams.json`.

**Autres sources d’Eau 22** (`lib/secheresse_sources.js`) : `/commun/restrictions.json` (VigiEau, fichier du matin ; `jour` est la
date écrite dans le fichier, et une lecture n’est gardée que deux heures si la source se tait), `/commun/ruisseaux.json` (dernière
observation du réseau ONDE), `/commun/seuils-rivieres.json` (seuils de sécheresse de la DREAL Bretagne, relus une fois par jour),
`/commun/pluie-stations.json` (pluie des stations de Météo-France sur 30 jours, départements 22, 29, 35 et 56 : Eau 22 ne la demande
que si SIM2 est en retard).

**Un seul interlocuteur** : `get_secheresse` reprend le résumé du jour d’Eau 22
(`eau22.vercel.app/etat.json`, version 1) et `get_ruissellement` l’état des sols de
Ruissellement 22 (`lib/eau22.js`). Leurs calculs restent chez eux.
**Un seul état des sols** : l’indice SIM2 de `/commun/sols-communes.json`, pour les trois sites et tous les
outils (`lib/sols_sim2.js`).

Notice d’utilisation pour tout public : [docs/notice-connecteur.md](docs/notice-connecteur.md).

## Outils

| Outil | Réponse |
|---|---|
| `get_summary` | Synthèse en un appel, avec verdict : vigilance (et, pour chaque tronçon en jaune ou plus, établissements sensibles exposés ; texte du bulletin local du SPC), stations à moins de 20 cm de leur premier seuil, évolutions à surveiller d’ici 72 h (pluie, sols, mer, dépression : `a_surveiller_72h`), données manquantes ou anciennes, APIC, Vigicrues Flash, relevé des seuils en retard ; état de chaque source et vérifications à mener (`aide_decision`) ; signal de la prévision expérimentale du jour (`previsions_experimentales`) |
| `scan_stations` | Toutes les stations : dernière hauteur, écart au premier seuil, tendance 3 h (cm/h), données anciennes (> 2 h) ; heure du premier seuil dans les 12 h au rythme actuel (`premier_seuil_atteint_vers`) |
| `list_stations` | Catalogue : seuils s1/s2/s3, bassin, tronçon Vigicrues officiel |
| `get_station` | Fiche : chaque seuil avec sa crue datée, son indice de gravité et sa source ; crues de référence, maximum mesuré, coordonnées, commune ; prévision officielle Vigicrues de la station (`vigicrues_prevision`), ou son absence dite |
| `get_observations` | Hydrogramme jusqu’à 72 h, débit, tendance des 3 dernières heures, seuil atteint |
| `get_vigilance` | Niveau officiel Vigicrues des tronçons du 22, date du bulletin ; texte du bulletin local du SPC Vilaine et côtiers bretons (`bulletin_local`), repris tel quel |
| `get_apic_22` | Avertissements pluies intenses (Météo-France) par commune |
| `get_vigicrues_flash_22` | Alertes Vigicrues Flash par commune |
| `simulate_flood` | Inondation approchée autour d’une station pour une hauteur à l’échelle : surface, bâtiments sous 0,5 m d’eau ou plus et bâtiments atteints par classe de hauteur PPRi et par commune, routes impraticables (30 cm), comparaison PPRi. Une hauteur ou un niveau, pas les deux. Sans hauteur : scénarios actuelle (mesure de moins de 2 h exigée), s1, s2, s3, record |
| `get_commune` | Population, superficie et densité d’une commune du 22 |
| `list_dams` | Barrages de 5 m de chute ou plus : cours d’eau, commune, hauteur, usages |
| `get_meteo` | Cinq secteurs (Saint-Brieuc, Lannion, Guingamp, Loudéac, Dinan) : pluie des 12 dernières et 24 prochaines heures, pluie par jour sur 5 jours, cumul 3 jours, rafale et pression extrêmes sur 72 h, humidité du sol de la ville du secteur (indice SIM2) ; évolutions à surveiller d’ici 72 h (Open-Meteo, sans clé) ; pluie **mesurée** par secteur à 14 pluviomètres de Météo-France (dernière heure, 6 h, 24 h), avec une clé |
| `get_secheresse` | Nappes (niveau, état probable dans 3 mois), rivières et ruisseaux bas, restrictions d’eau, pluie et sols face à la normale ; département ou commune (Eau 22) |
| `get_sols` | État des sols, une commune ou tout le département : indice SIM2 de Météo-France, mot, date, évolution, comparaison à la saison |
| `get_ruissellement` | Saint-Brieuc : état du sol face aux hivers passés, pluie prévue sur 48 h, lien vers la carte rue par rue (Ruissellement 22) |
| `get_marees` | Pleines et basses mers d’hier à J+3 de sept ports (Paimpol, Lézardrieux déduit, Perros-Guirec, Locquémeau, Le Légué, Erquy, Saint-Cast) : hauteur, cote NGF, coefficient ; à chaque pleine mer, surcote retenue (`surcote_cm`) et son origine (`surcote_source` : `shom_modele`, `shom` ou `pression`), niveau d’eau total du modèle du Shom au port (`modele_shom`), pression et vent de mer ; hauteur de la mer mesurée à Saint-Quay-Portrieux (`mesure_en_direct` : dernière mesure datée, sens de la marée, dernière pleine mer mesurée). Clé `API_MAREE_KEY` (api-maree.fr) ; sans elle, Perros-Guirec seul par Open-Meteo Marine recalé, sans coefficient, dit dans la réponse |
| `get_submersion_marine` | Six plans de prévention où joue la mer : pleines mers des 72 h au port voisin + surcote, comparées aux plus hautes eaux retenues par le plan ; zone officielle et établissements sensibles. Ordre de grandeur (sans la houle) |
| `get_plans_prevention` | Les 11 PPR du 22 : communes, phénomène, surface, bâtiments (dont habitations) et routes par classe d’aléa, établissements sensibles en zone ou à moins de 50 m ; plus hautes eaux pour le littoral |
| `get_webcams` | 24 webcams publiques du littoral et des rivières, par secteur, avec le lien de leur page |
| `get_enjeux_sensibles` | Établissements sensibles d’une commune, d’un tronçon ou d’une station, et leur exposition officielle : zone PPRi, Atlas des zones inondables, à moins de 50 m, non déterminable |
| `get_prevision` | Prévision expérimentale par apprentissage automatique, émise aujourd’hui pour demain et après-demain : probabilité de dépasser le Q99 de chaque station, débit attendu (médiane, haut) et hauteur attendue à l’échelle (courbe de tarage empirique, jamais extrapolée) située par rapport aux seuils s1/s2/s3, facteurs défavorables réunis, évaluation sur 2024-2026 ; indicateur estuaire expérimental (non évalué). Calcul quotidien daté. À côté, lues à l’appel : prévision officielle Vigicrues (qui prime) et vigilance du tronçon |
| `get_prevision_horaire` | Prévision **expérimentale** du site, heure par heure sur 48 h, de la hauteur d’eau là où Vigicrues ne publie rien (jamais une prévision Vigicrues) : hauteur centrale et fourchette à 80 %, plus haute hauteur attendue située par rapport aux seuils s1/s2/s3, émission = dernière hauteur mesurée. Calcul à l’appel (Hub’Eau, pluie mesurée Météo-France, pluie prévue Open-Meteo), gardé 15 min. Évaluation chiffrée jointe |

`code` accepte un code Hub’Eau ou un fragment de nom (« Bon-Repos », « Gouët »).

## Météo, sols, mer : les évolutions à surveiller d’ici 72 h

Mêmes repères que le bulletin du site Crues 22 (`src/lib/crues/bulletin.mjs`),
repris dans `lib/surveillance.js` (`REPERES`) : ce sont des repères de lecture,
pas des seuils officiels.

| Évolution | Repère |
|---|---|
| Pluie sur sol plein | 15 mm sur une journée, indice des sols de Météo-France à 1 ou plus (dernier jour publié) |
| Forte pluie | 25 mm sur une journée |
| Cumul | 40 mm sur 3 jours, aujourd’hui compris |
| Grande marée | coefficient 95 ou plus |
| Vives-eaux et surcote | coefficient 80 ou plus avec une surcote d’au moins 10 cm |
| Surcote | 20 cm ou plus (par la pression seule : environ 993 hPa) |
| Vent de mer | rafales de 70 km/h ou plus venant de l’ouest-sud-ouest au nord-nord-est, à pleine mer |
| Dépression | 995 hPa ou moins, si aucune pleine mer n’est déjà signalée |

Deux pleines mers au plus sont retenues par épisode (les plus marquées). Une
source muette (météo, sols ou marées), ou une prévision de pluie à trous, est
dite : `a_surveiller_72h.etat` vaut `partiel` ou `indisponible`, avec les
manques, et la synthèse la met dans `a_confirmer`. Une heure de pluie sans
valeur n’est jamais comptée comme 0 mm. Sans la clé d’api-maree.fr, les coefficients manquent : c’est
écrit dans `limites`, la marée de Perros-Guirec reste lue.

**Clé des marées** : `API_MAREE_KEY` (compte gratuit sur api-maree.fr), dans les
variables d’environnement du projet Vercel du connecteur, puis un redéploiement.
La même clé que celle du site convient (360 requêtes par heure ; le connecteur
en fait au plus 6 par heure et par instance).

**Clé de la pluie mesurée** : `METEOFRANCE_API_KEY`, au même endroit (compte
gratuit sur portail-api.meteofrance.fr). S’abonner à l’API « Package
Observations » **avant** de générer le jeton (l’abonnement est inscrit dedans),
type « API Key », avec une longue durée ; à son expiration, en générer un autre.
Sans clé, ou clé refusée, `get_meteo` le dit et donne la prévision seule
(`lib/pluie_mesuree.js`, une requête par 5 minutes et par instance au plus).

**Surcote** : d’abord celle du **modèle du Shom au plus près de chaque port**
(`lib/shom_modele.js`, `surcote_source: "shom_modele"`) : « Modèle hydrodynamique 2D
de niveaux d’eau et surcotes » (data.gouv.fr, Licence Ouverte 2.0), service WMS sans
clé `services.data.shom.fr/ncwms2`, couches `NIVEAUX_TOLOSA_R1130_ARMOR-200M/surge`
(surcote, pression et vent compris) et `/ssh` (niveau d’eau total au-dessus du niveau
moyen, donné dans `modele_shom`). Lecture point par point, 4 requêtes par pleine mer
(niveau aux trois heures qui l’entourent, pic par parabole ; surcote à l’heure la plus
proche), 12 à la fois, budget de 20 s, gardée 2 h ; la synthèse ne l’attend pas (elle
prend la dernière lecture, sinon la relance en arrière-plan). Le niveau total du Shom
n’est pas converti en NGF : l’essai du 25/12/2026 donne des écarts de ±15 à 35 cm avec
la marée d’api-maree.fr selon le port.

À défaut, la surcote prévue par le Shom au marégraphe de Saint-Quay-Portrieux, le seul des
Côtes-d’Armor, pression et vent compris (`lib/shom.js`, service sans clé de
data.shom.fr). La même valeur sert alors à toute la côte. Cette série n’étant pas décrite
dans l’aide du Shom, elle est contrôlée à la lecture ; absente, illisible, figée ou
trop courte, elle laisse la place à l’estimation par la pression seule, et la réponse
le dit (`surcote_source: "pression"`, `surcote_shom`, ou `limites` dans la synthèse).
Les repères de 10 et 20 cm sont les mêmes dans tous les cas. La surcote barométrique
reste donnée à côté (`surcote_barometrique_cm`), comme contrôle ; elle ne s’ajoute
jamais au niveau total du Shom.

**Mer mesurée** : même marégraphe, une mesure brute par minute (`get_marees`,
`mesure_en_direct`), lissée par une médiane sur 5 points. `etat` vaut `ancien`
au-delà de 60 minutes, `indisponible` si le Shom ne répond pas.

**Plans de prévention** : `data/plans_prevention.json` est recopié des secteurs
de la carte 3D du site (`npm run plans`, à relancer quand le site refait ses
secteurs). Les plus hautes eaux d’un plan du littoral sont celles qu’il retient,
en m NGF ; la comparaison avec la pleine mer prévue (plus la surcote)
n’est qu’un ordre de grandeur : ni houle, ni déferlement.

## Point de situation pour une équipe de permanence

`get_summary` donne, en plus des champs de la synthèse :

- un `etat` par source : `recent`, `partiel` (tronçons absents du flux,
  stations sans mesure récente), `ancien` (bulletin de plus de 20 h, aucune
  mesure de moins de 2 h, carte de plus de 90 min) ou `indisponible` (source
  injoignable ou flux mal formé, motif dans `erreur`). `etat` n’est écrit que
  pour une source qui n’est pas récente : absent, il vaut `recent`. La règle
  des 20 h laisse une marge autour des publications Vigicrues de 10 h et 16 h.
  `get_vigilance`, `get_apic_22` et `get_vigicrues_flash_22` donnent le même
  `etat` ;
- dans le verdict, l’âge du bulletin et, si elle est ancienne, celui de la
  carte ; les tronçons reçus sur ceux attendus quand le flux est partiel. Les
  blocs gardent les dates : `bulletin_le`, `echeance_libelle`, date de chaque
  mesure ;
- `aide_decision` : l’état d’ensemble des sources (`etat_sources`), les
  sources à confirmer (`a_confirmer` : sources anciennes, partielles ou
  indisponibles, et `referentiels` si un relevé est en retard) et les
  vérifications à mener, par priorité. Elles désignent tronçons et stations
  par leur code, ou donnent un nombre ; le détail est dans le bloc de la source.

| Vérification (`type`) | Contenu | Action |
|---|---|---|
| `vigilance_officielle` | Tronçons en jaune ou plus ; `bulletin` s’il est ancien ou non daté | Lire le bulletin ; un niveau d’un bulletin ancien se confirme sur Vigicrues |
| `avertissement_communal` | Nombre de communes signalées (liste dans `apic_22` ou `vigicrues_flash_22`) ; `carte` si elle est ancienne | Consulter la carte officielle et la commune |
| `mesures_hydrometriques` | Nombre de stations à mesure récente au voisinage ou au-dessus d’un repère, ou en hausse : lignes de `en_alerte` et `en_hausse` sans `donnee_ancienne` | Hydrogramme, observations locales |
| `mesures_anciennes_proches_repere` | Codes des stations sans mesure récente dont la dernière, datée, était au voisinage ou au-dessus d’un repère | Contrôler la station et le terrain en priorité |
| `evolution_a_surveiller` | Secteurs où la pluie prévue franchit un repère (forte pluie, pluie sur sol plein, cumul 3 jours), nombre de pleines mers marquées (grande marée, surcote, vent de mer), dépression ; `niveau: fort` si l’une l’est | Suivre la météo et la marée du secteur ; ce n’est pas une alerte officielle |
| `prevision_experimentale` | Codes des stations dont la probabilité de dépasser le Q99 demain ou après-demain atteint le seuil d’alerte de l’évaluation (30 %) ou dont la hauteur haute attendue atteint au moins le premier seuil, noms des estuaires où deux facteurs ou plus sont réunis ; `calcul` s’il est ancien. Toujours en dernier | Consulter la prévision officielle (`vigicrues_prevision` de `get_prevision`), puis la prévision expérimentale |

Pour chaque source de `a_confirmer`, consulter la source pour le secteur
concerné ; pour `referentiels`, confirmer repères et enjeux auprès des sources
officielles.

Un signal ancien n’est jamais écarté : il reste dans les vérifications, daté
dans le bloc de sa source. Une liste de vérifications vide ne couvre que les
tronçons, stations et communes suivis.

## Ne jamais rassurer à tort

Une réponse vide ne doit pas se lire comme « tout va bien » quand la donnée manque :

- commune inconnue ou mal orthographiée → erreur, pas « aucune alerte » ;
- stations sans mesure ou à mesure de plus de 2 h → comptées dans le verdict, avec la date et la hauteur de leur dernière mesure connue ;
- carte APIC / Vigicrues Flash dont le dernier créneau a plus de 90 min → `carte_ancienne` ;
- source injoignable ou flux mal formé → dite telle quelle dans le verdict avec son motif (`etat: "indisponible"`, `erreur`), jamais remplacée par un zéro ;
- bulletin Vigicrues de plus de 20 h ou partiel → `etat` `ancien` ou `partiel`, maximum limité aux tronçons renseignés.

Chaque appel amont a un budget de temps global (relance comprise) : une source
lente ne retient pas la synthèse au-delà de 20 s. La première tentative n’a
droit qu’à 45 % du budget (3 s au moins) : une réponse qui se fige est
abandonnée et relancée au lieu de faire échouer l’outil.

## Rapidité

- **Hub’Eau par lots** : les 27 stations sont lues en trois requêtes parallèles
  de 9 stations (2 à 8 s d’un seul bloc, 1 à 3 s par lots, mesuré le
  01/12/2026). Tout ou rien : un lot en échec fait échouer l’appel, les stations
  ne passent jamais pour « sans donnée » faute de réponse.
- **Balayage réutilisé 60 s** : `get_summary` suivi de `scan_stations` ou de
  `simulate_flood` (niveau `actuelle`) ne lit Hub’Eau qu’une fois. `consulte_le`
  donne l’heure de la lecture, pas celle de la réponse. Un échec n’est jamais
  gardé.
- **Fonction hébergée à Paris** (`regions: ["cdg1"]` dans `vercel.json`), au
  plus près de Hub’Eau, Vigicrues et geo.api.gouv.fr, et non à Washington
  (région par défaut de Vercel).

## Prévision des crues demain et après-demain

`get_prevision` réunit, pour une station :

- **la prévision officielle Vigicrues** (`vigicrues_prevision`, lue à l’appel,
  aussi dans `get_station`) : hauteur et débit prévus, horizon, fourchette et
  commentaire du SPC, date de production, source. Sinon le statut le dit :
  station de prévision sans prévision en cours, station sans prévision
  Vigicrues (16 des 27), ou service injoignable. **Elle prime** ;
- **la vigilance du tronçon** (`vigilance_troncon`) ;
- **la prévision expérimentale du jour** (calcul quotidien,
  `ml/prevision_du_jour.py` → `data/prevision_j0.json`), décrite ci-dessous.

Sans code : toutes les stations (plus forte probabilité d’abord), les
estuaires, et les stations à prévision Vigicrues en cours (`vigicrues`).

### Méthode de la prévision expérimentale

- **Émission** : chaque matin, jour D ; une prévision pour D+1 (demain) et une
  pour D+2 (après-demain).
- **Entrées** : débits maximaux de D−1, D−2, D−3 (élaborés Hub’Eau, sinon
  estimés en temps réel, voir plus bas) rapportés au Q99 ; pluie tombée
  **sur le bassin versant** (postes Météo-France, bassins délimités sur le
  relief IGN) jusqu’à D−2, cumuls et indices de pluie
  antérieure ; **pluie prévue** de D−1 à D+2 (Open-Meteo `meteofrance_seamless`
  : AROME puis ARPEGE, moyenne du bassin) ; humidité des sols ERA5-Land ;
  marée (calcul astronomique), pression et vent de mer prévus (ECMWF IFS) ;
  saison, surface du bassin, combinaisons.
- **Modèle** : arbres de décision boostés, réappris chaque semaine (ou
  dès que le code ou les séries changent) sur les 27 stations ensemble, chacune depuis le début de sa série de débits Hub’Eau
  (1972 pour les plus anciennes, 2015 pour la plus récente). Faute de
  prévisions de pluie archivées avant mars 2024, la pluie « à venir » de
  l’historique est la pluie **observée** ; depuis, c’est la pluie réellement
  **prévue** ce jour-là, comme le jour même.
- **Débit attendu** : appris comme une variation depuis le débit d’hier, avec
  la tendance des rivières voisines et la réactivité de chaque station.
- **Recalage** : probabilités corrigées d’un réglage appris sur 2001-2020 ;
  débit haut relevé d’une marge apprise sur les vraies prévisions.
- **Sorties** : probabilité que le débit maximal du jour dépasse le Q99 de la
  station (99e centile de ses débits maximaux journaliers, dépassé 3 à 4 jours
  par an : repère statistique, pas un seuil de débordement) ; débit maximal
  attendu (médiane, haut à 90 %) et **hauteur attendue** à l’échelle (courbe de
  tarage empirique des couples journaliers élaborés, 3 dernières années sinon
  depuis la référence altimétrique, jamais extrapolée : au-delà, borne basse ;
  au-dessus des débits jugés bons, prolongée par ceux que Hub’Eau classe
  douteux, sauf si une crue plus récente les contredit : champ « prolongee »),
  située par rapport à s1, s2, s3 ; facteurs défavorables réunis.
- **Évaluation** : test du 01/09/2024 au 20/12/2026 avec les prévisions
  réellement émises, modèle réappris chaque 1er septembre avec le seul passé :
  57 % des débuts de crue annoncés la veille, 62 % deux jours avant
  (probabilité ≥ 30 %), environ 3 jours de fausse alerte par station et par an.
- **Hauteurs** : écart moyen de 3 cm la veille tous jours confondus. Quand une
  montée d’au moins 25 cm est prévue, la hauteur médiane est juste en moyenne
  (5 cm trop haute). Mais des montées ne sont pas vues venir : sur l’ensemble
  des jours où l’eau est montée d’au moins 25 cm, elle est trop basse de 17 cm
  en moyenne ; la hauteur haute montrait une telle montée 4 fois sur 5. Une
  hauteur prévue n’est pas un maximum.
- **Suivi** : chaque prévision du matin est gardée telle quelle dans
  `ml/suivi/previsions.csv`, puis comparée aux mesures ; le bilan est repris
  dans `evaluation.suivi_des_previsions_du_matin`.

### Heure par heure, là où Vigicrues ne publie rien

`get_prevision_horaire` (`lib/prevision_horaire.js`, modèle
`data/prevision_horaire.json` appris par `ml/prevision_horaire.py`) donne une
courbe de hauteur heure par heure sur 48 h, avec une fourchette, comme
Vigicrues : toujours aux **16 stations que Vigicrues ne suit pas**, et aux 11
qu'il suit **seulement quand il n'y publie rien**. Quand sa prévision est en
cours (ou n'a pas pu être lue), la station renvoie vers elle. Ce n'est pas une
prévision Vigicrues, et la réponse le dit. Avec
`avec_stations_vigicrues: true`, les 27 stations sont calculées sans lire
Vigicrues (`station_prevue_par_vigicrues: true` sur les 11), pour le site ou
une comparaison, qui appliquent eux-mêmes la règle. La pluie
prévue est lue aux seuls points utiles : 34 points pour les 16 stations,
49 avec les 11 autres (Open-Meteo compte un appel par point).

- **Apprentissage** : hauteurs instantanées des 27 stations depuis 2005
  (HydroPortail, puis Hub’Eau chaque mois ; fichier absent de cette copie
  publique), ramenées à l’heure ronde ; pluie
  horaire des 14 pluviomètres Météo-France du 22 lus aussi en temps réel
  (fichiers horaires data.gouv.fr), moyenne de chaque bassin. Un modèle
  d’arbres boostés (LightGBM) par quantile (10, 50, 90 %), toutes stations
  ensemble ; il prévoit la variation de hauteur à 1, 3, 6… 48 h.
- **Entrées à l’heure d’émission** : hauteur et ses variations (1 h à
  7 jours), pluie tombée sur le bassin (1 à 72 h), pluie prévue jusqu’à
  l’échéance, premier seuil, surface du bassin, saison.
- **À l’appel** : hauteurs Hub’Eau des 7 derniers jours, pluie mesurée
  (Météo-France, Package Observations, clé `METEOFRANCE_API_KEY`), pluie
  prévue heure par heure (Open-Meteo `meteofrance_seamless`, 34 points, lue
  au plus une fois par heure). Émission = dernière heure dont la hauteur et
  la pluie du bassin sont connues ; pas de prévision si la hauteur a plus de
  6 h ou si une pluie manque (le motif est donné, sans attendre les hauteurs ;
  cette réponse n’est gardée qu’une minute, le calcul réussi 15 minutes).
- **Fourchette** : apprise avec la pluie observée, elle était trop étroite
  face aux erreurs de la pluie prévue ; elle est élargie par échéance et par
  pluie prévue (facteurs appris sur les prévisions réellement émises,
  `elargissement`).
- **Parité** : les variables et les arbres sont recalculés en JavaScript ;
  `test/prevision-horaire.test.js` compare au calcul Python sur des crues
  réelles (`test/donnees/prevision_horaire_cas.json`, produit par
  `python prevision_horaire.py --cas`).
- **Évaluation** : voir `evaluation` dans la réponse et
  `ml/resultats/prevision_horaire/evaluation.json` ; résumé dans
  `ml/README.md`.
- **Réapprendre** : `cd ml && python prevision_horaire.py --evaluer --servir --cas`
  (environ 1 h 30 sur 4 cœurs). Le modèle n’est pas réappris automatiquement.

### Pluie prévue : secours Météo-France en direct

Open-Meteo (`meteofrance_seamless`) reste la source de la pluie prévue. S'il
refuse (quota, 429) ou ne répond pas, le connecteur prend la pluie des
**mêmes modèles** lue à la source chez Météo-France, préparée à l'avance :

- **Lecture** (`ml/pluie_prevue_mf.py`, `.github/workflows/pluie-mf.yml`,
  lancée par Vercel à 03:50, 09:50, 15:50 et 21:50 UTC) : « Données PNT » de
  data.gouv.fr (licence ouverte, sans clé, fichiers gardés 14 jours), AROME
  0,025° (calcul toutes les 3 h, jusqu'à 51 h) puis ARPEGE 0,1° (jusqu'à
  102 h). Seuls les messages de pluie totale sont téléchargés (requêtes
  partielles sur les en-têtes GRIB2) : environ 70 Mo et 45 s par lecture, au
  lieu de plus de 1 Go. Pluie de chaque heure interpolée aux 49 points des
  bassins et aux 5 secteurs météo, 24 h passées comprises
  (`data/pluie_prevue_mf.json`, dixièmes de mm, ~15 Ko).
- **Usage** (`lib/pluie_prevue_mf.js`) : prévision horaire, archive Vigicrues,
  `get_meteo` et la synthèse (pluie seule : ni vent, ni pression ; les
  outils de la mer ne le prennent pas), et la prévision du jour
  (`prevision_du_jour.py`, lecture directe de 5 jours). Jamais en silence :
  `pluie_prevue_secours` donne la source, les calculs AROME et ARPEGE et la
  raison. Relevé de plus de 18 h : refusé.
- **Pression et vent côtiers** de la prévision du jour (ECMWF IFS 0,25° par
  Open-Meteo) : en cas de panne, le même modèle est lu dans les données
  ouvertes d'ECMWF (`ml/cote_prevue_ecmwf.py`, data.ecmwf.int puis sa copie
  Google Cloud, CC BY 4.0, sans clé) : msl, 10u et 10v seuls, par l'index de
  chaque échéance (~2 Mo par échéance de 3 h, ~20 s). Dit dans
  `cote_prevue_secours`.
- **Relevé public** : `GET https://crues22-mcp-git.vercel.app/pluie-mf.json`
  (ou `/api/pluie-mf`), sans jeton, CORS ouvert. Le site Crues 22 le prend
  pour ses onglets Météo et Carte quand Open-Meteo ne répond pas.
- **Contrôle** du 27/12/2026 (même calcul AROME de 09 h UTC qu'Open-Meteo,
  temps calme) : cumul 48 h des 27 bassins à 0,07 mm près en moyenne (au plus
  0,3 mm) ; aux 5 secteurs, sur 94 h, écart horaire moyen ≤ 0,03 mm et
  corrélation 0,99 à 1,00.

### Archive des prévisions Vigicrues, comparées au site et aux mesures

Vigicrues ne garde aucune archive publique de ses prévisions : son service
`previsions.json` ne donne que la production en cours, et rien n’est publié
sur data.gouv.fr (vérifié le 27/12/2026). Pour juger leur fiabilité sur nos
rivières, le connecteur les relève lui-même (`lib/archive_vigicrues.js`,
`scripts/archive-vigicrues.js`, `.github/workflows/archive-vigicrues.yml`) :

- **Relevé** : chaque heure (hh:25 UTC), la tâche Vercel lit les prévisions
  Vigicrues des 27 stations. Sans production publiée depuis moins de 3 h (le
  cas hors crue), rien d’autre n’est fait : ni calcul GitHub, ni pluie prévue.
- **Même instant** : pour chaque production récente, la prévision horaire du
  site est calculée à la même station avec les hauteurs et les pluies
  mesurées coupées à l’heure de production de Vigicrues ; seule la pluie
  prévue est celle du relevé (Open-Meteo, aux seuls points des stations
  concernées, au plus une lecture par heure). Le calcul se fait sur Vercel,
  qui a la clé Météo-France.
- **Archive** : les deux prévisions partent, compressées, vers le calcul
  GitHub, qui les ajoute à `ml/suivi/vigicrues/` (`productions.json`,
  `previsions.csv`) sans jamais réécrire une production déjà gardée. Ces
  envois portent `[archive-vigicrues]` : Vercel ne redéploie pas pour eux.
- **Mesures et bilan** : chaque jour (04:35 UTC), hauteurs mesurées à ces
  heures (Hub’Eau temps réel, même passage à l’heure ronde que la prévision
  horaire ; une heure manquante est cherchée 25 jours, Hub’Eau ne gardant
  qu’environ un mois) dans `mesures.csv`, puis `bilan.json` : part des
  heures dans la fourchette, écart moyen et biais (+ = trop d’eau prévue)
  par échéance (comptée depuis la production Vigicrues pour les deux),
  pendant les montées (≥ 25 cm au-dessus de la hauteur à la production), et
  pic mesuré face aux pics prévus. La comparaison ne retient que les heures où
  les deux prévisions et une mesure existent. Sous 10 productions comparées,
  le bilan se dit trop court pour conclure.

### Débits pas encore élaborés

Les débits journaliers élaborés (Hub’Eau `obs_elab`) arrivent avec un à deux
jours de retard. Les jours manquants, jusqu’à la veille, sont calculés sur les
observations temps réel (`observations_tr`) agrégées par jour UTC : maximum et
moyenne du débit ; à défaut de débit, hauteur convertie par la courbe de
tarage empirique de la station (jamais extrapolée). Chaque débit porte son
origine, « élaboré » ou « estimé temps réel ». Vérifié le 10/12/2026 sur
trois stations, 8 jours : débit temps réel → écart nul au maximum élaboré,
≤ 0,3 % à la moyenne ; hauteur convertie → écart ≤ 6 %.

### Retiré le 16/12/2026

La prévision par analogues (`get_analogues`) : elle doublait la prévision par
apprentissage sans avoir été évaluée avec de vraies prévisions de pluie. Avec
elle, tout ce qui ne servait qu'à elle : son calcul quotidien, son rejeu,
l'archive des pluies prévues AROME / AROME IFS, la base assemblée, les nappes
et la vigilance archivée (détail dans `ml/README.md`). Tout reste dans
l'historique git.

## Simulation approchée : un ordre de grandeur, jamais une prévision

`simulate_flood` ne calcule rien d’hydraulique : il lit des tables précalculées
(`data/simulation.json`, une par station, environ 3,3 km autour de l’échelle).
Le fond de vallée y est « rempli » depuis le lit sur le relief IGN à 10 m, et
chaque cellule, bâtiment ou tronçon de route porte la montée à partir de
laquelle il est sous l’eau. Les scénarios s1, s2, s3 et record reprennent les
seuils ci-dessous.

- **Comptes** : un bâtiment est *atteint* à partir de 10 cm d’eau à son pied
  (filtre du bruit de calcul, pas un seuil de risque) ; le compte mis en avant
  est celui des bâtiments sous **0,5 m d’eau ou plus**, hauteur généralement
  considérée comme dangereuse pour une personne. Les bâtiments atteints sont
  répartis selon les classes de hauteur de la grille d’aléa des PPRi (arrêté du
  5 juillet 2019) : moins de 0,5 m, 0,5 à 1 m, 1 à 2 m, plus de 2 m. Sans
  vitesse calculée, ce n’est pas une qualification d’aléa.
- **Routes impraticables** : 30 cm d’eau ou plus, hauteur à partir de laquelle
  une voiture commence à flotter ; ponts exclus.
- La hauteur est prise au sol : seuils et planchers sont inconnus, l’eau
  n’entre pas forcément dans le bâtiment.

- **Calage** : quand la cote du zéro de l’échelle (Hub’Eau) concorde à 60 cm
  près avec le lit relevé sur le relief, la hauteur est convertie en altitude
  (`absolu`). Sinon la montée est comptée depuis le niveau du jour de calcul
  (`relatif`, fiabilité `faible`). Le mode figure dans chaque réponse.
- **Limites** : montée supposée identique sur tout le secteur (surestimation
  dans les bourgs), pas de débit ni de temps de propagation, affluents, plans
  d’eau et ouvrages non simulés. Chaque réponse porte ces avertissements ;
  un résultat nul n’y est jamais présenté comme une absence de risque.
- **Référence** : le zonage d’aléa du PPRi, quand il existe dans le secteur,
  sert de comparaison (`comparaison_ppri`) et fait foi.
- Une station ajoutée à `data/stations.json` sans table de simulation renvoie une
  erreur explicite, pas un résultat vide.

`data/barrages.json` est un extrait daté du référentiel des obstacles à
l’écoulement (ROE). `get_commune` lit geo.api.gouv.fr en direct.

Ces tables sont des données dérivées, datées (`genere_le`, `extrait_le`) : à
régénérer si le relief, le bâti ou les échelles changent.

## Seuils s1, s2, s3 : des crues de référence datées et sourcées

Aucun organisme ne publie de « seuils s1/s2/s3 » par station. Le connecteur
retient donc une règle unique, explicable et vérifiable :

> **s1, s2, s3 sont les hauteurs des trois plus hautes crues de référence que le
> SPC Vilaine et côtiers bretons (DREAL Bretagne) publie pour la station dans
> Hydroportail**, s3 étant la plus haute.

- Ce sont les seuils Hydroportail de nature « valeur historique — pic d’un
  événement historique daté », avec leur indice de gravité et leur date de mise
  à jour ; Vigicrues trace ces mêmes crues sur ses graphiques. Vigicrues n’en
  affiche que trois, pas toujours les plus hautes (Andel : la crue du
  28/02/2010, 3,43 m, n’y figure pas) : la liste complète d’Hydroportail fait foi.
- Ce sont des **repères historiques, pas des seuils de vigilance** : le niveau
  de vigilance ne vient que de Vigicrues.
- Jamais complétés : une station qui n’a que deux crues de référence n’a pas de
  s1 (Jugon-les-Lacs) ; deux crues de même hauteur donnent deux seuils égaux. Le
  « premier seuil » des alertes est alors le plus bas seuil défini.
- La **crue record** des simulations est la plus haute crue de référence. Le
  maximum mesuré d’Hydroportail est donné à titre d’information, signalé non
  comparable s’il précède la référence altimétrique en vigueur de l’échelle
  (Saint-Julien : 2,68 m en 1974, échelle de référence depuis 1978).

## Catalogue public des stations

`GET https://crues22-mcp-git.vercel.app/stations.json` (ou `/api/stations`)
sert, en JSON et sans jeton, le catalogue des stations : nom, cours d’eau,
tronçon, coordonnées, seuils s1/s2/s3 avec leur crue, crues de référence,
crue record, maximum mesuré, date du relevé et règle des seuils. Format
versionné (`schema: "crues22-catalogue/1"`), CORS ouvert, mis en cache une
heure.

C’est la source des sites vigilance-des-crues et Crues 22 : leur copie des
stations est régénérée à partir de ce catalogue après chaque relevé
mensuel, jamais éditée à la main.

## Configuration : relevée dans les référentiels officiels

- `data/stations.json` : seule partie tenue à la main — la liste des stations
  suivies et leur regroupement d’affichage (`bassin`, `principale`), sans portée
  réglementaire.
- `data/referentiels.json` : relevé daté, produit par
  `scripts/sync-referentiels.js` (`npm run referentiels`) :
  - nom, cours d’eau, commune — fiche station Vigicrues ;
  - **tronçon de vigilance** — rattachement officiel Vigicrues des stations aux
    tronçons du SPC (une station rattachée à aucun tronçon, comme Binic, n’est
    couverte par aucun niveau de vigilance, et `get_vigilance` le dit) ;
  - crues de référence et maximum mesuré — Hydroportail ;
  - coordonnées, mise en service, référence altimétrique — Hub’Eau ;
  - **commune en vigueur** — geo.api.gouv.fr. Vigicrues et Hub’Eau gardent le
    code d’avant fusion (Binic, 22007, devenue Binic-Étables-sur-Mer, 22055) :
    la station est alors rattachée à la commune en vigueur à ses coordonnées,
    l’ancien code restant dans `commune_insee_referentiel`. Sans cela, les
    établissements sensibles de sa commune étaient introuvables.

Le relevé **échoue bruyamment** plutôt que d’écrire une valeur douteuse (page
au format inattendu, crue affichée par Vigicrues absente d’Hydroportail, valeur
ambiguë, station fermée ou rattachée à deux tronçons) ; le fichier précédent
reste alors en place. Le serveur refuse de démarrer si les deux fichiers sont
incohérents.

La tâche GitHub `.github/workflows/referentiels.yml` relève le 1er de chaque
mois les stations et les établissements sensibles, lance les tests et publie le
relevé sur `main` (redéploiement automatique). Les référentiels changent au plus
quelques fois par an : un rythme mensuel suffit. Une source muette ou en
maintenance est réessayée chaque jour jusqu’au 7. En cas d’échec, elle ouvre un
ticket ; un relevé manqué ne déclenche pas d’alerte. Au-delà de 70 jours sans
relevé (deux relevés mensuels manqués de suite), `get_summary` le signale dans
son verdict.

Le relevé liste aussi les stations Hub’Eau du 22 en service non suivies
(`stations_22_non_suivies`) : en ajouter une revient à l’inscrire dans
`data/stations.json` puis relancer le relevé.

## Établissements sensibles et exposition

`get_enjeux_sensibles` relie les enjeux aux zones inondables officielles.
Tout vient de données publiques de l’État, relevées chaque mois dans
`data/enjeux.json` par `scripts/sync-enjeux.js` (`npm run enjeux`).

| Catégorie | Source | Règle de sélection |
|---|---|---|
| Santé | FINESS (Atlasanté / ARS) | Établissements hospitaliers, dialyse |
| Médico-social, social | FINESS | Capacité d’hébergement (internat) installée : EHPAD, MAS, FAM, IME, foyers, CHRS… |
| Enseignement | Annuaire de l’éducation | Écoles, collèges, lycées, EREA ouverts |
| Industrie | Géorisques | Seveso seuil haut ou bas, ou IED, encore exploitées |

**Exposition** : le point de l’établissement est testé contre
- les zones réglementaires et d’aléa des PPRi des Côtes-d’Armor publiés sur
  GéoBretagne (Guingamp, Pontrieux, Gouarec, Jugon-les-Lacs, Paimpol,
  Belle-Isle-en-Terre, Gouessant à Lamballe, baie de Saint-Brieuc,
  Plancoët–Saint-Lormel). Source : DDTM 22 ;
- les zones réglementaires et d’aléa (submersion marine, débordement de cours
  d’eau) des PPR des Côtes-d’Armor publiés sur Géo-IDE au standard COVADIS
  (Perros-Guirec ; Erquy et Pléneuf-Val-André, approuvés le 16 avril 2025 ;
  Source : DDTM 22).
  Leurs couches sont repérées chaque mois dans le catalogue GéoBretagne
  (CSW) : un PPR publié plus tard par la même voie est pris en compte sans
  modification du code. Niveaux d’aléa et types de règlement suivent les
  énumérations du standard COVADIS PPR v1.0 ; un code hors standard fait
  échouer le relevé au lieu d’être interprété ;
- l’Atlas des zones inondables de Bretagne (DREAL Bretagne).

Résultat : `en_zone_inondable` (avec la zone, l’aléa et la source),
`a_proximite` (à moins de 50 m : le point d’adresse peut tomber à côté d’un
bâtiment en partie inondable), `non_determinable` (localisé à la commune ou
au lieu-dit : jamais déclaré « hors zone »), `hors_zones_connues` (ce qui
n’exclut pas un débordement au-delà des crues de référence).

Périmètres : une commune, un tronçon de vigilance (communes de l’annexe 8 du
RIC 2025, `data/communes_troncons.json`) ou une station : son tronçon, plus sa
propre commune quand le RIC ne la liste pas (Plédran, Kerien, Plémet… à
l’amont du linéaire réglementaire), ce que le libellé du périmètre précise.
Une station hors tronçon (Binic) ou dont le tronçon n’a aucune commune du 22
au RIC (Trébrivan, BT2 Aulne) donne sa seule commune.

Non couverts faute de donnée ouverte départementale fiable : ERP, campings,
crèches, données des plans communaux de sauvegarde. Une réponse le rappelle
toujours : une liste vide ne vaut pas absence d’enjeu.

Contrôle : le croisement a été vérifié indépendamment (Shapely) sur les 1 357
établissements localisés précisément du relevé du 21/11/2026, sans écart.

## Développement

```bash
npm test          # tests hors réseau (aussi lancés par la CI)
npm run smoke     # chaque outil sur données réelles
npm run referentiels  # relevé des référentiels officiels → data/referentiels.json
npm run enjeux        # relevé des établissements sensibles → data/enjeux.json
                      # (FINESS_CSV=<fichier> pour réutiliser un FINESS déjà téléchargé)
```

Code : `api/mcp.js` (adaptateur HTTP) → `lib/rpc.js` (JSON-RPC/MCP) →
`lib/tools.js` (outils) → `lib/sources.js`, `lib/config.js` (stations et
seuils), `lib/http.js`, `lib/simulation.js` (lecture des tables de `data/`).
Relevés : `scripts/sync-referentiels.js`, `scripts/sync-enjeux.js` (réseau commun : `scripts/reseau.js`) ; établissements : `lib/enjeux.js`.

Chaque push sur `main` se redéploie tout seul.

## Calculs quotidiens : lancés par Vercel, planning GitHub en secours

Les plannings GitHub (`schedule`) partent avec des heures de retard ou sont
sautés quand GitHub est chargé (vérifié le 12/12/2026 : calculs quotidiens
de 15 à 17 h en retard ; référentiels du lundi 10 à 11 h après). Les tâches planifiées Vercel
(`vercel.json`, `schedules`, dans le quart d’heure sur l’offre Hobby, heures UTC) appellent
donc `api/declencher.js`, qui lance le calcul GitHub par l’API
(`workflow_dispatch`) :

| Calcul | Tâche Vercel (UTC) | Planning GitHub de secours |
| --- | --- | --- |
| Prévision demain / après-demain | 07:05, second passage 08:05 | 08:17 |
| Vérification quotidienne du connecteur | 09:43 | 09:43 |
| Archive des prévisions Vigicrues : relevé (calcul GitHub seulement si production récente) | chaque heure à hh:25 | — |
| Archive des prévisions Vigicrues : mesures et bilan | 04:35 | lundi 05:50 |
| Pluie prévue Météo-France (secours d’Open-Meteo) | 03:50, 09:50, 15:50, 21:50 | 05:20 et 17:20, seulement si le dernier relevé a plus de 7 h |

Le calcul lui-même ne change pas. Garde (`scripts/garde-calcul.js`) : un
lancement automatique de la prévision ne calcule
pas avant 07 h UTC (pluies Météo-France pas encore publiées) ni deux fois le
même jour, sauf si le premier calcul est parti sans les dernières pluies
mesurées ; un lancement manuel calcule toujours. La prévision est ainsi en
ligne vers 8 h 15 l’hiver (9 h 15 l’été), heure de Paris.

Variables du projet Vercel (sans elles, `api/declencher` refuse ou ne lance
rien, et seul le planning GitHub tourne) :
- `CRON_SECRET` : chaîne aléatoire d’au moins 16 caractères ; Vercel l’envoie
  à chaque tâche (`Authorization: Bearer …`) ;
- `DEPOT_GITHUB` : votre copie du dépôt, sous la forme `compte/depot` ;
- `GITHUB_DISPATCH_TOKEN` : jeton GitHub à granularité fine, pour
  ce dépôt seulement, permission « Actions » en lecture et
  écriture, rien d’autre. Il expire : le renouveler avant l’échéance. Un refus
  de GitHub (jeton expiré) est écrit dans les journaux Vercel de la route.

Essai manuel : `curl -H "Authorization: Bearer $CRON_SECRET"
"https://crues22-mcp-git.vercel.app/api/declencher?calcul=prevision"`.

## Vérification automatique

Chaque matin, `.github/workflows/verification.yml` lance les tests, appelle chaque outil sur
les vraies sources et compare le connecteur en ligne au code ; un échec ouvre un ticket.

## Licence

Les tâches planifiées ne partent que dans ce dépôt ; pour les activer dans votre copie, créez la
variable de dépôt GitHub `TACHES_ACTIVES` avec la valeur `oui`. Le site qui utilise ce connecteur :
<https://github.com/p-philippe/crues22-code>.

Logiciel libre sous licence [EUPL 1.2](https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12) : texte dans [`LICENSE`](LICENSE),
[texte officiel en français](docs/licence-eupl-1.2-fr.txt).
Sources et licences des données : [`NOTICE.md`](NOTICE.md).

### Usage commercial autorisé

L'EUPL permet à une entreprise de reprendre ce code, de le modifier et de vendre une offre, sans
demander d'accord ni payer. Si elle le diffuse ou le propose en ligne, elle doit notamment :

- garder les mentions d'auteur et de licence, et joindre la licence ;
- signaler ses modifications et leur date ;
- donner accès au code source de sa version, sous la même licence ou une licence compatible.

Ce droit porte sur le code. Côté données, la version gratuite d'Open-Meteo (prévisions météo et niveau de la mer) est réservée à un usage non commercial ([conditions](https://open-meteo.com/en/terms)). Pour une offre payante, prendre un abonnement ou une autre source.

Ce résumé n'ajoute aucune condition : seul le texte de [LICENSE](LICENSE) fait foi. Sources et licences
des données : [NOTICE.md](NOTICE.md).
