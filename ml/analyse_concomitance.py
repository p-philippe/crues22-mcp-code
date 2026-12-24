import sys; sys.path.insert(0, str(__import__('pathlib').Path(__file__).parent))
import pandas as pd, numpy as np
import prevision_j0 as P
B,tables=P.base_brute()
q99=P.q99_a(tables, pd.Timestamp('2027-01-01'))
D=P.relatif(B[B.code.isin(q99)],q99)
D=D[D.date>='1985-01-01']
D['pluie2']=D.rr_d0+D.rr_d1
D['sm_pct']=D.groupby(['code'])['sm_0_to_100'].rank(pct=True)
D['api_pct']=D.groupby(['code'])['api95'].rank(pct=True)
D['surcote']=1013-D.pmin1
x=D.dropna(subset=['y1','pluie2','sm_pct'])
x=x[~x.etat_q99]
print("== Début de crue demain : fréquence selon la pluie prévue (aujourd'hui + demain) et l'état des sols")
x['cl_pluie']=pd.cut(x.pluie2,[-1,10,20,35,500],labels=['<10 mm','10-20','20-35','>35'])
x['cl_sol']=pd.cut(x.sm_pct,[0,1/3,2/3,1],labels=['sols secs','moyens','gorgés'])
t=x.groupby(['cl_pluie','cl_sol']).y1.agg(['mean','size']).unstack()
print((t['mean']*100).round(1).astype(str)+' %'); print(t['size'])
print("== Même chose avec la pluie des semaines passées (indice 0,95) au lieu des sols ERA5")
x['cl_api']=pd.cut(x.api_pct,[0,1/3,2/3,1],labels=['secs','moyens','humides'])
print((x.groupby(['cl_pluie','cl_api']).y1.mean().unstack()*100).round(1))
print("== Corrélation humidité des sols ERA5 / indice de pluie antérieure :", round(x[['sm_0_to_100','api95']].corr().iloc[0,1],2))
print("== Mer haute (indice de marée >= 90) et surcote (pression < 990 hPa), jours de pluie prévue > 20 mm, stations proches de la mer")
cot=['J161401002','J203401001','J172172001','J181301001','J202301001','J223302001','J100452001']
for nom,g in (('7 stations proches de la mer',x[x.code.isin(cot)]),('20 autres stations',x[~x.code.isin(cot)])):
    g=g[g.pluie2>20]
    for lab,m in (('vives-eaux (>=90)',g.maree1>=90),('mortes-eaux (<60)',g.maree1<60),('pression < 990 hPa',g.pmin1<990),('pression >= 1005',g.pmin1>=1005)):
        print(f"  {nom:28s} {lab:20s} début de crue demain {100*g[m].y1.mean():5.1f} %  (n={m.sum()})")
