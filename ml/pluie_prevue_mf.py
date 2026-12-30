"""Pluie prévue Météo-France lue en direct : secours d'Open-Meteo.

Open-Meteo (meteofrance_seamless) reste la source principale de la pluie
prévue. S'il refuse (quota, 429) ou tombe en panne, le connecteur et la
prévision du jour prennent cette lecture-ci, faite à l'avance, qui vient des
MÊMES modèles de Météo-France, pris à la source :

  - AROME 0,025° (paquet SP1), un calcul toutes les 3 h, échéances 1 à 51 h ;
  - ARPEGE 0,1° (paquet SP1), un calcul toutes les 6 h, jusqu'à 102 h, pour
    les heures qu'AROME ne couvre plus (même assemblage qu'Open-Meteo :
    AROME tant qu'il couvre l'heure, ARPEGE ensuite) ;
  - heures déjà passées : premières échéances (1 à 3 h) des calculs AROME
    précédents.

Source : « Données PNT » de Météo-France sur data.gouv.fr (licence ouverte,
sans clé, fichiers gardés 14 jours). Un fichier pèse 25 à 90 Mo ; on n'en lit
que la pluie totale (« tp », cumul depuis le début du calcul) : les en-têtes
des messages GRIB2 sont parcourus par requêtes partielles (Range, 1 ko), puis
le bloc de pluie est lu d'un coup (environ 0,4 Mo par échéance).

Pluie de chaque heure, datée à la FIN de l'heure (comme Open-Meteo et les
pluviomètres), interpolée (bilinéaire) aux points des bassins (prévision
horaire et prévision du jour) et aux cinq secteurs météo du connecteur.

Sortie : data/pluie_prevue_mf.json, en dixièmes de mm. Usage :
  python pluie_prevue_mf.py                  calcul courant (24 h passées)
  python pluie_prevue_mf.py --passees 120    5 jours d'heures passées
  python pluie_prevue_mf.py --comparer       écart avec Open-Meteo aux mêmes points
"""
from __future__ import annotations

import argparse
import json
import struct
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd

from communs import DONNEES, RACINE, UA

SORTIE = RACINE / "data" / "pluie_prevue_mf.json"
# Dépôt des « Données PNT » (data.gouv.fr) : files.data.gouv.fr/meteofrance-pnt/pnt/
# redirige ici ; l'adresse directe évite une redirection par requête.
DEPOT = "https://meteofrance-pnt.s3.rbx.io.cloud.ovh.net/pnt"
SOURCE = ("Météo-France, modèles AROME 0,025° puis ARPEGE 0,1°, lus en direct (« Données PNT », data.gouv.fr, "
          "licence ouverte)")

# Fichiers SP1 de chaque modèle : (première, dernière échéance) ; AROME : toutes les 3 h, ARPEGE : toutes les 6 h.
MODELES = {
    "arome": {"dossier": "arome/0025/SP1", "prefixe": "arome__0025__SP1", "pas_calcul_h": 3, "fmt": "{:02d}H",
              "fichiers": [(0, 6), (7, 12), (13, 18), (19, 24), (25, 30), (31, 36), (37, 42), (43, 48), (49, 51)]},
    "arpege": {"dossier": "arpege/01/SP1", "prefixe": "arpege__01__SP1", "pas_calcul_h": 6, "fmt": "{:03d}H",
               "fichiers": [(0, 12), (13, 24), (25, 36), (37, 48), (49, 60), (61, 72), (73, 84), (85, 96), (97, 102)]},
}
# Pluie totale : discipline 0, catégorie 1, paramètre 52, cumul (modèle de produit 4.8).
TP = (0, 1, 52, 8)

# Cinq secteurs météo du connecteur (lib/meteo.js, SECTEURS), lus aussi en secours.
SECTEURS = [(48.51, -2.77), (48.73, -3.46), (48.56, -3.15), (48.18, -2.75), (48.45, -2.04)]


# ------------------------------------------------------------------ points

def points() -> list[tuple[float, float]]:
    """Points de pluie prévue des bassins (prévision horaire et prévision du jour), secteurs météo,
    puis points des communes (grille d'Eau 22, data/points_communes.json : carte Météo de Crues 22)."""
    horaire = json.loads((RACINE / "data" / "prevision_horaire.json").read_text())["points_prevus"]
    bassins = pd.read_csv(DONNEES / "bassins_points.csv")
    bassins = bassins[bassins["usage"] == "prevue"][["lat", "lon"]].drop_duplicates()
    communes = json.loads((RACINE / "data" / "points_communes.json").read_text())["points"]
    vus, out = set(), []
    for lat, lon in [*map(tuple, horaire), *bassins.itertuples(index=False), *SECTEURS, *map(tuple, communes)]:
        k = (round(float(lat), 4), round(float(lon), 4))
        if k not in vus:
            vus.add(k)
            out.append(k)
    return out


# ------------------------------------------------------------------ lecture GRIB2 partielle

class Depot:
    """Lecture du dépôt par une session gardée ouverte (une requête partielle ≈ 0,15 s au lieu de 0,5 s)."""

    def __init__(self, base: str = DEPOT):
        import requests
        self.base = base
        self.s = requests.Session()
        self.s.headers["User-Agent"] = UA
        self.requetes = 0
        self.octets = 0

    def url(self, modele: str, calcul: datetime, debut: int, fin: int) -> str:
        m = MODELES[modele]
        r = calcul.strftime("%Y-%m-%dT%H:%M:%SZ")
        ech = m["fmt"].format(debut) + m["fmt"].format(fin)
        return f"{self.base}/{r}/{m['dossier']}/{m['prefixe']}__{ech}__{r}.grib2"

    def taille(self, url: str) -> int | None:
        for essai in range(3):
            try:
                r = self.s.head(url, timeout=30)
                self.requetes += 1
                if r.status_code == 404 or r.status_code == 403:
                    return None
                r.raise_for_status()
                return int(r.headers["Content-Length"])
            except Exception:
                if essai == 2:
                    raise
                time.sleep(2 * (essai + 1))
        return None

    def octets_de(self, url: str, a: int, b: int) -> bytes:
        for essai in range(4):
            try:
                r = self.s.get(url, headers={"Range": f"bytes={a}-{b}"}, timeout=60)
                self.requetes += 1
                if r.status_code == 429:
                    # Le dépôt n'annonce aucun quota : on ne force pas, on attend ce qu'il demande.
                    time.sleep(min(60, float(r.headers.get("Retry-After", 10))))
                    continue
                r.raise_for_status()
                self.octets += len(r.content)
                return r.content
            except Exception:
                if essai == 3:
                    raise
                time.sleep(2 * (essai + 1))
        raise RuntimeError(f"{url} : lecture refusée")


def entete(h: bytes) -> tuple[int, tuple[int, int, int, int]]:
    """Longueur totale d'un message GRIB2 et (discipline, catégorie, paramètre, modèle de produit)."""
    if h[:4] != b"GRIB" or h[7] != 2:
        raise ValueError("en-tête GRIB2 attendu")
    total = struct.unpack(">Q", h[8:16])[0]
    p = 16
    while p + 5 <= len(h):
        longueur, numero = struct.unpack(">I", h[p:p + 4])[0], h[p + 4]
        if numero == 4:
            return total, (h[6], h[p + 9], h[p + 10], struct.unpack(">H", h[p + 7:p + 9])[0])
        p += longueur
    raise ValueError("section 4 hors des premiers octets lus")


def bloc_pluie(depot: Depot, url: str) -> bytes | None:
    """Messages de pluie totale d'un fichier (contigus), ou None si le fichier n'est pas (encore) publié."""
    taille = depot.taille(url)
    if taille is None:
        return None
    off, debut, fin = 0, None, None
    while off < taille:
        total, cle = entete(depot.octets_de(url, off, min(off + 2047, taille - 1)))
        if cle == TP:
            debut = off if debut is None else debut
            fin = off + total
        elif debut is not None:
            break  # bloc de pluie passé : inutile de lire la suite
        off += total
    if debut is None:
        raise RuntimeError(f"{url} : pas de pluie totale dans le fichier")
    return depot.octets_de(url, debut, fin - 1)


class Grille:
    """Interpolation bilinéaire d'une grille régulière lat/lon aux points (indices calculés une fois)."""

    def __init__(self, g, pts):
        import eccodes
        k = lambda n: eccodes.codes_get(g, n)  # noqa: E731
        self.ni, self.nj = k("Ni"), k("Nj")
        la1, lo1 = k("latitudeOfFirstGridPointInDegrees"), k("longitudeOfFirstGridPointInDegrees")
        di, dj = k("iDirectionIncrementInDegrees"), k("jDirectionIncrementInDegrees")
        if k("iScansNegatively") or k("jScansPositively"):
            raise ValueError("balayage de grille inattendu")
        lo1 = lo1 - 360 if lo1 >= 180 else lo1  # ECMWF : 180° vers l’est ; AROME : 348°
        self.cle = (self.ni, self.nj, la1, lo1, di, dj)
        self.poids = []
        for lat, lon in pts:
            x, y = (lon - lo1) / di, (la1 - lat) / dj
            i, j = int(np.floor(x)), int(np.floor(y))
            fx, fy = x - i, y - j
            if not (0 <= i < self.ni - 1 and 0 <= j < self.nj - 1):
                raise ValueError(f"point {lat}, {lon} hors de la grille")
            self.poids.append([(j * self.ni + i, (1 - fx) * (1 - fy)), (j * self.ni + i + 1, fx * (1 - fy)),
                               ((j + 1) * self.ni + i, (1 - fx) * fy), ((j + 1) * self.ni + i + 1, fx * fy)])

    def aux_points(self, v: np.ndarray, manquant: float) -> np.ndarray:
        out = []
        for p in self.poids:
            vals = [(v[n], w) for n, w in p]
            out.append(np.nan if any(x == manquant for x, _ in vals) else sum(x * w for x, w in vals))
        return np.array(out)


def cumuls(octets: bytes, pts, grilles: dict) -> dict[int, np.ndarray]:
    """Cumul de pluie depuis le début du calcul (mm) aux points, par échéance (h)."""
    import eccodes
    out, off = {}, 0
    while off < len(octets):
        total = struct.unpack(">Q", octets[off + 8:off + 16])[0]
        g = eccodes.codes_new_from_message(octets[off:off + total])
        try:
            if eccodes.codes_get(g, "startStep") != 0:
                raise ValueError("cumul de pluie qui ne part pas du début du calcul")
            gr = Grille(g, pts)
            gr = grilles.setdefault(gr.cle, gr)
            out[int(eccodes.codes_get(g, "endStep"))] = gr.aux_points(eccodes.codes_get_values(g), eccodes.codes_get(g, "missingValue"))
        finally:
            eccodes.codes_release(g)
        off += total
    return out


def horaires(c: dict[int, np.ndarray], calcul: datetime) -> dict[datetime, np.ndarray]:
    """Pluie de chaque heure (fin d'heure) à partir des cumuls ; une échéance manquante laisse l'heure vide."""
    out = {}
    for e in sorted(c):
        avant = np.zeros_like(c[e]) if e == 1 else c.get(e - 1)
        if e >= 1 and avant is not None:
            out[calcul + timedelta(hours=e)] = np.clip(c[e] - avant, 0, None)  # arrondis d'encodage : jamais < 0
    return out


# ------------------------------------------------------------------ calculs disponibles

def dernier_calcul(depot: Depot, modele: str, maintenant: datetime, essais: int = 6) -> datetime | None:
    """Dernier calcul complet du modèle : tous ses fichiers, car ils ne sont pas toujours publiés dans l'ordre."""
    m = MODELES[modele]
    pas = m["pas_calcul_h"]
    r = maintenant.replace(minute=0, second=0, microsecond=0)
    r -= timedelta(hours=r.hour % pas)
    for _ in range(essais):
        if all(depot.taille(depot.url(modele, r, *f)) is not None for f in reversed(m["fichiers"])):
            return r
        r -= timedelta(hours=pas)
    return None


def lire_calcul(depot: Depot, modele: str, calcul: datetime, pts, grilles: dict, de: int = 1, a: int = 102) -> dict[datetime, np.ndarray]:
    """Pluie horaire d'un calcul, échéances de..a (fichiers utiles seulement, lus en parallèle).

    Le cumul de l'échéance de−1 est lu aussi (pluie de la première heure)."""
    fichiers = [f for f in MODELES[modele]["fichiers"] if f[1] >= de - 1 and f[0] <= a]
    with ThreadPoolExecutor(max_workers=6) as ex:
        blocs = list(ex.map(lambda f: bloc_pluie(depot, depot.url(modele, calcul, *f)), fichiers))
    c = {}
    for f, b in zip(fichiers, blocs):
        if b is None:
            raise RuntimeError(f"{modele} {calcul:%Y-%m-%d %H} UTC : fichier {f} absent")
        c.update(cumuls(b, pts, grilles))
    return {t: v for t, v in horaires(c, calcul).items() if calcul + timedelta(hours=de) <= t <= calcul + timedelta(hours=a)}


def assembler(maintenant: datetime, passees_h: int, depot: Depot | None = None, pts=None) -> dict:
    """Pluie horaire aux points : heures passées (calculs AROME précédents), AROME courant, ARPEGE au-delà."""
    depot = depot or Depot()
    pts = pts or points()
    grilles: dict = {}
    ra = dernier_calcul(depot, "arome", maintenant)
    rp = dernier_calcul(depot, "arpege", maintenant)
    if ra is None:
        raise RuntimeError("aucun calcul AROME complet publié dans les 18 dernières heures")
    serie = lire_calcul(depot, "arome", ra, pts, grilles, 1, 51)
    fin_arome = max(serie)
    if rp is not None:
        de = int((fin_arome - rp) / timedelta(hours=1)) + 1
        for t, v in lire_calcul(depot, "arpege", rp, pts, grilles, max(1, de), 102).items():
            serie.setdefault(t, v)
    # Heures passées : chaque calcul AROME précédent donne ses 3 premières heures (6 si le suivant manque).
    debut = ra - timedelta(hours=passees_h)
    passes = []
    r = ra - timedelta(hours=3)
    while r + timedelta(hours=3) > debut:
        passes.append(r)
        r -= timedelta(hours=3)

    def un_passe(r):
        try:
            return r, lire_calcul(depot, "arome", r, pts, grilles, 1, 6)
        except RuntimeError as e:
            print(f"calcul AROME {r:%Y-%m-%d %H} UTC non lu : {e}")
            return r, {}
    with ThreadPoolExecutor(max_workers=3) as ex:
        lus = dict(ex.map(un_passe, passes))
    # Du plus récent au plus ancien : l'heure prend le calcul le plus récent qui la couvre (1 à 3 h),
    # et les échéances 4 à 6 h ne servent que si le calcul suivant manque.
    for r in passes:
        for t, v in sorted(lus[r].items()):
            if debut < t <= ra:
                serie.setdefault(t, v)
    return {"arome": ra, "arpege": rp, "fin_arome": fin_arome, "points": pts, "serie": serie}


def document(a: dict, maintenant: datetime) -> dict:
    """Fichier publié : une série par point, une valeur par heure (dixièmes de mm, null si inconnue)."""
    heures = sorted(a["serie"])
    t0, t1 = heures[0], heures[-1]
    toutes = [t0 + timedelta(hours=k) for k in range(int((t1 - t0) / timedelta(hours=1)) + 1)]
    iso = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ") if t else None  # noqa: E731
    valeurs = []
    for n in range(len(a["points"])):
        ligne = []
        for t in toutes:
            v = a["serie"].get(t)
            x = None if v is None or np.isnan(v[n]) else int(round(float(v[n]) * 10))
            ligne.append(x)
        valeurs.append(ligne)
    return {
        "genere_utc": iso(maintenant),
        "source": SOURCE,
        "calculs": {"arome": iso(a["arome"]), "arpege": iso(a["arpege"])},
        "arome_jusqu_a": iso(a["fin_arome"]),
        "premiere_heure": iso(t0),
        "date_des_valeurs": "fin de l'heure (UTC), pluie tombée pendant l'heure qui précède",
        "unite": "dixièmes de mm",
        "points": [[lat, lon] for lat, lon in a["points"]],
        "pluie": valeurs,
    }


# ------------------------------------------------------------------ comparaison avec Open-Meteo

def comparer(doc: dict) -> None:
    """Écart avec Open-Meteo (meteofrance_seamless) aux mêmes points et aux mêmes heures. Une seule requête."""
    import urllib.parse
    from communs import get
    pts = doc["points"]
    q = urllib.parse.urlencode({"latitude": ",".join(f"{p[0]:.4f}" for p in pts), "longitude": ",".join(f"{p[1]:.4f}" for p in pts),
                                "hourly": "precipitation", "models": "meteofrance_seamless", "past_days": 1, "forecast_days": 4,
                                "timezone": "GMT", "timeformat": "unixtime"})
    om = json.loads(get(f"https://api.open-meteo.com/v1/forecast?{q}", essais=1, delai=60))
    om = om if isinstance(om, list) else [om]
    t0 = pd.Timestamp(doc["premiere_heure"])
    lignes = []
    for n, r in enumerate(om):
        s = pd.Series(r["hourly"]["precipitation"], index=pd.to_datetime(r["hourly"]["time"], unit="s", utc=True), dtype=float)
        mf = pd.Series([None if x is None else x / 10 for x in doc["pluie"][n]],
                       index=pd.date_range(t0, periods=len(doc["pluie"][n]), freq="h"), dtype=float)
        j = pd.concat({"mf": mf, "om": s}, axis=1).dropna()
        j["point"] = n
        lignes.append(j)
    J = pd.concat(lignes)
    J["ech"] = ((J.index - pd.Timestamp(doc["calculs"]["arome"])) / pd.Timedelta(hours=1)).astype(int)
    J["periode"] = pd.cut(J["ech"], [-1000, 0, 24, 51, 1000], labels=["passé", "0-24 h", "25-51 h", "au-delà (ARPEGE)"])
    print(f"{len(pts)} points, {J.index.nunique()} heures communes")
    for p, g in J.groupby("periode", observed=True):
        cum = g.groupby("point")[["mf", "om"]].sum()
        print(f"{p:>18} : écart horaire moyen {np.mean(np.abs(g.mf - g.om)):.2f} mm, corrélation {g.mf.corr(g.om):.3f} ; "
              f"cumul moyen par point MF {cum.mf.mean():.1f} mm, Open-Meteo {cum.om.mean():.1f} mm, "
              f"écart de cumul moyen {np.mean(np.abs(cum.mf - cum.om)):.1f} mm (max {np.max(np.abs(cum.mf - cum.om)):.1f})")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--passees", type=int, default=24, help="heures passées à reconstituer (calculs AROME précédents)")
    ap.add_argument("--comparer", action="store_true", help="écart avec Open-Meteo aux mêmes points et heures")
    ap.add_argument("--sortie", default=str(SORTIE))
    args = ap.parse_args()
    maintenant = datetime.now(timezone.utc).replace(microsecond=0)
    depot = Depot()
    t = time.time()
    a = assembler(maintenant, args.passees, depot)
    doc = document(a, maintenant)
    with open(args.sortie, "w") as f:
        f.write(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"AROME {doc['calculs']['arome']}, ARPEGE {doc['calculs']['arpege']} : {len(doc['points'])} points, "
          f"{len(doc['pluie'][0])} heures dès {doc['premiere_heure']} ; {depot.requetes} requêtes, "
          f"{depot.octets / 1e6:.0f} Mo lus en {time.time() - t:.0f} s → {args.sortie}")
    if args.comparer:
        comparer(doc)


if __name__ == "__main__":
    sys.exit(main())
