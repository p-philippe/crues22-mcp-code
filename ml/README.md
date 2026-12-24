# Prévision des crues demain et après-demain — calcul et évaluation

Code Python de la prévision expérimentale servie par l'outil `get_prevision`
du connecteur. Rien ici n'est servi directement (`.vercelignore` exclut
`ml/`) : le calcul quotidien publie `data/prevision_j0.json`, que le
connecteur lit. La méthode est décrite dans le README du dépôt (section
« Prévision des crues demain et après-demain »).

## Ce qui tourne, et quand

| Tâche GitHub | Quand | Ce qu'elle lance |
|---|---|---|
| `prevision.yml` | chaque matin (tâche Vercel 07:05 UTC, second passage 08:05 si besoin, planning GitHub 08:17 en secours) | `prevision_du_jour.py` → `data/prevision_j0.json`, puis `suivi_previsions.py` → `ml/suivi/` |
| `base-ml.yml` | le 3 de chaque mois, à la demande, et à chaque modification de `ml/*.py` sur une branche de travail | `hydro.py`, `pluie.py`, `meteo_era5.py`, puis `pluie_prevue_om.py` et `cote_prevue_om.py` (seuls les jours manquants) : mise à jour des séries de `ml/donnees/` |

## Fichiers

| Fichier | Rôle |
|---|---|
| `prevision_du_jour.py` | Calcul quotidien : entrées du jour, modèle réappris, hauteur attendue (courbe de tarage), estuaires |
| `prevision_j0.py` | Variables, modèle et évaluation (développement 2001-2020, test final depuis le 01/09/2024, modèle réappris chaque 1er septembre), recalage → `resultats/prevision_j0/rapport.json`, `recalage.json`, lus par le calcul quotidien |
| `evaluation_hauteurs.py` | Hauteurs prévues comparées aux hauteurs mesurées sur la période de test, avec la courbe de tarage connue à l'époque |
| `suivi_previsions.py` | Chaque prévision du matin gardée telle quelle, puis comparée aux mesures → `suivi/previsions.csv`, `suivi/bilan.json` |
| `bassins.py` | Bassin versant de chaque station délimité sur le relief IGN, points de calcul de la pluie → `donnees/bassins.csv`, `bassins_points.csv`. À relancer seulement si une station est ajoutée |
| `apport_parametres.py` | Apport de chaque famille d'entrées → `resultats/prevision_j0/apport_parametres_final.csv`, lu par le calcul quotidien |
| `analyse_concomitance.py`, `analyse_maree_stations.py` | Justification des seuils de l'indicateur estuaire → `resultats/prevision_j0/concomitance.txt`, `maree_aux_stations.txt` |
| `pluie_prevue_om.py`, `cote_prevue_om.py` | Prévisions réellement émises (pluie Météo-France, pression et vent ECMWF, archives Open-Meteo) aux points des bassins → `donnees/pluie_prevue_points.csv.gz`, `cote_prevue_om.csv.gz` |
| `series.py` | Chargement des séries historiques, indice de pluie antérieure, débits et pluies récents, comblement temps réel |
| `temps_reel.py` | Débits des jours pas encore élaborés, estimés sur les observations temps réel ; courbe de tarage empirique |
| `hydro.py`, `pluie.py`, `meteo_era5.py` | Séries historiques : Hub'Eau (hauteurs, débits), Météo-France (pluies journalières), ERA5-Land et ERA5 (sols, pression et vent côtiers) |
| `communs.py` | Accès réseau, chemins, liste des stations |

## Données (`ml/donnees/`)

| Fichier | Contenu |
|---|---|
| `stations_ml.csv` | Stations : coordonnées, bassin, surface du bassin versant, date de la référence altimétrique |
| `hydro_journalier.csv.gz` | Station × jour : hauteur max (m), débit max et moyen (m³/s), codes de qualification, hauteur antérieure à la référence altimétrique |
| `postes_pluie.csv`, `pluie_stations.csv.gz` | Postes Météo-France retenus ; pluie journalière par station : au point de la station (`rr_mm`) et moyenne du bassin versant (`rr_bassin_mm`, utilisée par le modèle), 8 postes les plus proches à moins de 25 km, inverse du carré de la distance |
| `bassins.csv`, `bassins_points.csv` | Surface calculée et publiée de chaque bassin ; points et poids pour la pluie mesurée (maille 2,5 km) et prévue (10 km) |
| `era5_sols.csv.gz`, `era5_cote.csv.gz` | Humidité des sols ERA5-Land par station ; pression et vent ERA5 sur la côte |
| `pluie_prevue_points.csv.gz`, `cote_prevue_om.csv.gz` | Prévisions réellement émises depuis mars 2024, pour apprendre et évaluer |

## Points d'attention

- **Anticiper, pas constater** : 41 % des jours où le débit dépasse son Q99 à
  J+1/J+2 le dépassaient déjà la veille. L'évaluation juge les débuts de crue.
- **Événements rares** : évaluer par hiver laissé de côté, jamais par tirage
  aléatoire de jours voisins.
- **Pluie à venir** : avant mars 2024, la pluie observée (pas de prévisions
  archivées) ; depuis, la pluie réellement prévue ; le jour même, la pluie
  prévue. Sur deux hivers, apprendre avec les vraies prévisions ne change pas
  encore le résultat de façon mesurable. Essayé et écarté : simuler des erreurs
  de prévision sur les années anciennes (mieux à +24 h, moins bien à +48 h).
- **Hauteurs** : celles antérieures à la référence altimétrique en vigueur sont
  exclues ; date inconnue pour 8 stations, leurs hauteurs sont toutes gardées.
- **Débit attendu** (`predire_debit`) : variation depuis hier et non niveau.
  Réglages choisis sur 2001-2020. Avec les vraies prévisions depuis 2024, sur
  les mêmes jours : erreur de hauteur réduite de 7 % la veille et de 5 % deux
  jours avant quand l'eau monte d'au moins 25 cm.
- **Lire l'écart des jours de montée** : choisis après coup, ils comptent toutes
  les montées non vues ; la hauteur y est donc trop basse en moyenne. Sur les
  montées *prévues*, l'écart moyen est presque nul. Relever toutes les hauteurs
  fausserait ces prévisions sans annoncer une montée de plus.
- **Recalage** (`resultats/prevision_j0/recalage.json`) : probabilités réglées sur
  2001-2020 seulement, les hivers 2024-2025 et 2025-2026 se trompant en sens
  contraire ; marge du débit haut apprise sur les vraies prévisions. Refaire
  les deux (`prevision_j0.py`) si les entrées ou le modèle changent.
- **Journal du suivi** : ne jamais réécrire une prévision passée ; changer
  `VERSION` dans `prevision_du_jour.py` quand la méthode change.

## Essai écarté : pluie moyenne de plusieurs modèles (22/12/2026)

Météo-France, ECMWF, ICON, GFS, KNMI et UKMO (archive Open-Meteo « Previous
Runs »), moyennés à chaque bassin pour l'apprentissage depuis mars 2024 et pour
la prévision. Test du 01/09/2024 au 20/12/2026, mêmes jours que la méthode en
service, marge entre crochets (90 %, rééchantillonnage par semaine) :

- pluie de demain mieux prévue : erreur moyenne de 1,1 mm au lieu de 1,5 ;
- hauteurs, tous jours confondus : erreur réduite de 6 % la veille [3 ; 9] et de
  10 % deux jours avant [6 ; 13] ; fausses montées de 25 cm réduites de 18 et 30 % ;
- montées réelles de 25 cm : aucun gain sûr, ni sur l'erreur ni sur leur nombre
  visible dans la hauteur haute ;
- jours au-dessus du Q99 : pas plus de jours ni de débuts de crue annoncés la
  veille à fausses alertes égales, et hauteurs **moins justes** : erreur de 16,8
  cm au lieu de 15,9 la veille [-5 % ; +18 %], de 19,6 au lieu de 17,5 deux jours
  avant [+3 % ; +19 %].

La moyenne lisse les fortes pluies : au-delà de 15 mm, elle en annonce 4,9 mm de
trop peu contre 3,9 pour Météo-France seul. Non retenu, car moins bon les jours
de crue. À reprendre quand l'archive comptera d'autres hivers.

## Retiré le 16/12/2026

Prévision par analogues (`analogues*.py`, `prevision_analogues.py`,
`rejeu.py`, `synthese_rejeu.py`, `analyse_porteur.py`), base assemblée
(`assembler.py`), nappes (`piezo.py`), vigilance archivée (`vigilance.py`) et
archive des pluies prévues AROME / AROME IFS / PE-AROME
(`archive_pluie_prevue.py`, `archive_pe_arome.py`, `archive_pluie/`) : rien
de ce qui tourne ne les utilisait plus. Tout reste dans l'historique git.
