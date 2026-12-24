import sys; sys.path.insert(0, str(__import__('pathlib').Path(__file__).parent))
import pandas as pd, numpy as np
import prevision_j0 as P
h=pd.read_csv('donnees/hydro_journalier.csv.gz',dtype={'code':str},parse_dates=['date'])
pl=pd.read_csv('donnees/pluie_stations.csv.gz',dtype={'code':str},parse_dates=['date'])
st=pd.read_csv('donnees/stations_ml.csv',dtype={'code':str}).set_index('code')
c=pd.read_csv('donnees/era5_cote.csv.gz',parse_dates=['date']).groupby('date').pmer_min_hpa.min()
print("== 1. La marée se voit-elle dans la hauteur à la station ? (jours secs : 5 j sans pluie, débit bas)")
for code,g in h.groupby('code'):
    g=g.set_index('date')[['h_max_m','q_max_m3s']].dropna()
    r=pl[pl.code==code].set_index('date').rr_mm.reindex(g.index)
    sec=r.rolling(5).sum().reindex(g.index)<1
    g=g[sec & (g.index.year>=2000)]
    if len(g)<300: continue
    g=g.assign(m=P.indice_maree(g.index))
    # résidu du niveau après tendance lente (moyenne glissante 15 j) : effet vives-eaux
    res=g.h_max_m-g.h_max_m.rolling(15,center=True,min_periods=5).median()
    hi=res[g.m>=90].mean(); lo=res[g.m<=50].mean()
    print(f"{st.nom[code][:34]:34s} écart vives-eaux − mortes-eaux : {100*(hi-lo):+.1f} cm  (corr {np.corrcoef(g.m[res.notna()],res.dropna())[0,1]:+.2f}, n={len(g)})")
