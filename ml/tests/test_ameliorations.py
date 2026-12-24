"""Pluie de bassin, archive des prévisions, suivi du matin et hauteurs jugées (données synthétiques, sans réseau)."""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import bassins as B  # noqa: E402
import evaluation_hauteurs as EH  # noqa: E402
import prevision_j0 as P  # noqa: E402
import pluie as PL  # noqa: E402
import series as S  # noqa: E402
import suivi_previsions as SP  # noqa: E402
from communs import DONNEES  # noqa: E402


class Bassins(unittest.TestCase):
    def test_lambert93(self):
        x, y = B.vers_l93(46.5, 3.0)
        self.assertAlmostEqual(x, 700000, places=2)
        self.assertAlmostEqual(y, 6600000, places=2)
        lat, lon = B.depuis_l93(*B.vers_l93(48.5, -2.8))
        self.assertAlmostEqual(lat, 48.5, places=8)
        self.assertAlmostEqual(lon, -2.8, places=8)

    def test_ecoulement_franchit_les_cuvettes(self):
        # Vallée vers l'est jusqu'à la mer (dernière colonne), avec une cuvette au milieu.
        z = np.tile(np.array([9, 8, 3, 6, 5, 0], dtype=float), (5, 1)) + np.abs(np.arange(5) - 2)[:, None]
        z[:, -1] = 0
        aval, ordre = B.ecoulement(z)
        n = B.surfaces(aval, ordre)
        self.assertEqual(len(ordre), z.size)
        mer = np.flatnonzero(aval == -1)
        self.assertEqual(n[mer].sum(), z.size)  # toute l'eau sort, rien n'est perdu
        exutoire = 2 * 6 + 4
        self.assertEqual(len(B.amont(aval, ordre, exutoire)), n[exutoire])

    def test_fichiers_livres(self):
        """27 bassins, surfaces proches des surfaces publiées, poids complets."""
        b = pd.read_csv(DONNEES / "bassins.csv")
        self.assertEqual(len(b), 27)
        self.assertLess(b["ecart_pct"].abs().max(), 5)
        p = pd.read_csv(DONNEES / "bassins_points.csv")
        for _, g in p.groupby(["code", "usage"]):
            self.assertAlmostEqual(g["poids"].sum(), 1, delta=0.01)
        self.assertEqual(p.groupby("usage")["code"].nunique().to_dict(), {"mesuree": 27, "prevue": 27})


class PluieDeBassin(unittest.TestCase):
    postes = pd.DataFrame({"poste": ["a", "b"], "lat": [48.4, 48.4], "lon": [-3.0, -2.8]})

    def test_moyenne_ponderee(self):
        rr = pd.DataFrame({"a": [10.0, 0.0], "b": [10.0, 20.0]})
        pts = pd.DataFrame({"lat": [48.4, 48.4], "lon": [-3.0, -2.8], "poids": [0.5, 0.5]})
        p = PL.pluie_bassin(rr, self.postes, pts)
        self.assertAlmostEqual(p[0], 10, places=2)
        self.assertAlmostEqual(p[1], 10, delta=0.2)  # moitié du bassin sous chaque poste

    def test_releve_absent_n_est_pas_zero(self):
        rr = pd.DataFrame({"a": [np.nan, 5.0], "b": [np.nan, np.nan]})
        pts = pd.DataFrame({"lat": [48.4], "lon": [-3.0], "poids": [1.0]})
        p = PL.pluie_bassin(rr, self.postes, pts)
        self.assertTrue(np.isnan(p[0]))
        self.assertAlmostEqual(p[1], 5)


class ArchivePrevisions(unittest.TestCase):
    def test_bassin_incomplet_absent(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            pd.DataFrame({"code": ["A", "A"], "usage": "prevue", "lat": [48.0, 48.1], "lon": [-3.0, -3.0],
                          "poids": [0.75, 0.25]}).to_csv(d / "bassins_points.csv", index=False)
            v = {"rr_dm1": 0.0, "rr_d0": 4.0, "rr_d1": 8.0, "rr_d2": 0.0}
            pd.DataFrame([{"lat": 48.0, "lon": -3.0, "emission": "2025-01-01", **v},
                          {"lat": 48.1, "lon": -3.0, "emission": "2025-01-01", **{k: 0.0 for k in v}},
                          {"lat": 48.0, "lon": -3.0, "emission": "2025-01-02", **v}]).to_csv(
                              d / "pluie_prevue_points.csv.gz", index=False)
            a = S.pluie_prevue_archive(d)
        self.assertEqual(len(a), 1)  # le 2 janvier, un point manque : bassin absent, pas complété
        self.assertAlmostEqual(a["rr_d1"].iloc[0], 6)


class Suivi(unittest.TestCase):
    def doc(self, p):
        j = lambda jour: {"jour": jour, "probabilite_depassement_q99": p, "debit_max_median_m3s": 5.0,  # noqa: E731
                          "debit_max_haut_m3s": 9.0, "hauteur_attendue": {"mediane": {"m": 1.0}, "haute": {"m": None, "superieure_a_m": 1.5}}}
        return {"emission": "2026-12-20", "methode": {}, "stations": {
            "A": {"disponible": True, "q99_m3s": 8.0, "demain": j("2026-12-21"), "apres_demain": j("2026-12-22")},
            "B": {"disponible": False, "motif": "x"}}}

    def test_prevision_jamais_reecrite(self):
        j = SP.ajouter(SP.lire_journal().iloc[:0], SP.lignes(self.doc(0.4)))
        self.assertEqual(len(j), 2)
        j = SP.ajouter(j, SP.lignes(self.doc(0.9)))
        self.assertEqual(j["probabilite"].tolist(), [0.4, 0.4])

    def test_mesures_et_bilan(self):
        j = SP.ajouter(SP.lire_journal().iloc[:0], SP.lignes(self.doc(0.4)))
        i = pd.MultiIndex.from_tuples([("A", "2026-12-19"), ("A", "2026-12-21")])
        j = SP.completer_mesures(j, pd.DataFrame({"q_max_m3s": [4.0, 10.0], "h_max_m": [0.8, 1.2]}, index=i))
        b = SP.bilan(j)
        d = b["echeances"]["demain"]
        self.assertEqual((d["montees_au_dessus_du_seuil"], d["dont_montees_annoncees"], d["fausses_alertes"]), (1, 1, 0))
        self.assertAlmostEqual(d["ecart_moyen_hauteur_cm"], 20)
        self.assertNotIn("apres_demain", b["echeances"])  # pas encore mesuré : pas compté comme « sans crue »
        self.assertIn("Trop peu", b["lecture"])
        # Hub'Eau ne répond plus pour ce jour : la mesure déjà lue reste.
        self.assertEqual(SP.completer_mesures(j, pd.DataFrame())["debit_mesure_m3s"].iloc[0], 10.0)


class Recalage(unittest.TestCase):
    def test_corrige_des_probabilites_trop_basses(self):
        rng = np.random.default_rng(0)
        vrai = rng.uniform(0.01, 0.9, 40000)
        y = (rng.random(len(vrai)) < vrai).astype(float)
        annonce = 1 / (1 + np.exp(-(np.log(vrai / (1 - vrai)) - 1)))  # annoncé trop bas
        c = P.recaler(annonce, P.apprendre_recalage(annonce, y))
        self.assertLess(np.abs(c - vrai).mean(), 0.02)
        self.assertTrue((np.diff(c[np.argsort(annonce)]) >= 0).all())  # l'ordre des stations ne change pas

    def test_marge_ne_baisse_jamais_le_debit_haut(self):
        r90 = np.array([0.1, 0.2, 0.8, 1.2] * 50)
        self.assertEqual(P.apprendre_marges(r90 * 0.5, r90), {"marge_calme": 0.0, "marge_soutenu": 0.0})
        m = P.apprendre_marges(np.where(r90 >= 0.5, r90 * 1.2, r90 * 0.5), r90)
        haut = P.recaler_haut(r90, m)
        self.assertTrue((haut >= r90).all())
        self.assertAlmostEqual(haut[2] / r90[2], 1.2, places=3)

    def test_reglages_livres(self):
        c = P.lire_recalage()
        self.assertEqual(set(c), set(P.HORIZONS))
        for x in c.values():
            self.assertGreater(x["pente"], 0)
            self.assertGreaterEqual(min(x["marge_calme"], x["marge_soutenu"]), 0)

    def test_apprentissage_vraies_previsions(self):
        """Seuls les jours archivés changent ; un jour sans archive garde la pluie observée."""
        j = pd.to_datetime(["2023-01-01", "2025-01-01"])
        A = pd.DataFrame({"code": "A", "date": j, **{v: 1.0 for v in P.PLUIE}, "q1": 0.5, "sm_0_to_100": 0.3, "api95": 10.0,
                          **{f"{v}{h}": x for h in (1, 2) for v, x in (("maree", 70.0), ("pmin", 1000.0), ("vent_mer", 5.0))}})
        pluie = pd.DataFrame({v: [9.0] for v in P.PLUIE}, index=pd.MultiIndex.from_tuples([("A", j[1])], names=["code", "date"]))
        cote = pd.DataFrame({"pmin1": [990.0], "pmin2": 990.0, "vent_mer1": 8.0, "vent_mer2": 8.0}, index=[j[1]])
        X = P.avec_archive(P.combinaisons(A), pluie, cote).sort_values("date")
        self.assertEqual(X["rr_d1"].tolist(), [1.0, 9.0])
        self.assertEqual(X["pmin1"].tolist(), [1000.0, 990.0])
        self.assertAlmostEqual(X["pluie_x_sol"].iloc[1], 27 * 0.3)


class DebitAttendu(unittest.TestCase):
    @staticmethod
    def jours(codes, dates, graine=0):
        rng = np.random.default_rng(graine)
        X = pd.DataFrame([(c, d) for c in codes for d in dates], columns=["code", "date"])
        n = len(X)
        X["q1"], X["q2"], X["q3"] = rng.uniform(0.1, 1, n), rng.uniform(0.1, 1, n), rng.uniform(0.1, 1, n)
        X["dq12"], X["sm_0_to_100"] = X["q1"] - X["q2"], 0.3
        for v in P.PLUIE:
            X[v] = rng.uniform(0, 30, n)
        X["r1"] = X["q1"] ** 2 * np.exp(X["rr_d1"] / 30)  # la rivière monte avec la pluie de demain
        return X

    def test_la_station_est_decrite_par_le_seul_passe(self):
        A = self.jours(["A", "B"], pd.date_range("2020-01-01", periods=50))
        T = self.jours(["A", "B"], pd.date_range("2024-01-01", periods=5), 1)
        _, t = P.variables_debit(A, T)
        _, t2 = P.variables_debit(A, T.assign(r1=99.0))  # ce qui est arrivé ensuite ne change rien
        pd.testing.assert_frame_equal(t[P.DEBIT], t2[P.DEBIT])
        self.assertTrue(t[P.DEBIT].notna().all().all())

    def test_variation_depuis_hier(self):
        A = self.jours(["A", "B"], pd.date_range("2015-01-01", periods=1500))
        T = self.jours(["A", "B"], pd.date_range("2024-01-01", periods=100), 1)
        p = P.predire_debit(A, T, ["q1", *P.PLUIE], 1)
        self.assertTrue((p["r_p90"] >= p["r_p50"]).all())
        self.assertLess(np.median(np.abs(np.log(p["r_p50"] / T["r1"].to_numpy()))), 0.1)


class Hauteurs(unittest.TestCase):
    def test_erreur_et_courbe_du_passe_seulement(self):
        n = 900
        dates = pd.date_range("2024-01-01", periods=n)
        h = 0.5 + (np.arange(n) % 100) / 100
        hydro = pd.DataFrame({"code": "A", "date": dates.strftime("%Y-%m-%d"), "h_max_m": h, "q_max_m3s": 10 * h,
                              "h_avant_reference": 0, "qualif_q_max_m3s": 20})
        hydro.loc[n - 20:, "h_max_m"] += 1  # l'échelle change après l'émission : la courbe ne doit pas le savoir
        D = dates[n - 30].to_period("M").start_time
        k = (D - dates[0]).days
        pred = pd.DataFrame({"code": "A", "date": [D], "h": 1, "q50": 10 * h[k + 1], "q90": 10 * h[k + 1] + 1, "depasse": False})
        b = EH.bilan(EH.convertir(hydro, pred))
        self.assertEqual(b["jours"], 1)
        self.assertLess(b["erreur_moyenne_cm"], 1.01)
        self.assertEqual(b["sous_la_hauteur_haute"], 1.0)


if __name__ == "__main__":
    unittest.main()
