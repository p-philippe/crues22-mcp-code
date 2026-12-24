"""Séries hydrométriques journalières élaborées (Hub'Eau obs_elab) des stations suivies.

Grandeurs : HIXnJ (hauteur instantanée maximale du jour, mm), QIXnJ (débit
instantané maximal du jour, l/s), QmnJ (débit moyen journalier, l/s).
Sorties : ml/donnees/hydro_journalier.csv.gz, une ligne par station et par
jour, hauteurs en m, débits en m3/s ; ml/donnees/stations_ml.csv,
caractéristiques fixes des stations (surface du bassin versant, premier seuil).

Qualité gardée pour chaque grandeur (filtrage au moment de l'usage, pas ici) :
qualification (12 douteuse, 16 non qualifiée, 20 bonne), statut (4 brute,
12 pré-validée, 16 validée), méthode (8 calculée, 10 expertisée…), et, pour le
débit maximal, la date de production de la valeur : l'archive est révisée,
la date de première diffusion n'est pas connue.

Une hauteur antérieure à la référence altimétrique en vigueur de l'échelle est
gardée mais marquée (h_avant_reference = 1) : elle n'est pas comparable aux
seuils actuels.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import pandas as pd

from communs import DONNEES, ecrire_csv_gz, get_json, hubeau_tout, stations

OBS_ELAB = "https://hubeau.eaufrance.fr/api/v2/hydrometrie/obs_elab"
REFERENTIEL = "https://hubeau.eaufrance.fr/api/v2/hydrometrie/referentiel"
GRANDEURS = {"HIXnJ": ("h_max_m", 1000.0), "QIXnJ": ("q_max_m3s", 1000.0), "QmnJ": ("q_moy_m3s", 1000.0)}


def serie(code: str, grandeur: str) -> pd.DataFrame:
    url = (f"{OBS_ELAB}?code_entite={code}&grandeur_hydro_elab={grandeur}&size=20000&sort=asc"
           "&fields=date_obs_elab,resultat_obs_elab,code_qualification,code_statut,code_methode,date_prod")
    lignes = hubeau_tout(url)
    col, div = GRANDEURS[grandeur]
    df = pd.DataFrame(lignes)
    if df.empty:
        return pd.DataFrame(columns=["date", col, f"qualif_{col}", f"statut_{col}", f"methode_{col}"])
    df = df.rename(columns={"date_obs_elab": "date", "resultat_obs_elab": col,
                            "code_qualification": f"qualif_{col}", "code_statut": f"statut_{col}",
                            "code_methode": f"methode_{col}", "date_prod": f"date_prod_{col}"})
    df[col] = df[col] / div
    garde = ["date", col, f"qualif_{col}", f"statut_{col}", f"methode_{col}"]
    if col == "q_max_m3s":
        df[f"date_prod_{col}"] = df[f"date_prod_{col}"].str[:10]
        garde.append(f"date_prod_{col}")
    return df[garde]


def fiche_station(code: str, st: dict) -> dict:
    """Caractéristiques fixes : surface du bassin versant au droit du site (Hub'Eau)."""
    site = get_json(f"{REFERENTIEL}/sites?code_site={code[:8]}&format=json")["data"]
    return {
        "code": code, "nom": st["nom"], "cours_eau": st["cours_eau"], "bassin": st["bassin"],
        "lat": st["lat"], "lon": st["lon"],
        "surface_bv_km2": site[0].get("surface_bv") if site else None,
        "reference_altimetrique_depuis": st["reference_altimetrique_depuis"],
        "premier_seuil_m": st["premier_seuil_m"],
    }


def station(item: tuple[str, dict]) -> tuple[dict, pd.DataFrame]:
    code, st = item
    fiche = fiche_station(code, st)
    parts = [serie(code, g) for g in GRANDEURS]
    df = parts[0]
    for p in parts[1:]:
        df = df.merge(p, on="date", how="outer")
    df.insert(0, "code", code)
    ref = st["reference_altimetrique_depuis"]
    df["h_avant_reference"] = (df["date"] < ref).astype(int) if ref else 0
    print(f"{code} {st['nom']}: {len(df)} jours, {df['date'].min()} → {df['date'].max()}", flush=True)
    return fiche, df.sort_values("date")


def main() -> None:
    # Quatre stations à la fois : Hub'Eau met 5 à 7 s par série.
    with ThreadPoolExecutor(max_workers=4) as pool:
        resultats = list(pool.map(station, stations().items()))
    fiches = [f for f, _ in resultats]
    tables = [t for _, t in resultats]
    pd.DataFrame(fiches).to_csv(DONNEES / "stations_ml.csv", index=False, lineterminator="\n")
    tout = pd.concat(tables, ignore_index=True)
    chemin = ecrire_csv_gz(tout, "hydro_journalier.csv.gz")
    print(f"→ {chemin} ({len(tout)} lignes)")


if __name__ == "__main__":
    main()
