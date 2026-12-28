"""Hauteurs d'eau instantanées des 27 stations, pour la prévision heure par heure
(prevision_horaire.py).

Fichier : donnees/hauteurs_instantanees.csv.gz (code, date UTC à la minute,
h_mm). Origine :
  - 2005 → 27/12/2026 : HydroPortail (hydro.eaufrance.fr, hauteur instantanée).
    Fichier absent de cette copie publique : à constituer soi-même ;
  - ensuite : Hub'Eau (API officielle, observations temps réel, profondeur
    d'un mois), chaque mois par la tâche « Base d'apprentissage » : seules les
    mesures postérieures à la dernière gardée sont ajoutées. Un mois manqué
    laisse un trou (signalé), jamais comblé par une estimation.

Hauteurs antérieures à la référence altimétrique en vigueur (stations_ml.csv)
écartées à la lecture, comme pour le modèle journalier.

Usage : python hauteurs_horaires.py   (mise à jour Hub'Eau)
"""
from __future__ import annotations

import sys
import urllib.parse
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd

from communs import DONNEES, ecrire_csv_gz, hubeau_tout

FICHIER = "hauteurs_instantanees.csv.gz"
HUBEAU = "https://hubeau.eaufrance.fr/api/v2/hydrometrie/observations_tr"
# Heure ronde sans valeur si les mesures qui l'encadrent sont à plus de 12 h
# l'une de l'autre (72 h si la hauteur a bougé de 2 cm au plus) : même règle
# que lib/prevision_horaire.js.
ECART_MAX_H = 12
ECART_STABLE_H = 72
STABLE_M = 0.02


def lire_brut() -> pd.DataFrame:
    d = pd.read_csv(DONNEES / FICHIER, dtype={"code": str, "h_mm": float})
    d["date"] = pd.to_datetime(d["date"], utc=True)
    return d


def horaire(t_s: np.ndarray, v_m: np.ndarray) -> pd.Series:
    """Mesures (secondes Unix, m) → hauteur à chaque heure ronde, interpolation bornée."""
    o = np.argsort(t_s, kind="stable")
    t = t_s[o]; v = v_m[o]
    garde = np.r_[True, np.diff(t) > 0]
    t = t[garde]; v = v[garde]
    grille = np.arange((t[0] // 3600 + 1) * 3600, t[-1] // 3600 * 3600 + 1, 3600)
    j = np.clip(np.searchsorted(t, grille, side="right"), 1, len(t) - 1)
    t0 = t[j - 1]; t1 = t[j]; v0 = v[j - 1]; v1 = v[j]
    w = np.where(t1 > t0, (grille - t0) / np.maximum(t1 - t0, 1), 0)
    h = v0 + w * (v1 - v0)
    ecart = (t1 - t0) / 3600
    ok = (ecart <= ECART_MAX_H) | ((ecart <= ECART_STABLE_H) & (np.abs(v1 - v0) <= STABLE_M))
    h[~ok] = np.nan
    return pd.Series(h, index=pd.to_datetime(grille, unit="s", utc=True))


def hauteurs_horaires(stations: pd.DataFrame) -> pd.DataFrame:
    """Tableau heure × station (m). stations : stations_ml.csv indexé par code."""
    d = lire_brut()
    out = {}
    for code, g in d.groupby("code"):
        ref = stations.loc[code, "reference_altimetrique_depuis"] if code in stations.index else None
        if isinstance(ref, str) and ref:
            g = g[g["date"] >= pd.Timestamp(ref, tz="UTC")]
        if len(g) < 2:
            continue
        t = g["date"].values.astype("datetime64[s]").astype(np.int64)
        out[code] = horaire(t, g["h_mm"].values / 1000.0)
    H = pd.DataFrame(out)
    H.index.name = "t"
    return H


def mettre_a_jour() -> int:
    d = lire_brut()
    dernier = d.groupby("code")["date"].max()
    neuf = []
    limite = datetime.now(timezone.utc) - timedelta(days=29)
    for code, t in dernier.items():
        depuis = max(t + pd.Timedelta(seconds=1), pd.Timestamp(limite))
        if depuis > t + pd.Timedelta(seconds=1):
            print(f"{code} : trou du {t:%Y-%m-%d %H:%M} au {depuis:%Y-%m-%d %H:%M} (au-delà de la profondeur de Hub'Eau)")
        qs = urllib.parse.urlencode({"code_entite": code, "grandeur_hydro": "H", "date_debut_obs": depuis.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                     "sort": "asc", "size": "20000", "fields": "code_station,date_obs,resultat_obs"})
        lignes = hubeau_tout(f"{HUBEAU}?{qs}")
        for r in lignes:
            if r.get("resultat_obs") is None:
                continue
            neuf.append({"code": code, "date": pd.Timestamp(r["date_obs"]), "h_mm": float(r["resultat_obs"])})
    if not neuf:
        print("Aucune mesure nouvelle.")
        return 0
    n = pd.DataFrame(neuf)
    n["date"] = pd.to_datetime(n["date"], utc=True)
    tout = pd.concat([d, n]).drop_duplicates(["code", "date"], keep="first").sort_values(["code", "date"])
    tout["date"] = tout["date"].dt.strftime("%Y-%m-%dT%H:%MZ")
    tout["h_mm"] = tout["h_mm"].round().astype(int)
    ecrire_csv_gz(tout[["code", "date", "h_mm"]], FICHIER)
    print(f"{len(n)} mesures ajoutées.")
    return len(n)


if __name__ == "__main__":
    mettre_a_jour()
    sys.exit(0)
