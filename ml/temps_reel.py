"""Débits journaliers estimés à partir des observations temps réel (Hub'Eau).

Pourquoi : les débits journaliers élaborés (obs_elab : QIXnJ, QmnJ) arrivent
avec un retard d'un à deux jours ; la situation des analogues reculait d'autant.
Les jours manquants, entre le dernier jour élaboré et la veille, sont estimés
à partir des observations temps réel (observations_tr), agrégées par jour UTC
comme le fait Hub'Eau pour les valeurs élaborées :
  - débit instantané maximal du jour = maximum des débits temps réel ;
  - débit moyen journalier          = moyenne des débits temps réel ;
  - hauteur instantanée maximale    = maximum des hauteurs temps réel.
Vérifié le 10/12/2026 sur J151301001 et J171171001 (1er au 9 décembre) :
l'agrégation par jour UTC redonne les valeurs élaborées au millième près.

Sans débit temps réel, la hauteur est convertie en débit par la courbe de
tarage EMPIRIQUE de la station : couples (hauteur, débit) publiés ensemble en
temps réel sur les 30 derniers jours et couples journaliers élaborés (hauteur
et débit maximaux du jour) des 365 derniers jours. Hub'Eau ne publie pas les
courbes de tarage : celle-ci n'est que la relation que le producteur a
appliquée récemment. Elle n'est jamais extrapolée : un jour dont une hauteur
sort de la plage connue n'est pas estimé.

Un jour n'est estimé que s'il est complet (au moins 22 heures sur 24 avec une
mesure) et révolu (avant aujourd'hui, UTC). Chaque valeur porte son origine :
« élaboré » ou « estimé temps réel ».
"""
from __future__ import annotations

from datetime import date, timedelta

import numpy as np
import pandas as pd

from communs import hubeau_tout

OBS_TR = "https://hubeau.eaufrance.fr/api/v2/hydrometrie/observations_tr"
ELABORE = "élaboré"
ESTIME = "estimé temps réel"
METHODE_Q = "débit temps réel Hub'Eau (agrégation par jour UTC)"
METHODE_H = "hauteur temps réel Hub'Eau convertie par la courbe de tarage empirique"
HEURES_MIN = 22          # heures du jour avec au moins une mesure
COMBLEMENT_MAX_J = 7     # au-delà, le retard n'est plus un retard de publication
COURBE_TR_J = 30         # couples (H, Q) temps réel : Hub'Eau garde environ un mois
COURBE_ELAB_J = 365      # couples journaliers élaborés
COUPLES_MIN = 20


def serie_tr(code: str, grandeur: str, depuis: str) -> pd.Series:
    """Série temps réel (index UTC, m ou m³/s) depuis l'instant ISO `depuis`."""
    lignes = hubeau_tout(f"{OBS_TR}?code_entite={code}&grandeur_hydro={grandeur}&date_debut_obs={depuis}"
                         "&size=20000&sort=asc&fields=date_obs,resultat_obs")
    lignes = [x for x in lignes if x.get("resultat_obs") is not None]
    if not lignes:
        return pd.Series(dtype=float, index=pd.DatetimeIndex([], tz="UTC"))
    s = pd.Series([x["resultat_obs"] / 1000.0 for x in lignes],
                  index=pd.to_datetime([x["date_obs"] for x in lignes], utc=True))
    return s[~s.index.duplicated(keep="last")].sort_index()


def jour_utc(s: pd.Series, jour: date) -> pd.Series:
    debut = pd.Timestamp(jour, tz="UTC")
    return s[(s.index >= debut) & (s.index < debut + pd.Timedelta(days=1))]


def heures_couvertes(s: pd.Series) -> int:
    return int(s.index.hour.nunique()) if len(s) else 0


def courbe_tarage(h: np.ndarray, q: np.ndarray) -> dict | None:
    """Relation monotone hauteur → débit tirée de couples (h, q), ou None si trop pauvre.

    Couples regroupés par centimètre (médiane du débit), puis rendus croissants
    (maximum cumulé) : de petits écarts d'arrondi ne doivent pas inverser la relation.
    """
    ok = np.isfinite(h) & np.isfinite(q) & (q >= 0)
    h, q = np.asarray(h, float)[ok], np.asarray(q, float)[ok]
    if len(h) < COUPLES_MIN:
        return None
    t = pd.DataFrame({"h": np.round(h, 2), "q": q}).groupby("h")["q"].median().sort_index()
    if len(t) < 3 or t.index[-1] - t.index[0] < 0.02:
        return None
    return {"h": t.index.to_numpy(), "q": np.maximum.accumulate(t.to_numpy()), "couples": int(len(h)),
            "h_min_m": float(t.index[0]), "h_max_m": float(t.index[-1])}


def convertir(courbe: dict, h: np.ndarray) -> np.ndarray:
    """Débits pour les hauteurs `h` ; NaN hors de la plage de la courbe (jamais d'extrapolation)."""
    h = np.asarray(h, float)
    q = np.interp(h, courbe["h"], courbe["q"])
    q[(h < courbe["h"][0] - 1e-9) | (h > courbe["h"][-1] + 1e-9) | ~np.isfinite(h)] = np.nan
    return q


def hauteur_pour_debit(courbe: dict | None, q: float) -> float | None:
    """Hauteur correspondant au débit `q` sur la courbe ; None hors de sa plage."""
    if courbe is None or not np.isfinite(q) or q < courbe["q"][0] or q > courbe["q"][-1]:
        return None
    i = int(np.searchsorted(courbe["q"], q, side="left"))  # premier palier atteignant q
    if i == 0:
        return float(courbe["h"][0])
    q0, q1, h0, h1 = courbe["q"][i - 1], courbe["q"][i], courbe["h"][i - 1], courbe["h"][i]
    return float(h1 if q1 == q0 else h0 + (q - q0) * (h1 - h0) / (q1 - q0))


def agreger_jour(q: pd.Series, h: pd.Series, jour: date, courbe: dict | None) -> dict:
    """Valeurs du jour `jour` à partir des séries temps réel, ou le motif d'absence."""
    qj, hj = jour_utc(q, jour), jour_utc(h, jour)
    h_max = round(float(hj.max()), 3) if heures_couvertes(hj) >= HEURES_MIN else None
    if heures_couvertes(qj) >= HEURES_MIN:
        return {"date": jour.isoformat(), "q_max_m3s": round(float(qj.max()), 3), "q_moy_m3s": round(float(qj.mean()), 3),
                "h_max_m": h_max, "origine_q": ESTIME, "methode": METHODE_Q, "heures_couvertes": heures_couvertes(qj)}
    if h_max is None:
        return {"date": jour.isoformat(), "estime": False,
                "motif": f"débit et hauteur temps réel incomplets ({heures_couvertes(qj)} h et {heures_couvertes(hj)} h sur 24)"}
    if courbe is None:
        return {"date": jour.isoformat(), "estime": False,
                "motif": "débit temps réel incomplet et pas de courbe de tarage empirique (trop peu de couples hauteur-débit)"}
    qc = convertir(courbe, hj.to_numpy())
    if np.isnan(qc).any():
        return {"date": jour.isoformat(), "estime": False,
                "motif": f"hauteur hors de la plage de la courbe de tarage empirique ({courbe['h_min_m']:.2f}–{courbe['h_max_m']:.2f} m) : pas d'extrapolation"}
    return {"date": jour.isoformat(), "q_max_m3s": round(float(qc.max()), 3), "q_moy_m3s": round(float(qc.mean()), 3),
            "h_max_m": h_max, "origine_q": ESTIME, "methode": METHODE_H, "heures_couvertes": heures_couvertes(hj),
            "courbe": {"couples": courbe["couples"], "plage_h_m": [round(courbe["h_min_m"], 2), round(courbe["h_max_m"], 2)]}}


def jours_a_combler(dernier_elabore: date | None, aujourd_hui: date) -> list[date]:
    """Jours révolus après le dernier jour élaboré, au plus COMBLEMENT_MAX_J (les plus récents)."""
    if dernier_elabore is None:
        return []
    jours = [dernier_elabore + timedelta(days=k) for k in range(1, (aujourd_hui - dernier_elabore).days)]
    return jours[-COMBLEMENT_MAX_J:]


def combler_station(code: str, elab: pd.DataFrame, aujourd_hui: date, lire=serie_tr) -> tuple[pd.DataFrame, list[dict]]:
    """Lignes estimées (mêmes colonnes que l'historique) et compte rendu jour par jour.

    `elab` : séries élaborées récentes de la station (date, h_max_m, q_max_m3s, q_moy_m3s).
    `lire(code, grandeur, depuis)` : lecture des séries temps réel (remplaçable pour les tests).
    """
    connus = elab.dropna(subset=["q_max_m3s"])
    dernier = date.fromisoformat(str(connus["date"].max())[:10]) if len(connus) else None
    jours = jours_a_combler(dernier, aujourd_hui)
    if not jours:
        return pd.DataFrame(), []
    depuis = f"{jours[0].isoformat()}T00:00:00Z"
    q, h = lire(code, "Q", depuis), lire(code, "H", depuis)
    courbe = None
    if any(heures_couvertes(jour_utc(q, j)) < HEURES_MIN for j in jours):
        # Sans débit complet : courbe de tarage empirique, couples récents temps réel et élaborés.
        large = f"{(aujourd_hui - timedelta(days=COURBE_TR_J)).isoformat()}T00:00:00Z"
        qa, ha = lire(code, "Q", large), lire(code, "H", large)
        commun = qa.index.intersection(ha.index)
        e = elab.dropna(subset=["h_max_m", "q_max_m3s"])
        e = e[pd.to_datetime(e["date"]).dt.date >= aujourd_hui - timedelta(days=COURBE_ELAB_J)]
        courbe = courbe_tarage(np.r_[ha[commun].to_numpy(), e["h_max_m"].to_numpy()],
                               np.r_[qa[commun].to_numpy(), e["q_max_m3s"].to_numpy()])
    compte_rendu = [agreger_jour(q, h, j, courbe) for j in jours]
    # « estimation_q » et non « methode_q » : l'assemblage retire les colonnes « methode_* » (qualité Hub'Eau).
    lignes = [{"date": r["date"], "q_max_m3s": r["q_max_m3s"], "q_moy_m3s": r["q_moy_m3s"], "h_max_m": r["h_max_m"],
               "origine_q": r["origine_q"], "estimation_q": r["methode"]}
              for r in compte_rendu if r.get("origine_q") == ESTIME]
    return pd.DataFrame(lignes), compte_rendu
