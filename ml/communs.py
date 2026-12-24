"""Outils communs à la constitution de la base d'apprentissage.

Aucune dépendance réseau autre que la bibliothèque standard : urllib lit
HTTPS_PROXY et le magasin de certificats du système.
"""
from __future__ import annotations

import gzip
import io
import json
import math
import time
import urllib.error
import urllib.request
from pathlib import Path

RACINE = Path(__file__).resolve().parent.parent
DONNEES = RACINE / "ml" / "donnees"
BRUT = RACINE / "ml" / "brut"  # téléchargements bruts, non versionnés
UA = "Crues22-MCP-ML (+https://crues22.vercel.app)"


def stations() -> dict[str, dict]:
    """Stations suivies, avec les champs relevés dans les référentiels officiels."""
    suivies = json.loads((RACINE / "data" / "stations.json").read_text())["stations"]
    ref = json.loads((RACINE / "data" / "referentiels.json").read_text())["stations"]
    out = {}
    for code, aff in suivies.items():
        r = ref[code]
        hauteurs = sorted((c["hauteur_m"] for c in r.get("crues_reference", [])), reverse=True)[:3]
        out[code] = {
            "code": code,
            "nom": r["nom"],
            "cours_eau": r.get("cours_eau"),
            "bassin": aff.get("bassin"),
            "lat": r["lat"],
            "lon": r["lon"],
            "reference_altimetrique_depuis": r.get("reference_altimetrique_depuis"),
            # Premier seuil du connecteur : plus bas des trois plus hautes crues de référence.
            "premier_seuil_m": min(hauteurs) if hauteurs else None,
            "seuils_m": hauteurs,
        }
    return out


def get(url: str, essais: int = 5, delai: float = 60.0) -> bytes:
    """GET avec relances exponentielles ; lève l'erreur après le dernier essai."""
    derniere = None
    for i in range(essais):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=delai) as r:
                return r.read()
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            # 206 (page partielle Hub'Eau) arrive comme succès ; 4xx définitifs sauf 429.
            if isinstance(e, urllib.error.HTTPError) and e.code < 500 and e.code != 429:
                raise
            derniere = e
            if isinstance(e, urllib.error.HTTPError) and e.code == 429:
                # Quota dépassé : attendre ce que le serveur demande (plafonné), sinon 30 s, 60 s…
                try:
                    attente = float(e.headers.get("Retry-After") or 0)
                except ValueError:
                    attente = 0.0
                time.sleep(min(300.0, attente or 30.0 * 2 ** i))
            else:
                time.sleep(2 ** i)
    raise RuntimeError(f"Échec après {essais} essais : {url} ({derniere})")


def get_json(url: str, **kw) -> dict:
    return json.loads(get(url, **kw))


def hubeau_tout(url: str) -> list[dict]:
    """Toutes les pages d'une requête Hub'Eau (pagination par « next »)."""
    lignes: list[dict] = []
    while url:
        page = get_json(url)
        lignes.extend(page.get("data", []))
        url = page.get("next")
    return lignes


def distance_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p = math.pi / 180
    a = (math.sin((lat2 - lat1) * p / 2) ** 2
         + math.cos(lat1 * p) * math.cos(lat2 * p) * math.sin((lon2 - lon1) * p / 2) ** 2)
    return 12742 * math.asin(math.sqrt(a))


def ecrire_csv_gz(df, nom: str) -> Path:
    """CSV compressé, déterministe (pas d'horodatage gzip) pour des diffs stables."""
    DONNEES.mkdir(parents=True, exist_ok=True)
    chemin = DONNEES / nom
    texte = df.to_csv(index=False, lineterminator="\n").encode()
    with open(chemin, "wb") as f, gzip.GzipFile(fileobj=f, mode="wb", mtime=0, filename="") as g:
        g.write(texte)
    return chemin


def lire_gz_texte(contenu: bytes) -> io.StringIO:
    return io.StringIO(gzip.decompress(contenu).decode("utf-8", errors="replace"))
