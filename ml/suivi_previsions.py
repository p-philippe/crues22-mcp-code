"""Suivi des prévisions du matin : chaque prévision publiée, gardée telle quelle,
puis comparée à ce que la rivière a fait. C'est le seul test entièrement neutre :
la prévision est figée avant l'événement.

  - Journal : suivi/previsions.csv, une ligne par émission, station et échéance.
    La première prévision publiée pour un jour d'émission est gardée ; un calcul
    refait plus tard le même jour ne la remplace jamais.
  - Mesures : débit et hauteur maximaux du jour visé (Hub'Eau, données
    élaborées, débits douteux écartés), relus tant que le jour a moins de
    RELECTURE_J jours, car Hub'Eau les corrige.
  - Bilan : suivi/bilan.json, repris dans data/prevision_j0.json (« evaluation »).
    Sous DEBUTS_MIN débuts de crue, il se dit trop court pour conclure.

Usage : python suivi_previsions.py               prévision du jour + mesures + bilan
        python suivi_previsions.py --historique  reprise de l'historique git
"""
from __future__ import annotations

import argparse
import json
import subprocess
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from communs import RACINE, hubeau_tout
from hydro import GRANDEURS, OBS_ELAB

SUIVI = RACINE / "ml" / "suivi"
JOURNAL, BILAN = SUIVI / "previsions.csv", SUIVI / "bilan.json"
PREVISION = "data/prevision_j0.json"
CLE = ["emission", "code", "echeance"]
COLONNES = CLE + ["jour", "version", "q99_m3s", "probabilite", "debit_median_m3s", "debit_haut_m3s", "hauteur_mediane_m",
                  "hauteur_haute_m", "hauteur_haute_borne_m", "debit_veille_m3s", "debit_mesure_m3s", "hauteur_mesuree_m"]
ECHEANCES = {1: "demain", 2: "apres_demain"}
SEUIL_ALERTE = 0.3
RELECTURE_J = 60
DEBUTS_MIN = 30


def lignes(doc: dict) -> list[dict]:
    """Prévisions d'un fichier publié, une ligne par station et échéance."""
    out = []
    for code, s in doc["stations"].items():
        for h, cle in ECHEANCES.items():
            j = s.get(cle)
            if not s.get("disponible") or not j:
                continue
            ha = j.get("hauteur_attendue") or {}
            out.append({"emission": doc["emission"], "code": code, "echeance": h, "jour": j["jour"],
                        "version": doc.get("methode", {}).get("version", "1"), "q99_m3s": s["q99_m3s"],
                        "probabilite": j["probabilite_depassement_q99"], "debit_median_m3s": j["debit_max_median_m3s"],
                        "debit_haut_m3s": j["debit_max_haut_m3s"],
                        "hauteur_mediane_m": (ha.get("mediane") or {}).get("m"), "hauteur_haute_m": (ha.get("haute") or {}).get("m"),
                        "hauteur_haute_borne_m": (ha.get("haute") or {}).get("superieure_a_m")})
    return out


def ajouter(journal: pd.DataFrame, nouvelles: list[dict]) -> pd.DataFrame:
    """La première prévision publiée pour une émission reste : jamais réécrite après coup."""
    if not nouvelles:
        return journal
    n = pd.DataFrame(nouvelles).reindex(columns=COLONNES)
    tout = pd.concat([journal, n], ignore_index=True) if len(journal) else n
    return tout.drop_duplicates(CLE, keep="first").sort_values(CLE).reset_index(drop=True)


def historique() -> list[dict]:
    """Toutes les versions publiées du fichier, de la plus ancienne à la plus récente."""
    git = lambda *a: subprocess.run(["git", "-C", str(RACINE), *a], check=True, capture_output=True, text=True).stdout
    out = []
    for c in git("log", "--reverse", "--format=%H", "--", PREVISION).split():
        out += lignes(json.loads(git("show", f"{c}:{PREVISION}")))
    return out


def mesures(codes: list[str], depuis: str) -> pd.DataFrame:
    """Maxima journaliers élaborés : index (code, jour), colonnes q (m³/s) et h (m)."""
    series = {}
    for grandeur, (col, div) in GRANDEURS.items():
        r = pd.DataFrame(hubeau_tout(f"{OBS_ELAB}?code_entite={','.join(codes)}&grandeur_hydro_elab={grandeur}"
                                     f"&date_debut_obs_elab={depuis}&size=5000"
                                     "&fields=code_station,date_obs_elab,resultat_obs_elab,code_qualification"))
        if r.empty:
            continue
        if col.startswith("q_"):
            r = r[r["code_qualification"] != 12]
        s = r.assign(jour=r["date_obs_elab"].str[:10]).drop_duplicates(["code_station", "jour"], keep="last")
        series[col] = s.set_index(["code_station", "jour"])["resultat_obs_elab"] / div
    return pd.DataFrame(series)


def completer_mesures(j: pd.DataFrame, m: pd.DataFrame) -> pd.DataFrame:
    j = j.copy()
    veille = (pd.to_datetime(j["emission"]) - pd.Timedelta(days=1)).dt.strftime("%Y-%m-%d")
    for col, src, jour in (("debit_mesure_m3s", "q_max_m3s", j["jour"]), ("hauteur_mesuree_m", "h_max_m", j["jour"]),
                           ("debit_veille_m3s", "q_max_m3s", veille)):
        if src in m:
            v = pd.Series(m[src].reindex(pd.MultiIndex.from_arrays([j["code"], jour])).to_numpy(), index=j.index)
            j[col] = v.round(3).combine_first(pd.to_numeric(j[col]))
    return j


def bilan(j: pd.DataFrame) -> dict:
    out = {"premiere_emission": j["emission"].min(), "derniere_emission": j["emission"].max(),
           "emissions": int(j["emission"].nunique()), "echeances": {}}
    debuts = 0
    for h, nom in ECHEANCES.items():
        g = j[(j["echeance"] == h) & j["debit_mesure_m3s"].notna()]
        if g.empty:
            continue
        y, p = g["debit_mesure_m3s"] >= g["q99_m3s"], g["probabilite"]
        debut = y & (g["debit_veille_m3s"] < g["q99_m3s"])
        e = {"previsions_verifiees": int(len(g)), "jours_de_debit_tres_eleve": int(y.sum()),
             "dont_annonces": int((y & (p >= SEUIL_ALERTE)).sum()),
             "montees_au_dessus_du_seuil": int(debut.sum()), "dont_montees_annoncees": int((debut & (p >= SEUIL_ALERTE)).sum()),
             "fausses_alertes": int((~y & (p >= SEUIL_ALERTE)).sum()),
             "jours_de_debit_tres_eleve_attendus": round(float(p.sum()), 1),
             "mesures_sous_le_debit_haut": round(float((g["debit_mesure_m3s"] <= g["debit_haut_m3s"]).mean()), 3)}
        hh = g.dropna(subset=["hauteur_mediane_m", "hauteur_mesuree_m"])
        if len(hh):
            e["ecart_moyen_hauteur_cm"] = round(float(100 * (hh["hauteur_mediane_m"] - hh["hauteur_mesuree_m"]).abs().mean()), 1)
        debuts = max(debuts, int(debut.sum()))
        out["echeances"][nom] = e
    out["lecture"] = ("Prévisions figées le matin, comparées ensuite aux mesures. "
                      + (f"Trop peu de montées de crue ({debuts}) pour conclure." if debuts < DEBUTS_MIN
                         else f"{debuts} montées de crue vérifiées."))
    return out


def lire_journal() -> pd.DataFrame:
    if JOURNAL.exists():
        return pd.read_csv(JOURNAL, dtype={"code": str, "version": str})
    return pd.DataFrame(columns=COLONNES)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--historique", action="store_true", help="reprendre les prévisions publiées depuis l'historique git")
    a = ap.parse_args()
    j = lire_journal()
    j = ajouter(j, historique() if a.historique else lignes(json.loads((RACINE / PREVISION).read_text())))
    debut = max(j["emission"].min(), (date.today() - timedelta(days=RELECTURE_J)).isoformat()) if not a.historique else j["emission"].min()
    depuis = (date.fromisoformat(debut) - timedelta(days=1)).isoformat()
    SUIVI.mkdir(parents=True, exist_ok=True)
    try:
        j = completer_mesures(j, mesures(sorted(j["code"].unique()), depuis))
    except Exception as e:  # Hub'Eau en panne : la prévision du jour est gardée, les mesures viendront demain
        print(f"Mesures non lues, reprises au prochain passage : {e}")
    j.to_csv(JOURNAL, index=False, lineterminator="\n")
    b = bilan(j)
    if j["version"].nunique() > 1:  # la méthode a changé : son bilan propre, à part de celui des versions passées
        b["methode_actuelle"] = bilan(j[j["version"] == max(j["version"], key=int)])
    BILAN.write_text(json.dumps(b, ensure_ascii=False, indent=1) + "\n")
    print(json.dumps(b, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
