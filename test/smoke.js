// Test d'intégration sur données réelles : node test/smoke.js
// Appelle chaque outil via JSON-RPC comme le ferait un client MCP.
import { handleRpc } from '../lib/rpc.js';

const CALLS = [
  ['list_stations', {}],
  ['get_station', { code: 'J151301001' }],
  ['get_station', { code: 'Bois Léard' }],
  ['get_observations', { code: 'Bon-Repos', heures: 48 }],
  ['scan_stations', { marge_m: 0.2 }],
  ['get_vigilance', {}],
  ['get_apic_22', {}],
  ['get_vigicrues_flash_22', { commune: 'Lannion' }],
  ['get_summary', {}],
  ['simulate_flood', { code: 'Bois Léard' }],
  ['simulate_flood', { code: 'Belle-Isle', niveau: 'record' }],
  ['get_commune', { commune: 'Jugon-les-Lacs' }],
  ['get_enjeux_sensibles', { troncon: 'BT14' }],
  ['get_enjeux_sensibles', { commune: 'Paimpol', categorie: 'medico_social' }],
  ['list_dams', { cours_eau: 'Blavet' }],
  ['get_prevision', {}],
  ['get_prevision', { code: 'Saint-Julien' }],
  ['get_prevision_horaire', {}],
  ['get_prevision_horaire', { code: 'Hémonstoir' }],
  ['get_prevision_horaire', { code: 'Saint-Julien', avec_stations_vigicrues: true }],
  ['get_meteo', {}],
  ['get_marees', {}],
  ['get_submersion_marine', {}],
  ['get_plans_prevention', { plan: 'Guingamp' }],
  ['get_webcams', { secteur: 'Perros' }],
];

let echecs = 0;
for (const [name, args] of CALLS) {
  const t0 = Date.now();
  const r = await handleRpc({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } });
  const ms = Date.now() - t0;
  if (r.error || r.result.isError) {
    echecs++;
    console.log(`✗ ${name} (${ms} ms) — ${r.error?.message || r.result.content[0].text}`);
    continue;
  }
  const d = r.result.structuredContent;
  const resume = {
    list_stations: () => `${d.count} stations`,
    get_station: () => `${d.nom}, commune ${d.commune?.nom}, seuils ${JSON.stringify(d.seuils_m)}, ${d.crues_historiques.length} crues de référence${d.seuils_incomplets ? ` (${d.seuils_incomplets})` : ''}`,
    get_observations: () => `${d.nb_points} points, ${d.derniere?.hauteur_m} m, ${d.tendance.label} ${d.tendance.cm_par_h} cm/h, Q ${d.debit_m3s?.valeur} m³/s`,
    scan_stations: () => `${d.nombre_en_alerte} en alerte, ${d.sans_donnee.length} sans donnée, plus proche : ${d.plus_proches_du_premier_seuil[0]?.nom} (${d.plus_proches_du_premier_seuil[0]?.ecart_premier_seuil_m} m du ${d.plus_proches_du_premier_seuil[0]?.premier_seuil})`,
    get_vigilance: () => `${d.statut}, max ${d.niveau_max.libelle}, hors tronçon : ${(d.stations_hors_troncon || []).map((x) => x.nom).join(', ') || 'aucune'}`,
    get_apic_22: () => `${d.count_22} communes (${d.echeance_libelle})`,
    get_vigicrues_flash_22: () => `${d.count_22} communes (${d.echeance_libelle})`,
    get_summary: () => `${d.verdict} [sources ${d.aide_decision.etat_sources}, ${d.aide_decision.verifications.length} vérification(s) : ${d.aide_decision.verifications.map((v) => v.type).join(', ') || 'aucune'}${d.aide_decision.a_confirmer ? `, à confirmer : ${d.aide_decision.a_confirmer.join(', ')}` : ''}]`,
    simulate_flood: () => (d.scenarios
      ? d.scenarios.map((s) => (s.indisponible ? `${s.niveau} indisponible` : `${s.niveau} ${s.batiments?.sous_0_5_m_ou_plus ?? '–'}/${s.batiments?.atteints ?? '–'} bât.`)).join(', ')
      : `${d.scenario.surface_inondee_hors_lit_ha} ha, ${d.scenario.batiments.sous_0_5_m_ou_plus} bâtiments sous 0,5 m ou plus sur ${d.scenario.batiments.atteints} atteints, ${d.scenario.routes_impraticables_m} m de routes, calage ${d.calage.mode}`),
    get_commune: () => d.communes.map((c) => `${c.nom} ${c.population} hab, ${c.densite_hab_km2} hab/km²`).join(' ; '),
    list_dams: () => `${d.count} barrages`,
    get_prevision: () => (d.stations
      ? `${d.count} stations, calcul d’il y a ${d.age_h} h`
      : `${d.nom} : demain ${Math.round(d.demain?.probabilite_depassement_q99 * 100)} %, après-demain ${Math.round(d.apres_demain?.probabilite_depassement_q99 * 100)} %, Vigicrues ${d.vigicrues_prevision?.statut ?? (d.vigicrues_prevision ? 'oui' : 'non')}`),
    get_prevision_horaire: () => (d.stations
      ? `${d.stations.filter((x) => x.etat === 'prevision').length}/${d.stations.length} stations prévues, calcul ${d.calcule_le}, ${d.stations.filter((x) => x.etat !== 'prevision').map((x) => `${x.nom} : ${x.etat}`).join(' ; ') || 'aucune sans prévision'}`
      : `${d.nom} : ${d.etat}${d.plus_haute ? `, émise ${d.emission}, jusqu’à ${d.plus_haute.centrale.m} m (haute ${d.plus_haute.haute.m} m)` : ` (${d.motif})`}`),
    get_meteo: () => d.secteurs.map((z) => `${z.nom} ${z.pluie.prochaines_24h_mm} mm/24 h, sol ${z.sol.etat} (${z.sol.indice}, ${z.sol.jour})`).join(' ; ') + ` ; ${d.a_surveiller_72h.length} à surveiller`,
    get_marees: () => `${d.ports.length} port(s), ${d.ports[0]?.nom} prochaine pleine mer ${d.ports[0]?.pleines_mers_a_venir[0]?.a} (${d.ports[0]?.pleines_mers_a_venir[0]?.cote_m_ngf} m NGF, coef. ${d.ports[0]?.pleines_mers_a_venir[0]?.coefficient ?? 'n.d.'}, surcote ${d.ports[0]?.pleines_mers_a_venir[0]?.surcote_cm ?? '?'} cm [${d.ports[0]?.pleines_mers_a_venir[0]?.surcote_source ?? '?'}], niveau total Shom ${d.ports[0]?.pleines_mers_a_venir[0]?.modele_shom?.niveau_total_m ?? d.modele_shom?.etat ?? '?'} m, baro. ${d.ports[0]?.pleines_mers_a_venir[0]?.surcote_barometrique_cm ?? '?'} cm)${d.avertissement ? ` — ${d.avertissement}` : ''}`,
    get_submersion_marine: () => d.secteurs.map((x) => `${x.code} ${x.mer.indisponible ? 'mer non lue' : `${x.mer.plus_haute_a_venir?.sous_les_plus_hautes_eaux_du_plan_m ?? '?'} m sous le plan`}`).join(' ; '),
    get_plans_prevention: () => d.plans.map((x) => `${x.nom} : ${x.zone_officielle.batiments} bâtiments, ${x.etablissements_sensibles.en_zone} établissement(s) en zone`).join(' ; '),
    get_webcams: () => `${d.count} webcams`,
    get_enjeux_sensibles: () => `${d.perimetre} : ${d.etablissements_recenses} recensés, ${JSON.stringify(d.comptes)}, ${d.etablissements.slice(0, 2).map((e) => `${e.nom} (${e.exposition.statut})`).join(' ; ')}`,
  }[name]();
  console.log(`✓ ${name} (${ms} ms) — ${resume}`);
}
process.exitCode = echecs ? 1 : 0;
