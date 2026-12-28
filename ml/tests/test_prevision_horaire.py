"""Tests de la prévision horaire expérimentale (données synthétiques, sans réseau)."""
import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import hauteurs_horaires as HH  # noqa: E402
import prevision_horaire as PV  # noqa: E402


class Horaire(unittest.TestCase):
    def test_interpolation_et_trous(self):
        t = np.array([1800, 5400, 72000])  # 00:30, 01:30, 20:00
        s = HH.horaire(t, np.array([1.0, 2.0, 2.5]))
        self.assertAlmostEqual(s.iloc[0], 1.5)  # 01:00
        self.assertTrue(np.isnan(s[pd.Timestamp("1970-01-01T10:00Z")]))  # 18 h 30 d'écart, 50 cm : sans valeur

    def test_ecart_long_si_stable(self):
        s = HH.horaire(np.array([0, 30 * 3600]), np.array([1.0, 1.01]))
        self.assertAlmostEqual(s[pd.Timestamp("1970-01-01T15:00Z")], 1.005)
        s = HH.horaire(np.array([0, 80 * 3600]), np.array([1.0, 1.01]))
        self.assertTrue(s.isna().all())


class Variables(unittest.TestCase):
    def setUp(self):
        T = pd.date_range("2024-01-01", periods=24 * 20, freq="h", tz="UTC")
        k = np.arange(len(T))
        self.H = pd.DataFrame({"X": 1 + 0.01 * k}, index=T)
        self.R = pd.DataFrame({"X": np.where(k % 2 == 0, 1.0, 0.0)}, index=T)
        self.S = pd.DataFrame({"premier_seuil_m": [2.0], "surface_bv_km2": [100.0]}, index=["X"])

    def test_fenetres(self):
        D = PV.jeu(self.H, self.R, self.S, echantillonner=False)
        x = D[(D.h == 6)].iloc[0]
        i = self.H.index.get_loc(x.t0)
        self.assertAlmostEqual(x.dh24, 0.24)
        self.assertAlmostEqual(x.dmin7, 0.01 * 167)
        self.assertAlmostEqual(x.rp6, 3.0)  # 6 heures finissant à t0, une sur deux à 1 mm
        self.assertAlmostEqual(x.rf_tot, self.R.X.iloc[i + 1:i + 7].sum())
        self.assertAlmostEqual(x.rf_der3, self.R.X.iloc[i + 4:i + 7].sum())
        self.assertAlmostEqual(x.rp_av_cible24, self.R.X.iloc[i - 17:i + 1].sum())
        self.assertAlmostEqual(x.y, 0.06)
        self.assertEqual(sorted(D.h.unique()), PV.HORIZONS)

    def test_pluie_manquante(self):
        R = self.R.copy(); R.iloc[200, 0] = np.nan
        D = PV.jeu(self.H, R, self.S, echantillonner=False)
        x = D[(D.t0 == self.H.index[201]) & (D.h == 1)]  # 201 = 168 + 3 × 11 : heure d'émission
        self.assertEqual(len(x), 1)
        self.assertTrue(np.isnan(x.rp3.iloc[0]))
        self.assertAlmostEqual(x.rp1.iloc[0], self.R.X.iloc[201])


class Fourchette(unittest.TestCase):
    def test_classes(self):
        X = pd.DataFrame({"rf48": [0, 6, 20, 40, np.nan], "q50": [0, 0, 0.2, 0.5, 0]})
        self.assertEqual(list(PV.classe_fourchette(X)), [0, 1, 3, 3, 0])

    def test_elargissement_vise_80_pourcent(self):
        rng = np.random.default_rng(1)
        n = 5000
        X = pd.DataFrame({"h": 24, "rf48": 0.0, "q50": 0.0, "q10": -0.1, "q90": 0.1, "y": rng.normal(0, 0.2, n)})
        F = PV.elargissement(X)
        Y = PV.elargir(X, F)
        dedans = ((Y.y >= Y.q10) & (Y.y <= Y.q90)).mean()
        self.assertAlmostEqual(dedans, 0.8, delta=0.02)
        self.assertGreater(F["24_0"], 2)


class ArbresAPlat(unittest.TestCase):
    def test_meme_resultat_que_lightgbm(self):
        try:
            import lightgbm as lgb
        except ImportError:
            self.skipTest("lightgbm absent")
        rng = np.random.default_rng(0)
        n = 3000
        X = pd.DataFrame(rng.normal(size=(n, len(PV.VARIABLES))), columns=PV.VARIABLES)
        X.iloc[rng.random(n) < 0.1, 3] = np.nan
        y = X.h0 * 0.5 + np.where(X.dmin7.isna(), 1, X.dmin7) + rng.normal(0, 0.1, n)
        m = lgb.LGBMRegressor(objective="quantile", alpha=0.9, n_estimators=30, num_leaves=15, verbose=-1).fit(X, y)
        plat = PV.aplatir(m.booster_)
        attendu = m.predict(X.iloc[:200])
        obtenu = [PV.evaluer_arbres(plat, X.iloc[i].to_numpy()) for i in range(200)]
        np.testing.assert_allclose(obtenu, attendu, atol=1e-4)


if __name__ == "__main__":
    unittest.main()
