"""Bassin versant de chaque station, délimité sur le relief IGN, et points de
calcul de la pluie de bassin. À relancer seulement si une station est ajoutée.

  1. Relief : IGN, ELEVATION.ELEVATIONGRIDCOVERAGE (Géoplateforme, WMS raster),
     lu au pas de PAS_M mètres en Lambert-93 sur le département et ses abords.
  2. Écoulement : inondation par priorité depuis la mer et les bords (Barnes et
     al., 2014) : chaque cellule s'écoule vers la voisine d'où l'eau l'atteint au
     plus bas ; les cuvettes sont donc franchies par leur point le plus bas.
  3. Exutoire : la cellule à moins de RAYON_M de la station dont la surface
     drainée s'accorde le mieux avec la surface de bassin publiée (Hub'Eau).
     Au-delà de ECART_MAX d'écart, le script s'arrête : rien n'est écrit.
  4. Points : une maille de MAILLE_OBS_M dans le bassin pour interpoler la pluie
     mesurée ; une grille commune de MAILLE_PREV_M pour la pluie prévue, chaque
     point pesant la part du bassin dont il est le plus proche (une grille
     commune : peu de points à demander au service de prévision).

Sorties : donnees/bassins.csv (surfaces, contrôle), donnees/bassins_points.csv
(code, usage « mesuree » ou « prevue », lat, lon, poids ; somme des poids = 1 aux
arrondis près).
Usage : python bassins.py
"""
from __future__ import annotations

import heapq
import math
import sys
import urllib.parse

import numpy as np
import pandas as pd

from communs import DONNEES, get

WMS = "https://data.geopf.fr/wms-r/wms"
COUCHE = "ELEVATION.ELEVATIONGRIDCOVERAGE"
EMPRISE = (190_000, 6_775_000, 340_000, 6_880_000)  # Lambert-93 : xmin, ymin, xmax, ymax
PAS_M = 75
TUILE = 1000            # cellules par requête
RAYON_M = 600
ECART_MAX = 0.15
MAILLE_OBS_M = 2500
MAILLE_PREV_M = 10000
PART_MIN = 0.1            # maille de prévision négligée sous cette part du bassin

# Lambert-93 (EPSG:2154), ellipsoïde GRS80 : formules de la note IGN NT/G 71.
_E = 0.0818191910428158
_N, _C, _XS, _YS = 0.7256077650532670, 11754255.426096, 700000.0, 12655612.049876
_L0 = math.radians(3)


def vers_l93(lat: float, lon: float) -> tuple[float, float]:
    p, la = math.radians(lat), math.radians(lon)
    iso = math.atanh(math.sin(p)) - _E * math.atanh(_E * math.sin(p))
    r, g = _C * math.exp(-_N * iso), _N * (la - _L0)
    return _XS + r * math.sin(g), _YS - r * math.cos(g)


def depuis_l93(x: float, y: float) -> tuple[float, float]:
    r, g = math.hypot(x - _XS, y - _YS), math.atan((x - _XS) / (_YS - y))
    iso = -math.log(abs(r / _C)) / _N
    p = 2 * math.atan(math.exp(iso)) - math.pi / 2
    for _ in range(12):
        s = _E * math.sin(p)
        p = 2 * math.atan(((1 + s) / (1 - s)) ** (_E / 2) * math.exp(iso)) - math.pi / 2
    return math.degrees(p), math.degrees(_L0 + g / _N)


def relief() -> np.ndarray:
    """Altitudes (m), ligne 0 au nord ; NaN hors couverture."""
    x0, y0, x1, y1 = EMPRISE
    nx, ny = (x1 - x0) // PAS_M, (y1 - y0) // PAS_M
    z = np.full((ny, nx), np.nan, dtype=np.float32)
    for j in range(0, ny, TUILE):
        for i in range(0, nx, TUILE):
            w, h = min(TUILE, nx - i), min(TUILE, ny - j)
            bbox = (x0 + i * PAS_M, y1 - (j + h) * PAS_M, x0 + (i + w) * PAS_M, y1 - j * PAS_M)
            q = urllib.parse.urlencode({
                "service": "WMS", "version": "1.3.0", "request": "GetMap", "layers": COUCHE, "styles": "",
                "crs": "EPSG:2154", "bbox": ",".join(map(str, bbox)), "width": w, "height": h,
                "format": "image/x-bil;bits=32"})
            b = get(f"{WMS}?{q}", delai=120)
            if len(b) != 4 * w * h:
                sys.exit(f"Relief IGN illisible ({len(b)} octets au lieu de {4 * w * h}) : rien n'est écrit.")
            z[j:j + h, i:i + w] = np.frombuffer(b, "<f4").reshape(h, w)
    z[(z < -50) | (z > 1000)] = np.nan
    return z


def ecoulement(z: np.ndarray) -> tuple[np.ndarray, list[int]]:
    """Cellule aval de chaque cellule (−1 à la mer et aux bords) et ordre d'inondation (aval d'abord)."""
    ny, nx = z.shape
    mer = ~(z > 0)  # mer, estran et cellules sans altitude
    zl = np.where(mer, 0.0, z).ravel().tolist()
    aval = [-2] * (nx * ny)
    tas = []
    bord = mer.copy()
    bord[0, :] = bord[-1, :] = bord[:, 0] = bord[:, -1] = True
    for c in np.flatnonzero(bord.ravel()).tolist():
        aval[c] = -1
        tas.append((zl[c], c))
    heapq.heapify(tas)
    voisins = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]
    ordre = []
    while tas:
        h, c = heapq.heappop(tas)
        ordre.append(c)
        j, i = divmod(c, nx)
        for dj, di in voisins:
            a, b = j + dj, i + di
            if 0 <= a < ny and 0 <= b < nx:
                v = a * nx + b
                if aval[v] == -2:
                    aval[v] = c
                    heapq.heappush(tas, (max(h, zl[v]), v))
    return np.array(aval), ordre


def surfaces(aval: np.ndarray, ordre: list[int]) -> np.ndarray:
    """Nombre de cellules drainées par chaque cellule."""
    n = [1] * len(aval)
    av = aval.tolist()
    for c in reversed(ordre):
        if av[c] >= 0:
            n[av[c]] += n[c]
    return np.array(n)


def amont(aval: np.ndarray, ordre: list[int], exutoire: int) -> np.ndarray:
    dedans = np.zeros(len(aval), bool)
    dedans[exutoire] = True
    av = aval.tolist()
    for c in ordre:
        if av[c] >= 0 and dedans[av[c]]:
            dedans[c] = True
    return np.flatnonzero(dedans)


def points_du_bassin(x: np.ndarray, y: np.ndarray, maille: float, dedans: bool) -> list[tuple[float, float, float]]:
    """(lat, lon, poids) : cellules regroupées par maille ; au centre de gravité du morceau
    de bassin (dedans) ou au centre de la maille commune à tous les bassins."""
    g = pd.DataFrame({"i": np.floor(x / maille), "j": np.floor(y / maille), "x": x, "y": y})
    out = []
    for (i, j), m in g.groupby(["i", "j"]):
        px, py = (m["x"].mean(), m["y"].mean()) if dedans else ((i + 0.5) * maille, (j + 0.5) * maille)
        lat, lon = depuis_l93(px, py)
        out.append((round(lat, 4), round(lon, 4), len(m) / len(g)))
    if not dedans:
        out = [p for p in out if p[2] >= PART_MIN] or [max(out, key=lambda p: p[2])]
    total = sum(p[2] for p in out)
    return [(a, o, round(p / total, 4)) for a, o, p in out]


def main() -> None:
    fiches = pd.read_csv(DONNEES / "stations_ml.csv", dtype={"code": str})
    z = relief()
    aval, ordre = ecoulement(z)
    n = surfaces(aval, ordre)
    ny, nx = z.shape
    x0, _, _, y1 = EMPRISE
    km2 = PAS_M ** 2 / 1e6
    bilan, points, refus = [], [], []
    for _, f in fiches.iterrows():
        x, y = vers_l93(f["lat"], f["lon"])
        ci, cj = int((x - x0) // PAS_M), int((y1 - y) // PAS_M)
        r = RAYON_M // PAS_M
        choix = []
        for j in range(cj - r, cj + r + 1):
            for i in range(ci - r, ci + r + 1):
                d = math.hypot(i - ci, j - cj) * PAS_M
                if d <= RAYON_M:
                    c = j * nx + i
                    choix.append((abs(math.log(n[c] * km2 / f["surface_bv_km2"])) + 0.05 * d / RAYON_M, c, d))
        _, c, d = min(choix)
        s = n[c] * km2
        ecart = s / f["surface_bv_km2"] - 1
        cel = amont(aval, ordre, c)
        X, Y = x0 + (cel % nx + 0.5) * PAS_M, y1 - (cel // nx + 0.5) * PAS_M
        clat, clon = depuis_l93(float(X.mean()), float(Y.mean()))
        bilan.append({"code": f["code"], "nom": f["nom"], "surface_publiee_km2": f["surface_bv_km2"],
                      "surface_calculee_km2": round(float(s), 1), "ecart_pct": round(100 * float(ecart), 1),
                      "decalage_exutoire_m": round(d), "centre_lat": round(clat, 4), "centre_lon": round(clon, 4)})
        print(bilan[-1], flush=True)
        if abs(ecart) > ECART_MAX:
            refus.append(f["code"])
        for usage, maille, dedans in (("mesuree", MAILLE_OBS_M, True), ("prevue", MAILLE_PREV_M, False)):
            points += [(f["code"], usage, *p) for p in points_du_bassin(X, Y, maille, dedans)]
    if refus:
        sys.exit(f"Surface calculée trop éloignée de la surface publiée pour {refus} : rien n'est écrit.")
    pd.DataFrame(bilan).to_csv(DONNEES / "bassins.csv", index=False, lineterminator="\n")
    p = pd.DataFrame(points, columns=["code", "usage", "lat", "lon", "poids"])
    p.to_csv(DONNEES / "bassins_points.csv", index=False, lineterminator="\n")
    print(p.groupby("usage").size().to_dict(), "points ;", len(p[p.usage == "prevue"].drop_duplicates(["lat", "lon"])), "points de prévision distincts")


if __name__ == "__main__":
    main()
