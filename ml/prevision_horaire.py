"""Prévision EXPÉRIMENTALE heure par heure des hauteurs sur 48 h, pour les stations
sans prévision Vigicrues (outil get_prevision_horaire du connecteur).

Méthode
  - Une ligne d'apprentissage par station, heure d'émission t0 (toutes les 3 h)
    et échéance h (1 à 48 h) ; cible : hauteur à t0 + h moins hauteur à t0.
  - Entrées à t0 : hauteur et ses variations (1 h à 7 jours), écart au plus bas
    des 7 derniers jours et au plus haut des 3 derniers ; pluie mesurée du bassin
    (1 à 72 h) ; pluie à venir jusqu'à l'échéance et dans les 3, 6, 12, 24 h qui
    la précèdent, et sur 48 h ; premier seuil et surface du bassin ; saison.
  - Pluie du bassin : pluviomètres horaires de Météo-France encore en service
    et lus en temps réel (ceux d'EDF exclus), inverse du carré de la distance
    aux points du bassin (bassins.py), renormalisé chaque heure sur les postes
    qui ont mesuré. À l'apprentissage, la pluie « à venir » est la pluie
    observée ; en service, la pluie prévue (Open-Meteo, Météo-France).
  - Arbres de décision boostés (LightGBM), un modèle par quantile : 10 %,
    50 %, 90 % (fourchette à 80 %, comme celle que publie Vigicrues). Toutes
    les stations ensemble ; stations au calme gardées à 10 %, pondérées.
  - Évaluation : apprentissage jusqu'au 31/08/2023, test du 01/09/2023 à la fin
    des données, jamais vu à l'apprentissage ; avec la pluie mesurée, puis avec
    la pluie réellement prévue (evaluation_prevue.py). Le modèle servi est
    ensuite réappris sur toutes les données.

Sorties : data/prevision_horaire.json (modèle à plat, stations, évaluation),
resultats/prevision_horaire/evaluation.json.
Usage : python prevision_horaire.py [--evaluer] [--servir] [--config] [--cas]
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from communs import DONNEES, RACINE
import hauteurs_horaires as HH
import pluie_horaire as PH

SORTIE = RACINE / "data" / "prevision_horaire.json"
RESULTATS = RACINE / "ml" / "resultats" / "prevision_horaire"
COUPURE = pd.Timestamp("2023-09-01", tz="UTC")
HORIZONS = [1, 3, 6, 9, 12, 18, 24, 30, 36, 42, 48]
QUANTILES = {"q10": 0.1, "q50": 0.5, "q90": 0.9}
PAS_H = 3
# Stations pour lesquelles Vigicrues publie des prévisions (catalogue du site
# Crues 22, champ « predicted », relevé le 27/12/2026 : 11 sur 27). Les 16
# autres reçoivent la prévision expérimentale ; le modèle apprend sur les 27.
STATIONS_VIGICRUES = {"J110301001", "J111401001", "J131301001", "J151301001", "J171171001", "J180301001",
                      "J202301001", "J203401001", "J223301001", "J223302001", "J540212001"}
CALME_GARDE = 0.10
REGLAGES = dict(n_estimators=500, num_leaves=31, learning_rate=0.05, min_child_samples=100,
                subsample=0.7, subsample_freq=1, colsample_bytree=0.8, verbose=-1)
VARIABLES = ["h", "h0", "h0_s1", "dmin7", "dmax72", "dh1", "dh2", "dh3", "dh6", "dh12", "dh24", "dh72", "dh168",
             "rp1", "rp3", "rp6", "rp12", "rp24", "rp48", "rp72", "rf_tot", "rf_der3", "rf_der6", "rf_der12",
             "rf_der24", "rf48", "rp_av_cible24", "s1", "surface", "doy_s", "doy_c"]


def _cumul(x):
    return np.concatenate([[0.0], np.cumsum(np.nan_to_num(x))]), np.concatenate([[0], np.cumsum(np.isnan(x))])


def _fen(c, n, a, b):
    """Somme de x[a:b) ; NaN si une valeur manque ou si la fenêtre sort de la série."""
    L = len(c) - 1
    a2 = np.clip(a, 0, L); b2 = np.clip(b, 0, L)
    s = c[b2] - c[a2]
    return np.where(((n[b2] - n[a2]) > 0) | (a < 0) | (b > L), np.nan, s)


def jeu(H, R, stations, t_debut=None, t_fin=None, echantillonner=True, graine=0):
    """H, R : tableaux horaires alignés (R[t] = pluie de l'heure finissant à t)."""
    rng = np.random.default_rng(graine)
    T = H.index
    blocs = []
    for code in H.columns:
        st = stations.loc[code]
        h = H[code].values; r = R[code].reindex(T).values
        cr, nr = _cumul(r)
        idx = np.arange(24 * 7, len(T) - 48, PAS_H)
        if t_debut is not None: idx = idx[T[idx] >= t_debut]
        if t_fin is not None: idx = idx[T[idx] < t_fin]
        idx = idx[~np.isnan(h[idx])]
        h0 = h[idx]
        hs = pd.Series(h)
        f = {"h0": h0, "h0_s1": h0 / st.premier_seuil_m,
             "dmin7": h0 - hs.rolling(168, min_periods=48).min().values[idx],
             "dmax72": hs.rolling(72, min_periods=24).max().values[idx] - h0}
        for k in (1, 2, 3, 6, 12, 24, 72, 168): f[f"dh{k}"] = h0 - h[idx - k]
        for k in (1, 3, 6, 12, 24, 48, 72): f[f"rp{k}"] = _fen(cr, nr, idx - k + 1, idx + 1)
        fut48 = _fen(cr, nr, idx + 1, idx + 49)
        F = pd.DataFrame(f)
        actif = (fut48 > 2) | (F.rp24 > 2) | (F.dh6.abs() > 0.05) | (F.h0_s1 > 0.5)
        garde = np.ones(len(idx), bool); w = np.ones(len(idx))
        if echantillonner:
            garde = actif.values | (rng.random(len(idx)) < CALME_GARDE)
            w = np.where(actif, 1.0, 1 / CALME_GARDE)
        F = F[garde]; w = w[garde]; ii = idx[garde]
        doy = T[ii].dayofyear.values
        base = F.assign(code=code, s1=st.premier_seuil_m, surface=st.surface_bv_km2,
                        doy_s=np.sin(2 * np.pi * doy / 365.25), doy_c=np.cos(2 * np.pi * doy / 365.25), w=w, t0=T[ii])
        for hz in HORIZONS:
            b = base.copy(); b["h"] = hz
            b["rf_tot"] = _fen(cr, nr, ii + 1, ii + hz + 1)
            for k in (3, 6, 12, 24): b[f"rf_der{k}"] = _fen(cr, nr, np.maximum(ii + hz - k + 1, ii + 1), ii + hz + 1)
            b["rf48"] = _fen(cr, nr, ii + 1, ii + 49)
            b["rp_av_cible24"] = _fen(cr, nr, ii + hz - 23, ii + 1) if hz < 24 else 0.0
            b["y"] = h[ii + hz] - h[ii]
            blocs.append(b)
    D = pd.concat(blocs, ignore_index=True)
    return D[D.y.notna()] if echantillonner else D


def apprendre(D):
    import lightgbm as lgb
    return {k: lgb.LGBMRegressor(objective="quantile", alpha=q, **REGLAGES).fit(D[VARIABLES], D.y, sample_weight=D.w)
            for k, q in QUANTILES.items()}


def predire(mods, D):
    P = np.sort(np.column_stack([mods[k].predict(D[VARIABLES]) for k in QUANTILES]), axis=1)
    return D.assign(q10=P[:, 0], q50=P[:, 1], q90=P[:, 2])


# ── Export à plat (lu par lib/arbres.js) ────────────────────────────────────
MANQUE = {"None": 0, "NaN": 1, "Zero": 2}


def aplatir(booster):
    d = booster.dump_model()
    assert d["feature_names"] == VARIABLES, "ordre des variables inattendu"
    arbres = []
    for ti in d["tree_info"]:
        a = {k: [] for k in "ftlrmdv"}

        def visite(n):
            i = len(a["f"])
            for k, v0 in zip("ftlrmdv", (-1, 0, -1, -1, 0, 0, 0)): a[k].append(v0)
            if "split_feature" not in n:
                a["v"][i] = round(float(n.get("leaf_value", 0.0)), 6)
                return i
            assert n["decision_type"] == "<="
            a["f"][i] = n["split_feature"]; a["t"][i] = round(float(n["threshold"]), 6)
            a["m"][i] = MANQUE[n["missing_type"]]; a["d"][i] = 1 if n["default_left"] else 0
            a["l"][i] = visite(n["left_child"]); a["r"][i] = visite(n["right_child"])
            return i
        visite(ti["tree_structure"])
        arbres.append(a)
    return {"arbres": arbres}


def evaluer_arbres(modele, x):
    """Même règle que lib/arbres.js (sert aux tests de parité)."""
    s = 0.0
    for a in modele["arbres"]:
        i = 0
        while a["f"][i] >= 0:
            v = x[a["f"][i]]; m = a["m"][i]
            manque = v is None or np.isnan(v)
            if manque and m != 1: v = 0.0
            defaut = (m == 1 and manque) or (m == 2 and abs(v) <= 1e-35)
            i = (a["l"][i] if a["d"][i] else a["r"][i]) if defaut else (a["l"][i] if v <= a["t"][i] else a["r"][i])
        s += a["v"][i]
    return s


# ── Métriques ───────────────────────────────────────────────────────────────
def metriques(D):
    """Erreur moyenne de la hauteur centrale (cm), part des hauteurs dans la fourchette, et la même
    chose en supposant que rien ne bouge (persistance), par échéance et par situation."""
    out = {}
    for nom, X in {"toutes_heures": D, "montees_de_25_cm_ou_plus": D[D.y >= 0.25],
                   "au_dessus_du_premier_seuil": D[D.h0 + D.y >= D.s1]}.items():
        lignes = {}
        for hz in (6, 12, 24, 48):
            Y = X[X.h == hz]
            if not len(Y): continue
            lignes[f"{hz}h"] = {"cas": int(len(Y)), "erreur_cm": round(100 * float((Y.q50 - Y.y).abs().mean()), 1),
                                "erreur_si_rien_ne_bouge_cm": round(100 * float(Y.y.abs().mean()), 1),
                                "dans_la_fourchette": round(float(((Y.y >= Y.q10) & (Y.y <= Y.q90)).mean()), 2)}
        out[nom] = lignes
    return out


# ── Pluie réellement prévue : évaluation et élargissement de la fourchette ───
def avec_pluie_prevue(TE, R):
    """Remplace la pluie « à venir » (observée) par la pluie réellement prévue chaque jour (archive du dépôt :
    Open-Meteo previous runs, modèle Météo-France, cumuls 06 h → 06 h UTC aux points des bassins), répartie
    heure par heure comme la pluie mesurée : montant prévu, chronologie observée. Sur les 10 bassins dont
    l'archive horaire existe, cette répartition donne la même erreur que la vraie prévision heure par heure
    jusqu'à 24 h (resultats/prevision_horaire/evaluation.json)."""
    J = pd.read_csv(DONNEES / "pluie_prevue_points.csv.gz")
    B = pd.read_csv(DONNEES / "bassins_points.csv"); B = B[B.usage == "prevue"]
    J["k"] = J.lat.round(4).astype(str) + "," + J.lon.round(4).astype(str)
    B["k"] = B.lat.round(4).astype(str) + "," + B.lon.round(4).astype(str)
    JB = J.merge(B[["code", "k", "poids"]], on="k")
    for c in ("rr_d0", "rr_d1", "rr_d2"): JB[c] = JB[c] * JB.poids
    F = JB.groupby(["code", "emission"])[["rr_d0", "rr_d1", "rr_d2", "poids"]].sum()
    for c in ("rr_d0", "rr_d1", "rr_d2"): F[c] /= F.poids
    TE = TE[TE.t0 >= pd.Timestamp(J.emission.min(), tz="UTC") + pd.Timedelta(hours=6)].copy()
    TE["E"] = (TE.t0 - pd.Timedelta(hours=6)).dt.strftime("%Y-%m-%d")
    out = []
    for (code, E), g in TE.groupby(["code", "E"]):
        if (code, E) not in F.index: continue
        f = F.loc[(code, E)]
        debut = pd.Timestamp(E, tz="UTC") + pd.Timedelta(hours=7)
        obs = R[code].reindex(pd.date_range(debut, periods=72, freq="h")).values
        if np.isnan(obs).any(): continue
        prev = obs.copy()
        for d, c in enumerate(("rr_d0", "rr_d1", "rr_d2")):
            o = obs[24 * d:24 * d + 24]; tot = o.sum()
            prev[24 * d:24 * d + 24] = o * (f[c] / tot) if tot >= 0.1 else f[c] / 24
        off = ((g.t0 - debut) / pd.Timedelta(hours=1)).astype(int).values + 1
        hz = g.h.values; cs = np.concatenate([[0], np.cumsum(prev)])

        def S(a, b):
            lo = off + a - 1; hi = off + b
            return np.where(hi <= 72, cs[np.minimum(hi, 72)] - cs[np.minimum(lo, 72)], np.nan)
        g = g.copy(); g["rf_tot"] = S(np.ones_like(hz), hz)
        for k in (3, 6, 12, 24): g[f"rf_der{k}"] = S(np.maximum(hz - k + 1, 1), hz)
        g["rf48"] = S(np.ones_like(hz), np.full_like(hz, 48))
        out.append(g)
    return pd.concat(out).dropna(subset=["rf48"])


def classe_fourchette(X):
    """Même règle que lib/prevision_horaire.js (classeFourchette)."""
    c = np.zeros(len(X), int)
    c[(X.rf48 >= 5).values] = 1; c[(X.rf48 >= 15).values] = 2; c[(X.rf48 >= 30).values] = 3
    c[(X.q50 >= 0.10).values & (c < 3)] += 1
    return c


def elargissement(D):
    """Facteur par échéance et par classe tel que 80 % des hauteurs tombent dans la fourchette élargie."""
    D = D.dropna(subset=["y"]).assign(c=lambda X: classe_fourchette(X))
    F = {}
    for (h, c), g in D.groupby(["h", "c"]):
        lo = (g.q50 - g.q10).clip(lower=1e-3); hi = (g.q90 - g.q50).clip(lower=1e-3)
        s = np.maximum((g.q50 - g.y) / lo, (g.y - g.q50) / hi)
        F[f"{h}_{c}"] = round(max(1.0, float(np.quantile(s, 0.8))), 3)
    return F


def elargir(X, F):
    k = np.array([F.get(f"{h}_{c}", 1.0) for h, c in zip(X.h, classe_fourchette(X))])
    return X.assign(q10=X.q50 - (X.q50 - X.q10) * k, q90=X.q50 + (X.q90 - X.q50) * k)


def charger():
    S = pd.read_csv(DONNEES / "stations_ml.csv").set_index("code")
    H = HH.hauteurs_horaires(S)
    R = PH.pluie_bassins(H.index).reindex(H.index)
    return S, H, R


def config_stations(S, codes):
    """Ce que le connecteur doit savoir de chaque station pour calculer les entrées. Les 27 stations :
    celles que Vigicrues prévoit (« vigicrues » : true) ne sont calculées que sur demande, pour comparer
    aux prévisions officielles ; leurs points de pluie prévue viennent après ceux des 16 autres."""
    codes = sorted(codes, key=lambda c: (c in STATIONS_VIGICRUES, c))
    pluie = PH.poids_bassins()
    prevus, points = PH.poids_prevus(codes)
    return {code: {"nom": S.loc[code, "nom"], "s1": float(S.loc[code, "premier_seuil_m"]), "surface": float(S.loc[code, "surface_bv_km2"]),
                   "vigicrues": code in STATIONS_VIGICRUES, "pluie": {"points": pluie[code]}, "prevus": prevus[code]}
            for code in codes}, points


# ── Cas de parité Python ↔ connecteur (test/prevision-horaire.test.js) ──────
CAS_PARITE = [("J802231003", "2026-01-26T23:00Z"), ("J371301001", "2026-02-11T20:00Z"),
              ("J161401002", "2026-02-18T20:00Z"), ("J061161001", "2025-11-15T08:00Z")]
FICHIER_CAS = RACINE / "test" / "donnees" / "prevision_horaire_cas.json"


def predire_json(doc, X):
    """Prévision avec le modèle exporté (même calcul que predire de lib/prevision_horaire.js)."""
    out = []
    for _, x in X.iterrows():
        v = [float(x[n]) if pd.notna(x[n]) else np.nan for n in doc["variables"]]
        q10, q50, q90 = sorted(evaluer_arbres(doc["quantiles"][k], v) for k in ("q10", "q50", "q90"))
        c = int(classe_fourchette(pd.DataFrame({"rf48": [x.rf48], "q50": [q50]}))[0])
        k = doc["elargissement"].get(f"{int(x.h)}_{c}", 1.0)
        out.append({"h": int(x.h), "basse": x.h0 + q50 - (q50 - q10) * k, "centrale": x.h0 + q50, "haute": x.h0 + q50 + (q90 - q50) * k})
    return out


def cas_parite(S, H, R):
    doc = json.loads(SORTIE.read_text())
    brut = HH.lire_brut()
    _, M = PH.mesures()
    cas = []
    for code, quand in CAS_PARITE:
        cible = pd.Timestamp(quand)
        D = jeu(H[[code]].loc[cible - pd.Timedelta(days=9):cible + pd.Timedelta(days=3)], R[[code]], S, echantillonner=False)
        t0 = D.t0.iloc[np.argmin(np.abs((D.t0 - cible).dt.total_seconds().values))]
        X = D[D.t0 == t0].sort_values("h")
        # Mesures jusqu'à t0, plus la hauteur interpolée à t0 : les hauteurs HydroPortail ne gardent que les
        # changements notables (parfois une mesure toutes les 2 h) ; en service, Hub'Eau en donne toutes les 5 à 60 min.
        g = brut[(brut.code == code) & (brut.date > t0 - pd.Timedelta(hours=8 * 24 + 1)) & (brut.date <= t0)]
        serie = [{"date": t.strftime("%Y-%m-%dT%H:%M:%SZ"), "valeur": round(v / 1000, 3)} for t, v in zip(g.date, g.h_mm)]
        if not len(g) or g.date.iloc[-1] != t0:
            serie.append({"date": t0.strftime("%Y-%m-%dT%H:%M:%SZ"), "valeur": float(H.at[t0, code])})
        postes = sorted({p for _, l in doc["stations"][code]["pluie"]["points"] for p, _ in l})
        heures = pd.date_range(t0 - pd.Timedelta(hours=71), t0, freq="h")
        mesures = {}
        for p in postes:
            if int(p) in M.columns or p in M.columns:
                s = M[int(p) if int(p) in M.columns else p].reindex(heures)
                mesures[p] = [[t.strftime("%Y-%m-%dT%H:%MZ"), float(v)] for t, v in s.items() if pd.notna(v)]
        rf = R[code].reindex(pd.date_range(t0 + pd.Timedelta(hours=1), periods=48, freq="h")).values
        x1 = X.iloc[0]
        cas.append({
            "code": code, "t0": t0.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
            "serie": serie, "mesures": mesures, "pluie_prevue": [float(v) for v in rf],
            "variables": {n: (None if pd.isna(x1[n]) else float(x1[n])) for n in doc["variables"]},
            "attendu": predire_json(doc, X),
        })
    FICHIER_CAS.write_text(json.dumps({"modele_appris_le": doc["appris_le"], "cas": cas}, ensure_ascii=False))
    print(f"{FICHIER_CAS} : {len(cas)} cas")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--evaluer", action="store_true", help="apprentissage jusqu'au 31/08/2023, test ensuite")
    ap.add_argument("--servir", action="store_true", help="modèle appris sur tout, exporté pour le connecteur")
    ap.add_argument("--cas", action="store_true", help="cas de parité pour les tests du connecteur")
    ap.add_argument("--config", action="store_true", help="refaire la configuration des stations sans réapprendre")
    a = ap.parse_args()
    S, H, R = charger()
    RESULTATS.mkdir(parents=True, exist_ok=True)
    if a.evaluer:
        mods = apprendre(jeu(H, R, S, t_fin=COUPURE))
        TE = predire(mods, jeu(H, R, S, t_debut=COUPURE, echantillonner=False)).dropna(subset=["y"])
        TP = predire(mods, avec_pluie_prevue(TE.drop(columns=["q10", "q50", "q90"]), R))
        coupe = pd.Timestamp("2025-09-01", tz="UTC")
        F_avant = elargissement(TP[TP.t0 < coupe])
        F = elargissement(TP)
        ev = {
            "periode_test": [TE.t0.min().strftime("%Y-%m-%d"), TE.t0.max().strftime("%Y-%m-%d")],
            "appris_jusqu_au": (COUPURE - pd.Timedelta(days=1)).strftime("%Y-%m-%d"),
            "pluie_mesuree": metriques(TE),
            "pluie_prevue": {"periode": [TP.t0.min().strftime("%Y-%m-%d"), TP.t0.max().strftime("%Y-%m-%d")],
                             "fourchette_brute": metriques(TP), "fourchette_elargie": metriques(elargir(TP, F))},
            "verification_elargissement": {"facteurs_appris_avant": coupe.strftime("%Y-%m-%d"),
                                           "verifie_apres": metriques(elargir(TP[TP.t0 >= coupe], F_avant))},
            "elargissement": F,
        }
        (RESULTATS / "evaluation.json").write_text(json.dumps(ev, ensure_ascii=False, indent=1))
    if a.servir:
        mods = apprendre(jeu(H, R, S))
        stations, points = config_stations(S, list(H.columns))
        evaluation = json.loads((RESULTATS / "evaluation.json").read_text()) if (RESULTATS / "evaluation.json").exists() else None
        doc = {"version": 1, "appris_le": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
               "donnees_jusqu_au": H.index[-1].strftime("%Y-%m-%dT%H:%MZ"),
               "variables": VARIABLES, "horizons": HORIZONS, "points_prevus": points, "postes": PH.postes_temps_reel(),
               "stations": stations, "quantiles": {k: aplatir(m.booster_) for k, m in mods.items()},
               "elargissement": (evaluation or {}).get("elargissement", {}), "evaluation": evaluation}
        SORTIE.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
        print(f"{SORTIE} : {SORTIE.stat().st_size / 1e6:.1f} Mo")
    if a.config and not a.servir:
        # Configuration des stations refaite sans réapprendre (arbres inchangés).
        doc = json.loads(SORTIE.read_text())
        doc["stations"], doc["points_prevus"] = config_stations(S, list(H.columns))
        doc["postes"] = PH.postes_temps_reel()
        SORTIE.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")))
        print(f"{SORTIE} : configuration de {len(doc['stations'])} stations, {len(doc['points_prevus'])} points de pluie prévue")
    if a.cas:
        cas_parite(S, H, R)


if __name__ == "__main__":
    main()
