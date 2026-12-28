// Évaluation d'arbres de décision boostés (LightGBM) exportés à plat par
// ml/prevision_horaire.py : pour chaque arbre, tableaux parallèles
//   f : variable du nœud (-1 = feuille), t : seuil (aller à gauche si x <= t),
//   l, r : nœuds fils, m : traitement d'une valeur manquante (0 : lue comme 0,
//   1 : manquante → côté par défaut, 2 : zéro ou manquante → côté par défaut),
//   d : 1 si le côté par défaut est la gauche, v : valeur de la feuille.
// Même règle que LightGBM ; la parité est vérifiée par les tests sur des
// prédictions calculées en Python.

const ZERO = 1e-35;

export function evaluerArbre(a, x) {
  let i = 0;
  while (a.f[i] >= 0) {
    let v = x[a.f[i]];
    const m = a.m[i];
    const manque = v == null || Number.isNaN(v);
    if (manque && m !== 1) v = 0;
    const defaut = (m === 1 && manque) || (m === 2 && Math.abs(v) <= ZERO);
    i = defaut ? (a.d[i] ? a.l[i] : a.r[i]) : (v <= a.t[i] ? a.l[i] : a.r[i]);
  }
  return a.v[i];
}

export function evaluerModele(modele, x) {
  let s = 0;
  for (const a of modele.arbres) s += evaluerArbre(a, x);
  return s;
}
