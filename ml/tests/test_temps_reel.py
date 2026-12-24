"""Tests du comblement des débits non encore élaborés par le temps réel (sans réseau)."""
import sys
import unittest
from datetime import date
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import series  # noqa: E402
import temps_reel as tr  # noqa: E402

AUJOURDHUI = date(2026, 12, 10)


def serie(debut, fin, f, pas="5min"):
    idx = pd.date_range(pd.Timestamp(debut, tz="UTC") if "Z" not in debut else pd.Timestamp(debut), pd.Timestamp(fin, tz="UTC") if "Z" not in fin else pd.Timestamp(fin), freq=pas, inclusive="left")
    return pd.Series([f(t) for t in idx], index=idx, dtype=float)


def tarage(h):
    """Courbe de tarage fictive : Q = 4 (H − 0,1)^1,6."""
    return 4 * np.maximum(np.asarray(h, float) - 0.1, 0) ** 1.6


def hauteur(t):
    return 0.5 + 0.2 * np.sin(t.hour / 24 * 2 * np.pi) + 0.01 * t.day


class FauxTempsReel:
    """Remplace Hub'Eau : séries H et Q fictives, débit éventuellement absent après une date."""

    def __init__(self, q_jusqu_a="2026-12-10", h_jusqu_a="2026-12-10T07:00Z"):
        self.h = serie("2026-11-10", h_jusqu_a, hauteur)
        self.q = pd.Series(tarage(self.h.to_numpy()), index=self.h.index)
        self.q = self.q[self.q.index < pd.Timestamp(q_jusqu_a, tz="UTC")]
        self.appels = []

    def __call__(self, code, grandeur, depuis):
        self.appels.append((grandeur, depuis))
        s = self.q if grandeur == "Q" else self.h
        return s[s.index >= pd.Timestamp(depuis)]


def elabore(jusqu_au="2026-12-07"):
    jours = pd.date_range("2025-12-01", jusqu_au, freq="D")
    h = np.array([0.4 + 0.3 * abs(np.sin(k / 9)) for k in range(len(jours))])
    return pd.DataFrame({"date": jours.strftime("%Y-%m-%d"), "h_max_m": h, "q_max_m3s": tarage(h),
                         "q_moy_m3s": tarage(h) * 0.9})


class TestTempsReel(unittest.TestCase):
    def test_agregation_jour_utc_comme_hubeau(self):
        f = FauxTempsReel()
        r = tr.agreger_jour(f.q, f.h, date(2026, 12, 8), None)
        jour = f.q["2026-12-08"]
        self.assertEqual(r["origine_q"], tr.ESTIME)
        self.assertEqual(r["methode"], tr.METHODE_Q)
        self.assertAlmostEqual(r["q_max_m3s"], round(jour.max(), 3))
        self.assertAlmostEqual(r["q_moy_m3s"], round(jour.mean(), 3))
        self.assertEqual(r["heures_couvertes"], 24)

    def test_jour_incomplet_non_estime(self):
        f = FauxTempsReel()
        # Aujourd'hui (7 h de mesures) n'est jamais estimé ; un jour troué non plus.
        self.assertFalse(tr.agreger_jour(f.q, f.h, date(2026, 12, 10), None).get("origine_q"))
        trou = f.q[(f.q.index.hour < 3) | (f.q.index.hour > 6)]
        r = tr.agreger_jour(trou, f.h[(f.h.index.hour < 3) | (f.h.index.hour > 6)], date(2026, 12, 8), None)
        self.assertFalse(r["estime"])
        self.assertIn("incomplets", r["motif"])

    def test_jours_a_combler(self):
        self.assertEqual(tr.jours_a_combler(date(2026, 12, 7), AUJOURDHUI), [date(2026, 12, 8), date(2026, 12, 9)])
        self.assertEqual(tr.jours_a_combler(date(2026, 12, 9), AUJOURDHUI), [])
        self.assertEqual(len(tr.jours_a_combler(date(2026, 10, 1), AUJOURDHUI)), tr.COMBLEMENT_MAX_J)
        self.assertEqual(tr.jours_a_combler(None, AUJOURDHUI), [])

    def test_courbe_monotone_sans_extrapolation(self):
        h = np.linspace(0.3, 0.9, 200)
        c = tr.courbe_tarage(h, tarage(h) + np.random.default_rng(0).normal(0, 0.001, 200))
        self.assertTrue(np.all(np.diff(c["q"]) >= 0))
        q = tr.convertir(c, np.array([0.5, 0.95, 0.2]))
        self.assertAlmostEqual(q[0], float(tarage(0.5)), places=2)
        self.assertTrue(np.isnan(q[1]) and np.isnan(q[2]))
        self.assertAlmostEqual(tr.hauteur_pour_debit(c, float(tarage(0.6))), 0.6, places=2)
        self.assertIsNone(tr.hauteur_pour_debit(c, float(tarage(1.5))))
        self.assertIsNone(tr.courbe_tarage(h[:5], tarage(h[:5])))

    def test_combler_par_le_debit_temps_reel(self):
        f = FauxTempsReel()
        lignes, cr = tr.combler_station("X", elabore(), AUJOURDHUI, f)
        self.assertEqual(list(lignes["date"]), ["2026-12-08", "2026-12-09"])
        self.assertTrue((lignes["origine_q"] == tr.ESTIME).all())
        self.assertTrue((lignes["estimation_q"] == tr.METHODE_Q).all())
        # Débit complet : pas besoin de la courbe, donc pas de lecture sur 30 jours.
        self.assertEqual(len(f.appels), 2)

    def test_combler_par_la_hauteur_sans_debit(self):
        f = FauxTempsReel(q_jusqu_a="2026-12-08")
        lignes, cr = tr.combler_station("X", elabore(), AUJOURDHUI, f)
        self.assertEqual(list(lignes["estimation_q"]), [tr.METHODE_H, tr.METHODE_H])
        vrai = tarage(f.h["2026-12-09"].to_numpy())
        self.assertAlmostEqual(lignes.iloc[1]["q_max_m3s"], vrai.max(), delta=0.01 * vrai.max())
        self.assertIn("courbe", cr[1])

    def test_hauteur_hors_courbe_jamais_extrapolee(self):
        f = FauxTempsReel(q_jusqu_a="2026-12-08")
        f.h.loc["2026-12-09T12:00Z":"2026-12-09T13:00Z"] = 3.0  # crue au-delà de toute hauteur connue
        lignes, cr = tr.combler_station("X", elabore(), AUJOURDHUI, f)
        self.assertEqual(list(lignes["date"]), ["2026-12-08"])
        self.assertIn("pas d'extrapolation", cr[1]["motif"])

    def test_combler_toutes_stations_marque_les_origines(self):
        st = {"X": {}, "Y": {}}
        hydro = pd.concat([elabore().assign(code="X"), elabore("2026-12-09").assign(code="Y")], ignore_index=True)

        def lire(code, g, depuis):
            return FauxTempsReel()(code, g, depuis)

        out, comptes = series.combler(hydro, st, {"X": None, "Y": None}, AUJOURDHUI, lire)
        x = out[out["code"] == "X"].set_index("date")
        self.assertEqual(x.loc["2026-12-09", "origine_q"], tr.ESTIME)
        self.assertTrue(pd.isna(x.loc["2026-12-07", "origine_q"]))
        self.assertEqual(comptes["X"]["dernier_jour_elabore"], "2026-12-07")
        self.assertEqual(len(comptes["X"]["jours_estimes"]), 2)
        self.assertNotIn("Y", comptes)  # déjà à jour : rien à combler

        def panne(code, g, depuis):
            raise RuntimeError("Hub'Eau injoignable")

        out2, comptes2 = series.combler(hydro, st, {"X": None, "Y": None}, AUJOURDHUI, panne)
        self.assertIn("indisponibles", comptes2["X"]["erreur"])
        self.assertEqual(len(out2), len(hydro))


if __name__ == "__main__":
    unittest.main()
