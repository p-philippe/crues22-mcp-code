"""Prévision du jour : crues de DEMAIN et d'APRÈS-DEMAIN, à partir d'aujourd'hui.

Modèle évalué dans prevision_j0.py (docs : ml/resultats/prevision_j0/). Chaque
matin, pour le jour d'émission D = aujourd'hui (UTC) :

  1. Entrées, toutes datées :
     - débits maximaux d'hier (D−1), D−2, D−3 : élaborés Hub'Eau, sinon estimés
       à partir du temps réel (temps_reel.py), marqués comme tels ;
     - pluie observée, moyenne du bassin versant (Météo-France) jusqu'au cumul RR
       de D−2, cumuls et indices de pluie antérieure ;
     - pluie prévue, cumuls 06 h → 06 h d'hier, aujourd'hui, demain et
       après-demain (Open-Meteo, meteofrance_seamless : AROME puis ARPEGE),
       moyenne du bassin versant : même source que l'évaluation ;
     - humidité des sols ERA5-Land d'hier (dernier jour disponible sinon) ;
     - côte : pression minimale et vent de mer prévus pour demain et
       après-demain (ECMWF IFS), indice de marée (calcul astronomique),
       niveau de pleine mer approché ;
     - combinaisons et nombre de facteurs défavorables réunis.
  2. Modèle : arbres de décision boostés, réappris chaque semaine (ou dès que le
     code ou les séries changent, voir modele_courant) sur tout
     l'historique (chaque station depuis le début de sa série, 1972 à 2015 → hier), une probabilité par échéance de dépasser le
     Q99 de la station, et le débit maximal attendu (médiane, 90 %).
  3. Indicateur estuaire (expérimental, non évalué) : rivière amont prévue
     haute × pleine mer de vives-eaux × surcote, pour chaque estuaire.

Sortie : data/prevision_j0.json (outil get_prevision du connecteur).
Usage : python prevision_du_jour.py [--sans-recent]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pickle
import sys
import time
import urllib.parse
import warnings
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import prevision_j0 as P
import sklearn
from pluie import points_bassin
from series import COLONNE_PLUIE, QUALIF_DOUTEUSE, RECENT_JOURS, combler, completer, hydro_recent, pluie_recente, ref_altimetrique
from communs import DONNEES, RACINE, distance_km, get, stations
from meteo_era5 import COTE, SOLS as SOLS_ERA5, lire as lire_era5
import temps_reel as tr

SORTIE = RACINE / "data" / "prevision_j0.json"
RAPPORT = RACINE / "ml" / "resultats" / "prevision_j0" / "rapport.json"
APPORT = RACINE / "ml" / "resultats" / "prevision_j0" / "apport_parametres_final.csv"
PREVISION = ["https://api.open-meteo.com/v1/forecast", "https://previous-runs-api.open-meteo.com/v1/forecast"]
SUIVI = RACINE / "ml" / "suivi" / "bilan.json"
MODELE = RACINE / "ml" / "modele" / "prevision_j0.pkl"  # gardé d'un matin à l'autre par la tâche GitHub, jamais publié
MODELE_JOURS = 7
SEUIL_ALERTE = 0.3
# Méthode : 1 jusqu'au 22/12/2026 ; 2 : pluie de bassin, vraies prévisions apprises, recalage ;
# 3 : débit attendu appris comme variation depuis hier (hauteurs plus justes quand l'eau monte) ;
# 4 : courbe débit-hauteur prolongée par les débits « douteux » des plus fortes crues.
VERSION = "4"

# Estuaires : stations amont (débit prévu par le modèle) et communes exposées.
ESTUAIRES = [
    {"nom": "Trieux à Pontrieux", "communes": ["Pontrieux", "Ploëzal", "Lézardrieux"], "amont": ["J172172001", "J181301001"]},
    {"nom": "Jaudy et Guindy à Tréguier", "communes": ["Tréguier", "La Roche-Jaudy", "Plouguiel"], "amont": ["J202301001", "J203401001"]},
    {"nom": "Léguer à Lannion", "communes": ["Lannion", "Ploubezre"], "amont": ["J223302001"]},
    {"nom": "Gouët au Légué (Saint-Brieuc)", "communes": ["Saint-Brieuc", "Plérin"], "amont": ["J151301001", "J140531001"]},
    {"nom": "Ic à Binic", "communes": ["Binic-Étables-sur-Mer"], "amont": ["J161401002"]},
    {"nom": "Gouessant et Evron (baie de Saint-Brieuc)", "communes": ["Hillion", "Morieux", "Lamballe-Armor"], "amont": ["J131301001", "J132401001"]},
    {"nom": "Frémur à Lancieux", "communes": ["Lancieux", "Ploubalay"], "amont": ["J100452001"]},
]
# Repères de l'indicateur estuaire (hypothèses, non évaluées faute de hauteurs observées en estuaire).
VIVES_EAUX = 90          # indice de marée (≈ coefficient)
SURCOTE_CM = 20          # baromètre inverse + vent de mer
RIVIERE_HAUTE = (SEUIL_ALERTE, 0.7)   # probabilité de dépasser le Q99, ou débit médian ≥ 70 % du Q99


# ------------------------------------------------------------------ données du jour

def lire_prevision(lats, lons, hourly: list[str], modele: str, passes: int = 5, jours: int = 4) -> list[dict]:
    q = urllib.parse.urlencode({
        "latitude": ",".join(f"{x:.4f}" for x in lats), "longitude": ",".join(f"{x:.4f}" for x in lons),
        "hourly": ",".join(hourly), "models": modele, "past_days": passes, "forecast_days": jours, "timezone": "UTC"})
    derniere = None
    for url in PREVISION:
        try:
            r = json.loads(get(f"{url}?{q}", essais=3, delai=120))
            if isinstance(r, dict) and r.get("error"):
                raise RuntimeError(r.get("reason"))
            return r if isinstance(r, list) else [r]
        except Exception as e:  # limite de débit ou panne : second point d'accès
            derniere = e
            time.sleep(5)
    raise RuntimeError(f"prévisions Open-Meteo indisponibles : {derniere}")


def cumuls_rr(heures: pd.Series, D: pd.Timestamp, decalages=range(-4, 3)) -> dict[int, float]:
    """Cumuls 06 h → 06 h (au sens Météo-France) des jours D+k ; heures : index UTC « fin d'heure »."""
    out = {}
    for k in decalages:
        debut = D + pd.Timedelta(days=k, hours=7)
        fen = heures.reindex(pd.date_range(debut, periods=24, freq="h"))
        out[k] = round(float(fen.sum()), 1) if fen.notna().sum() >= 22 else np.nan
    return out


def heures_meteo_france(pts: pd.DataFrame, D: pd.Timestamp, maintenant: datetime) -> tuple[dict, dict]:
    """Secours d'Open-Meteo : mêmes modèles (AROME puis ARPEGE) lus en direct chez Météo-France
    (pluie_prevue_mf.py), heures passées depuis D−5 comprises (calculs AROME précédents)."""
    import pluie_prevue_mf as MF
    cles = [(round(float(a), 4), round(float(o), 4)) for a, o in zip(pts["lat"], pts["lon"])]
    passees = int((maintenant - (D - pd.Timedelta(days=5)).to_pydatetime().replace(tzinfo=timezone.utc)) / timedelta(hours=1))
    a = MF.assembler(maintenant, passees, pts=cles)
    index = pd.DatetimeIndex(sorted(a["serie"]))
    heures = {k: pd.Series([a["serie"][t][n] for t in index], index=index.tz_localize(None), dtype=float)
              for n, k in enumerate(zip(pts["lat"], pts["lon"]))}
    iso = lambda t: t.strftime("%Y-%m-%dT%H:%M:%SZ") if t else None  # noqa: E731
    return heures, {"source": MF.SOURCE, "calcul_arome": iso(a["arome"]), "calcul_arpege": iso(a["arpege"])}


def pluies_prevues(D: pd.Timestamp, maintenant: datetime | None = None) -> tuple[dict[str, dict[int, float]], dict | None]:
    """Pluie prévue moyenne de chaque bassin ; absente si un point du bassin manque.

    Open-Meteo d'abord ; s'il refuse ou tombe en panne, secours Météo-France en direct (dit dans la sortie)."""
    bassins = points_bassin("prevue")
    pts = pd.concat(bassins.values())[["lat", "lon"]].drop_duplicates()
    heures, secours = {}, None
    try:
        for i in range(0, len(pts), 10):
            lot = pts.iloc[i:i + 10]
            for k, r in zip(zip(lot["lat"], lot["lon"]), lire_prevision(lot["lat"], lot["lon"], ["precipitation"], "meteofrance_seamless")):
                heures[k] = pd.Series(r["hourly"]["precipitation"], index=pd.to_datetime(r["hourly"]["time"]), dtype=float)
    except Exception as e:
        print(f"Pluie prévue Open-Meteo indisponible ({e}) : secours Météo-France en direct.")
        heures, secours = heures_meteo_france(pts, D, maintenant or datetime.now(timezone.utc))
        secours["pourquoi"] = f"Open-Meteo indisponible ({e})"
    return ({code: cumuls_rr(sum(heures[(a, o)] * w for a, o, w in p.itertuples(index=False)) / p["poids"].sum(), D)
             for code, p in bassins.items()}, secours)


def cote_jours(rs: list[dict], D: pd.Timestamp) -> dict[int, dict]:
    """Pression minimale et vent de mer de demain (1) et d'après-demain (2), mêmes définitions que la réanalyse."""
    jours = {}
    for r in rs:
        h = pd.DataFrame(r["hourly"])
        h["time"] = pd.to_datetime(h["time"])
        di = np.radians(h["wind_direction_10m"].astype(float))
        h = h.assign(u=h["wind_speed_10m"] * np.sin(di), v=h["wind_speed_10m"] * np.cos(di), jour=h["time"].dt.normalize())
        g = h.groupby("jour").agg(p=("pressure_msl", "min"), vmax=("wind_speed_10m", "max"), u=("u", "mean"), v=("v", "mean"))
        g["vm"] = g["vmax"] * np.clip(g["v"] / np.hypot(g["u"], g["v"]), 0, None)
        for k in (1, 2):
            j = D + pd.Timedelta(days=k)
            if j in g.index:
                a = jours.setdefault(k, {"pmin": np.inf, "vent_mer": 0.0})
                a["pmin"] = min(a["pmin"], float(g.at[j, "p"]))
                a["vent_mer"] = max(a["vent_mer"], float(g.at[j, "vm"]))
    return jours


def cote_prevue(D: pd.Timestamp, maintenant: datetime | None = None) -> tuple[dict[int, dict], dict | None]:
    """Pression et vent côtiers prévus (ECMWF IFS) : Open-Meteo d'abord ; s'il refuse ou tombe en
    panne, le même modèle lu en direct dans les données ouvertes d'ECMWF (cote_prevue_ecmwf.py)."""
    try:
        rs = lire_prevision([p[0] for p in COTE.values()], [p[1] for p in COTE.values()],
                            ["pressure_msl", "wind_speed_10m", "wind_direction_10m"], "ecmwf_ifs025", passes=1)
        return cote_jours(rs, D), None
    except Exception as e:
        print(f"Pression et vent Open-Meteo indisponibles ({e}) : secours ECMWF en direct.")
        import cote_prevue_ecmwf as EC
        debut = (D + pd.Timedelta(days=1)).to_pydatetime().replace(tzinfo=timezone.utc)
        rs, calcul = EC.lire(list(COTE.values()), debut, debut + timedelta(days=1, hours=23), maintenant)
        return cote_jours(rs, D), {"source": EC.SOURCE, "calcul": calcul.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                    "pourquoi": f"Open-Meteo indisponible ({e})"}


def sols_recents(fiches: pd.DataFrame, D: pd.Timestamp) -> pd.DataFrame:
    hist = pd.read_csv(DONNEES / "era5_sols.csv.gz", dtype={"code": str}, parse_dates=["date"])
    debut = (D - pd.Timedelta(days=60)).strftime("%Y-%m-%d")
    lignes = []
    try:
        for i in range(0, len(fiches), 9):
            lot = fiches.iloc[i:i + 9]
            for code, r in zip(lot.index, lire_era5(lot["lat"], lot["lon"], SOLS_ERA5, debut, D.strftime("%Y-%m-%d"))):
                d = pd.DataFrame(r["daily"]).rename(columns={"time": "date", **{v: v.replace("soil_moisture_", "sm_").replace("cm_mean", "") for v in SOLS_ERA5}})
                d["date"] = pd.to_datetime(d["date"])
                lignes.append(d.assign(code=code).dropna(subset=["sm_0_to_100"]))
    except RuntimeError as e:
        # Réanalyse récente indisponible (quota Open-Meteo…) : on garde l'historique
        # stocké ; le dernier jour connu est publié dans humidite_sols_du.
        print(f"Sols récents non lus, historique stocké utilisé : {e}")
        return hist
    rec = pd.concat(lignes)
    garde = hist[~hist.set_index(["code", "date"]).index.isin(rec.set_index(["code", "date"]).index)]
    return pd.concat([garde, rec], ignore_index=True)


# Hauteur attendue : courbe de tarage empirique des couples journaliers élaborés
# (hauteur et débit instantanés maximaux du jour), d'abord sur les dernières
# années (le lit et l'échelle bougent), sinon sur toute la période de la
# référence altimétrique en vigueur. Jamais d'extrapolation au-delà du plus fort
# couple connu : la hauteur est alors donnée comme borne basse.
# Hub'Eau classe « douteux » le débit de presque toutes les plus fortes crues, mais
# pas la hauteur : ces couples prolongent la courbe au-dessus des débits jugés bons,
# sans rien changer en dessous (prolonger).
COURBE_ANNEES = 3
ECART_CONTRADICTION = 0.15  # écart de débit au-delà duquel un couple plus récent en écarte un ancien
METHODE_HAUTEUR = ("Débit prévu converti en hauteur à l'échelle par la courbe de tarage empirique de la station : "
                   "couples journaliers élaborés Hub'Eau (hauteur et débit instantanés maximaux du jour), hauteurs "
                   "antérieures à la référence altimétrique en vigueur exclues ; d'abord les "
                   f"{COURBE_ANNEES} dernières années, sinon toute la période depuis la référence. Les débits "
                   "classés douteux par Hub'Eau ne servent qu'au-dessus de la plus forte hauteur au débit jugé bon "
                   "(« prolongee »), sauf si un couple plus récent les contredit : hauteur moins sûre. Pas d'extrapolation "
                   "au-delà du plus fort couple connu : la hauteur est alors une borne basse (« superieure_a_m »). "
                   "Les maxima journaliers de hauteur et de débit ne sont pas toujours simultanés : ordre de grandeur.")


def prolonger(g: pd.DataFrame) -> tuple[pd.DataFrame, float]:
    """Couples d'une station gardés pour la courbe, et plus forte hauteur au débit jugé bon.

    Un débit douteux n'est gardé qu'au-dessus de cette hauteur, si la hauteur elle-même
    n'est pas douteuse, et si aucun couple plus récent ne le contredit : même hauteur ou
    plus pour un débit nettement plus faible, ou l'inverse. À Mantallot, les couples de
    1999 et 2001 (73 m³/s à 3,04 m) sont écartés par celui de 2010 (49 m³/s à 3,25 m).
    """
    if "qualif_q_max_m3s" not in g:
        return g, float(g["h_max_m"].max())
    douteux = g["qualif_q_max_m3s"] == QUALIF_DOUTEUSE
    # Les 60 derniers jours sont relus sans qualification : gardés, mais pas comptés comme débits jugés bons.
    sommet = float(g.loc[~douteux & g["qualif_q_max_m3s"].notna(), "h_max_m"].max())
    ajout = douteux & (g["h_max_m"] > sommet)
    if "qualif_h_max_m" in g:
        ajout &= g["qualif_h_max_m"] != QUALIF_DOUTEUSE
    gardes = ~douteux | ajout
    g, ajout = g[gardes], ajout[gardes].to_numpy()
    h, q, jour = g["h_max_m"].to_numpy(float), g["q_max_m3s"].to_numpy(float), g["date"].to_numpy()
    garde = np.ones(len(g), bool)
    for i in np.flatnonzero(ajout):
        recent = jour > jour[i]
        garde[i] = not (recent & (((h >= h[i]) & (q < (1 - ECART_CONTRADICTION) * q[i]))
                                  | ((h <= h[i]) & ((1 - ECART_CONTRADICTION) * q > q[i])))).any()
    return g[garde], sommet


def courbes_tarage(hydro: pd.DataFrame, D: pd.Timestamp) -> dict[str, dict]:
    """Par station : courbe récente (COURBE_ANNEES ans) et courbe longue (depuis la référence altimétrique)."""
    h = hydro.assign(date=pd.to_datetime(hydro["date"]))
    ok = (h["date"] < D) & h["h_max_m"].notna() & h["q_max_m3s"].notna()
    if "h_avant_reference" in h:
        ok &= h["h_avant_reference"].fillna(0) == 0
    if "origine_q" in h:
        ok &= h["origine_q"].isna() | (h["origine_q"] == tr.ELABORE)
    h = h[ok]
    debut = D - pd.DateOffset(years=COURBE_ANNEES)
    out = {}
    for code, g in h.groupby("code"):
        g, sommet = prolonger(g.drop_duplicates("date", keep="last"))
        if g.empty:
            continue
        r = g[g["date"] >= debut]
        out[code] = {
            "recente": tr.courbe_tarage(r["h_max_m"].to_numpy(), r["q_max_m3s"].to_numpy()),
            "recente_periode": [r["date"].min().strftime("%Y-%m-%d"), r["date"].max().strftime("%Y-%m-%d")] if len(r) else None,
            "longue": tr.courbe_tarage(g["h_max_m"].to_numpy(), g["q_max_m3s"].to_numpy()),
            "longue_periode": [g["date"].min().strftime("%Y-%m-%d"), g["date"].max().strftime("%Y-%m-%d")],
            "sommet_debits_bons_m": sommet,
        }
    return out


def hauteur_attendue(c: dict | None, q: float) -> dict:
    """Hauteur pour le débit q : courbe récente, sinon longue, sinon borne (jamais extrapolée)."""
    if c is None or not np.isfinite(q):
        return {"m": None, "motif": "pas de courbe de tarage exploitable pour cette station"}
    for cle in ("recente", "longue"):
        h = tr.hauteur_pour_debit(c[cle], q)
        if h is not None:
            return {"m": round(h, 2), "courbe": cle, **({"prolongee": True} if h > c["sommet_debits_bons_m"] else {})}
    ref = c["longue"] or c["recente"]
    if ref is None:
        return {"m": None, "motif": "pas de courbe de tarage exploitable pour cette station"}
    if q > ref["q"][-1]:
        return {"m": None, "superieure_a_m": round(float(ref["h"][-1]), 2),
                "motif": f"débit au-delà du plus fort couple élaboré connu ({ref['q'][-1]:.2f} m³/s à {ref['h'][-1]:.2f} m) : "
                         "hauteur non extrapolée"}
    return {"m": None, "inferieure_a_m": round(float(ref["h"][0]), 2), "motif": "débit sous le plus faible couple connu"}


def resume_courbes(c: dict | None) -> dict | None:
    if c is None:
        return None
    def r(x, periode):
        return None if x is None else {"periode": periode, "couples": x["couples"],
                                       "hauteur_m": [round(x["h_min_m"], 2), round(x["h_max_m"], 2)],
                                       "debit_m3s": [round(float(x["q"][0]), 3), round(float(x["q"][-1]), 3)]}
    return {"recente": r(c["recente"], c["recente_periode"]), "longue": r(c["longue"], c["longue_periode"])}


def cote_recente(D: pd.Timestamp) -> pd.DataFrame:
    """Réanalyse côtière jusqu'à hier (variables d'apprentissage), même agrégation que prevision_j0."""
    c = pd.read_csv(DONNEES / "era5_cote.csv.gz", parse_dates=["date"])
    c["vent_mer"] = c["vent_max_kmh"] * np.clip(np.cos(np.radians(c["vent_dir_deg"])), 0, None)
    return c.groupby("date").agg(pmin=("pmer_min_hpa", "min"), vent_mer=("vent_mer", "max"))


def tables_du_jour(hydro: pd.DataFrame, pluie: pd.DataFrame, fiches: pd.DataFrame, D: pd.Timestamp) -> dict:
    """Comme series.charger, à partir des séries complétées, calendrier prolongé jusqu'à D+2."""
    hydro = hydro.assign(date=pd.to_datetime(hydro["date"]))
    pluie = pluie.assign(date=pd.to_datetime(pluie["date"]))
    tables = {}
    for code, f in fiches.iterrows():
        h = hydro[hydro["code"] == code].set_index("date").sort_index()
        h = h[~h.index.duplicated(keep="last")]
        douteux = h.get("qualif_q_max_m3s", pd.Series(index=h.index, dtype=float)) == QUALIF_DOUTEUSE
        q = h["q_max_m3s"].where(~douteux)
        if q.first_valid_index() is None:
            continue
        cal = pd.date_range(q.first_valid_index(), D + pd.Timedelta(days=2), freq="D")
        d = pd.DataFrame(index=cal)
        d["q"] = q.reindex(cal)
        d.loc[d.index >= D, "q"] = np.nan  # aujourd'hui et après : inconnus
        p = pluie[pluie["code"] == code].set_index("date")
        p = p[~p.index.duplicated(keep="last")]
        d["rr"] = p[COLONNE_PLUIE].reindex(cal)
        d.loc[d.index >= D - pd.Timedelta(days=1), "rr"] = np.nan  # D−1 et après : pluie prévue
        d["surface"] = f["surface_bv_km2"]
        d.attrs["dist_mer_km"] = min(distance_km(f["lat"], f["lon"], a, b) for a, b in P.EMBOUCHURES)
        d.attrs["origine"] = (h.get("origine_q", pd.Series(dtype=object)).reindex(cal)
                              if "origine_q" in h else pd.Series(index=cal, dtype=object))
        tables[code] = d
    return tables


# ------------------------------------------------------------------ modèle

def empreinte() -> str:
    """Tout ce qui oblige à réapprendre : code du modèle, séries d'apprentissage, versions des bibliothèques."""
    e = hashlib.sha256(f"{sys.version_info[:2]} {sklearn.__version__} {np.__version__} {pd.__version__}".encode())
    for f in [RACINE / "ml" / x for x in ("prevision_du_jour.py", "prevision_j0.py", "series.py", "pluie.py", "communs.py")] + sorted(
            DONNEES / x for x in ("stations_ml.csv", "hydro_journalier.csv.gz", "pluie_stations.csv.gz", "era5_sols.csv.gz",
                                  "era5_cote.csv.gz", "pluie_prevue_points.csv.gz", "cote_prevue_om.csv.gz", "bassins_points.csv")):
        e.update(f.read_bytes())
    return e.hexdigest()


def apprendre(B: pd.DataFrame, tables: dict, D: pd.Timestamp) -> dict:
    """Modèle complet appris sur les jours antérieurs à D, avec les repères (Q99, seuils) du même apprentissage."""
    q99 = P.q99_a(tables, D)
    Bq = P.relatif(B[B["code"].isin(q99)], q99)
    # Jours archivés depuis 2024 : appris avec la pluie qui était prévue, comme ce matin, et non la pluie tombée.
    A = P.avec_archive(Bq[Bq["date"] + pd.Timedelta(days=3) < D], *P.archives())
    var = P.JEUX["pluie_parfaite"]
    echeances = {}
    for h in P.HORIZONS:
        a = A[P.complet(A, var, h)].copy()
        seuils = P.concomitance(a, a.head(0).copy())
        echeances[h] = {"seuils": seuils, "depassement": P.gbm().fit(a[var].to_numpy(float), a[f"y{h}"].to_numpy()),
                        "debit": P.apprendre_debit(a, var, h)}
        print(f"échéance {h} : modèle appris sur {len(a)} jours-station, {int(a[f'y{h}'].sum())} dépassements", flush=True)
    return {"appris_le": D.strftime("%Y-%m-%d"), "q99": q99, "echeances": echeances}


def modele_courant(B: pd.DataFrame, tables: dict, D: pd.Timestamp, chemin=None) -> dict:
    """Modèle gardé s'il a moins de MODELE_JOURS jours et que rien n'a changé ; sinon réappris, puis gardé.

    L'évaluation publiée ne réapprend le modèle qu'une fois par an : quelques jours sur plus de
    350 000 jours-station ne changent pas la prévision. Fichier absent ou illisible : on réapprend."""
    chemin, cle = chemin or MODELE, empreinte()
    try:
        m = pickle.loads(chemin.read_bytes())
        if m["empreinte"] == cle and 0 <= (D - pd.Timestamp(m["appris_le"])).days < MODELE_JOURS:
            print(f"Modèle du {m['appris_le']} repris.", flush=True)
            return m
        motif = "code ou séries modifiés" if m["empreinte"] != cle else f"modèle du {m['appris_le']}"
    except Exception as e:
        motif = f"pas de modèle gardé ({type(e).__name__})"
    print(f"Apprentissage : {motif}.", flush=True)
    m = {"empreinte": cle, **apprendre(B, tables, D)}
    chemin.parent.mkdir(parents=True, exist_ok=True)
    chemin.write_bytes(pickle.dumps(m))
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write("appris=oui\n")
    return m


# ------------------------------------------------------------------ calcul

def classe(p: float) -> str:
    return ("forte" if p >= 0.5 else "alerte" if p >= SEUIL_ALERTE else "possible" if p >= 0.1 else "faible")


def lecture_hauteurs(r: dict) -> dict:
    """Hauteurs prévues contre hauteurs mesurées (evaluation_hauteurs.py), en centimètres."""
    out = {}
    for h, nom in ((1, "demain"), (2, "apres_demain")):
        e = r[f"+{24 * h}h"]
        out[nom] = {"ecart_moyen_cm": e["tous_les_jours"]["erreur_moyenne_cm"],
                    "ecart_moyen_quand_l_eau_monte_de_25_cm": e["jours_de_montee_25_cm"]["erreur_moyenne_cm"],
                    "biais_quand_l_eau_monte_de_25_cm": e["jours_de_montee_25_cm"]["biais_cm"],
                    "montees_de_25_cm_visibles_dans_la_hauteur_haute": e["jours_de_montee_25_cm"]["montee_25_cm_dans_la_hauteur_haute"],
                    "biais_quand_une_montee_de_25_cm_est_prevue_cm": e["montees_de_25_cm_prevues"]["biais_cm"],
                    "ecart_moyen_jours_annonces_a_risque_cm": e["jours_annonces_a_risque"]["erreur_moyenne_cm"],
                    "mesure_sous_la_hauteur_haute_jours_annonces_a_risque": e["jours_annonces_a_risque"]["sous_la_hauteur_haute"]}
    return out


def lecture_evaluation() -> dict:
    r = json.loads(RAPPORT.read_text())["final"]
    k = lambda h: r[f"+{24 * h}h|vraies_previsions|recale"]
    jour = lambda x: f"{int(x[8:])}/{x[5:7]}/{x[:4]}"
    ep = pd.read_csv(RAPPORT.parent / "episodes_final.csv", dtype={"code": str})
    fa = " à ".join(sorted({f"{k(h)[f'fausses_alertes_jours_par_station_an_p{SEUIL_ALERTE}']:.0f}" for h in P.HORIZONS}))
    det = {h: round(float((ep[f"p{h}_vraies_previsions_recale"].dropna() >= SEUIL_ALERTE).mean()), 2) for h in P.HORIZONS}
    out = {
        "periode_test": r["periode_test"], "stations": r["stations_evaluees"], "debuts_de_crue": r["episodes"],
        "protocole": (f"Modèle réappris chaque 1er septembre avec le seul passé, jugé du {jour(r['periode_test'][0])} au {jour(r['periode_test'][1])} avec les "
                      "prévisions réellement émises à l'époque (pluie Météo-France, pression et vent ECMWF). "
                      "Probabilités recalées sur les années 2001-2020, avant la période de test."),
        "debuts_de_crue_annonces": {"demain": det[1], "apres_demain": det[2], "seuil_probabilite": SEUIL_ALERTE},
        "fausses_alertes_jours_par_station_an": {
            "demain": k(1)[f"fausses_alertes_jours_par_station_an_p{SEUIL_ALERTE}"],
            "apres_demain": k(2)[f"fausses_alertes_jours_par_station_an_p{SEUIL_ALERTE}"]},
        "score_brier_vs_climatologie": {"demain": k(1)["depassement"]["bss"], "apres_demain": k(2)["depassement"]["bss"]},
        "lecture": (f"Sur deux hivers de test (une quinzaine de tempêtes), {round(100 * det[1])} % des débuts de crue "
                    f"ont été annoncés la veille et {round(100 * det[2])} % deux jours avant (probabilité ≥ 30 %), "
                    f"pour {fa} jours de fausse alerte par station et par an. Sur deux hivers seulement : performance à confirmer."),
    }
    out["hauteurs"] = lecture_hauteurs(r["hauteurs"])
    if SUIVI.exists():
        out["suivi_des_previsions_du_matin"] = json.loads(SUIVI.read_text())
    if APPORT.exists():
        a = pd.read_csv(APPORT)
        out["apport_des_parametres"] = [
            {"echeance": x.echeance, "jeu": x.jeu, "score_debut_de_crue": x.bss_debut} for x in a.itertuples()]
    return out


def avertissement_manques(e: dict) -> str:
    a = e["debuts_de_crue_annonces"]
    return (f"Une probabilité faible n'est pas une absence de risque : au test, {round(100 * (1 - a['demain']))} % des débuts de "
            f"crue n'ont pas été annoncés la veille, et {round(100 * (1 - a['apres_demain']))} % pas annoncés deux jours avant.")


def avertissement_hauteur(h: dict) -> str:
    d = h["demain"]
    return (f"La hauteur prévue n'est pas un maximum : une montée rapide peut ne pas être vue venir. Au test, les jours où l'eau "
            f"montait d'au moins 25 cm, elle était trop basse de {abs(d['biais_quand_l_eau_monte_de_25_cm']):.0f} cm en moyenne la veille "
            f"(écart de {d['ecart_moyen_cm']:.0f} cm tous jours confondus) ; la hauteur haute montrait une telle montée dans "
            f"{100 * d['montees_de_25_cm_visibles_dans_la_hauteur_haute']:.0f} % des cas.")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sans-recent", action="store_true", help="ne pas télécharger les derniers jours (essai)")
    args = ap.parse_args()
    warnings.filterwarnings("ignore")
    maintenant = datetime.now(timezone.utc)
    D = pd.Timestamp(maintenant.date())
    st = stations()
    fiches = pd.read_csv(DONNEES / "stations_ml.csv", dtype={"code": str}).set_index("code")
    hydro = pd.read_csv(DONNEES / "hydro_journalier.csv.gz", dtype={"code": str})
    pluie = pd.read_csv(DONNEES / "pluie_stations.csv.gz", dtype={"code": str})
    erreurs, comblements = {}, {}
    if not args.sans_recent:
        depuis = (maintenant - timedelta(days=RECENT_JOURS)).strftime("%Y-%m-%d")
        recents = []
        for code in st:
            try:
                recents.append(hydro_recent(code, depuis).assign(code=code))
            except Exception as e:
                erreurs[code] = f"débits récents indisponibles : {e}"
        if recents:
            r = pd.concat(recents, ignore_index=True)
            ref = ref_altimetrique(st)
            r["h_avant_reference"] = [int(bool(ref[c]) and x < ref[c]) for c, x in zip(r["code"], r["date"])]
            hydro = completer(hydro, r)
        hydro, comblements = combler(hydro, st, ref_altimetrique(st), maintenant.date())
        try:
            pluie = completer(pluie, pluie_recente(st))
        except Exception as e:
            sys.exit(f"Pluie récente indisponible ({e}) : data/prevision_j0.json n'est pas modifié.")
    try:
        prevues, secours_pluie = pluies_prevues(D, maintenant)
        cote_j, secours_cote = cote_prevue(D, maintenant)
        sols = sols_recents(fiches, D)
    except Exception as e:
        sys.exit(f"Prévisions météo indisponibles ({e}) : data/prevision_j0.json n'est pas modifié.")
    cote = cote_recente(D)

    tables = tables_du_jour(hydro, pluie, fiches, D)
    courbes = courbes_tarage(hydro, D)
    lignes = []
    for code, d in tables.items():
        rr_obs = d["rr"].copy()
        # Pluie observée pas encore publiée (D−4 à D−2) : complétée par la prévision du jour même, signalée.
        completees = []
        for k in (-4, -3, -2):
            j = D + pd.Timedelta(days=k)
            if j in d.index and pd.isna(d.at[j, "rr"]) and pd.notna(prevues[code][k]):
                d.at[j, "rr"] = prevues[code][k]
                completees.append(j.strftime("%Y-%m-%d"))
        b = P.preparer(code, d, sols, cote)
        b.attrs["completees"] = completees
        jour = b[b["date"] == D].index
        for k, v in zip((-1, 0, 1, 2), P.PLUIE):
            b.loc[jour, v] = prevues[code][k]
        for h in P.HORIZONS:
            b.loc[jour, f"pmin{h}"] = cote_j.get(h, {}).get("pmin", np.nan)
            b.loc[jour, f"vent_mer{h}"] = cote_j.get(h, {}).get("vent_mer", np.nan)
        s_last = sols[(sols["code"] == code) & (sols["date"] < D)].sort_values("date").tail(1)
        if len(s_last):
            for v in P.SOLS:
                b.loc[jour, v] = float(s_last[v].iloc[0])
            b.loc[jour, "sols_du"] = s_last["date"].iloc[0].strftime("%Y-%m-%d")
        b["pluie_completee"] = ", ".join(completees)
        lignes.append(b)
    B = pd.concat(lignes, ignore_index=True)
    modele = modele_courant(B, tables, D)
    q99 = modele["q99"]
    T = P.relatif(B[B["code"].isin(q99) & (B["date"] == D)], q99)
    var = P.JEUX["pluie_parfaite"]

    recalage = P.lire_recalage()
    res = {h: {} for h in P.HORIZONS}
    for h in P.HORIZONS:
        m, t = modele["echeances"][h], T.copy()
        seuils = m["seuils"]
        P.compter_facteurs(t, seuils)
        res[h]["p_brute"] = m["depassement"].predict_proba(t[var].to_numpy(float))[:, 1]
        res[h]["p"] = P.recaler(res[h]["p_brute"], recalage[h])
        debit = P.appliquer_debit(m["debit"], t, var)
        res[h]["r50"], res[h]["r90"] = debit["r_p50"], P.recaler_haut(debit["r_p90"], recalage[h])
        res[h]["facteurs"] = [[nom for nom, f, _, sgn in P.criteres(h) if pd.notna(f(t.iloc[[i]]).iloc[0])
                               and (f(t.iloc[[i]]).iloc[0] - seuils[(h, nom)]) * sgn >= 0] for i in range(len(t))]
        res[h]["T"] = t

    noms_j = {1: "demain", 2: "apres_demain"}
    jours_iso = {k: (D + pd.Timedelta(days=k)).strftime("%Y-%m-%d") for k in (-1, 0, 1, 2)}
    sortie = {}
    for i, (_, t) in enumerate(T.iterrows()):
        code = t["code"]
        d = tables[code]
        hier = D - pd.Timedelta(days=1)
        org = d.attrs["origine"]
        debits = [{"date": (D - pd.Timedelta(days=k)).strftime("%Y-%m-%d"),
                   "q_max_m3s": None if pd.isna(t[f"q{k}_m3s"]) else round(float(t[f"q{k}_m3s"]), 3),
                   "origine": "estimé temps réel" if isinstance(org.get(D - pd.Timedelta(days=k)), str) and "estim" in org.get(D - pd.Timedelta(days=k)) else "élaboré"}
                  for k in (1, 2, 3)]
        manque = [v for v in var if not v.startswith("nb_facteurs") and pd.isna(t[v])]
        s = {"nom": st[code]["nom"], "cours_eau": st[code]["cours_eau"], "q99_m3s": round(q99[code], 3),
             "disponible": not manque,
             "situation": {"debits": debits, "pluie_tombee_mm": {"veille_observee_d_2": None if pd.isna(t["rr_p"]) else round(float(t["rr_p"]), 1),
                                                                 "cumul_10j": None if pd.isna(t["rr_c10"]) else round(float(t["rr_c10"]), 1),
                                                                 "cumul_30j": None if pd.isna(t["rr_c30"]) else round(float(t["rr_c30"]), 1)},
                           "humidite_sols_m3m3": None if pd.isna(t["sm_0_to_100"]) else round(float(t["sm_0_to_100"]), 3),
                           "humidite_sols_du": t.get("sols_du")},
             "pluie_prevue_mm": {jours_iso[k]: None if pd.isna(t[v]) else round(float(t[v]), 1)
                                 for k, v in zip((-1, 0, 1, 2), P.PLUIE)}}
        if t.get("pluie_completee"):
            s["situation"]["pluie_completee_par_la_prevision"] = t["pluie_completee"].split(", ")
        if code in comblements:
            s["comblement_temps_reel"] = comblements[code]
        if code in erreurs:
            s["donnees_manquantes"] = erreurs[code]
        if manque:
            s["motif"] = f"entrées manquantes : {', '.join(manque)}"
        else:
            for h in P.HORIZONS:
                p = float(res[h]["p"][i])
                s[noms_j[h]] = {
                    "jour": jours_iso[h], "probabilite_depassement_q99": round(p, 3), "classe": classe(p),
                    "probabilite_avant_recalage": round(float(res[h]["p_brute"][i]), 3),
                    "debit_max_median_m3s": round(float(res[h]["r50"][i]) * q99[code], 3),
                    "debit_max_haut_m3s": round(float(res[h]["r90"][i]) * q99[code], 3),
                    "facteurs_reunis": res[h]["facteurs"][i],
                }
                s[noms_j[h]]["hauteur_attendue"] = {
                    "mediane": hauteur_attendue(courbes.get(code), s[noms_j[h]]["debit_max_median_m3s"]),
                    "haute": hauteur_attendue(courbes.get(code), s[noms_j[h]]["debit_max_haut_m3s"]),
                }
            s["courbe_tarage"] = resume_courbes(courbes.get(code))
        sortie[code] = s
        if not manque:
            print(f"{code} {s['nom']}: demain {s['demain']['probabilite_depassement_q99']:.2f}, après-demain {s['apres_demain']['probabilite_depassement_q99']:.2f}")
        else:
            print(f"{code} {s['nom']}: {s['motif']}")

    mer = {}
    t0 = T.iloc[0]
    for h in P.HORIZONS:
        pmin, vent = t0[f"pmin{h}"], t0[f"vent_mer{h}"]
        surcote = (1013 - pmin) + 0.004 * vent ** 2 if pd.notna(pmin) and pd.notna(vent) else np.nan
        mer[noms_j[h]] = {"jour": jours_iso[h], "indice_maree": round(float(t0[f"maree{h}"])),
                          "pression_min_hpa": None if pd.isna(pmin) else round(float(pmin), 1),
                          "vent_mer_kmh": None if pd.isna(vent) else round(float(vent)),
                          "surcote_approchee_cm": None if pd.isna(surcote) else round(float(surcote))}
    estuaires = []
    for e in ESTUAIRES:
        x = {"nom": e["nom"], "communes": e["communes"], "stations_amont": e["amont"]}
        for h in P.HORIZONS:
            amont = [sortie[c][noms_j[h]] for c in e["amont"] if c in sortie and noms_j[h] in sortie[c]]
            m = mer[noms_j[h]]
            if not amont:
                x[noms_j[h]] = {"disponible": False}
                continue
            pmax = max(a["probabilite_depassement_q99"] for a in amont)
            rel = max(a["debit_max_median_m3s"] / sortie[c]["q99_m3s"] for c, a in zip(e["amont"], amont))
            f = []
            if pmax >= RIVIERE_HAUTE[0] or rel >= RIVIERE_HAUTE[1]:
                f.append("rivière amont haute")
            if m["indice_maree"] >= VIVES_EAUX:
                f.append("pleine mer de vives-eaux")
            if m["surcote_approchee_cm"] is not None and m["surcote_approchee_cm"] >= SURCOTE_CM:
                f.append("surcote")
            niveau = ("concomitance marquée" if len(f) == 3 else "concomitance à surveiller" if len(f) == 2
                      else "un facteur" if len(f) == 1 else "rien de notable")
            x[noms_j[h]] = {"jour": jours_iso[h], "riviere_probabilite_max": round(pmax, 3),
                            "riviere_debit_median_sur_q99": round(rel, 2), "facteurs": f, "niveau": niveau}
        estuaires.append(x)

    evaluation = lecture_evaluation()
    doc = {
        "genere_utc": maintenant.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "emission": D.strftime("%Y-%m-%d"),
        "jours": {"hier": jours_iso[-1], "aujourdhui": jours_iso[0], "demain": jours_iso[1], "apres_demain": jours_iso[2]},
        "methode": {
            "version": VERSION,
            "entrees": ("Débits maximaux d'hier, d'avant-hier et de la veille (élaborés, sinon estimés en temps réel), pluie "
                        "tombée (cumuls et indices de pluie antérieure), humidité des sols ERA5-Land, pluie prévue "
                        "d'hier à après-demain (Météo-France AROME puis ARPEGE, via Open-Meteo), pression et vent de "
                        "mer prévus (ECMWF IFS), indice de marée, niveau de pleine mer approché, saison, surface du "
                        "bassin, distance à la mer, combinaisons (pluie × sols, mer × débit, mer × pluie) et nombre de "
                        "facteurs défavorables réunis."),
            "modele": ("Arbres de décision boostés, réappris chaque semaine sur tout l'historique des 27 stations, chacune "
                       "depuis le début de sa série de débits Hub'Eau (1972 pour les plus anciennes, 2015 pour la plus "
                       "récente). Pluie moyenne du bassin versant. Faute de prévisions de pluie archivées avant "
                       "mars 2024, la pluie « à venir » de l'historique est la pluie observée ; depuis, c'est la pluie "
                       "réellement prévue ce jour-là, comme le jour même. Probabilités recalées sur 2001-2020 ; débit "
                       "haut relevé d'une marge apprise sur les vraies prévisions. Sorties : probabilité que le débit maximal du jour dépasse le Q99 de la station (débit dépassé "
                       "1 jour sur 100), et débit maximal attendu (médiane et 90 %). Une prévision par jour : demain "
                       "et après-demain."),
            "modele_appris_le": modele["appris_le"],
            "estuaires": ("Indicateur expérimental, non évalué faute de hauteurs observées dans les estuaires : rivière "
                          f"amont prévue haute (probabilité ≥ {int(100 * RIVIERE_HAUTE[0])} % ou débit médian ≥ "
                          f"{int(100 * RIVIERE_HAUTE[1])} % du Q99), pleine mer de vives-eaux (indice ≥ {VIVES_EAUX}), "
                          f"surcote approchée ≥ {SURCOTE_CM} cm (baromètre inverse et vent de mer). Deux facteurs : "
                          "à surveiller ; trois : marqué. Les heures de pleine mer et de pointe de crue ne sont pas "
                          "comparées."),
            "hauteur": METHODE_HAUTEUR,
        },
        **({"pluie_prevue_secours": secours_pluie} if secours_pluie else {}),
        **({"cote_prevue_secours": secours_cote} if secours_cote else {}),
        "mer": mer,
        "evaluation": evaluation,
        "avertissements": [
            "Prévision expérimentale : elle ne remplace ni la vigilance ni les prévisions officielles Vigicrues, qui priment.",
            avertissement_manques(evaluation),
            "Le Q99 est un repère statistique, pas un seuil de débordement ni de vigilance.",
            avertissement_hauteur(evaluation["hauteurs"]),
            "Les débits d'hier peuvent être estimés à partir du temps réel (bruts, révisables).",
            "L'indice de marée est un calcul astronomique approché, pas l'annuaire du SHOM ; la surcote est approchée par la pression et le vent.",
            "Les 27 stations sont en amont de l'influence de la marée : la mer agit sur les estuaires, d'où l'indicateur estuaire.",
        ],
        "sources": [
            "Hub'Eau hydrométrie (débits élaborés et temps réel)",
            "Météo-France, données climatologiques quotidiennes RR (data.gouv.fr)",
            "Open-Meteo : prévisions Météo-France (AROME, ARPEGE) et ECMWF IFS ; réanalyse ERA5 / ERA5-Land (Copernicus)",
            *([f"Pluie prévue de ce calcul : {secours_pluie['source']} (Open-Meteo indisponible)"] if secours_pluie else []),
            *([f"Pression et vent côtiers de ce calcul : {secours_cote['source']} (Open-Meteo indisponible)"] if secours_cote else []),
        ],
        "stations": sortie,
        "estuaires": estuaires,
    }
    SORTIE.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(f"→ {SORTIE}")


if __name__ == "__main__":
    main()
