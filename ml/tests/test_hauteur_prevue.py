"""Hauteur attendue de la prévision du jour : courbe de tarage empirique, jamais extrapolée (sans réseau)."""
import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import prevision_du_jour as M  # noqa: E402
import temps_reel as tr  # noqa: E402

D = pd.Timestamp("2026-12-16")


def hydro(code, debut, jours, h, q, **cols):
    dates = pd.date_range(debut, periods=jours, freq="D")
    return pd.DataFrame({"code": code, "date": dates.strftime("%Y-%m-%d"), "h_max_m": h(np.arange(jours)),
                         "q_max_m3s": q(np.arange(jours)), **cols})


class HauteurPrevue(unittest.TestCase):
    def setUp(self):
        k = np.arange(730)
        frame = lambda debut, h, q: pd.DataFrame({  # noqa: E731
            "code": "A", "date": pd.date_range(debut, periods=len(k)).strftime("%Y-%m-%d"),
            "h_max_m": h, "q_max_m3s": q, "h_avant_reference": 0, "qualif_q_max_m3s": 20})
        # Vieille période (il y a 6 à 4 ans) avec de grands débits, récente (2 dernières années) modérée.
        vieille = frame(D - pd.DateOffset(years=6), 0.7 + (k % 100) / 100, 5 + 20 * (k % 100) / 100)
        recente = frame(D - pd.Timedelta(days=730), 0.2 + (k % 100) / 100, 0.5 + 8 * (k % 100) / 100)
        self.h = pd.concat([vieille, recente], ignore_index=True)
        self.c = M.courbes_tarage(self.h, D)["A"]

    def test_courbe_recente_puis_longue(self):
        self.assertEqual(M.hauteur_attendue(self.c, 3.0)["courbe"], "recente")
        x = M.hauteur_attendue(self.c, 15.0)
        self.assertEqual(x["courbe"], "longue")
        self.assertIsNotNone(x["m"])

    def test_pas_d_extrapolation(self):
        x = M.hauteur_attendue(self.c, 100.0)
        self.assertIsNone(x["m"])
        self.assertAlmostEqual(x["superieure_a_m"], 1.69, places=2)
        self.assertIn("non extrapolée", x["motif"])

    def test_exclusions(self):
        h = self.h.copy()
        h["h_avant_reference"] = 1  # tout avant la référence altimétrique : aucune courbe
        c = M.courbes_tarage(h, D)
        self.assertNotIn("A", c)
        self.assertIsNone(M.hauteur_attendue(None, 3.0)["m"])
        h = self.h.assign(origine_q=tr.ESTIME)  # débits estimés en temps réel : exclus
        self.assertNotIn("A", M.courbes_tarage(h, D))

    def test_resume(self):
        r = M.resume_courbes(self.c)
        self.assertEqual(r["recente"]["couples"], 730)
        self.assertGreater(r["longue"]["couples"], r["recente"]["couples"])


if __name__ == "__main__":
    unittest.main()
