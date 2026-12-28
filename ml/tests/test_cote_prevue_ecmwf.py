"""Secours ECMWF de la pression et du vent côtiers (fonctions pures, sans réseau)."""
import sys
import unittest
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import cote_prevue_ecmwf as EC  # noqa: E402
import prevision_du_jour as PJ  # noqa: E402


class Vent(unittest.TestCase):
    def test_composantes_vers_open_meteo(self):
        # Vent venant du nord (soufflant vers le sud) : v = −10 m/s → 36 km/h, direction 0°.
        s, d = EC.vent_open_meteo(0.0, -10.0)
        self.assertAlmostEqual(s, 36.0)
        self.assertAlmostEqual(d % 360, 0.0)
        s, d = EC.vent_open_meteo(5.0, 0.0)  # vers l'est : vient de l'ouest
        self.assertAlmostEqual(s, 18.0)
        self.assertAlmostEqual(d, 270.0)


class Jours(unittest.TestCase):
    def test_pas_de_3_h_comme_le_pas_horaire(self):
        D = pd.Timestamp("2026-12-27")
        t = pd.date_range("2026-12-28", "2026-12-29 21:00", freq="3h")
        p = [1010.0 - (k if k < 8 else 0) for k in range(len(t))]
        r = {"hourly": {"time": [x.strftime("%Y-%m-%dT%H:%M") for x in t], "pressure_msl": p,
                        "wind_speed_10m": [40.0] * len(t), "wind_direction_10m": [0] * len(t)}}
        j = PJ.cote_jours([r], D)
        self.assertEqual(j[1]["pmin"], 1003.0)
        self.assertEqual(j[2]["pmin"], 1010.0)
        self.assertAlmostEqual(j[1]["vent_mer"], 40.0)  # vent du nord : tout vers la côte


if __name__ == "__main__":
    unittest.main()
