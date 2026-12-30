"""Tests du secours pluie Météo-France (fonctions pures, sans réseau)."""
import struct
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pluie_prevue_mf as MF  # noqa: E402

R = datetime(2026, 12, 27, 0, tzinfo=timezone.utc)
H = timedelta(hours=1)


def message(discipline, cat, num, modele, longueur=500):
    """En-tête GRIB2 minimal : sections 0, 1 (21 o), 3 (30 o), 4 (34 o)."""
    s0 = b"GRIB" + b"\0\0" + bytes([discipline, 2]) + struct.pack(">Q", longueur)
    s1 = struct.pack(">I", 21) + bytes([1]) + bytes(16)
    s3 = struct.pack(">I", 30) + bytes([3]) + bytes(25)
    s4 = struct.pack(">I", 34) + bytes([4]) + b"\0\0" + struct.pack(">H", modele) + bytes([cat, num]) + bytes(23)
    return s0 + s1 + s3 + s4


class Entete(unittest.TestCase):
    def test_pluie_totale_reconnue(self):
        total, cle = MF.entete(message(0, 1, 52, 8, 1234))
        self.assertEqual(total, 1234)
        self.assertEqual(cle, MF.TP)
        self.assertNotEqual(MF.entete(message(0, 1, 52, 0))[1], MF.TP)  # valeur instantanée, pas un cumul

    def test_pas_grib(self):
        with self.assertRaises(ValueError):
            MF.entete(b"XXXX" + bytes(60))


class Horaires(unittest.TestCase):
    def test_pluie_de_chaque_heure(self):
        c = {1: np.array([0.5]), 2: np.array([1.5]), 3: np.array([1.49]), 5: np.array([4.0])}
        h = MF.horaires(c, R)
        self.assertAlmostEqual(h[R + H][0], 0.5)
        self.assertAlmostEqual(h[R + 2 * H][0], 1.0)
        self.assertEqual(h[R + 3 * H][0], 0.0)  # arrondi d'encodage : jamais négatif
        self.assertNotIn(R + 5 * H, h)  # échéance 4 manquante : l'heure 5 reste inconnue
        self.assertNotIn(R + 4 * H, h)


class Grille(unittest.TestCase):
    def test_bilineaire_et_manquant(self):
        g = MF.Grille.__new__(MF.Grille)
        g.poids = [[(0, 0.25), (1, 0.25), (2, 0.25), (3, 0.25)], [(0, 0.5), (4, 0.5)]]
        v = MF.Grille.aux_points(g, np.array([1.0, 2.0, 3.0, 4.0, 9999.0]), 9999.0)
        self.assertAlmostEqual(v[0], 2.5)
        self.assertTrue(np.isnan(v[1]))


class Document(unittest.TestCase):
    def test_dixiemes_et_trous(self):
        serie = {R + H: np.array([0.26, np.nan]), R + 3 * H: np.array([1.0, 2.0])}
        d = MF.document({"arome": R, "arpege": None, "fin_arome": R + 3 * H, "points": [(48.5, -2.7), (48.6, -3.1)], "serie": serie}, R)
        self.assertEqual(d["premiere_heure"], "2026-12-27T01:00:00Z")
        self.assertEqual(d["pluie"], [[3, None, 10], [None, None, 20]])
        self.assertIsNone(d["calculs"]["arpege"])


class DernierCalcul(unittest.TestCase):
    """Météo-France ne publie pas toujours les fichiers dans l'ordre (28/12/2026 : 49-51 h avant 43-48 h)."""

    class Depot(MF.Depot):
        def __init__(self, absents):
            self.base, self.absents = MF.DEPOT, absents

        def taille(self, url):
            return None if url in self.absents else 1

    def test_calcul_en_cours_de_publication_ignore(self):
        maintenant = R + 13 * H
        absent = MF.Depot.url(self.Depot(set()), "arome", R + 12 * H, 43, 48)
        self.assertEqual(MF.dernier_calcul(self.Depot({absent}), "arome", maintenant), R + 9 * H)
        self.assertEqual(MF.dernier_calcul(self.Depot(set()), "arome", maintenant), R + 12 * H)


class Points(unittest.TestCase):
    def test_points_des_communes_compris(self):
        """La carte Météo de Crues 22 prend la pluie aux points des communes (grille d'Eau 22)."""
        import json
        pts = set(MF.points())
        communes = json.loads((MF.RACINE / "data" / "points_communes.json").read_text())["points"]
        for lat, lon in communes:
            self.assertIn((round(lat, 4), round(lon, 4)), pts)
        for z in MF.SECTEURS:
            self.assertIn(z, pts)
        self.assertEqual(len(pts), len(MF.points()), "sans doublon")


if __name__ == "__main__":
    unittest.main()
