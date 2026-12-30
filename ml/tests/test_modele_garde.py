"""Modèle gardé d'un matin à l'autre : repris moins de 7 jours, réappris si quelque chose a changé."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import prevision_du_jour as J  # noqa: E402

J0 = pd.Timestamp("2026-12-21")


class ModeleGarde(unittest.TestCase):
    def setUp(self):
        dossier = tempfile.TemporaryDirectory()
        self.addCleanup(dossier.cleanup)
        self.chemin = Path(dossier.name) / "modele" / "m.pkl"
        self.cle = "a"
        apprendre = lambda B, tables, D: {"appris_le": D.strftime("%Y-%m-%d"), "q99": {}, "echeances": {}}  # noqa: E731
        for cible, valeur in (("apprendre", apprendre), ("empreinte", lambda: self.cle)):
            p = mock.patch.object(J, cible, valeur)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.dict("os.environ")
        p.start()
        self.addCleanup(p.stop)
        J.os.environ.pop("GITHUB_OUTPUT", None)

    def appris_le(self, jours):
        return J.modele_courant(None, None, J0 + pd.Timedelta(days=jours), self.chemin)["appris_le"]

    def test_repris_puis_reappris_au_bout_de_sept_jours(self):
        self.assertEqual([self.appris_le(n) for n in (0, 1, 6, 7, 8)],
                         ["2026-12-21"] * 3 + ["2026-12-28"] * 2)

    def test_reappris_si_le_code_ou_les_series_changent(self):
        self.appris_le(0)
        self.cle = "b"
        self.assertEqual(self.appris_le(1), "2026-12-22")

    def test_jamais_un_modele_appris_apres_le_jour_calcule(self):
        self.appris_le(3)
        self.assertEqual(self.appris_le(0), "2026-12-21")

    def test_fichier_illisible_reappris(self):
        self.appris_le(0)
        self.chemin.write_bytes(b"abime")
        self.assertEqual(self.appris_le(1), "2026-12-22")


if __name__ == "__main__":
    unittest.main()
