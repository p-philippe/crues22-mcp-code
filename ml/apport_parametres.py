import sys; sys.path.insert(0, str(__import__('pathlib').Path(__file__).parent))
import pandas as pd, numpy as np
import prevision_j0 as P
B, tables = P.base_brute()
q99 = P.q99_a(tables, P.COUPURE_FINALE)
D = P.relatif(B[B.code.isin(q99)], q99)
A = D[D.date + pd.Timedelta(days=3) < P.COUPURE_FINALE]; T = D[D.date >= P.COUPURE_FINALE]
R = P.avec_vraies_previsions(T, *P.archives())
MAREE = ["maree1", "maree2", "dist_mer_km"]; SURC = ["pmin1", "pmin2", "vent_mer1", "vent_mer2"]
base = P.OBS + P.PLUIE
jeux = {"pluie + débits (référence)": base, "+ sols": base + P.SOLS, "+ marée": base + MAREE, "+ surcote": base + SURC,
        "+ sols + marée + surcote": base + P.SOLS + P.MER, "+ tout + combinaisons": base + P.SOLS + P.MER + P.INTER}
full = base + P.SOLS + P.MER + P.INTER
rows = []
for h in (1, 2):
    m = (P.complet(T, full, h).to_numpy() & P.complet(R, full, h).to_numpy())
    a = A[P.complet(A, full, h)]
    for nom, var in jeux.items():
        p = P.ajuster_predire(a, R[m], var, h)
        y = R[m][f"y{h}"].to_numpy(); et = R[m].etat_q99.to_numpy(); yd = R[m][f"yd{h}"].to_numpy()
        for mod in ("arbres",):
            s = P.scores(y, p[mod], p["climatologie"]); sd = P.scores(yd[~et], p[mod][~et], p["climatologie"][~et])
            rows.append((f"+{24*h}h", nom, s['bss'], sd['bss'], sd['detection_p0.3'], sd['fausses_alertes_p0.3']))
            print(rows[-1], flush=True)
pd.DataFrame(rows, columns=["echeance", "jeu", "bss_jours", "bss_debut", "detection_debut_p0.3", "part_fausses_p0.3"]).to_csv(str(P.SORTIE.parent.parent) + '/resultats/prevision_j0/apport_parametres_final.csv', index=False)
print("== état des sols : vu par ERA5 ou par la pluie passée")
nos = [v for v in base if v not in ("rr_p", "rr_c3", "rr_c10", "rr_c30", "api85", "api95")]
for h in (1, 2):
    m = (P.complet(T, full, h).to_numpy() & P.complet(R, full, h).to_numpy())
    a = A[P.complet(A, full, h)]
    for nom, var in (("sans aucun état des sols", nos), ("sols ERA5 seuls", nos + P.SOLS), ("pluie passée seule", base)):
        p = P.ajuster_predire(a, R[m], var, h)
        y = R[m][f"y{h}"].to_numpy(); et = R[m].etat_q99.to_numpy(); yd = R[m][f"yd{h}"].to_numpy()
        sd = P.scores(yd[~et], p["arbres"][~et], p["climatologie"][~et]); s = P.scores(y, p["arbres"], p["climatologie"])
        print(f"+{24*h}h", nom, s['bss'], sd['bss'], sd['detection_p0.3'], flush=True)
