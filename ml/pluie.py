"""Pluie journalière autour de chaque station, à partir des postes Météo-France.

Source : « Données climatologiques de base - quotidiennes » (Météo-France,
data.gouv.fr, licence ouverte), fichiers par département. Départements lus :
22 et ses voisins 29, 35, 56 (bassins à cheval, postes proches des limites).

RR (mm) : pluie de 06 h UTC le jour J à 06 h UTC le jour J+1, affectée au
jour J (convention Météo-France). La prévision en tient compte (cumuls 06 h → 06 h).

Pluie en un point : moyenne pondérée par l'inverse du carré de la distance des
8 postes les plus proches à moins de RAYON_KM ayant une mesure ce jour-là.
  - rr_mm         au point de la station hydrométrique ;
  - rr_bassin_mm  moyenne sur le bassin versant (points de bassins.py).

Qualité (code QRR, descriptif Météo-France des champs RR-T-Vent) : 9 filtrée
(contrôles de premier niveau seulement), 1 validée, 0 protégée, 2 douteuse en
cours de vérification. Les relevés douteux (2) sont écartés et comptés ; la part
de la pluie estimée qui vient de relevés seulement filtrés (9) est gardée
(part_filtree) pour pouvoir filtrer ou pondérer à l'usage.

Sorties : ml/donnees/postes_pluie.csv, ml/donnees/pluie_stations.csv.gz.
"""
from __future__ import annotations

import re
import sys
import warnings

import numpy as np
import pandas as pd

from communs import BRUT, DONNEES, distance_km, ecrire_csv_gz, get, get_json, lire_gz_texte, stations

JEU_QUOTIDIEN = "6569b51ae64326786e4e8e1a"
DEPARTEMENTS = ("22", "29", "35", "56")
DEBUT = "1970-01-01"
RAYON_KM = 25.0
POSTES_MAX = 8
# Emprise du 22 élargie d'environ 25 km : postes utiles aux bassins du département.
EMPRISE = {"lat": (47.95, 49.0), "lon": (-4.0, -1.6)}
MOTIF = re.compile(r"/Q_(\d{2})_(?:previous-|latest-)?(\d{4})-(\d{4})_RR-T-Vent\.csv\.gz$")


def fichiers() -> list[tuple[str, str]]:
    """URL des fichiers quotidiens RR-T-Vent des départements voulus, depuis 1950."""
    jeu = get_json(f"https://www.data.gouv.fr/api/1/datasets/{JEU_QUOTIDIEN}/", delai=120)
    out = []
    for r in jeu["resources"]:
        m = MOTIF.search(r["url"])
        if m and m.group(1) in DEPARTEMENTS and int(m.group(3)) >= 1970:
            out.append((m.group(1), r["url"]))
    manquants = set(DEPARTEMENTS) - {d for d, _ in out}
    if manquants:
        sys.exit(f"Fichiers introuvables pour les départements {sorted(manquants)} : "
                 "le format du jeu Météo-France a changé, rien n'est écrit.")
    return out


def lire(url: str) -> pd.DataFrame:
    BRUT.mkdir(parents=True, exist_ok=True)
    cache = BRUT / url.rsplit("/", 1)[1]
    if not cache.exists():
        cache.write_bytes(get(url, delai=600))
    df = pd.read_csv(lire_gz_texte(cache.read_bytes()), sep=";",
                     usecols=["NUM_POSTE", "NOM_USUEL", "LAT", "LON", "ALTI", "AAAAMMJJ", "RR", "QRR"],
                     dtype={"NUM_POSTE": str, "AAAAMMJJ": str})
    df = df[df["LAT"].between(*EMPRISE["lat"]) & df["LON"].between(*EMPRISE["lon"])]
    df["date"] = pd.to_datetime(df["AAAAMMJJ"], format="%Y%m%d").dt.strftime("%Y-%m-%d")
    return df[(df["date"] >= DEBUT) & df["RR"].notna()]


def pluie_station(m: np.ndarray, filtree: np.ndarray, km: np.ndarray) -> dict:
    """Pluie d'une station à partir des postes triés par distance croissante.

    m : relevés (jours × postes, NaN si absent ou douteux) ; filtree : booléens,
    relevé seulement filtré (QRR 9) ; km : distance de chaque poste.
    Chaque jour, les POSTES_MAX postes disponibles les plus proches, pondérés par
    l'inverse du carré de la distance (1 km au moins).
    """
    w = 1.0 / np.maximum(km, 1.0) ** 2
    dispo = ~np.isnan(m)
    garde = dispo & (np.cumsum(dispo, axis=1) <= POSTES_MAX)
    poids = np.where(garde, w, 0.0)
    somme = poids.sum(axis=1)
    with np.errstate(invalid="ignore", divide="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # jours sans aucun poste : NaN voulu
        pluie = np.where(somme > 0, (np.where(garde, m, 0.0) * poids).sum(axis=1) / somme, np.nan)
        part = np.where(somme > 0, (np.where(garde & filtree, poids, 0.0)).sum(axis=1) / somme, np.nan)
        dist_moy = np.nanmean(np.where(garde, km, np.nan), axis=1)
    return {"rr_mm": np.round(pluie, 2), "n_postes": garde.sum(axis=1),
            "dist_moy_km": np.round(dist_moy, 1), "part_filtree": np.round(part, 2)}


def points_bassin(usage: str) -> dict[str, pd.DataFrame]:
    """Points (lat, lon, poids) du bassin de chaque station (bassins.py)."""
    p = pd.read_csv(DONNEES / "bassins_points.csv", dtype={"code": str})
    return {c: g[["lat", "lon", "poids"]].reset_index(drop=True) for c, g in p[p["usage"] == usage].groupby("code")}


def pluie_bassin(rr: pd.DataFrame, postes: pd.DataFrame, points: pd.DataFrame) -> np.ndarray:
    """Pluie moyenne sur le bassin : interpolation de la station (pluie_station) refaite en
    chaque point du bassin, puis moyenne pondérée par la part du bassin de chaque point.

    rr : relevés (jours × postes, colonnes = numéro de poste) ; postes : poste, lat, lon.
    NaN si un point n'a aucun poste ce jour-là."""
    total = np.zeros(len(rr))
    for lat, lon, poids in points.itertuples(index=False):
        km = np.array([distance_km(lat, lon, a, o) for a, o in zip(postes["lat"], postes["lon"])])
        ordre = [i for i in np.argsort(km, kind="stable") if km[i] <= RAYON_KM]
        m = rr[postes["poste"].iloc[ordre]].to_numpy()
        total += poids * pluie_station(m, np.zeros(m.shape, bool), km[ordre])["rr_mm"]
    return np.round(total / points["poids"].sum(), 2)


def main() -> None:
    brut = pd.concat([lire(u) for _, u in fichiers()], ignore_index=True)
    brut = brut.drop_duplicates(["NUM_POSTE", "date"], keep="last")
    douteux = brut["QRR"] == 2
    print(f"{int(douteux.sum())} relevés douteux (QRR 2) écartés sur {len(brut)}")
    brut = brut[~douteux]
    postes = (brut.groupby("NUM_POSTE")
              .agg(nom=("NOM_USUEL", "last"), lat=("LAT", "last"), lon=("LON", "last"),
                   alti=("ALTI", "last"), debut=("date", "min"), fin=("date", "max"), jours=("RR", "size"),
                   jours_filtres=("QRR", lambda q: int((q == 9).sum())))
              .reset_index().rename(columns={"NUM_POSTE": "poste"}))
    DONNEES.mkdir(parents=True, exist_ok=True)
    postes.to_csv(DONNEES / "postes_pluie.csv", index=False, lineterminator="\n")
    print(f"{len(postes)} postes pluviométriques dans l'emprise, {len(brut)} relevés journaliers")

    rr = brut.pivot(index="date", columns="NUM_POSTE", values="RR").sort_index()
    qrr = brut.pivot(index="date", columns="NUM_POSTE", values="QRR").reindex(index=rr.index, columns=rr.columns)
    tables = []
    bassins = points_bassin("mesuree")
    for code, st in stations().items():
        d = postes.assign(km=[distance_km(st["lat"], st["lon"], a, o) for a, o in zip(postes["lat"], postes["lon"])])
        proches = d[d["km"] <= RAYON_KM].sort_values("km")
        if proches.empty:
            sys.exit(f"Aucun poste à moins de {RAYON_KM} km de {code} : rien n'est écrit.")
        p = pluie_station(rr[proches["poste"]].to_numpy(), (qrr[proches["poste"]] == 9).to_numpy(),
                          proches["km"].to_numpy())
        if code not in bassins:
            sys.exit(f"Bassin de {code} absent de bassins_points.csv : lancer bassins.py. Rien n'est écrit.")
        p["rr_bassin_mm"] = pluie_bassin(rr, postes, bassins[code])
        tables.append(pd.DataFrame({"code": code, "date": rr.index, **p}).dropna(subset=["rr_mm"]))
        print(f"{code} {st['nom']}: {len(proches)} postes à moins de {RAYON_KM:.0f} km")
    tout = pd.concat(tables, ignore_index=True)
    chemin = ecrire_csv_gz(tout, "pluie_stations.csv.gz")
    print(f"→ {chemin} ({len(tout)} lignes)")


if __name__ == "__main__":
    main()
