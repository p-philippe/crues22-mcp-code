"""Pluie horaire mesurée par Météo-France, moyenne de chaque bassin, pour la
prévision heure par heure (prevision_horaire.py).

Source : « Données climatologiques de base - horaires » (Météo-France,
data.gouv.fr, Licence Ouverte), un fichier par département et par période,
mis à jour chaque jour. Postes retenus : pluviomètres en service, lus aussi
en temps réel par le connecteur (API Package Observations) ; ceux d'EDF,
absents du temps réel, sont écartés pour que les entrées soient les mêmes à
l'apprentissage et en service.

Pluie d'un bassin pour une heure : pour chaque point du bassin (bassins.py,
maille 2,5 km), les 8 postes les plus proches à moins de 25 km (les 2 plus
proches à défaut), inverse du carré de la distance, renormalisé chaque heure
sur les postes qui ont mesuré ; puis moyenne des points pondérée par leur
poids, si au moins la moitié (en poids) a une valeur. Même calcul dans
lib/prevision_horaire.js.

Les fichiers bruts vont dans ml/brut/ (non versionné).
"""
from __future__ import annotations

import io
import json
import math

import numpy as np
import pandas as pd

from communs import BRUT, DONNEES, get

DEPARTEMENTS = ["22"]
JEU = "6569b4473bedf2e7abad3b72"  # Données climatologiques de base - horaires
DEBUT = "2005"
RAYON_KM = 25
VOISINS = 8
PLUIE_MAX_MM_H = 150


def _km(la1, lo1, la2, lo2):
    return np.hypot((la1 - la2) * 111.2, (lo1 - lo2) * 111.2 * math.cos(math.radians(48.4)))


def fichiers() -> list[str]:
    urls = []
    for page in range(1, 6):
        d = json.loads(get(f"https://www.data.gouv.fr/api/2/datasets/{JEU}/resources/?page={page}&page_size=100"))
        for r in d.get("data", []):
            t = r["title"]
            for dep in DEPARTEMENTS:
                if f"departement_{dep}_periode_" in t and t.split("_periode_")[1][:4] >= "2000":
                    urls.append(r["url"])
        if not d.get("next_page"):
            break
    return urls


def telecharger() -> pd.DataFrame:
    BRUT.mkdir(parents=True, exist_ok=True)
    blocs = []
    for url in fichiers():
        chemin = BRUT / url.rsplit("/", 1)[1]
        if not chemin.exists():
            chemin.write_bytes(get(url, delai=600))
        d = pd.read_csv(chemin, sep=";", usecols=["NUM_POSTE", "NOM_USUEL", "LAT", "LON", "AAAAMMJJHH", "RR1"], dtype={"AAAAMMJJHH": str})
        blocs.append(d[(d.AAAAMMJJHH >= DEBUT) & d.RR1.notna()])
    d = pd.concat(blocs)
    d["t"] = pd.to_datetime(d.AAAAMMJJHH, format="%Y%m%d%H", utc=True)
    return d


_CACHE: dict = {}


def mesures() -> tuple[pd.DataFrame, pd.DataFrame]:
    """(postes retenus, pluie heure × poste en mm, heure de fin de cumul)."""
    if "m" in _CACHE:
        return _CACHE["m"]
    d = telecharger()
    P = d.groupby("NUM_POSTE").agg(nom=("NOM_USUEL", "first"), lat=("LAT", "first"), lon=("LON", "first"), fin=("t", "max"))
    recent = d["t"].max() - pd.Timedelta(days=30)
    P = P[~P.nom.str.contains("EDF") & (P.fin >= recent)]
    d = d[d.NUM_POSTE.isin(P.index)]
    R = d.pivot_table(index="t", columns="NUM_POSTE", values="RR1", aggfunc="first")
    R = R.reindex(pd.date_range(R.index.min(), R.index.max(), freq="h"))
    R = R.where((R >= 0) & (R <= PLUIE_MAX_MM_H))
    _CACHE["m"] = (P, R)
    return P, R


def postes_temps_reel() -> dict:
    P, _ = mesures()
    return {str(i): {"nom": p.nom, "lat": round(float(p.lat), 5), "lon": round(float(p.lon), 5)} for i, p in P.iterrows()}


def poids_bassins() -> dict[str, list]:
    """Par station : [[poids du point, [[poste, poids IDW], ...]], ...]."""
    P, _ = mesures()
    B = pd.read_csv(DONNEES / "bassins_points.csv")
    B = B[B.usage == "mesuree"]
    ids = P.index.values; la = P.lat.values; lo = P.lon.values
    out = {}
    for code, g in B.groupby("code"):
        pts = []
        for _, p in g.iterrows():
            dist = _km(p.lat, p.lon, la, lo)
            idx = np.argsort(dist, kind="stable")[:VOISINS]
            idx = idx[dist[idx] < RAYON_KM]
            if not len(idx):
                idx = np.argsort(dist, kind="stable")[:2]
            pts.append([round(float(p.poids), 6), [[str(ids[i]), round(1 / max(dist[i], 1.0) ** 2, 6)] for i in idx]])
        out[code] = pts
    return out


def pluie_bassins(index=None) -> pd.DataFrame:
    """Pluie horaire moyenne de chaque bassin (mm), même calcul que le connecteur."""
    _, R = mesures()
    cols = {str(c): i for i, c in enumerate(R.columns)}
    V = R.values; dispo = ~np.isnan(V); V0 = np.nan_to_num(V)
    out = {}
    for code, pts in poids_bassins().items():
        num = np.zeros(len(R)); den = np.zeros(len(R)); total = 0.0
        for poids, postes in pts:
            total += poids
            w = np.zeros(len(cols))
            for pid, wi in postes: w[cols[pid]] = wi
            a = dispo * w; s = a.sum(1)
            val = (V0 * a).sum(1) / np.where(s > 0, s, np.nan)
            ok = ~np.isnan(val)
            num[ok] += poids * val[ok]; den[ok] += poids
        out[code] = np.where(den > 0.5 * total, num / np.maximum(den, 1e-9), np.nan)
    D = pd.DataFrame(out, index=R.index)
    return D if index is None else D.reindex(index)


def poids_prevus(cibles) -> tuple[dict, list]:
    """Points de pluie prévue (maille 10 km) des bassins cibles : indices et poids, liste des points."""
    B = pd.read_csv(DONNEES / "bassins_points.csv")
    B = B[(B.usage == "prevue") & B.code.isin(cibles)]
    # Points dans l'ordre des stations cibles : ceux des premières gardent les premiers indices.
    rang = {c: i for i, c in enumerate(cibles)}
    B = B.assign(_r=B.code.map(rang)).sort_values("_r", kind="stable")
    points = []; cle = {}
    for la, lo in zip(B.lat, B.lon):
        k = (round(la, 4), round(lo, 4))
        if k not in cle:
            cle[k] = len(points); points.append([k[0], k[1]])
    out = {code: [[cle[(round(la, 4), round(lo, 4))], round(float(w), 6)] for la, lo, w in zip(g.lat, g.lon, g.poids)]
           for code, g in B.groupby("code")}
    return out, points
