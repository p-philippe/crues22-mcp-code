"""Prévisions de pluie réellement émises, archivées par Open-Meteo (« Previous
Runs API », sans clé), aux points de prévision des bassins (bassins.py). Elles
servent à apprendre et à évaluer avec de vraies prévisions, non avec la pluie
observée après coup.

Modèle : meteofrance_seamless (AROME 1,3 km puis ARPEGE au-delà). Pour une
heure t, `precipitation_previous_dayN` est la valeur prévue par le calcul émis
N jours plus tôt (échéance 24 N à 24 N + 23 h). L'archive commence en mars 2024.

Pour une émission le jour D à 00 h UTC, chaque heure t reçoit la prévision
d'échéance t − t0 : N = ⌊(t − t0) / 24 h⌋ (N = 0 pour les heures déjà
passées). On en tire les cumuls RR au sens Météo-France (06 h → 06 h) des
jours D−1, D, D+1 et D+2, mêmes conventions que pluie_stations.csv.gz.

Mise à jour (tâche « Base d'apprentissage », chaque mois) : seuls les jours
manquants sont lus ; un point nouveau est lu depuis le début de l'archive. Ce
qui est lu est gardé même si le serveur refuse la suite (quota) : l'exécution
suivante reprend où elle s'est arrêtée.

Sortie : donnees/pluie_prevue_points.csv.gz (lat, lon, emission, rr_dm1, rr_d0,
rr_d1, rr_d2) ; moyenne par bassin à la lecture (series.pluie_prevue_archive).
Usage : python pluie_prevue_om.py [--fin AAAA-MM-JJ]
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.parse
from datetime import date, timedelta

import numpy as np
import pandas as pd

from communs import DONNEES, ecrire_csv_gz, get

URL = "https://previous-runs-api.open-meteo.com/v1/forecast"
MODELE = "meteofrance_seamless"
VARS = ["precipitation", "precipitation_previous_day1", "precipitation_previous_day2", "precipitation_previous_day3"]
FICHIER = "pluie_prevue_points.csv.gz"
ORIGINE = "2024-03-15"
LOT = 10          # points par requête
TRANCHE_J = 180   # jours par requête : 10 points × 13 quinzaines = 130 appels décomptés
PAUSE_S = 15      # limite gratuite : 600 appels par minute


def lire(lats, lons, debut, fin) -> list[dict]:
    q = urllib.parse.urlencode({
        "latitude": ",".join(f"{x:.4f}" for x in lats), "longitude": ",".join(f"{x:.4f}" for x in lons),
        "start_date": debut, "end_date": fin, "hourly": ",".join(VARS), "models": MODELE, "timezone": "UTC",
    })
    r = json.loads(get(f"{URL}?{q}", essais=4, delai=180))
    return r if isinstance(r, list) else [r]


def cumuls(h: pd.DataFrame) -> pd.DataFrame:
    """h : index horaire UTC, colonnes p0..p3 (prévision d'échéance 0-23 h, 24-47 h…)."""
    t = h.index
    jours = pd.date_range(t[0].normalize() + pd.Timedelta(days=2), t[-1].normalize() - pd.Timedelta(days=3), freq="D")
    P = h[["p0", "p1", "p2", "p3"]].to_numpy()
    idx = {ts: i for i, ts in enumerate(t)}
    out = []
    for D in jours:
        t0 = D
        rr = {}
        for nom, k in (("rr_dm1", -1), ("rr_d0", 0), ("rr_d1", 1), ("rr_d2", 2)):
            debut = D + pd.Timedelta(days=k, hours=7)  # cumul horaire « fin d'heure » : 07 h … 06 h (inclus)
            s, n = 0.0, 0
            for j in range(24):
                ts = debut + pd.Timedelta(hours=j)
                i = idx.get(ts)
                if i is None:
                    continue
                lead = (ts - t0) / pd.Timedelta(hours=1) - 1
                N = int(min(3, max(0, lead // 24)))
                v = P[i, N]
                if not np.isnan(v):
                    s += v
                    n += 1
            rr[nom] = round(s, 1) if n >= 22 else np.nan
        out.append({"emission": D.strftime("%Y-%m-%d"), **rr})
    return pd.DataFrame(out)


def points_prevus() -> pd.DataFrame:
    p = pd.read_csv(DONNEES / "bassins_points.csv", dtype={"code": str})
    return p[p["usage"] == "prevue"][["lat", "lon"]].drop_duplicates().sort_values(["lat", "lon"]).reset_index(drop=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fin", default=(date.today() - timedelta(days=1)).isoformat())
    a = ap.parse_args()
    chemin = DONNEES / FICHIER
    ancien = pd.read_csv(chemin) if chemin.exists() else pd.DataFrame(columns=["lat", "lon", "emission"])
    dernier = {k: g["emission"].max() for k, g in ancien.groupby(["lat", "lon"])}
    pts = points_prevus()
    # Reprise 6 jours avant la dernière émission connue : cumuls() écarte 2 jours au début et 3 à la fin.
    pts["debut"] = [max(ORIGINE, (date.fromisoformat(dernier[k]) - timedelta(days=6)).isoformat()) if k in dernier else ORIGINE
                    for k in zip(pts["lat"], pts["lon"])]
    neufs, refus = [], None
    for debut, groupe in pts.groupby("debut"):
        for i in range(0, len(groupe), LOT):
            lot = groupe.iloc[i:i + LOT]
            series = [[] for _ in range(len(lot))]
            d = date.fromisoformat(debut)
            try:
                while d.isoformat() < a.fin:
                    f = min(d + timedelta(days=TRANCHE_J), date.fromisoformat(a.fin))
                    for s, r in zip(series, lire(lot["lat"], lot["lon"], d.isoformat(), f.isoformat())):
                        h = pd.DataFrame(r["hourly"])
                        h["time"] = pd.to_datetime(h["time"])
                        s.append(h.set_index("time").rename(columns=dict(zip(VARS, ["p0", "p1", "p2", "p3"]))))
                    d = f + timedelta(days=1)
                    time.sleep(PAUSE_S)
            except Exception as e:  # quota ou panne : on garde ce qui est complet, la suite au prochain passage
                refus = str(e)
                break
            for (lat, lon), s in zip(lot[["lat", "lon"]].itertuples(index=False), series):
                if not s:
                    continue
                h = pd.concat(s)
                c = cumuls(h[~h.index.duplicated()].astype(float).sort_index().asfreq("h"))
                if len(c):
                    neufs.append(c.assign(lat=lat, lon=lon))
            print(f"{debut} → {a.fin} : {len(lot)} points", flush=True)
        if refus:
            break
    if neufs:
        n = pd.concat(neufs, ignore_index=True).dropna()
        tout = pd.concat([ancien, n], ignore_index=True).drop_duplicates(["lat", "lon", "emission"], keep="last")
        tout = tout[["lat", "lon", "emission", "rr_dm1", "rr_d0", "rr_d1", "rr_d2"]].sort_values(["lat", "lon", "emission"])
        ecrire_csv_gz(tout, FICHIER)
        print(f"→ {chemin} : {len(tout)} lignes, {tout['emission'].min()} → {tout['emission'].max()}")
    if refus:
        print(f"Archive incomplète, reprise au prochain passage : {refus}", file=sys.stderr)


if __name__ == "__main__":
    main()
