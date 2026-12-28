// Plans de prévention des inondations (zones officielles), mer haute face aux
// plans du littoral, et webcams. Données : data/plans_prevention.json
// (scripts/sync-plans-prevention.js), data/enjeux.json, data/webcams.json.

import plansData from '../data/plans_prevention.json' with { type: 'json' };
import webcamsData from '../data/webcams.json' with { type: 'json' };
import { enjeux, ficheEnjeu } from './enjeux.js';
import { ToolError, norm } from './sources.js';

export const PLANS = plansData;
export const WEBCAMS = webcamsData;

const total = (o) => Object.values(o).reduce((a, b) => a + b, 0);

// Établissements sensibles du relevé rattachés à un plan : dans sa zone
// (aléa ou zone réglementaire), ou à moins de 50 m.
export function etablissementsDuPlan(plan, etablissements = enjeux.etablissements) {
  const nom = plan.nom_releve_enjeux;
  const enZone = []; const proches = [];
  for (const e of etablissements) {
    const x = e.exposition ?? {};
    const refs = [...(x.ppri_alea ?? []), ...(x.ppri_zone_reglementaire ?? [])].map((z) => z.ppri);
    if (x.statut === 'en_zone_inondable' && refs.includes(nom)) enZone.push(e);
    else if (x.statut === 'a_proximite' && (x.zones_proches ?? []).some((z) => z.source === nom)) proches.push(e);
  }
  return { en_zone: enZone, a_proximite: proches };
}

export function fichePlan(plan, { detail = false } = {}) {
  const z = plan.zone_officielle;
  const etab = etablissementsDuPlan(plan);
  return {
    code: plan.code, nom: plan.nom, phenomene: plan.phenomene, cours_eau: plan.cours_eau,
    communes: plan.communes.map((c) => c.nom),
    ...(plan.influence_mer ? { plus_hautes_eaux_retenues_m_ngf: plan.plus_hautes_eaux_m_ngf, port_maree: plan.port_maree } : {}),
    zone_officielle: {
      surface_ha: +total(z.surface_ha).toFixed(1),
      batiments: total(z.batiments),
      batiments_alea_moyen_ou_plus: z.batiments.moyen + z.batiments.fort + z.batiments.tres_fort,
      batiments_habitation: total(z.batiments_habitation),
      routes_km: +(total(z.routes_m) / 1000).toFixed(1),
      ...(detail ? { par_classe_d_alea: z } : {}),
    },
    etablissements_sensibles: {
      en_zone: etab.en_zone.length,
      a_moins_de_50_m: etab.a_proximite.length,
      ...(detail ? { liste_en_zone: etab.en_zone.map(ficheEnjeu), liste_a_moins_de_50_m: etab.a_proximite.map(ficheEnjeu) } : {}),
    },
  };
}

// Plan(s) demandé(s) : code, fragment de nom, ou commune couverte.
export function resoudrePlans(q) {
  const n = norm(q);
  if (!n) return PLANS.plans;
  const hits = PLANS.plans.filter((p) => norm(p.code).includes(n) || norm(p.nom).includes(n) || p.communes.some((c) => norm(c.nom) === n || c.insee === String(q).trim()));
  if (!hits.length) {
    throw new ToolError(`Aucun plan de prévention des inondations des Côtes-d’Armor ne correspond à « ${q} » dans ce relevé (${PLANS.plans.length} plans : ${PLANS.plans.map((p) => p.nom).join(' ; ')}). Cela ne veut pas dire que la commune est hors de tout risque.`);
  }
  return hits;
}

// Mer haute face à un plan du littoral : chaque pleine mer à venir (72 h),
// avec la surcote retenue (Shom, sinon pression), comparée aux plus hautes eaux
// retenues par le plan. Une surcote négative n'abaisse pas la mer (prudence).
// Ordre de grandeur : houle et seiches non comptées.
export function merFacePlan(plan, pleinesMers) {
  const ref = plan.plus_hautes_eaux_m_ngf;
  return pleinesMers.map((pm) => {
    const surcote = pm.surcote_cm != null ? Math.max(0, pm.surcote_cm) / 100 : null;
    const approche = pm.cote_m_ngf == null ? null : +(pm.cote_m_ngf + (surcote ?? 0)).toFixed(2);
    return {
      a: pm.a, coefficient: pm.coefficient ?? null, maree_m_ngf: pm.cote_m_ngf,
      surcote_cm: pm.surcote_cm ?? null, surcote_source: pm.surcote_source ?? null,
      surcote_barometrique_cm: pm.surcote_barometrique_cm ?? null,
      niveau_approche_m_ngf: approche,
      sous_les_plus_hautes_eaux_du_plan_m: approche == null ? null : +(ref - approche).toFixed(2),
      ...(pm.rafale_kmh != null ? { rafale_kmh: pm.rafale_kmh, vent_de_mer: Boolean(pm.vent_de_mer) } : {}),
    };
  });
}

export function webcams(q) {
  const n = norm(q);
  const liste = WEBCAMS.webcams.filter((w) => !n || [w.nom, w.lieu, w.secteur, w.id].some((x) => norm(x).includes(n)));
  return liste;
}
