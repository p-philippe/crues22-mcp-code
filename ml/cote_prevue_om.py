"""Pression et vent réellement prévus sur la côte (Open-Meteo « Previous Runs »,
ecmwf_ifs025 : le vent n'est pas archivé pour Météo-France avant août 2026), pour évaluer honnêtement l'apport de la surcote : la
réanalyse ERA5 donne la pression OBSERVÉE après coup, ce qui avantagerait le
modèle. Pour une émission le jour D (00 h UTC), le jour D+h reçoit les valeurs
d'échéance 24 h·h à 24 h·h + 23 h (previous_day h).

Sortie : donnees/cote_prevue_om.csv.gz (emission, pmin1, pmin2, vent_mer1, vent_mer2)
"""
from __future__ import annotations

import json
import time
import urllib.parse
from datetime import date, timedelta

import numpy as np
import pandas as pd

from communs import DONNEES, ecrire_csv_gz, get
from meteo_era5 import COTE

URL = "https://previous-runs-api.open-meteo.com/v1/forecast"
V = []
for h in (1, 2):
    V += [f"pressure_msl_previous_day{h}", f"wind_speed_10m_previous_day{h}", f"wind_direction_10m_previous_day{h}"]


def main(debut="2024-03-15", fin=(date.today() - timedelta(days=1)).isoformat()) -> None:
    bornes = pd.date_range(debut, fin, freq="180D").strftime("%Y-%m-%d").tolist() + [fin]
    parts = {k: [] for k in COTE}
    for d0, d1 in zip(bornes[:-1], bornes[1:]):
        q = urllib.parse.urlencode({"latitude": ",".join(str(p[0]) for p in COTE.values()),
                                    "longitude": ",".join(str(p[1]) for p in COTE.values()),
                                    "start_date": d0, "end_date": d1, "hourly": ",".join(V),
                                    "models": "ecmwf_ifs025", "timezone": "UTC"})
        r = json.loads(get(f"{URL}?{q}", delai=180))
        for k, x in zip(COTE, r if isinstance(r, list) else [r]):
            parts[k].append(pd.DataFrame(x["hourly"]))
        time.sleep(10)
    jours = []
    for k, p in parts.items():
        h = pd.concat(p).drop_duplicates("time")
        h["time"] = pd.to_datetime(h["time"])
        h["jour"] = h["time"].dt.normalize()
        h = h.apply(lambda c: pd.to_numeric(c, errors="coerce") if c.name not in ("time", "jour") else c)
        for hh in (1, 2):
            # Même définition que la réanalyse (meteo_era5.py) : vent maximal du jour ×
            # cosinus de la direction dominante (moyenne vectorielle), composante venant du nord.
            sp, di = h[f"wind_speed_10m_previous_day{hh}"], np.radians(h[f"wind_direction_10m_previous_day{hh}"])
            g = h.assign(u=sp * np.sin(di), v=sp * np.cos(di)).groupby("jour").agg(
                p=(f"pressure_msl_previous_day{hh}", "min"), vmax=(f"wind_speed_10m_previous_day{hh}", "max"),
                u=("u", "mean"), v=("v", "mean"))
            g["v"] = g["vmax"] * np.clip(g["v"] / np.hypot(g["u"], g["v"]), 0, None)
            g = g[["p", "v"]]
            g.index = g.index - pd.Timedelta(days=hh)  # jour d'émission D
            jours.append(g.rename(columns={"p": f"pmin{hh}", "v": f"vent_mer{hh}"}).assign(point=k))
    J = pd.concat(jours).reset_index().rename(columns={"jour": "emission"})
    out = J.groupby("emission").agg(pmin1=("pmin1", "min"), pmin2=("pmin2", "min"),
                                    vent_mer1=("vent_mer1", "max"), vent_mer2=("vent_mer2", "max")).reset_index()
    out["emission"] = out["emission"].dt.strftime("%Y-%m-%d")
    ecrire_csv_gz(out.dropna(), DONNEES / "cote_prevue_om.csv.gz")
    print(len(out), "jours")


if __name__ == "__main__":
    main()
