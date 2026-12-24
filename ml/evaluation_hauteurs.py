"""Hauteurs prévues jugées sur les hauteurs mesurées (Hub'Eau, maximum du jour).

Pour chaque émission de l'évaluation finale (prevision_j0.py) : débits prévus
(médiane, 90 %) convertis par la courbe de tarage que le calcul du matin aurait
eue ce jour-là (prevision_du_jour.courbes_tarage : seuls les couples antérieurs
à l'émission ; courbes refaites au 1er de chaque mois), comparés à la hauteur maximale
mesurée le jour visé. Hauteurs d'avant la référence altimétrique exclues.

Repère : la persistance, « la hauteur d'hier ». Une hauteur donnée comme borne
basse (débit au-delà de la courbe) n'entre pas dans les erreurs : elle est
comptée à part, avec la part des cas où la mesure atteint bien la borne.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

import prevision_du_jour as M
from communs import DONNEES

MONTEE_M = 0.25  # montée rapide : au moins 25 cm depuis la hauteur d'hier


def convertir(hydro: pd.DataFrame, pred: pd.DataFrame) -> pd.DataFrame:
    """pred : code, date (émission), h (échéance), p (probabilité),
    q50, q90 (m³/s), depasse (débit réel ≥ Q99).
    Ajoute hauteurs prévues (h50, h90, bornes b50, b90), mesurée (obs) et d'hier (hier)."""
    H = hydro.assign(date=pd.to_datetime(hydro["date"]))
    H = H[H["h_avant_reference"].fillna(0) == 0].drop_duplicates(["code", "date"], keep="last")
    mesure = H.set_index(["code", "date"])["h_max_m"]
    parts = []
    for mois, g in pred.groupby(pred["date"].dt.to_period("M")):
        courbes = M.courbes_tarage(hydro, mois.start_time)
        g = g.copy()
        for k in ("50", "90"):
            r = [M.hauteur_attendue(courbes.get(c), q) for c, q in zip(g["code"], g[f"q{k}"])]
            g[f"h{k}"] = [np.nan if x["m"] is None else x["m"] for x in r]
            g[f"b{k}"] = [x.get("superieure_a_m", np.nan) for x in r]
        parts.append(g)
    p = pd.concat(parts, ignore_index=True)
    cible = pd.MultiIndex.from_arrays([p["code"], p["date"] + pd.to_timedelta(p["h"], unit="D")])
    veille = pd.MultiIndex.from_arrays([p["code"], p["date"] - pd.Timedelta(days=1)])
    p["obs"], p["hier"] = mesure.reindex(cible).to_numpy(), mesure.reindex(veille).to_numpy()
    return p


def bilan(p: pd.DataFrame) -> dict:
    """Erreurs en centimètres, sur les jours où prévision, mesure et hauteur d'hier existent."""
    m = p.dropna(subset=["h50", "h90", "obs", "hier"])
    if m.empty:
        return {"jours": 0}
    e, ref = 100 * (m["h50"] - m["obs"]), 100 * (m["hier"] - m["obs"])
    out = {"jours": int(len(m)),
           "erreur_mediane_cm": round(float(e.abs().median()), 1), "erreur_moyenne_cm": round(float(e.abs().mean()), 1),
           "biais_cm": round(float(e.mean()), 1),
           "a_moins_de_10_cm": round(float((e.abs() <= 10).mean()), 3), "a_moins_de_25_cm": round(float((e.abs() <= 25).mean()), 3),
           "sous_la_hauteur_haute": round(float((m["obs"] <= m["h90"] + 1e-9).mean()), 3),
           "montee_25_cm_dans_la_hauteur_haute": round(float((m["h90"] - m["hier"] >= MONTEE_M).mean()), 3),
           "erreur_moyenne_si_hauteur_d_hier_cm": round(float(ref.abs().mean()), 1)}
    b = p[p["h50"].isna() & p["b50"].notna() & p["obs"].notna()]
    out["bornes_basses"] = int(len(b))
    if len(b):
        out["bornes_basses_atteintes"] = round(float((b["obs"] >= b["b50"] - 1e-9).mean()), 3)
    return out


def evaluer(pred: pd.DataFrame) -> dict:
    hydro = pd.read_csv(DONNEES / "hydro_journalier.csv.gz", dtype={"code": str})
    p = convertir(hydro, pred)
    out = {}
    for h, g in p.groupby("h"):
        monte, prevue = g["obs"] - g["hier"] >= MONTEE_M, g["h50"] - g["hier"] >= MONTEE_M
        out[f"+{24 * h}h"] = {"tous_les_jours": bilan(g), "jours_de_montee_25_cm": bilan(g[monte]),
                              "jours_de_debit_tres_eleve": bilan(g[g["depasse"]]),
                              # Choisis sur la prévision, non sur ce qui est arrivé : lectures sans biais de sélection.
                              # Les jours de montée observée, eux, comptent toutes les montées non vues : la hauteur y est
                              # forcément trop basse en moyenne, même si chaque montée prévue l'est à sa juste valeur.
                              "montees_de_25_cm_prevues": bilan(g[prevue]),
                              "jours_annonces_a_risque": bilan(g[g["p"] >= 0.3])}
    return out
