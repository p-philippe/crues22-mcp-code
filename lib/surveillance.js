// Évolutions à surveiller d'ici 72 h, et heure à laquelle une station
// atteindrait son premier repère au rythme actuel. Mêmes règles et mêmes
// repères que le bulletin du site Crues 22 (src/lib/crues/bulletin.mjs,
// SEUILS) : ce sont des repères de lecture, pas des seuils officiels. La
// vigilance ne vient que de Vigicrues.

export const REPERES = {
  // Pluie d'une journée (mm) sur sol plein, et indice des sols de Météo-France
  // (SIM2) à partir duquel le sol est « plein » (depuis le 29/12/2026 ;
  // avant : 75 % d'humidité dans Open-Meteo).
  pluie_sol_plein_mm: 15,
  sol_plein_indice: 1,
  // Pluie d'une journée (mm), quel que soit le sol.
  pluie_forte_mm: 25,
  // Cumul sur 3 jours, aujourd'hui compris (mm).
  pluie_cumul_3j_mm: 40,
  // Grande marée ; vives-eaux, combinées à une surcote.
  coefficient_fort: 95,
  coefficient_vif: 80,
  // Surcote (cm ; Shom, sinon pression) signalée seule, et avec des vives-eaux.
  surcote_forte_cm: 20,
  surcote_vif_cm: 10,
  // Rafales (km/h) de vent de mer à pleine mer.
  rafale_mer_kmh: 70,
  // Pression (hPa) d'une dépression qui se creuse.
  creusement_hpa: 995,
  // Horizon (h) de l'extrapolation jusqu'au premier repère.
  horizon_premier_seuil_h: 12,
};

const H = 3600 * 1000;

// Heure (ISO) à laquelle le premier repère serait atteint au rythme des 3
// dernières heures ; null sans hausse, déjà atteint, ou au-delà de l'horizon.
export function heurePremierSeuil({ hauteur_m, date, cm_par_h, premier_seuil_m }) {
  if (hauteur_m == null || premier_seuil_m == null || !(cm_par_h > 0) || hauteur_m >= premier_seuil_m) return null;
  const h = Math.round((premier_seuil_m - hauteur_m) * 100) / cm_par_h;
  if (h > REPERES.horizon_premier_seuil_h) return null;
  return new Date(Date.parse(date) + h * H).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Pluie : par secteur, la journée la plus arrosée des 3 jours (aujourd'hui compris).
function pluies(secteurs) {
  const out = [];
  for (const z of secteurs ?? []) {
    const jours = (z.pluie?.par_jour ?? []).slice(0, 3).filter((j) => j.mm != null);
    if (!jours.length) continue;
    const max = jours.reduce((a, j) => (j.mm > a.mm ? j : a));
    const total = jours.reduce((a, j) => a + j.mm, 0);
    const sol = z.sol?.indice ?? null;
    const plein = sol != null && sol >= REPERES.sol_plein_indice;
    const motifs = [];
    if (plein && max.mm >= REPERES.pluie_sol_plein_mm) motifs.push('pluie_sur_sol_plein');
    if (max.mm >= REPERES.pluie_forte_mm) motifs.push('forte_pluie');
    if (total >= REPERES.pluie_cumul_3j_mm) motifs.push('cumul_3_jours');
    if (!motifs.length) continue;
    out.push({
      type: 'pluie', secteur: z.nom, cours_eau: z.cours_eau,
      niveau: plein || max.mm >= REPERES.pluie_forte_mm ? 'fort' : 'moyen',
      motifs,
      jour_le_plus_pluvieux: max.date, pluie_mm: Math.round(max.mm), cumul_3_jours_mm: Math.round(total),
      sol_indice: sol, sol_jour: z.sol?.jour ?? null,
      resume: `${Math.round(max.mm)} mm de pluie sur la journée du ${max.date} (journée entière, prévision) sur le secteur de ${z.nom}${plein ? ', sur un sol déjà plein d’eau' : ''} : ${z.cours_eau.join(', ')} peuvent monter vite.`,
    });
  }
  return out;
}

// Mer : chaque pleine mer des 72 h, avec coefficient, surcote et vent de mer.
function pleinesMers(pms, now) {
  const out = [];
  for (const pm of pms ?? []) {
    const t = Date.parse(pm.a);
    if (!(t > now && t <= now + 72 * H)) continue;
    const c = pm.coefficient ?? null;
    const s = pm.surcote_cm ?? 0;
    const shom = pm.surcote_source === 'shom' || pm.surcote_source === 'shom_modele';
    const motifs = [];
    if (c != null && c >= REPERES.coefficient_fort) motifs.push('grande_maree');
    else if (c != null && c >= REPERES.coefficient_vif && s >= REPERES.surcote_vif_cm) motifs.push('vives_eaux');
    if (s >= REPERES.surcote_forte_cm || (motifs.length && s >= REPERES.surcote_vif_cm)) motifs.push(shom ? 'surcote' : 'basse_pression');
    if (pm.vent_de_mer && (pm.rafale_kmh ?? 0) >= REPERES.rafale_mer_kmh) motifs.push('vent_de_mer');
    if (!motifs.length) continue;
    const mots = { grande_maree: `grande marée (coefficient ${c})`, vives_eaux: `marée de vives-eaux (coefficient ${c})`, surcote: `mer plus haute d’environ ${s} cm que la marée calculée (prévision du Shom)`, basse_pression: `pression basse (${pm.pression_hpa} hPa, mer plus haute d’environ ${s} cm)`, vent_de_mer: `rafales de ${pm.rafale_kmh} km/h venant de la mer` };
    out.push({
      type: 'pleine_mer', port: pm.port, a: pm.a,
      niveau: motifs.length >= 2 || (c ?? 0) >= REPERES.coefficient_fort ? 'fort' : 'moyen',
      motifs, coefficient: c, cote_m_ngf: pm.cote_m_ngf ?? null,
      surcote_cm: pm.surcote_cm ?? null, surcote_source: pm.surcote_source ?? null,
      surcote_barometrique_cm: pm.surcote_barometrique_cm ?? null, rafale_kmh: pm.rafale_kmh ?? null, vent_de_mer: Boolean(pm.vent_de_mer),
      resume: `Pleine mer (${pm.port}) : ${motifs.map((m) => mots[m]).join(', ')}. Bas des quais, plages et embouchures des rivières à surveiller.`,
    });
  }
  // Une seule ligne par épisode : les deux pleines mers les plus marquées.
  return out.sort((a, b) => (a.niveau === b.niveau ? 0 : a.niveau === 'fort' ? -1 : 1)).slice(0, 2);
}

function creusement(pression, dejaMer) {
  if (!pression || pression.hpa > REPERES.creusement_hpa || dejaMer) return [];
  return [{
    type: 'depression', niveau: 'moyen', a: pression.a, pression_hpa: pression.hpa, rafale_kmh: pression.rafale_kmh ?? null,
    resume: `Une dépression se creuse : ${pression.hpa} hPa prévus${pression.rafale_kmh ? `, rafales jusqu’à ${pression.rafale_kmh} km/h` : ''}.`,
  }];
}

// Pression la plus basse des secteurs sur 72 h.
export function pressionMin(secteurs) {
  let best = null;
  for (const z of secteurs ?? []) {
    const p = z.pression;
    if (p && (!best || p.min_72h_hpa < best.hpa)) best = { hpa: p.min_72h_hpa, a: p.a, rafale_kmh: z.vent?.rafale_max_72h_kmh ?? null };
  }
  return best;
}

// { secteurs: résumés de lib/meteo.js, pleines_mers: [{ port, a, coefficient,
// cote_m_ngf, pression_hpa, surcote_cm, surcote_source, surcote_barometrique_cm,
// rafale_kmh, vent_de_mer }] }.
export function aSurveiller({ secteurs, pleines_mers }, now = Date.now()) {
  const mer = pleinesMers(pleines_mers, now);
  return [...pluies(secteurs), ...mer, ...creusement(pressionMin(secteurs), mer.length)];
}
