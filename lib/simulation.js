// Inondation approchée par station : calcul à partir de tables précalculées
// (data/simulation.json). Le fond de vallée est « rempli » depuis le lit sur le
// relief IGN à 10 m ; chaque cellule, bâtiment ou tronçon de route porte la
// montée à partir de laquelle il est sous l'eau. Ce module ne fait que lire ces
// tables : aucun calcul hydraulique, aucune prévision.

import donnees from '../data/simulation.json' with { type: 'json' };

export const SIMULATION = donnees;

// Un résultat nul ne vaut jamais « pas d'inondation » : rappelé à chaque réponse.
export const AVERTISSEMENTS = [
  'Simulation approchée : ordre de grandeur pédagogique, ni prévision ni zonage réglementaire. Le PPRi, quand il existe, fait foi.',
  'La montée est supposée identique sur tout le secteur : les hauteurs d’eau sont en général surestimées dans les bourgs.',
  'Affluents, plans d’eau, ruissellement, ponts, digues et vannages ne sont pas simulés : un résultat nul ne garantit pas l’absence d’inondation.',
  'Le secteur couvre environ 3,3 km autour de la station ; rien n’est calculé au-delà.',
  'La vitesse du courant n’est pas calculée, alors que la grille d’aléa des PPRi la combine à la hauteur : là où l’eau court, le danger est sous-estimé.',
];

// Comment lire les comptes : renvoyé avec chaque simulation.
export const LECTURE = {
  hauteur_au_pied: 'Hauteur d’eau au sol, au pied du bâtiment. Seuils et planchers sont inconnus : l’eau n’entre pas forcément.',
  batiments_atteints: 'Au moins 10 cm d’eau au pied, pour écarter le bruit du calcul. Mesure l’exposition, pas un dommage.',
  sous_0_5_m_ou_plus: 'Au-delà de 0,5 m, l’eau est généralement considérée comme dangereuse pour une personne.',
  classes: 'Hauteurs de la grille d’aléa des PPRi (arrêté du 5 juillet 2019) : moins de 0,5 m, 0,5 à 1 m, 1 à 2 m, plus de 2 m. Sans la vitesse, ce n’est pas une qualification d’aléa.',
  routes_impraticables: '30 cm d’eau ou plus : une voiture commence à flotter. Ponts exclus.',
};

const CLASSES = ['moins_de_0_5_m', 'de_0_5_a_1_m', 'de_1_a_2_m', '2_m_et_plus'];
const DANGER_M = 0.5;
const arrondi = (x, n = 2) => +x.toFixed(n);

function mediane(tri) {
  if (!tri.length) return null;
  const m = tri.length >> 1;
  return arrondi(tri.length % 2 ? tri[m] : (tri[m - 1] + tri[m]) / 2);
}

function cumul(histo, idx) {
  let s = 0;
  for (let i = 0; i <= idx && i < histo.length; i++) s += histo[i];
  return s;
}

// Comptes d'une liste de bâtiments atteints : [{ p: hauteur au pied, r: 0|1 résidentiel }].
function resumeBatiments(liste) {
  const tri = liste.map((b) => b.p).sort((a, b) => a - b);
  const danger = liste.filter((b) => b.p >= DANGER_M);
  return {
    sous_0_5_m_ou_plus: danger.length,
    dont_residentiels: danger.reduce((s, b) => s + b.r, 0),
    atteints: liste.length,
    atteints_residentiels: liste.reduce((s, b) => s + b.r, 0),
    par_hauteur_au_pied: {
      [CLASSES[0]]: tri.filter((p) => p < 0.5).length,
      [CLASSES[1]]: tri.filter((p) => p >= 0.5 && p < 1).length,
      [CLASSES[2]]: tri.filter((p) => p >= 1 && p < 2).length,
      [CLASSES[3]]: tri.filter((p) => p >= 2).length,
    },
    hauteur_mediane_m: mediane(tri),
    hauteur_max_m: tri.length ? arrondi(tri[tri.length - 1]) : null,
  };
}

// Calage de la station : en mode « abs », le niveau lu à l'échelle est converti
// en altitude par la cote du zéro ; en mode « rel », faute de zéro fiable, la
// montée est comptée depuis le niveau du jour de calcul (h_ref).
export function calage(st, pas = SIMULATION.genere_le) {
  const ecart = st.ecart_calage_m;
  if (st.mode === 'abs') {
    return {
      mode: 'absolu', fiabilite: 'indicative', zero_echelle_m_ngf: st.zero_ngf,
      ecart_relief_echelle_m: ecart,
      detail: `Le lit relevé sur le relief et l’échelle concordent à ${Math.round(Math.abs(ecart) * 100)} cm près.`,
    };
  }
  return {
    mode: 'relatif', fiabilite: 'faible', zero_echelle_m_ngf: st.zero_ngf,
    ecart_relief_echelle_m: ecart, hauteur_de_reference_m: st.h_ref,
    detail: st.zero_ngf == null
      ? `Aucune cote de zéro publiée pour cette échelle : la montée est comptée depuis le niveau du ${pas} (${st.h_ref} m).`
      : `La cote du zéro s’écarte de ${Math.abs(ecart)} m du lit relevé : la montée est comptée depuis le niveau du ${pas} (${st.h_ref} m). Résultat à prendre avec prudence.`,
  };
}

// Montée de l'eau (m) au-dessus du lit relevé, pour une hauteur lue à l'échelle.
export function montee(st, hauteur) {
  return st.mode === 'abs' ? st.zero_ngf + hauteur - st.lit_ngf : hauteur - st.h_ref;
}

// Résultat pour une hauteur à la station. `detail` ajoute la ventilation par commune.
export function simuler(st, hauteur, { detail = true, pas = SIMULATION.pas_m } = {}) {
  const d = montee(st, hauteur);
  const idx = Math.floor(d / pas + 1e-9);
  const atteints = [];
  const parCommune = st.communes.map(() => []);
  for (let i = 0; i < st.b_u.length; i++) {
    if (st.b_u[i] > idx) continue;
    const b = { p: d - st.b_h[i] * pas, r: st.b_r[i] };
    atteints.push(b);
    parCommune[st.b_c[i]].push(b);
  }
  const mouille = idx >= 0 ? cumul(st.aire, idx) : 0;
  const out = {
    hauteur_station_m: arrondi(hauteur, 3),
    montee_au_dessus_du_lit_m: arrondi(d),
    ...(st.zero_ngf != null ? { cote_eau_station_m_ngf: arrondi(st.zero_ngf + hauteur) } : {}),
    surface_inondee_hors_lit_ha: arrondi(mouille * 0.01, 1),
    batiments: { sur: st.bat_total, ...resumeBatiments(atteints) },
    routes_impraticables_m: Math.round(idx >= 0 ? cumul(st.routes, idx) : 0),
  };
  if (st.ppri) {
    const dansEnveloppe = idx >= 0 ? cumul(st.ppri.aire, idx) : (st.ppri.aire[0] || 0);
    const total = st.lit + mouille;
    out.comparaison_ppri = {
      nom: st.ppri.nom,
      enveloppe_alea_couverte_pct: Math.round((dansEnveloppe / st.ppri.cellules) * 100),
      zone_simulee_hors_enveloppe_pct: total ? Math.round(((total - dansEnveloppe) / total) * 100) : null,
      batiments_dans_enveloppe: st.ppri.batiments,
    };
  }
  if (detail) {
    out.par_commune = parCommune
      .map((liste, i) => ({ commune: st.communes[i].nom, batiments_du_secteur: st.communes[i].batiments, ...resumeBatiments(liste) }))
      .sort((a, b) => b.sous_0_5_m_ou_plus - a.sous_0_5_m_ou_plus || b.atteints - a.atteints);
  }
  return out;
}
