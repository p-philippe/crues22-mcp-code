"""Prévision des crues pour DEMAIN et APRÈS-DEMAIN, à partir d'aujourd'hui.

Demande du porteur (12/12/2026) : tout part du jour où l'on prévoit. Le jour
d'émission D est aujourd'hui ; la prévision porte séparément sur le débit
maximal de demain (D+1, « +24 h ») et d'après-demain (D+2, « +48 h »).

Émission : le jour D vers 06 h UTC. Sont connus à cet instant (pas journalier,
jours UTC pour les débits, cumuls RR Météo-France 06 h → 06 h pour la pluie) :
  - débits      maximum des jours D−1 (complet ; en exploitation : temps réel,
                faute de débit élaboré), D−2 et D−3, rapportés au Q99 ;
  - pluie       observée jusqu'au cumul RR de D−2 (fini à 06 h D−1) ; cumuls
                3, 10, 30 jours et indices de pluie antérieure ;
  - pluie « à venir »  cumuls RR de D−1, D, D+1, D+2 : en exploitation la
                prévision (AROME…) ; dans l'histoire, soit la pluie observée
                (« pluie parfaite », borne haute), soit rien (« sans pluie »,
                borne basse), soit de vraies prévisions archivées (2024-2026) ;
  - sols        humidité ERA5-Land du jour D−1 (0-7 cm, 28-100 cm, 0-100 cm) ;
  - mer         indice de marée (vives-eaux / mortes-eaux, calcul astronomique)
                et approximation de la surcote (pression minimale, vent de mer)
                pour D+1 et D+2, sur la côte ;
  - saison, surface du bassin versant.

Cibles (une par échéance h = 1, 2) : débit maximal du jour D+h ≥ Q99 de la
station ; « début de crue » si en plus le débit de D−1 était sous le Q99 ;
débit maximal du jour D+h rapporté au Q99 (quantiles 50 et 90 %), appris comme
variation depuis le débit d'hier (predire_debit).

Protocole sans fuite : coupures au 1er septembre. Q99, climatologie et modèles
sont fixés avec le seul passé ; les émissions d'apprentissage dont la cible
atteint la coupure sont retirées.
  - développement : coupures 2000, 2004, 2008, 2012, 2016 ; chaque modèle est
    jugé sur les 4 années hydrologiques qui suivent (2001-2020) ;
  - évaluation finale : du 01/09/2024 à la fin des données, le modèle étant
    réappris chaque 1er septembre avec tout le passé, comme le fait le calcul
    du matin ; avec la pluie parfaite, sans pluie, et avec les vraies
    prévisions Open-Meteo / Météo-France (pluie_prevue_om.py). Dans ce dernier
    cas, l'apprentissage aussi remplace la pluie observée par la pluie prévue
    pour les jours archivés (depuis mars 2024) ;
  - recalage des probabilités : deux nombres (échelle logistique) appris sur
    les prévisions 2001-2020 du développement, émises par des modèles qui
    n'avaient pas vu ces années, puis jugés sur l'évaluation finale. Les vraies
    prévisions n'y servent pas : les deux hivers se trompent en sens contraire ;
  - marge du débit haut : apprise sur les vraies prévisions de l'évaluation
    finale (là, les hivers vont dans le même sens : débit haut trop bas), à part
    pour les jours calmes et les jours de débit soutenu ; jugée sur chaque
    année avec la marge apprise sur les autres. Elle ne peut que relever.

Usage : python prevision_j0.py [--sans-final] [--sans-dev]
Sortie : resultats/prevision_j0/ (rapport.json, recalage.json, episodes_final.csv)
"""
from __future__ import annotations

import argparse
import json
import multiprocessing
import warnings
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from threadpoolctl import threadpool_limits

from communs import DONNEES, RACINE
from series import api, charger, pluie_prevue_archive

warnings.filterwarnings("ignore")
SORTIE = RACINE / "ml" / "resultats" / "prevision_j0"
COUPURES_DEV = [2000, 2004, 2008, 2012, 2016]
COUPURE_FINALE = pd.Timestamp("2024-09-01")  # puis chaque 1er septembre
SEUILS = (0.2, 0.3, 0.5)
RECALAGE = SORTIE / "recalage.json"
DEBIT_SOUTENU = 0.5  # débit haut prévu ≥ 0,5 × Q99 : marge à part
HORIZONS = (1, 2)

OBS = ["q1", "q2", "q3", "dq12", "rr_p", "rr_c3", "rr_c10", "rr_c30", "api85", "api95", "doy_sin", "doy_cos", "log_surface"]
PLUIE = ["rr_dm1", "rr_d0", "rr_d1", "rr_d2"]
SOLS = ["sm_0_to_7", "sm_28_to_100", "sm_0_to_100"]
MER = ["maree1", "maree2", "pmin1", "pmin2", "vent_mer1", "vent_mer2", "mer1", "mer2", "dist_mer_km"]
# Combinaisons explicites (concomitance) : pluie à venir × sols gorgés, mer haute × débit,
# mer haute × pluie, et nombre de facteurs défavorables réunis (voir concomitance()).
INTER = ["pluie_x_sol", "pluie_x_api", "mer_x_debit1", "mer_x_debit2", "mer_x_pluie1", "mer_x_pluie2",
         "nb_facteurs1", "nb_facteurs2"]
JEUX = {
    "sans_pluie": OBS + SOLS + MER + ["mer_x_debit1", "mer_x_debit2"],
    "pluie_parfaite_base": OBS + PLUIE,
    "pluie_parfaite": OBS + PLUIE + SOLS + MER + INTER,
}
# Embouchures et ports (lat, lon) : distance de chaque station à la mer.
EMBOUCHURES = [(48.60, -2.82), (48.79, -3.23), (48.70, -3.16), (48.73, -3.46), (48.53, -2.74),
               (48.58, -2.57), (48.63, -2.25), (48.62, -2.02), (48.60, -2.15), (48.63, -2.47),
               (48.78, -3.05), (48.82, -3.44)]


# ------------------------------------------------------------------ données annexes

def indice_maree(dates: pd.DatetimeIndex) -> np.ndarray:
    """Approximation du coefficient de marée (≈ 20 à 120), calcul astronomique :
    amplitude semi-diurne ∝ 1 + 0,35 cos 2D + 0,19 cos M′ (D : élongation
    moyenne de la Lune, M′ : son anomalie moyenne), avec 1,5 jour de retard
    (âge de la marée en Manche ouest). Repère de vives-eaux, pas l'annuaire du SHOM."""
    jd = dates.to_julian_date().to_numpy() + 0.5 - 1.5
    T = (jd - 2451545.0) / 36525.0
    D = np.radians((297.8501921 + 445267.1114034 * T) % 360)
    M = np.radians((134.9633964 + 477198.8675055 * T) % 360)
    return 70 * (1 + 0.35 * np.cos(2 * D) + 0.19 * np.cos(M))


def charger_annexes():
    sols = pd.read_csv(DONNEES / "era5_sols.csv.gz", dtype={"code": str}, parse_dates=["date"])
    c = pd.read_csv(DONNEES / "era5_cote.csv.gz", parse_dates=["date"])
    # Vent de mer : côte nord, vent venant du secteur nord (direction d'origine).
    c["vent_mer"] = c["vent_max_kmh"] * np.clip(np.cos(np.radians(c["vent_dir_deg"])), 0, None)
    cote = c.groupby("date").agg(pmin=("pmer_min_hpa", "min"), vent_mer=("vent_mer", "max"))
    return sols, cote


def preparer(code: str, d: pd.DataFrame, sols: pd.DataFrame, cote: pd.DataFrame) -> pd.DataFrame:
    """Une ligne par jour d'émission D (index), variables brutes et cibles."""
    q, rr = d["q"], d["rr"]
    o = pd.DataFrame(index=d.index)
    o["q1_m3s"], o["q2_m3s"], o["q3_m3s"] = q.shift(1), q.shift(2), q.shift(3)
    rp = rr.shift(2)
    o["rr_p"] = rp
    o["rr_c3"] = rp.rolling(3, min_periods=3).sum()
    o["rr_c10"] = rp.rolling(10, min_periods=10).sum()
    o["rr_c30"] = rp.rolling(30, min_periods=27).sum()
    o["api85"] = api(rr, 0.85).shift(2)
    o["api95"] = api(rr, 0.95).shift(2)
    o["rr_dm1"], o["rr_d0"], o["rr_d1"], o["rr_d2"] = rr.shift(1), rr, rr.shift(-1), rr.shift(-2)
    s = sols[sols["code"] == code].set_index("date").reindex(d.index).shift(1)
    for v in SOLS:
        o[v] = s[v]
    c = cote.reindex(d.index)
    for h in HORIZONS:
        o[f"pmin{h}"] = c["pmin"].shift(-h)
        o[f"vent_mer{h}"] = c["vent_mer"].shift(-h)
        o[f"maree{h}"] = indice_maree(d.index + pd.Timedelta(days=h))
    doy = d.index.dayofyear
    o["doy_sin"], o["doy_cos"] = np.sin(2 * np.pi * doy / 365.25), np.cos(2 * np.pi * doy / 365.25)
    o["log_surface"] = np.log(d["surface"])
    o["dist_mer_km"] = d.attrs.get("dist_mer_km", np.nan)
    for h in HORIZONS:
        o[f"qc{h}_m3s"] = q.shift(-h)
    o["code"] = code
    o["date"] = d.index
    o["annee"] = d.index.year + (d.index.month >= 9)
    o["mois"] = d.index.month
    return o.reset_index(drop=True)


def relatif(df: pd.DataFrame, q99: dict) -> pd.DataFrame:
    """Débits rapportés au Q99 de la coupure (racine pour tasser les pointes) et cibles."""
    d = df.copy()
    s = d["code"].map(q99)
    for k in (1, 2, 3):
        d[f"q{k}"] = np.sqrt(d[f"q{k}_m3s"] / s)
    d["dq12"] = d["q1"] - d["q2"]
    d["etat_q99"] = d["q1_m3s"] >= s
    for h in HORIZONS:
        r = d[f"qc{h}_m3s"] / s
        d[f"r{h}"] = r
        d[f"y{h}"] = (r >= 1).astype(float).where(r.notna())
        d[f"yd{h}"] = ((r >= 1) & ~d["etat_q99"]).astype(float).where(r.notna())
    return combinaisons(d)


def combinaisons(d: pd.DataFrame) -> pd.DataFrame:
    """Niveau de mer approché et combinaisons (à refaire si pluie, pression ou vent changent)."""
    for h in HORIZONS:
        # Niveau de pleine mer approché (m au-dessus du niveau moyen) : marée (demi-marnage
        # ~3,5 m par coefficient 100 en baie de Saint-Brieuc), baromètre inverse (1 cm/hPa),
        # effet du vent de mer (quadratique, ordre de grandeur).
        d[f"mer{h}"] = (3.5 * d[f"maree{h}"] / 100 + 0.01 * (1013 - d[f"pmin{h}"])
                        + 0.00004 * d[f"vent_mer{h}"] ** 2)
    pl = d["rr_dm1"] + d["rr_d0"] + d["rr_d1"]
    d["pluie_x_sol"] = pl * d["sm_0_to_100"]
    d["pluie_x_api"] = pl * d["api95"]
    for h in HORIZONS:
        d[f"mer_x_debit{h}"] = d[f"mer{h}"] * d["q1"]
        d[f"mer_x_pluie{h}"] = d[f"mer{h}"] * (pl + (d["rr_d2"] if h == 2 else 0))
    return d


def criteres(h: int) -> list:
    """Facteurs défavorables pour l'échéance h : (nom, grandeur, quantile du seuil, sens)."""
    pl = lambda x: x["rr_dm1"] + x["rr_d0"] + x["rr_d1"] + (x["rr_d2"] if h == 2 else 0)
    return [("pluie à venir", pl, 0.9, 1), ("sols gorgés", lambda x: x["sm_0_to_100"], 0.9, 1),
            ("pluie des semaines passées", lambda x: x["api95"], 0.9, 1), ("rivière déjà haute", lambda x: x["q1"], 0.9, 1),
            ("mer haute (marée + surcote)", lambda x: x[f"mer{h}"], 0.9, 1), ("dépression", lambda x: x[f"pmin{h}"], 0.1, -1)]


def concomitance(A: pd.DataFrame, T: pd.DataFrame) -> dict:
    """Nombre de facteurs défavorables réunis pour l'échéance h : pluie à venir, sols
    gorgés (ERA5-Land), pluie des semaines passées, débit d'hier, mer haute (marée +
    surcote), dépression. Chaque seuil = décile supérieur (inférieur pour la pression)
    des jours d'apprentissage : aucun regard sur la période évaluée. Rend les seuils."""
    seuils = {(h, nom): float(f(A).quantile(qt)) for h in HORIZONS for nom, f, qt, _ in criteres(h)}
    for X in (A, T):
        compter_facteurs(X, seuils)
    return seuils


def compter_facteurs(X: pd.DataFrame, seuils: dict) -> None:
    """Nombre de facteurs réunis, avec des seuils déjà connus (écrit dans X)."""
    for h in HORIZONS:
        X[f"nb_facteurs{h}"] = 0.0
        for nom, f, _, sgn in criteres(h):
            X[f"nb_facteurs{h}"] += ((f(X) - seuils[(h, nom)]) * sgn >= 0).astype(float)


# ------------------------------------------------------------------ modèles

def gbm():
    return HistGradientBoostingClassifier(max_iter=250, learning_rate=0.05, max_leaf_nodes=31,
                                          l2_regularization=1.0, random_state=0)


def ajuster_predire(A: pd.DataFrame, T: pd.DataFrame, var: list[str], h: int, regression: bool = False) -> dict:
    A, T = A.copy(), T.copy()
    seuils = concomitance(A, T)
    y = A[f"y{h}"].to_numpy()
    out = {"_seuils": seuils, "_T": T}
    clim = A.groupby(["code", "mois"])[f"y{h}"].mean()
    out["climatologie"] = pd.MultiIndex.from_frame(T[["code", "mois"]]).map(clim.to_dict()).to_numpy(float)
    out["climatologie"] = np.nan_to_num(out["climatologie"], nan=float(y.mean()))
    XA, XT = A[var].to_numpy(float), T[var].to_numpy(float)
    m = gbm().fit(XA, y)
    out["arbres"] = m.predict_proba(XT)[:, 1]
    mu, sd = np.nanmean(XA, 0), np.nanstd(XA, 0) + 1e-9
    za, zt = np.nan_to_num((XA - mu) / sd), np.nan_to_num((XT - mu) / sd)
    lr = LogisticRegression(C=1.0, max_iter=3000).fit(za, y)
    out["logistique"] = lr.predict_proba(zt)[:, 1]
    if regression:
        out.update(predire_debit(A, T, var, h))
    return out


# Débit attendu : le modèle apprend la variation depuis hier, et non le niveau, avec des
# variables sur la montée (pluie à venir par fenêtre, sols, tendance des rivières voisines).
# Réglages choisis sur 2001-2020, puis vérifiés avec les vraies prévisions depuis 2024.
DEBIT = ["log_q1", "q1_voisins", "dq12_voisins", "dq23", "pluie_h1", "pluie_h01", "pluie_h12", "pluie_max", "pluie_h01_x_sol",
         "pluie_h1_x_sol", "pluie_h12_x_sol", "pluie_h01_x_debit", "pluie_h12_x_debit", "reactivite", "debit_courant"]
REGLAGES_DEBIT = {
    0.5: dict(max_iter=800, learning_rate=0.03, max_leaf_nodes=63, min_samples_leaf=60, l2_regularization=1.0, max_features=0.4),
    0.9: dict(max_iter=400, learning_rate=0.04, max_leaf_nodes=31, min_samples_leaf=150, max_features=0.4),
}


def variables_debit(A: pd.DataFrame, T: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Variables de DEBIT. La réactivité de chaque station vient du seul apprentissage A."""
    reperes = reperes_debit(A)
    return variables_debit_jour(A, reperes), variables_debit_jour(T, reperes)


def _log_q1(X: pd.DataFrame) -> pd.Series:
    return 2 * np.log(np.clip(X["q1"], 0.01, None))  # q1 est une racine : log du débit d'hier / Q99


def reperes_debit(A: pd.DataFrame) -> dict[str, pd.Series]:
    """Réactivité et débit courant de chaque station, sur l'apprentissage."""
    variation = np.log(np.clip(A["r1"], 1e-4, None)) - _log_q1(A)
    return {"reactivite": variation.groupby(A["code"]).std(), "debit_courant": A.groupby("code")["q1"].median()}


def variables_debit_jour(X: pd.DataFrame, reperes: dict[str, pd.Series]) -> pd.DataFrame:
    X = X.reset_index(drop=True)
    X["log_q1"] = _log_q1(X)
    X["dq23"] = X["q2"] - X["q3"]
    g = X.groupby("date")
    X["q1_voisins"], X["dq12_voisins"] = g["q1"].transform("mean"), g["dq12"].transform("mean")
    X["pluie_h1"] = X["rr_dm1"] + X["rr_d0"] + X["rr_d1"]
    X["pluie_h01"], X["pluie_h12"] = X["rr_d0"] + X["rr_d1"], X["rr_d1"] + X["rr_d2"]
    X["pluie_max"] = X[PLUIE].max(axis=1)
    for v in ("pluie_h01", "pluie_h12"):
        X[f"{v}_x_sol"], X[f"{v}_x_debit"] = X[v] * X["sm_0_to_100"], X[v] * X["q1"]
    X["pluie_h1_x_sol"] = X["rr_d1"] * X["sm_0_to_100"]
    for nom, r in reperes.items():
        X[nom] = X["code"].map(r)
    return X


def predire_debit(A: pd.DataFrame, T: pd.DataFrame, var: list[str], h: int) -> dict:
    """Débit maximal du jour D+h rapporté au Q99 : médiane (r_p50) et valeur haute (r_p90)."""
    return appliquer_debit(apprendre_debit(A, var, h), T, var)


def apprendre_debit(A: pd.DataFrame, var: list[str], h: int) -> dict:
    reperes = reperes_debit(A)
    A = variables_debit_jour(A, reperes)
    X = A[var + DEBIT].to_numpy(float)
    y = np.log(np.clip(A[f"r{h}"].to_numpy(float), 1e-4, None)) - A["log_q1"].to_numpy()
    return {"reperes": reperes, "modeles": {
        a: HistGradientBoostingRegressor(loss="quantile", quantile=a, random_state=0, **k).fit(X, y)
        for a, k in REGLAGES_DEBIT.items()}}


def appliquer_debit(debit: dict, T: pd.DataFrame, var: list[str]) -> dict:
    T = variables_debit_jour(T, debit["reperes"])
    out = {f"r_p{int(a * 100)}": np.exp(m.predict(T[var + DEBIT].to_numpy(float)) + T["log_q1"].to_numpy())
           for a, m in debit["modeles"].items()}
    out["r_p90"] = np.maximum(out["r_p90"], out["r_p50"])  # la valeur haute ne passe jamais sous la médiane
    return out


# ------------------------------------------------------------------ recalage

def _logit(p) -> np.ndarray:
    p = np.clip(np.asarray(p, float), 1e-4, 1 - 1e-4)
    return np.log(p / (1 - p))


def apprendre_recalage(p, y) -> dict:
    """Réglage des probabilités, sur des prévisions faites sans avoir vu ces jours."""
    m = LogisticRegression(max_iter=3000).fit(_logit(p)[:, None], y)
    return {"pente": round(float(m.coef_[0, 0]), 4), "decalage": round(float(m.intercept_[0]), 4), "jours": int(len(p))}


def apprendre_marges(r, r90) -> dict:
    """Marge (échelle logarithmique) pour que 90 % des débits soient sous le débit haut ; jamais négative."""
    e, haut = np.log(np.clip(np.asarray(r, float), 1e-4, None)) - np.log(r90), np.asarray(r90) >= DEBIT_SOUTENU
    marge = lambda x: round(max(0.0, float(np.quantile(x, 0.9))), 4) if len(x) else 0.0  # jamais abaisser le débit haut
    return {"marge_calme": marge(e[~haut]), "marge_soutenu": marge(e[haut])}


def recaler(p, c: dict) -> np.ndarray:
    return 1 / (1 + np.exp(-(c["pente"] * _logit(p) + c["decalage"])))


def recaler_haut(r90, c: dict) -> np.ndarray:
    r90 = np.asarray(r90, float)
    return r90 * np.exp(np.where(r90 >= DEBIT_SOUTENU, c["marge_soutenu"], c["marge_calme"]))


def lire_recalage() -> dict:
    return {int(h): c for h, c in json.loads(RECALAGE.read_text())["echeances"].items()}


def ecrire_recalage(ajout: dict[int, dict]) -> None:
    ancien = lire_recalage() if RECALAGE.exists() else {}
    RECALAGE.write_text(json.dumps({
        "probabilites": "pente et décalage appris sur les prévisions 2001-2020 (modèles n'ayant pas vu ces années)",
        "debit_haut": "marges apprises sur les vraies prévisions depuis septembre 2024 (modèles n'ayant pas vu ces jours)",
        "echeances": {str(h): {**ancien.get(h, {}), **ajout[h]} for h in ajout}}, ensure_ascii=False, indent=1) + "\n")


def fiabilite(y, p) -> list[dict]:
    """Annoncé contre observé, par tranche de probabilité."""
    g = pd.cut(p, [0, 0.02, 0.1, 0.3, 0.5, 0.7, 0.9, 1.0001], right=False)
    t = pd.DataFrame({"p": p, "y": y}).groupby(g, observed=True)
    return [{"tranche": f"{i.left:g}-{min(i.right, 1):g}", "jours": int(len(x)), "annonce": round(float(x["p"].mean()), 3),
             "observe": round(float(x["y"].mean()), 3)} for i, x in t]


def complet(df: pd.DataFrame, var: list[str], h: int) -> pd.Series:
    v = [x for x in var if not x.startswith("nb_facteurs")]
    return df[v].notna().all(axis=1) & df[f"y{h}"].notna()


# ------------------------------------------------------------------ scores

def brier(y, p):
    return float(np.mean((p - y) ** 2))


def scores(y: np.ndarray, p: np.ndarray, clim: np.ndarray) -> dict:
    o = {"n": int(len(y)), "positifs": int(y.sum()), "bss": round(1 - brier(y, p) / brier(y, clim), 3)}
    if 0 < y.sum() < len(y):
        o["auc"] = round(float(roc_auc_score(y, p)), 3)
    for s in SEUILS:
        a = p >= s
        vp, fp = int((a & (y == 1)).sum()), int((a & (y == 0)).sum())
        o[f"detection_p{s}"] = round(vp / max(int(y.sum()), 1), 3)
        o[f"fausses_alertes_p{s}"] = round(fp / max(vp + fp, 1), 3)
    return o


def episodes(T: pd.DataFrame) -> pd.DataFrame:
    """Premier jour c au-dessus du Q99 (veille dessous, rien au-dessus dans les 3 jours
    précédents). Retrouve l'émission D = c − h qui devait l'annoncer à l'échéance h."""
    lignes = []
    for code, g in T.groupby("code"):
        g = g.set_index("date").sort_index()
        r1 = g["r1"]  # débit relatif du jour D+1, indexé par D
        jour = r1.copy()
        jour.index = jour.index + pd.Timedelta(days=1)  # débit relatif du jour c
        au = jour >= 1
        prec = au.shift(1, fill_value=False) | au.shift(2, fill_value=False) | au.shift(3, fill_value=False)
        for c in jour.index[au & ~prec & jour.shift(1).notna()]:
            e = {"code": code, "jour": c.strftime("%Y-%m-%d"), "pointe_q99": round(float(jour[c]), 2)}
            for h in HORIZONS:
                D = c - pd.Timedelta(days=h)
                for col in g.columns:
                    if col.startswith(f"p{h}_"):
                        e[f"{col}"] = round(float(g.at[D, col]), 3) if D in g.index and pd.notna(g.at[D, col]) else None
            lignes.append(e)
    return pd.DataFrame(lignes)


def fausses_alertes_par_station_an(T: pd.DataFrame, col: str, h: int, s: float) -> float:
    """Jours d'alerte (p ≥ s) sans dépassement à l'échéance, par station et par an."""
    a = (T[col] >= s) & (T[f"y{h}"] == 0)
    n_station_an = T.groupby("code")["date"].agg(lambda x: (x.max() - x.min()).days / 365.25).sum()
    return round(float(a.sum() / max(n_station_an, 1e-9)), 2)


# ------------------------------------------------------------------ expériences

def base_brute() -> pd.DataFrame:
    from communs import distance_km
    tables, _ = charger()
    sols, cote = charger_annexes()
    st = pd.read_csv(DONNEES / "stations_ml.csv", dtype={"code": str}).set_index("code")
    for c, d in tables.items():
        d.attrs["dist_mer_km"] = min(distance_km(st.at[c, "lat"], st.at[c, "lon"], a, b) for a, b in EMBOUCHURES)
    return pd.concat([preparer(c, d, sols, cote) for c, d in tables.items()], ignore_index=True), tables


def q99_a(tables: dict, coupure: pd.Timestamp) -> dict:
    out = {}
    for c, d in tables.items():
        q = d.loc[d.index < coupure, "q"].dropna()
        if len(q) >= 3650:  # dix ans au moins
            out[c] = float(q.quantile(0.99))
    return out


def _un_fil() -> None:
    """Un seul fil par processus : sinon chacun prend tous les cœurs et les calculs se gênent."""
    threadpool_limits(1)


def _coupure_dev(an: int) -> pd.DataFrame:
    B, tables = _BASE
    preds = []
    coupure = pd.Timestamp(f"{an}-09-01")
    q99 = q99_a(tables, coupure)
    D = relatif(B[B["code"].isin(q99)], q99)
    A = D[D["date"] + pd.Timedelta(days=3) < coupure]
    T = D[(D["date"] >= coupure) & (D["date"] < pd.Timestamp(f"{an + 4}-09-01"))].copy()
    for h in HORIZONS:
        for jeu, var in JEUX.items():
            a = A[complet(A, var, h)]
            t = T[complet(T, var, h) & complet(T, JEUX["pluie_parfaite"], h)]
            p = ajuster_predire(a, t, var, h)
            for mod in ("arbres", "logistique", "climatologie"):
                x = pd.DataFrame({"date": t["date"].to_numpy(), "code": t["code"].to_numpy(), "coupure": an,
                                  "h": h, "jeu": jeu, "modele": mod, "p": p[mod],
                                  "y": t[f"y{h}"].to_numpy(), "yd": t[f"yd{h}"].to_numpy(),
                                  "etat": t["etat_q99"].to_numpy()})
                preds.append(x)
    print("coupure", an, "faite", flush=True)
    return pd.concat(preds)


def developpement(B: pd.DataFrame, tables: dict) -> tuple[dict, dict]:
    """Scores 2001-2020, et recalage appris sur ces mêmes prévisions."""
    global _BASE
    _BASE = (B, tables)
    res = {}
    with multiprocessing.get_context("fork").Pool(4, initializer=_un_fil) as pool:  # une coupure par processus
        P = pd.concat(pool.map(_coupure_dev, COUPURES_DEV, chunksize=1))
    for (h, jeu, mod), g in P.groupby(["h", "jeu", "modele"]):
        clim = P[(P["h"] == h) & (P["jeu"] == jeu) & (P["modele"] == "climatologie")]
        clim = clim.set_index(["date", "code"])["p"].reindex(pd.MultiIndex.from_frame(g[["date", "code"]])).to_numpy()
        k = f"+{24 * h}h|{jeu}|{mod}"
        res[k] = {"depassement": scores(g["y"].to_numpy(), g["p"].to_numpy(), clim)}
        sd = ~g["etat"].to_numpy()
        res[k]["debut_de_crue"] = scores(g["yd"].to_numpy()[sd], g["p"].to_numpy()[sd], clim[sd])
    ref = P[(P["jeu"] == "pluie_parfaite") & (P["modele"] == "arbres")]
    rec = {}
    for h, g in ref.groupby("h"):
        rec[int(h)] = apprendre_recalage(g["p"], g["y"])
        res[f"+{24 * h}h|fiabilite_avant_recalage"] = fiabilite(g["y"].to_numpy(), g["p"].to_numpy())
    return res, rec


def archives() -> tuple[pd.DataFrame, pd.DataFrame]:
    """Prévisions réellement émises : pluie par bassin, pression et vent de mer sur la côte."""
    return pluie_prevue_archive(), pd.read_csv(DONNEES / "cote_prevue_om.csv.gz", parse_dates=["emission"]).set_index("emission")


def avec_vraies_previsions(X: pd.DataFrame, pluie: pd.DataFrame, cote: pd.DataFrame) -> pd.DataFrame:
    """Pluie à venir, pression et vent de mer remplacés par ce qui était prévu ce jour-là (NaN si non archivé)."""
    X = X.copy()
    i = pd.MultiIndex.from_frame(X[["code", "date"]])
    for v in PLUIE:
        X[v] = pluie[v].reindex(i).to_numpy()
    for v in ("pmin1", "pmin2", "vent_mer1", "vent_mer2"):
        X[v] = cote[v].reindex(X["date"]).to_numpy()
    return combinaisons(X)


def avec_archive(A: pd.DataFrame, pluie: pd.DataFrame, cote: pd.DataFrame) -> pd.DataFrame:
    """Apprentissage : vraies prévisions pour les jours archivés, pluie observée et réanalyse pour les autres."""
    X = avec_vraies_previsions(A, pluie, cote)
    ok = X[PLUIE + ["pmin1", "pmin2", "vent_mer1", "vent_mer2"]].notna().all(axis=1)
    return pd.concat([A[~ok], X[ok]])


def _coupure_finale(tache: tuple[pd.Timestamp, int]) -> pd.DataFrame:
    """Prévisions d'une année de test à une échéance, une ligne par émission et station."""
    coupure, h = tache
    B, tables = _BASE
    q99 = q99_a(tables, coupure)
    D = relatif(B[B["code"].isin(q99)], q99)
    A = D[D["date"] + pd.Timedelta(days=3) < coupure]
    T = D[(D["date"] >= coupure) & (D["date"] < coupure + pd.DateOffset(years=1))].copy()
    arch = archives()
    reel, A_reel = avec_vraies_previsions(T, *arch), avec_archive(A, *arch)
    var_p, var_s = JEUX["pluie_parfaite"], JEUX["sans_pluie"]
    commun = complet(T, var_p, h).to_numpy() & complet(reel, var_p, h).to_numpy()
    t, tr = T[commun], reel[commun]
    pp = ajuster_predire(A[complet(A, var_p, h)], t, var_p, h, regression=True)
    pr = ajuster_predire(A_reel[complet(A_reel, var_p, h)], tr, var_p, h, regression=True)
    ps = ajuster_predire(A[complet(A, var_s, h)], t, var_s, h)
    x = pd.DataFrame({"code": t["code"], "date": t["date"], "h": h, "annee_test": coupure.year, "y": t[f"y{h}"],
                      "yd": t[f"yd{h}"], "etat": t["etat_q99"], "r": t[f"r{h}"], "r1": t["r1"], "q99": t["code"].map(q99),
                      "climatologie": pp["climatologie"]})
    for nom, p in (("pluie_parfaite", pp), ("vraies_previsions", pr), ("sans_pluie", ps)):
        for k in ("arbres", "logistique", "r_p50", "r_p90"):
            if k in p:
                x[f"{nom}|{k}"] = p[k]
    print("année de test", coupure.year, f"+{24 * h}h faite", flush=True)
    return x


def finale(B: pd.DataFrame, tables: dict) -> tuple[dict, pd.DataFrame, dict]:
    global _BASE
    _BASE = (B, tables)
    fin = max(d["q"].last_valid_index() for d in tables.values())
    coupures = [c for c in pd.date_range(COUPURE_FINALE, fin, freq=pd.DateOffset(years=1))]
    taches = [(c, h) for c in coupures for h in HORIZONS]
    with multiprocessing.get_context("fork").Pool(4, initializer=_un_fil) as pool:
        X = pd.concat(pool.map(_coupure_finale, taches, chunksize=1), ignore_index=True)
    rec, res, marges, debits, E = lire_recalage(), {}, {}, [], None
    vp = "vraies_previsions"
    for h, x in X.groupby("h"):
        x = x.copy()
        x[f"{vp}|recale"] = recaler(x[f"{vp}|arbres"], rec[h])
        # Marge jugée sur chaque année de test avec celle des autres ; marge publiée : toutes les années.
        x["haut"] = np.nan
        for an in x["annee_test"].unique():
            ici = x["annee_test"] == an
            m = apprendre_marges(x.loc[~ici, "r"], x.loc[~ici, f"{vp}|r_p90"]) if (~ici).any() else {"marge_calme": 0.0, "marge_soutenu": 0.0}
            x.loc[ici, "haut"] = recaler_haut(x.loc[ici, f"{vp}|r_p90"], m)
        marges[h] = apprendre_marges(x["r"], x[f"{vp}|r_p90"])
        y, yd, etat, clim = x["y"].to_numpy(), x["yd"].to_numpy(), x["etat"].to_numpy(bool), x["climatologie"].to_numpy()
        for col in [c for c in x.columns if c.split("|")[-1] in ("arbres", "logistique", "recale")]:
            p, k = x[col].to_numpy(), f"+{24 * h}h|{col}"
            res[k] = {"depassement": scores(y, p, clim), "debut_de_crue": scores(yd[~etat], p[~etat], clim[~etat])}
            for s in SEUILS:
                res[k][f"fausses_alertes_jours_par_station_an_p{s}"] = fausses_alertes_par_station_an(x.assign(**{f"y{h}": y}), col, h, s)
        r = x["r"].to_numpy()
        for nom in ("pluie_parfaite", vp):
            res[f"+{24 * h}h|{nom}|debit"] = {
                "couverture_p90": round(float(np.mean(r <= x[f"{nom}|r_p90"])), 3),
                "erreur_mediane_relative_p50": round(float(np.median(np.abs(x[f"{nom}|r_p50"] - r) / np.maximum(r, 1e-3))), 3)}
        fort = x["haut"].to_numpy() >= DEBIT_SOUTENU
        res[f"+{24 * h}h|{vp}|debit"].update({
            "couverture_p90_recale": round(float(np.mean(r <= x["haut"])), 3),
            "couverture_p90_debit_soutenu": round(float(np.mean(r[fort] <= x[f"{vp}|r_p90"][fort])), 3),
            "couverture_p90_recale_debit_soutenu": round(float(np.mean(r[fort] <= x["haut"][fort])), 3)})
        res[f"+{24 * h}h|{vp}|fiabilite"] = {"brute": fiabilite(y, x[f"{vp}|arbres"].to_numpy()),
                                             "recalee": fiabilite(y, x[f"{vp}|recale"].to_numpy())}
        debits.append(pd.DataFrame({"code": x["code"], "date": x["date"], "h": h, "p": x[f"{vp}|recale"],
                                    "q50": x[f"{vp}|r_p50"] * x["q99"], "q90": x["haut"] * x["q99"], "depasse": y == 1}))
        cols = {c: f"p{h}_{c.replace('|', '_')}" for c in x.columns if c.split("|")[-1] in ("arbres", "logistique", "recale")}
        g = x.set_index(["code", "date"])[list(cols)].rename(columns=cols)
        E = g if E is None else E.join(g, how="outer")
    # Débit relatif de chaque jour d'émission (Q99 de son année de test), pour repérer les débuts de crue.
    T = B[B["date"] >= COUPURE_FINALE][["code", "date", "qc1_m3s"]]
    an = (T["date"].dt.year - (T["date"].dt.month < 9)).clip(COUPURE_FINALE.year)
    seuils = {c.year: q99_a(tables, c) for c in coupures}
    T = T.assign(r1=[q / seuils[a].get(c, np.nan) for q, a, c in zip(T["qc1_m3s"], an, T["code"])]).dropna(subset=["r1"])
    ep = episodes(T.join(E, on=["code", "date"]))
    res["periode_test"] = [str(T["date"].min().date()), str(T["date"].max().date())]
    res["stations_evaluees"] = int(T["code"].nunique())
    res["episodes"] = int(len(ep))
    import evaluation_hauteurs  # importe prevision_du_jour, qui importe ce module
    res["hauteurs"] = evaluation_hauteurs.evaluer(pd.concat(debits, ignore_index=True))
    X.to_pickle(SORTIE / "previsions_final.pkl")
    return res, ep, marges


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sans-dev", action="store_true")
    ap.add_argument("--sans-final", action="store_true")
    a = ap.parse_args()
    SORTIE.mkdir(parents=True, exist_ok=True)
    B, tables = base_brute()
    rap = json.loads((SORTIE / "rapport.json").read_text()) if (a.sans_dev or a.sans_final) and (SORTIE / "rapport.json").exists() else {}
    if not a.sans_dev:
        rap["developpement_2001_2020"], rec = developpement(B, tables)
        ecrire_recalage(rec)
    if not a.sans_final:
        rap["final"], ep, marges = finale(B, tables)
        ecrire_recalage(marges)
        ep.to_csv(SORTIE / "episodes_final.csv", index=False)
    (SORTIE / "rapport.json").write_text(json.dumps(rap, ensure_ascii=False, indent=1))
    print(json.dumps(rap, ensure_ascii=False, indent=1)[:6000])


if __name__ == "__main__":
    main()
