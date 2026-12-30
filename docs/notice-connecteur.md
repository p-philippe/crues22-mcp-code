# Notice du connecteur MCP Crues 22

Notice à jour au 30/12/2026, version 1.35.0 du connecteur.

Crues 22 permet de demander à un assistant d’intelligence artificielle, comme Claude ou Mistral, où en sont les crues dans les Côtes-d’Armor, et d’obtenir une réponse tirée des données officielles.

## En bref

Quand il pleut beaucoup, les informations utiles sont éparpillées sur plusieurs sites publics : la vigilance crues, les hauteurs d’eau des rivières, les alertes de pluie, les zones inondables. Crues 22 va chercher ces informations à votre place et les donne à votre assistant, qui vous répond en français courant.

On appelle cela un **connecteur** : un outil que l’on branche sur un assistant pour lui donner accès à de nouvelles informations. Crues 22 ne fait que lire : il ne modifie rien et ne déclenche aucune alerte.

Crues 22 est un démonstrateur, développé sous licence libre à partir de données libres d’accès. Son objectif : favoriser le développement de projets et de services innovants. Il est gratuit et sans inscription.

## Comment ça marche

![Crues 22 fait le lien entre votre assistant et les sites officiels](architecture.png)

Votre assistant transmet votre question à Crues 22, qui interroge les sites officiels et renvoie les informations avec leur heure et leur source. Certaines informations sont préparées à l’avance : la prévision est calculée chaque matin, et les repères de crue et les zones inondables sont vérifiés chaque mois.

## Ce que vous pouvez lui demander

Vous posez vos questions avec vos mots, sans connaître de vocabulaire technique. Voici ce que Crues 22 sait faire.

| Vous voulez savoir… | Exemple de question |
| --- | --- |
| Si une vigilance crues est en cours | « Y a-t-il une vigilance crues dans les Côtes-d’Armor ? » |
| Le niveau d’une rivière et s’il monte | « Le Trieux monte-t-il à Guingamp ? » |
| Si de fortes pluies sont signalées près de chez vous | « Y a-t-il une alerte pluies intenses à Lannion ? » |
| Le risque de crue pour demain ou après-demain | « Risque-t-on une crue du Léguer demain ? » |
| Comment l’eau pourrait évoluer heure par heure, là où Vigicrues ne publie pas de prévision (16 points de mesure) | « Comment va évoluer la rivière à Plédran dans les prochaines heures ? » |
| Quels secteurs pourraient être inondés si l’eau monte | « Que se passe-t-il si la rivière atteint 4 m à Pontrieux ? » |
| Quels établissements sensibles sont en zone inondable | « Quelles écoles ou EHPAD sont en zone inondable à Guingamp ? » |
| S’il va beaucoup pleuvoir et si les sols sont déjà gorgés d’eau | « Va-t-il beaucoup pleuvoir sur le Trégor ces trois prochains jours ? » |
| L’heure et la force des marées | « Quand est la prochaine grande marée à Paimpol ? » |
| Où en est la mer en ce moment | « La mer monte-t-elle encore à Saint-Quay-Portrieux ? » |
| Si la mer peut monter haut sur le littoral | « La mer risque-t-elle de déborder à Perros-Guirec ce week-end ? » |
| Ce que couvre un plan de prévention des inondations | « Combien de bâtiments sont en zone inondable à Guingamp ? » |
| Si l’eau est restreinte dans votre commune | « Y a-t-il des restrictions d’eau à Lamballe ? » |
| Où en sont les nappes et les rivières basses | « Les nappes vont-elles remonter d’ici trois mois ? » |
| Si la pluie peut ruisseler en ville, à Saint-Brieuc | « Les sols de Saint-Brieuc sont-ils détrempés ? » |
| Voir l’état de la mer ou d’un estuaire | « Y a-t-il une webcam sur le port du Légué ? » |
| Un point complet de la situation | « Fais-moi le point sur les crues dans le 22. » |

Pour commencer, la dernière question est la meilleure : elle donne une vue d’ensemble et dit ce qu’il faut surveiller.

## Comment l’utiliser

Il faut l’ajouter une seule fois à votre assistant, puis il suffit de poser vos questions.

1. **Ajouter le connecteur.** Dans les paramètres de votre assistant, cherchez la rubrique « Connecteurs » et ajoutez un connecteur personnalisé avec cette adresse : `https://crues22-mcp-git.vercel.app/mcp`. Dans Claude : Paramètres → Connecteurs → Ajouter un connecteur personnalisé. Dans Mistral : déclarez la même adresse comme serveur MCP distant.
2. **Poser votre question**, en français courant, comme à une personne.
3. **Lire la réponse avec attention** : vérifiez l’heure de chaque information et la source citée. Une information vieille de plusieurs heures peut ne plus refléter la situation.

Aucun compte ni mot de passe n’est demandé.

## Un exemple réel

Le 19 décembre 2026 à 8 h 46, la question « Fais-moi le point sur les crues dans le 22 » a donné ceci :

- **Vigilance crues : vert** partout dans le département, selon le bulletin officiel publié la veille à 15 h 55. Vert signifie : pas de vigilance particulière.
- **Rivières** : aucune n’était proche d’un niveau de crue historique. Neuf étaient cependant en légère hausse.
- **Alertes de pluie** : aucune commune concernée.
- **À surveiller** : la prévision expérimentale donnait un risque de crue élevé pour le 20 décembre à quatre points de mesure, dont deux sur le Léguer (Pluzunet et Belle-Isle-en-Terre).
- **Précaution signalée** : cette prévision datait de la veille, car le calcul du jour n’était pas encore fait. Le connecteur l’a dit.

Ce qu’il faut retenir : même quand tout est en vert, Crues 22 signale ce qui mérite d’être suivi, et il précise toujours l’âge de chaque information.

## D’où viennent les informations

Toutes les informations viennent de sources publiques et officielles. Crues 22 ne les invente pas : il les rassemble et les date.

| Information | Source officielle | Fraîcheur |
| --- | --- | --- |
| Vigilance crues (vert, jaune, orange, rouge) | [Vigicrues](https://www.vigicrues.gouv.fr), service de l’État | Bulletin publié au moins deux fois par jour |
| Hauteur d’eau des rivières (27 points de mesure) | [Hub’Eau](https://hubeau.eaufrance.fr), données publiques sur l’eau | Mesures en temps réel |
| Alertes pluies intenses et crues soudaines | Météo-France et Vigicrues | Mises à jour toutes les 15 minutes |
| Crues historiques de chaque rivière | [Hydroportail](https://www.hydro.eaufrance.fr), service de prévision des crues | Vérifiées chaque mois |
| Zones inondables officielles | PPRi des Côtes-d’Armor et Atlas des zones inondables de Bretagne | Vérifiées chaque mois |
| Écoles, établissements de santé, EHPAD, sites industriels | Annuaires publics de l’État (éducation, santé, Géorisques) | Vérifiés chaque mois |
| Population des communes | [geo.api.gouv.fr](https://geo.api.gouv.fr) | À chaque question |
| Relief, bâtiments et routes, pour estimer les zones inondées | [IGN](https://geoservices.ign.fr), Institut national de l’information géographique | Calculés à l’avance |
| Nappes, rivières basses, restrictions d’eau | [Eau 22](https://eau22.vercel.app), d’après Météo-France, Hub’Eau et VigiEau | Chaque matin |
| Ruissellement à Saint-Brieuc | [Ruissellement 22](https://ruissellement22.vercel.app), d’après Météo-France | Chaque heure |
| Humidité des sols, par commune | [Météo-France](https://www.data.gouv.fr/datasets/donnees-changement-climatique-sim-quotidienne), modèle SIM2 | Chaque matin, pour la veille |
| Météo (pluie, vent, pression) | Météo-France (AROME, ARPEGE), via [Open-Meteo](https://open-meteo.com) ; au-delà de 4 jours environ, modèles plus larges | Une fois par heure, en une seule lecture commune avec les sites Crues 22, Eau 22 et Ruissellement 22 ; chaque matin pour la prévision expérimentale |
| Pluie réellement tombée, heure par heure, à 14 pluviomètres du département | [Météo-France](https://www.data.gouv.fr/dataservices/6661e8c72c7b039de7e8a28a), mesures brutes | À chaque question (une mesure par heure) |
| Texte du bulletin de vigilance crues | [Vigicrues](https://www.vigicrues.gouv.fr/bulletin_local/8), service de prévision des crues Vilaine et côtiers bretons | Bulletin publié au moins deux fois par jour |
| Marées (heures, hauteurs, coefficients) | [api-maree.fr](https://api-maree.fr) (Ifremer), cotes du [Shom](https://www.shom.fr) | À chaque question |
| Écart prévu entre la mer et la marée calculée (vent et pression), et niveau d’eau total, au plus près de chaque port | [Shom](https://www.data.gouv.fr/datasets/modele-hydrodynamique-2d-de-niveaux-deau-et-surcotes), modèle de niveaux d’eau et surcotes (emprise Armor, 200 m) | Toutes les 2 heures (un calcul du Shom par jour) |
| Même écart, quand le modèle au port manque | [Shom](https://data.shom.fr), marégraphe de Saint-Quay-Portrieux | À chaque question |
| Hauteur de la mer mesurée à Saint-Quay-Portrieux | [Shom](https://data.shom.fr) | Une mesure par minute, non vérifiée |
| Webcams | Pages publiques des communes, ports et offices de tourisme | Images en direct, non vérifiées |

La prévision expérimentale pour demain et après-demain est calculée chaque matin à partir de l’historique des rivières, de la pluie tombée et prévue sur tout le bassin de chaque rivière, et de la météo. Chaque prévision est gardée, puis comparée à ce que la rivière a fait.

## Les bons réflexes

Crues 22 aide à comprendre la situation, mais il ne remplace ni les autorités ni les sources officielles.

- **En cas de danger, appelez le 112** et suivez les consignes de la préfecture et de votre mairie.
- **La vigilance officielle, c’est Vigicrues.** Crues 22 la recopie, il ne la devine jamais à partir des hauteurs d’eau.
- **Pas d’information ne veut pas dire pas de danger.** Une source en panne ou une mesure ancienne est signalée comme telle, jamais comme une bonne nouvelle.
- **Regardez toujours l’heure** de chaque information.
- **La prévision expérimentale peut se tromper.** Testée sur deux ans, elle annonce un peu plus d’une crue sur deux la veille, et donne environ trois jours de fausse alerte par an et par point de mesure. Quand la rivière monte vite, l’eau est souvent montée plus haut que la hauteur prévue. Certaines montées rapides ne sont pas vues venir. La prévision officielle de Vigicrues passe toujours avant.
- **La simulation d’inondation est un ordre de grandeur**, pas une carte officielle. Seul le PPRi (plan de prévention du risque inondation) fait foi.
- **Les petits ruisseaux** ne sont pas tous suivis : seules 27 stations de mesure le sont, et les alertes Vigicrues Flash couvrent une partie des autres cours d’eau.

## Petit lexique

| Mot | Ce qu’il veut dire |
| --- | --- |
| Assistant (ou IA) | Programme à qui l’on pose des questions par écrit, comme Claude ou Mistral |
| Connecteur | Outil branché sur un assistant pour lui donner accès à de nouvelles informations |
| MCP | Le format standard qui permet de brancher un connecteur sur un assistant |
| Vigilance crues | Niveau de danger publié par Vigicrues pour chaque portion de rivière : vert, jaune, orange ou rouge |
| Station de mesure | Appareil installé au bord d’une rivière qui mesure la hauteur de l’eau |
| Crue de référence | Crue passée et datée qui sert de repère pour comparer le niveau d’aujourd’hui |
| APIC | Avertissement de Météo-France quand il pleut très fort sur une commune |
| Vigicrues Flash | Alerte de crue soudaine sur les petits cours d’eau qui ne sont pas suivis en continu |
| PPRi | Plan de prévention du risque inondation : document officiel qui délimite les zones inondables |
| Établissement sensible | École, hôpital, EHPAD ou site industriel à protéger en priorité |

## Licence et pour aller plus loin

Lire la licence (texte complet, en français) : <https://crues22.vercel.app/licence/>.

Crues 22 est un logiciel libre, publié sous licence [EUPL 1.2](https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12) : chacun peut l’utiliser, l’étudier, le modifier et le redistribuer, par exemple pour créer son propre service à partir des mêmes données ouvertes.

Les détails techniques (liste des outils, fonctionnement interne, installation de sa propre version) se trouvent dans le fichier README qui accompagne le code. Il est sur GitHub : <https://github.com/p-philippe/crues22-mcp-code>.
