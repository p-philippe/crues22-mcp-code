"""Séries journalières des stations pour la prévision du jour (prevision_du_jour.py)
et son évaluation (prevision_j0.py) : chargement de l'historique, indice de pluie
antérieure, débits et pluies récents, comblement des jours pas encore élaborés
par le temps réel.

Repris de l'ancien module des analogues (retiré le 16/12/2026), sans changement
de comportement ; le niveau des nappes, que le modèle n'utilise pas, n'est plus chargé.
"""
from __future__ import annotations

from datetime import date
from pathlib import Path

import numpy as np
import pandas as pd

import temps_reel as tr
from communs import BRUT, DONNEES, distance_km, get_json, hubeau_tout
from hydro import GRANDEURS, OBS_ELAB
from pluie import DEPARTEMENTS, JEU_QUOTIDIEN, RAYON_KM, lire, pluie_bassin, pluie_station, points_bassin

QUALIF_DOUTEUSE = 12          # Hub'Eau : 12 douteuse, 16 non qualifiée, 20 bonne
COLONNE_PLUIE = "rr_bassin_mm"  # pluie moyenne du bassin (pluie.py) ; "rr_mm" : au point de la station
RECENT_JOURS = 60             # débits et pluies récents relus chaque matin


# --- historique ---------------------------------------------------------------

def charger(dossier: Path = DONNEES) -> tuple[dict[str, pd.DataFrame], dict]:
    """Séries journalières par station sur un calendrier complet.

    Colonnes : q (débit maximal du jour, m3/s ; NaN si absent ou douteux),
    rr (cumul RR affecté au jour, moyenne du bassin versant), part_filtree, surface.
    """
    hydro = pd.read_csv(dossier / "hydro_journalier.csv.gz", dtype={"code": str}, parse_dates=["date"])
    st = pd.read_csv(dossier / "stations_ml.csv", dtype={"code": str})
    pluie = pd.read_csv(dossier / "pluie_stations.csv.gz", dtype={"code": str}, parse_dates=["date"])
    fin = hydro["date"].max()
    tables, info = {}, {"douteux_ecartes": {}}
    for _, f in st.iterrows():
        code = f["code"]
        h = hydro[hydro["code"] == code].set_index("date").sort_index()
        douteux = h["qualif_q_max_m3s"] == QUALIF_DOUTEUSE
        info["douteux_ecartes"][code] = int(douteux.sum())
        q = h["q_max_m3s"].where(~douteux)
        debut = q.first_valid_index()
        cal = pd.date_range(debut, fin, freq="D")
        d = pd.DataFrame(index=cal)
        d["q"] = q.reindex(cal)
        p = pluie[pluie["code"] == code].set_index("date")
        d["rr"] = p[COLONNE_PLUIE].reindex(cal)
        d["part_filtree"] = p["part_filtree"].reindex(cal) if "part_filtree" in p else np.nan
        d["surface"] = f["surface_bv_km2"]
        tables[code] = d
    info["donnees_jusqu_au"] = fin.strftime("%Y-%m-%d")
    return tables, info


def pluie_prevue_archive(dossier: Path = DONNEES) -> pd.DataFrame:
    """Pluies prévues réellement émises (pluie_prevue_om.py), moyennées par bassin :
    index (code, date d'émission), colonnes rr_dm1, rr_d0, rr_d1, rr_d2. Un bassin
    dont un point manque ce jour-là est absent, jamais complété."""
    v = ["rr_dm1", "rr_d0", "rr_d1", "rr_d2"]
    p = pd.read_csv(dossier / "bassins_points.csv", dtype={"code": str})
    p = p[p["usage"] == "prevue"]
    a = pd.read_csv(dossier / "pluie_prevue_points.csv.gz", parse_dates=["emission"])
    m = p.merge(a, on=["lat", "lon"])
    m[v] = m[v].mul(m["poids"], axis=0)
    g = m.groupby(["code", "emission"])
    out = g[v].sum()
    complet = g.size() == p.groupby("code").size().reindex(out.index.get_level_values(0)).to_numpy()
    out = out[complet] / p.groupby("code")["poids"].sum().reindex(out.index[complet].get_level_values(0)).to_numpy()[:, None]
    return out.round(2).rename_axis(["code", "date"])


def api(rr: pd.Series, k: float, fenetre: int = 60) -> pd.Series:
    """Indice de pluie antérieure ; NaN s'il manque un jour dans la fenêtre."""
    v = rr.to_numpy(float)
    out = np.empty_like(v)
    a = 0.0
    for i, x in enumerate(v):
        a = k * a + (0.0 if np.isnan(x) else x)
        out[i] = a
    complet = rr.notna().astype(float).rolling(fenetre, min_periods=fenetre).sum() == fenetre
    return pd.Series(np.where(complet, out, np.nan), index=rr.index)


# --- données récentes -----------------------------------------------------------

def hydro_recent(code: str, depuis: str) -> pd.DataFrame:
    parts = []
    for g, (col, div) in GRANDEURS.items():
        lignes = hubeau_tout(f"{OBS_ELAB}?code_entite={code}&grandeur_hydro_elab={g}&date_debut_obs_elab={depuis}"
                             "&size=1000&sort=asc&fields=date_obs_elab,resultat_obs_elab")
        df = pd.DataFrame(lignes, columns=["date_obs_elab", "resultat_obs_elab"])
        parts.append(pd.DataFrame({"date": df["date_obs_elab"].str[:10], col: df["resultat_obs_elab"] / div}))
    out = parts[0]
    for p in parts[1:]:
        out = out.merge(p, on="date", how="outer")
    return out


def pluie_recente(st: dict) -> pd.DataFrame:
    """Pluie des stations sur la période des fichiers « latest », même méthode que pluie.py."""
    jeu = get_json(f"https://www.data.gouv.fr/api/1/datasets/{JEU_QUOTIDIEN}/", delai=120)
    urls = [r["url"] for r in jeu["resources"]
            if "_latest-" in r["url"] and r["url"].endswith("_RR-T-Vent.csv.gz")
            and any(f"/Q_{d}_" in r["url"] for d in DEPARTEMENTS)]
    if len(urls) != len(DEPARTEMENTS):
        raise RuntimeError(f"fichiers « latest » Météo-France incomplets ({len(urls)} sur {len(DEPARTEMENTS)})")
    for u in urls:  # même nom de fichier d'un jour à l'autre : pas de cache
        (BRUT / u.rsplit("/", 1)[1]).unlink(missing_ok=True)
    brut = pd.concat([lire(u) for u in urls], ignore_index=True).drop_duplicates(["NUM_POSTE", "date"], keep="last")
    brut = brut[brut["QRR"] != 2]
    postes = brut.groupby("NUM_POSTE").agg(lat=("LAT", "last"), lon=("LON", "last")).reset_index()
    rr = brut.pivot(index="date", columns="NUM_POSTE", values="RR").sort_index()
    qrr = brut.pivot(index="date", columns="NUM_POSTE", values="QRR").reindex(index=rr.index, columns=rr.columns)
    tables = []
    bassins = points_bassin("mesuree")
    for code, s in st.items():
        d = postes.assign(km=[distance_km(s["lat"], s["lon"], a, o) for a, o in zip(postes["lat"], postes["lon"])])
        proches = d[d["km"] <= RAYON_KM].sort_values("km")
        p = pluie_station(rr[proches["NUM_POSTE"]].to_numpy(), (qrr[proches["NUM_POSTE"]] == 9).to_numpy(),
                          proches["km"].to_numpy())
        p["rr_bassin_mm"] = pluie_bassin(rr, postes.rename(columns={"NUM_POSTE": "poste"}), bassins[code])
        tables.append(pd.DataFrame({"code": code, "date": rr.index, **p}).dropna(subset=["rr_mm"]))
    return pd.concat(tables, ignore_index=True)


def completer(ancien: pd.DataFrame, recent: pd.DataFrame) -> pd.DataFrame:
    """Les jours récents remplacent les mêmes jours de l'historique."""
    if recent.empty:
        return ancien
    garde = ancien[~ancien.set_index(["code", "date"]).index.isin(recent.set_index(["code", "date"]).index)]
    return pd.concat([garde, recent], ignore_index=True).sort_values(["code", "date"]).reset_index(drop=True)


def ref_altimetrique(st: dict) -> dict:
    return {c: s["reference_altimetrique_depuis"] for c, s in st.items()}


def combler(hydro: pd.DataFrame, st: dict, ref: dict, aujourd_hui: date, lire=tr.serie_tr) -> tuple[pd.DataFrame, dict]:
    """Jours pas encore élaborés estimés à partir du temps réel ; compte rendu par station."""
    estimes, comptes = [], {}
    for code in st:
        h = hydro[hydro["code"] == code]
        try:
            lignes, cr = tr.combler_station(code, h, aujourd_hui, lire)
        except Exception as e:  # le temps réel en échec laisse la situation au dernier jour élaboré, signalé
            comptes[code] = {"erreur": f"observations temps réel indisponibles : {e}"}
            continue
        if not cr:
            continue
        dernier = h.dropna(subset=["q_max_m3s"])["date"].max()
        comptes[code] = {"dernier_jour_elabore": str(dernier)[:10],
                         "jours_estimes": [x for x in cr if x.get("origine_q") == tr.ESTIME],
                         "jours_non_estimes": [x for x in cr if x.get("origine_q") != tr.ESTIME]}
        if len(lignes):
            estimes.append(lignes.assign(code=code, h_avant_reference=[int(bool(ref.get(code)) and x < ref[code])
                                                                         for x in lignes["date"]]))
    if estimes:
        hydro = completer(hydro, pd.concat(estimes, ignore_index=True))
    return hydro, comptes
