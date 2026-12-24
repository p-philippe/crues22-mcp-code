"""Réanalyse ERA5 / ERA5-Land (Open-Meteo, archive historique, sans clé) :
humidité des sols à chaque station et pression / vent sur la côte.

  - sols : humidité volumique moyenne du jour (m³/m³) dans les couches
    0-7 cm, 28-100 cm et 0-100 cm, au point de grille ERA5-Land (~9 km) de
    la station. Indicateur de saturation des sols, complément des indices de
    pluie antérieure.
  - côte : trois points (Trégor, baie de Saint-Brieuc, Rance-Émeraude),
    pression minimale au niveau de la mer du jour (hPa), vent moyen maximal
    (km/h) et direction dominante. Servent à approcher la surcote (baromètre
    inverse : 1 hPa de moins ≈ 1 cm d'eau de plus ; vent de mer).

En exploitation, les mêmes grandeurs viennent des prévisions Open-Meteo.
Sorties : donnees/era5_sols.csv.gz, donnees/era5_cote.csv.gz.

Stockage : les deux fichiers sont versionnés dans le dépôt (publiés par la
tâche « Base d'apprentissage ») et gardent tout l'historique depuis 1972 ;
chaque version reste récupérable dans l'historique git.

Mise à jour : Open-Meteo compte une requête comme autant d'appels que de
lieux × tranches de 2 semaines (quota gratuit : 600 par minute, 5 000 par
heure, 10 000 par jour). Tout relire de 1972 à hier en une fois (≈ 44 000
appels) est refusé (HTTP 429). Le script procède donc ainsi :
  1. ajoute seulement les jours manquants, du lendemain du dernier jour
     renseigné jusqu'à hier (un mois : ≈ 90 appels) ;
  2. si l'historique a des trous (fichier perdu, nouvelle station…), les
     comble par tranches de 4 ans, des plus récentes aux plus anciennes,
     une requête par minute, dans la limite de --budget appels par exécution.
     Le budget épuisé ou un refus du serveur arrête proprement le comblement ;
     ce qui est lu est gardé et l'exécution suivante reprend où elle s'est
     arrêtée (reconstruction totale : une dizaine d'exécutions, sur 5 jours).
Pour tout relire, supprimer les fichiers.
Usage : python meteo_era5.py [--fin AAAA-MM-JJ] [--budget 4500]
"""
from __future__ import annotations

import argparse
import json
import math
import time
import urllib.parse
from datetime import date, timedelta

import pandas as pd

from communs import DONNEES, ecrire_csv_gz, get

URL = "https://archive-api.open-meteo.com/v1/archive"
COTE = {
    "tregor": (48.82, -3.45),
    "saint_brieuc": (48.60, -2.75),
    "emeraude": (48.65, -2.10),
}
SOLS = ["soil_moisture_0_to_7cm_mean", "soil_moisture_28_to_100cm_mean", "soil_moisture_0_to_100cm_mean"]
VENT = ["pressure_msl_min", "wind_speed_10m_max", "wind_direction_10m_dominant"]
ORIGINE = "1972-01-01"
TRANCHE_ANS = 4
LOT = 5
PAUSE_S = 65
COMPLET = 0.95  # part des jours renseignés pour tenir une tranche pour complète


def lire(lats, lons, variables, debut, fin) -> list[dict]:
    q = urllib.parse.urlencode({
        "latitude": ",".join(f"{x:.4f}" for x in lats),
        "longitude": ",".join(f"{x:.4f}" for x in lons),
        "start_date": debut, "end_date": fin, "daily": ",".join(variables), "timezone": "UTC",
    })
    r = json.loads(get(f"{URL}?{q}", delai=180))
    return r if isinstance(r, list) else [r]


def cout(n_lieux: int, debut: str, fin: str) -> int:
    """Appels décomptés par Open-Meteo (≤ 10 variables) : lieux × tranches de 14 jours."""
    jours = (date.fromisoformat(fin) - date.fromisoformat(debut)).days + 1
    return n_lieux * math.ceil(jours / 14)


def tranches(fin: str) -> list[tuple[str, str]]:
    """Fenêtres de TRANCHE_ANS ans de l'origine à `fin`, la plus récente d'abord."""
    out, a = [], date.fromisoformat(ORIGINE).year
    while a <= date.fromisoformat(fin).year:
        d, f = date(a, 1, 1), min(date(a + TRANCHE_ANS - 1, 12, 31), date.fromisoformat(fin))
        out.append((d.isoformat(), f.isoformat()))
        a += TRANCHE_ANS
    return out[::-1]


class Budget:
    def __init__(self, n: int):
        self.reste, self.arret = n, None


def mettre_a_jour(fichier, cle: str, lieux: dict, variables: list[str], renom: dict,
                  fin: str, budget: Budget) -> pd.DataFrame:
    """Relecture des derniers jours puis comblement des trous, dans le budget."""
    temoin = renom[variables[0]]
    vieux = pd.read_csv(fichier, dtype={cle: str}) if fichier.exists() else pd.DataFrame(columns=[cle, "date"])
    neufs: list[pd.DataFrame] = []

    def requete(noms: list[str], debut: str, fin_: str) -> bool:
        c = cout(len(noms), debut, fin_)
        if budget.arret or c > budget.reste:
            budget.arret = budget.arret or f"budget de {c} appels non disponible ({budget.reste} restants)"
            return False
        try:
            rep = lire([lieux[n][0] for n in noms], [lieux[n][1] for n in noms], variables, debut, fin_)
        except RuntimeError as e:
            budget.arret = str(e)
            return False
        budget.reste -= c
        for n, r in zip(noms, rep):
            d = pd.DataFrame(r["daily"]).rename(columns={"time": "date", **renom})
            d.insert(0, cle, n)
            neufs.append(d)
        return True

    # 1. Jours manquants depuis le dernier jour renseigné de chaque lieu jusqu'à `fin`.
    #    (Les jours qu'Open-Meteo n'a pas encore rendus arrivent vides : ils ne comptent
    #    pas comme renseignés et sont redemandés à l'exécution suivante.)
    dernier = vieux.dropna(subset=[temoin]).groupby(cle)["date"].max() if len(vieux) else pd.Series(dtype=str)
    a_completer: dict[str, list[str]] = {}
    for n in lieux:
        if n in dernier.index and dernier[n] < fin:
            debut = (date.fromisoformat(dernier[n]) + timedelta(days=1)).isoformat()
            a_completer.setdefault(debut, []).append(n)
    for debut, noms in sorted(a_completer.items()):
        for i in range(0, len(noms), LOT):
            requete(noms[i:i + LOT], debut, fin)
    # 2. Trous de l'historique, tranche par tranche, la plus récente d'abord.
    for d, f in tranches(fin):
        attendu = (date.fromisoformat(f) - date.fromisoformat(d)).days + 1
        dans = vieux[(vieux["date"] >= d) & (vieux["date"] <= f)]
        n_ok = dans.dropna(subset=[temoin]).groupby(cle).size() if len(dans) else pd.Series(dtype=int)
        manque = [n for n in lieux if n_ok.get(n, 0) < COMPLET * attendu]
        for i in range(0, len(manque), LOT):
            if budget.arret:
                break
            time.sleep(PAUSE_S)  # quota par minute
            requete(manque[i:i + LOT], d, f)
    if not neufs:
        return vieux
    tout = pd.concat([vieux, *neufs], ignore_index=True)
    tout = tout.drop_duplicates(subset=[cle, "date"], keep="last").sort_values([cle, "date"])
    return tout


def resume(df: pd.DataFrame, cle: str, temoin: str) -> str:
    ok = df.dropna(subset=[temoin])
    return f"{len(ok)} jours renseignés, {ok[cle].nunique()} lieux, du {ok['date'].min()} au {ok['date'].max()}"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fin", default=(date.today() - timedelta(days=1)).isoformat())
    ap.add_argument("--budget", type=int, default=4500, help="appels Open-Meteo au plus par exécution")
    a = ap.parse_args()
    budget = Budget(a.budget)
    st = pd.read_csv(DONNEES / "stations_ml.csv", dtype={"code": str})
    lieux_sols = {r.code: (r.lat, r.lon) for r in st.itertuples()}
    renom_sols = {v: v.replace("soil_moisture_", "sm_").replace("cm_mean", "") for v in SOLS}
    renom_cote = {"pressure_msl_min": "pmer_min_hpa", "wind_speed_10m_max": "vent_max_kmh",
                  "wind_direction_10m_dominant": "vent_dir_deg"}
    f_sols, f_cote = DONNEES / "era5_sols.csv.gz", DONNEES / "era5_cote.csv.gz"
    sols = mettre_a_jour(f_sols, "code", lieux_sols, SOLS, renom_sols, a.fin, budget)
    ecrire_csv_gz(sols, f_sols)
    cote = mettre_a_jour(f_cote, "point", COTE, VENT, renom_cote, a.fin, budget)
    ecrire_csv_gz(cote, f_cote)
    print("Sols :", resume(sols, "code", "sm_0_to_100"))
    print("Côte :", resume(cote, "point", "pmer_min_hpa"))
    print(f"Appels Open-Meteo utilisés : {a.budget - budget.reste}")
    if budget.arret:
        print(f"Comblement interrompu ({budget.arret}) : il reprendra à la prochaine exécution.")


if __name__ == "__main__":
    main()
