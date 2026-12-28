"""Pression et vent côtiers prévus, lus en direct chez ECMWF : secours d'Open-Meteo.

La prévision du jour (prevision_du_jour.py, cote_prevue) lit la pression au
niveau de la mer et le vent à 10 m du modèle ECMWF IFS 0,25° par Open-Meteo
(« ecmwf_ifs025 »), le modèle de son apprentissage (cote_prevue_om.py). Si
Open-Meteo refuse (quota, 429) ou ne répond pas, ce module lit le MÊME modèle
dans les données ouvertes d'ECMWF (licence CC BY 4.0, sans clé) : un fichier
GRIB2 par échéance (toutes les 3 h), avec un index qui donne la place de
chaque champ ; on ne télécharge que msl, 10u et 10v (~0,6 Mo chacun), aux
trois points côtiers (meteo_era5.COTE), interpolés (bilinéaire).

Données ouvertes d'ECMWF : data.ecmwf.int, sinon sa copie Google Cloud
(storage.googleapis.com/ecmwf-open-data).

Sortie au format d'une réponse Open-Meteo (pression en hPa, vent en km/h,
direction d'où vient le vent) : prevision_du_jour.cote_jours s'en sert tel quel.
"""
from __future__ import annotations

import json
import math
from datetime import datetime, timedelta, timezone

import numpy as np

from communs import UA

DEPOTS = ["https://data.ecmwf.int/forecasts", "https://storage.googleapis.com/ecmwf-open-data"]
SOURCE = "ECMWF IFS 0,25°, données ouvertes d'ECMWF lues en direct (data.ecmwf.int, CC BY 4.0)"
CHAMPS = ("msl", "10u", "10v")


def vent_open_meteo(u: float, v: float) -> tuple[float, float]:
    """Composantes GRIB (m/s, vers l'est et vers le nord) → vitesse (km/h) et direction d'où il vient (°)."""
    return 3.6 * math.hypot(u, v), (math.degrees(math.atan2(-u, -v)) + 360) % 360


class Ecmwf:
    def __init__(self):
        import requests
        self.s = requests.Session()
        self.s.headers["User-Agent"] = UA
        self.base = None

    def url(self, base: str, calcul: datetime, ech: int) -> str:
        j, h = calcul.strftime("%Y%m%d"), calcul.strftime("%H")
        return f"{base}/{j}/{h}z/ifs/0p25/oper/{j}{h}0000-{ech}h-oper-fc"

    def index(self, calcul: datetime, ech: int) -> tuple[str, dict] | None:
        """Place des champs utiles dans le fichier de l'échéance, ou None s'il n'est pas publié."""
        for base in ([self.base] if self.base else DEPOTS):
            try:
                r = self.s.get(self.url(base, calcul, ech) + ".index", timeout=30)
            except Exception:
                continue
            if r.status_code == 404:
                continue
            r.raise_for_status()
            champs = {}
            for ligne in r.text.splitlines():
                x = json.loads(ligne)
                if x.get("levtype") == "sfc" and x.get("param") in CHAMPS:
                    champs[x["param"]] = (x["_offset"], x["_length"])
            if set(champs) == set(CHAMPS):
                self.base = base
                return self.url(base, calcul, ech) + ".grib2", champs
        return None

    def champ(self, url: str, place: tuple[int, int]) -> bytes:
        a, n = place
        r = self.s.get(url, headers={"Range": f"bytes={a}-{a + n - 1}"}, timeout=60)
        r.raise_for_status()
        return r.content


def dernier_calcul(e: Ecmwf, maintenant: datetime, fin: datetime, essais: int = 6) -> datetime | None:
    """Dernier calcul (00, 06, 12, 18 h UTC) dont l'échéance couvrant `fin` est publiée."""
    r = maintenant.replace(minute=0, second=0, microsecond=0)
    r -= timedelta(hours=r.hour % 6)
    for _ in range(essais):
        ech = int(math.ceil((fin - r) / timedelta(hours=3))) * 3
        if ech <= 144 and e.index(r, ech) is not None:
            return r
        r -= timedelta(hours=6)
    return None


def lire(points: list[tuple[float, float]], debut: datetime, fin: datetime, maintenant: datetime | None = None) -> tuple[list[dict], datetime]:
    """Une réponse « à la Open-Meteo » par point (hourly : time, pressure_msl, wind_speed_10m,
    wind_direction_10m), toutes les 3 h de `debut` à `fin`, et l'heure du calcul lu."""
    import eccodes
    import pluie_prevue_mf as MF
    e = Ecmwf()
    calcul = dernier_calcul(e, maintenant or datetime.now(timezone.utc), fin)
    if calcul is None:
        raise RuntimeError("aucun calcul ECMWF ouvert ne couvre la période")
    t = debut + timedelta(hours=(-(debut - calcul) / timedelta(hours=1)) % 3)
    heures, valeurs, grilles = [], [], {}
    while t <= fin:
        ech = int((t - calcul) / timedelta(hours=1))
        if ech >= 0:
            lu = e.index(calcul, ech)
            if lu is None:
                raise RuntimeError(f"ECMWF {calcul:%Y-%m-%d %H} UTC : échéance {ech} h absente")
            url, places = lu
            par_champ = {}
            for c in CHAMPS:
                g = eccodes.codes_new_from_message(e.champ(url, places[c]))
                try:
                    gr = MF.Grille(g, points)
                    gr = grilles.setdefault(gr.cle, gr)
                    par_champ[c] = gr.aux_points(eccodes.codes_get_values(g), eccodes.codes_get(g, "missingValue"))
                finally:
                    eccodes.codes_release(g)
            heures.append(t)
            valeurs.append(par_champ)
        t += timedelta(hours=3)
    out = []
    for n in range(len(points)):
        vents = [vent_open_meteo(float(v["10u"][n]), float(v["10v"][n])) for v in valeurs]
        out.append({"hourly": {
            "time": [h.strftime("%Y-%m-%dT%H:%M") for h in heures],
            "pressure_msl": [round(float(v["msl"][n]) / 100, 1) for v in valeurs],
            "wind_speed_10m": [round(s, 1) for s, _ in vents],
            "wind_direction_10m": [round(d) for _, d in vents],
        }})
    return out, calcul


if __name__ == "__main__":
    from meteo_era5 import COTE
    now = datetime.now(timezone.utc)
    d = now.replace(hour=0, minute=0, second=0, microsecond=0)
    rs, c = lire(list(COTE.values()), d + timedelta(days=1), d + timedelta(days=2, hours=23), now)
    print(f"calcul {c:%Y-%m-%d %H} UTC")
    for nom, r in zip(COTE, rs):
        h = r["hourly"]
        print(nom, np.min(h["pressure_msl"]), np.max(h["wind_speed_10m"]), len(h["time"]))
