#!/usr/bin/env node
// Relevé des référentiels officiels des stations suivies (data/stations.json)
// → data/referentiels.json, daté et sourcé. Lancé chaque mois par
// .github/workflows/referentiels.yml ; à la main : `npm run referentiels`.
//
// Sources, toutes publiques et produites par l'État :
// - Vigicrues (SCHAPI / SPC Vilaine et côtiers bretons) : nom, cours d'eau,
//   commune, rattachement officiel aux tronçons de vigilance ;
// - Hydroportail (SCHAPI) : seuils « valeur historique — pic d'un événement
//   historique daté » saisis par le SPC (crues de référence), maximum mesuré ;
// - Hub'Eau référentiel hydrométrique : coordonnées, mise en service, référence
//   altimétrique de l'échelle, stations du 22 non suivies ;
// - geo.api.gouv.fr (code officiel géographique) : commune actuelle de la
//   station quand le référentiel hydrométrique porte encore une commune fusionnée.
//
// Le script échoue bruyamment plutôt que d'écrire une valeur douteuse : une
// page au format inattendu, une crue Vigicrues absente d'Hydroportail ou une
// station fermée arrêtent le relevé, et le fichier précédent reste en place.

import { readFileSync, writeFileSync } from 'node:fs';
import { fetchJson, fetchText } from './reseau.js';

const RACINE = new URL('..', import.meta.url);
const VIGICRUES = 'https://www.vigicrues.gouv.fr/services';
const HYDROPORTAIL = 'https://www.hydro.eaufrance.fr/stationhydro';
const HUBEAU = 'https://hubeau.eaufrance.fr/api/v2/hydrometrie/referentiel/stations';
const GEO = 'https://geo.api.gouv.fr';
const TERRITOIRE_SPC = '8'; // SPC Vilaine et côtiers bretons
const NATURE_HISTORIQUE = 'Valeur historique';

// ── Analyse des pages Hydroportail ─────────────────────────────────────────

function texte(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<[^>]+>/g, '|')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ *\| */g, '|')
    .replace(/\|+/g, '|');
}

// "30/04/2026 13:08 TU" → "2026-04-30T13:08Z"
export function isoTU(s) {
  const m = /(\d{2})\/(\d{2})\/(\d{4})(?: (?:à )?(\d{2}):(\d{2}))?/.exec(s || '');
  return m ? `${m[3]}-${m[2]}-${m[1]}${m[4] ? `T${m[4]}:${m[5]}Z` : ''}` : null;
}

// Seuils d'une station, tels qu'affichés par l'onglet « Seuils ».
export function parseSeuilsHydroportail(html, code) {
  const t = texte(html);
  const debut = t.indexOf('Listes des différents seuils');
  if (debut < 0) throw new Error(`Hydroportail ${code} : onglet « Seuils » au format inattendu`);
  const blocs = t.slice(debut).split('|Description|Type de seuil|').slice(1);
  const avant = t.slice(debut).split('|Description|Type de seuil|');
  return blocs.map((bloc, i) => {
    const libelle = avant[i].split('|').filter(Boolean).pop().trim();
    const champ = (nom) => new RegExp(`\\|${nom}\\|([^|]*)\\|`).exec(`|${bloc}`)?.[1]?.trim() ?? null;
    // Historique des valeurs : une ligne par valeur (station, hauteur en mm,
    // tolérance, activation, désactivation) ; seule la ligne active compte.
    const entete = 'Valeurs de seuil de hauteur|Station|Valeur en hauteur|Tolérance|Date d\'activation|Date de désactivation|';
    const k = bloc.indexOf(entete);
    const lignes = [];
    if (k >= 0) {
      let reste = bloc.slice(k + entete.length);
      // Valeur en mm ; une saisie décimale (déjà rencontrée, puis désactivée)
      // est gardée telle quelle et ne peut pas devenir la valeur active.
      const ligne = /^([A-Z]\d{3} \d{4} \d{2})\|([\d.,]+)\|[^|]*\|([^|]*)\|([^|]*)(?:\||$)/;
      for (let m; (m = ligne.exec(reste));) {
        const entier = /^\d+$/.test(m[2]);
        lignes.push({
          station: m[1].replace(/\s+/g, ''), hauteur_m: entier ? Number(m[2]) / 1000 : null, saisie: m[2],
          active_le: isoTU(m[3]), desactive_le: /Non renseign/.test(m[4]) ? null : isoTU(m[4]),
        });
        reste = reste.slice(m[0].length);
      }
    }
    const actives = lignes.filter((l) => !l.desactive_le);
    if (actives.some((l) => l.hauteur_m == null)) return { libelle, ambigu: true, valeurs: lignes };
    const gravite = champ('Indice de gravité');
    return {
      libelle,
      nature: champ('Nature de seuil'),
      publication: champ('Type de publication'),
      indice_gravite: gravite != null && /^\d+$/.test(gravite) ? Number(gravite) : null,
      mis_a_jour_le: isoTU(champ('Date de dernière mise à jour')),
      valeurs: lignes,
      // Plusieurs valeurs actives à la fois : page ambiguë, rien n'est retenu.
      hauteur_m: actives.length === 1 ? actives[0].hauteur_m : null,
      station: actives.length === 1 ? actives[0].station : null,
      ambigu: actives.length > 1,
    };
  });
}

// Maximum de hauteur instantanée de la fiche de synthèse (« Extrêmes connus »).
export function parseMaxHauteur(html, code) {
  const t = texte(html);
  const m = /Hauteur instantanée \(en mm\)\|(-?[\d\s]+) mm\|([^|]+)\|(-?[\d\s]+) mm\|([^|]+)\|/.exec(t);
  if (!m) throw new Error(`Hydroportail ${code} : extrêmes connus introuvables dans la fiche de synthèse`);
  return { hauteur_m: Number(m[3].replace(/\D/g, '')) / 1000, date: isoTU(m[4]) };
}

// "Crue du 28/02/2010 - tempête Xynthia" ← "Autre (Crue du 28/02/2010 - tempête Xynthia)"
export function libelleCrue(libelle) {
  return String(libelle || '').replace(/^Autre \((.*)\)$/, '$1').trim();
}

// Commune actuelle d'une station. Vigicrues et Hub'Eau gardent le code d'avant
// fusion (Binic, 22007, devenue Binic-Étables-sur-Mer, 22055, en 2016), que
// FINESS et l'Annuaire de l'éducation n'emploient plus : les établissements
// sensibles de la commune de la station seraient introuvables.
// `actuelles` : { code INSEE → nom } des communes en vigueur ; `auPoint` :
// commune en vigueur aux coordonnées de la station, lue seulement si besoin.
export async function communeActuelle(code, codeReferentiel, actuelles, auPoint) {
  if (actuelles[codeReferentiel]) return { commune_insee: codeReferentiel, commune: actuelles[codeReferentiel] };
  const c = await auPoint();
  if (!c?.code || !c.nom) throw new Error(`${code} : commune ${codeReferentiel} absente du code officiel géographique, et aucune commune trouvée aux coordonnées de la station`);
  return { commune_insee: c.code, commune: c.nom, commune_insee_referentiel: codeReferentiel };
}

// ── Relevé ─────────────────────────────────────────────────────────────────

async function rattachementTroncons() {
  const ter = await fetchJson(`${VIGICRUES}/v1.1/TerEntVigiCru.json?CdEntVigiCru=${TERRITOIRE_SPC}&TypEntVigiCru=5`, 20000);
  const troncons = (ter.ListEntVigiCru?.[0]?.aNMoinsUn || []).map((x) => x.CdEntVigiCruInferieur);
  if (!troncons.length) throw new Error('Vigicrues : aucun tronçon pour le territoire du SPC');
  const parStation = {};
  for (const t of troncons) {
    const d = (await fetchJson(`${VIGICRUES}/v1.1/TronEntVigiCru.json?CdEntVigiCru=${t}&TypEntVigiCru=8`, 20000)).ListEntVigiCru?.[0];
    if (!d) throw new Error(`Vigicrues : tronçon ${t} introuvable`);
    for (const s of d.aNMoinsUn || []) (parStation[s.CdEntVigiCruInferieur] ||= []).push({ code: t, libelle: d.LbEntVigiCru });
  }
  return parStation;
}

async function releverStation(code, actuelles) {
  // Une requête à la fois : le relevé est mensuel, rien ne presse.
  const vigi = await fetchJson(`${VIGICRUES}/station.json/index.php?CdStationHydro=${code}&FormatDate=iso`, 60000);
  const seuilsHtml = await fetchText(`${HYDROPORTAIL}/${code}/seuils`, 60000);
  const syntheseHtml = await fetchText(`${HYDROPORTAIL}/${code}/synthese`, 60000);
  const hub = await fetchJson(`${HUBEAU}?code_station=${code}`, 60000);
  if (vigi.CdStationHydro !== code) throw new Error(`Vigicrues ${code} : fiche station introuvable`);
  const ref = hub.data?.[0];
  if (!ref) throw new Error(`Hub'Eau ${code} : station absente du référentiel`);

  const seuils = parseSeuilsHydroportail(seuilsHtml, code);
  const ambigus = seuils.filter((s) => s.ambigu || (s.station && s.station !== code));
  if (ambigus.length) throw new Error(`Hydroportail ${code} : seuil(s) ambigu(s) — ${ambigus.map((s) => s.libelle).join(' ; ')}`);
  const crues = seuils
    .filter((s) => s.nature?.startsWith(NATURE_HISTORIQUE) && s.hauteur_m != null)
    .map((s) => ({
      evenement: libelleCrue(s.libelle), hauteur_m: s.hauteur_m, indice_gravite: s.indice_gravite,
      publication: s.publication, mis_a_jour_le: s.mis_a_jour_le,
    }))
    .sort((a, b) => b.hauteur_m - a.hauteur_m);

  // Contrôle croisé : chaque crue affichée par Vigicrues doit figurer dans
  // Hydroportail (même producteur). Un écart signale une page mal lue.
  const vigiCrues = vigi.VigilanceCrues?.CruesHistoriques || [];
  for (const c of vigiCrues) {
    // Vigicrues arrondit au centimètre, Hydroportail donne le millimètre.
    if (!crues.some((h) => Math.abs(h.hauteur_m - c.ValHauteur) <= 0.005)) {
      throw new Error(`${code} : crue Vigicrues « ${c.LbUsuel} » (${c.ValHauteur} m) absente des seuils Hydroportail`);
    }
  }

  return {
    nom: vigi.LbStationHydro,
    libelle_hydro: ref.libelle_station,
    cours_eau: vigi.LbCoursEau,
    ...await communeActuelle(code, ref.code_commune_station, actuelles, async () => (
      await fetchJson(`${GEO}/communes?lat=${ref.latitude_station}&lon=${ref.longitude_station}&fields=nom,code`, 30000))[0]),
    lat: ref.latitude_station,
    lon: ref.longitude_station,
    en_service: ref.en_service,
    date_fermeture: ref.date_fermeture_station,
    reference_altimetrique_depuis: ref.date_debut_ref_alti_station?.slice(0, 10) || null,
    crues_reference: crues,
    affichees_par_vigicrues: vigiCrues.map((c) => c.ValHauteur),
    maximum_mesure: parseMaxHauteur(syntheseHtml, code),
  };
}

async function stationsNonSuivies(suivies) {
  const d = await fetchJson(`${HUBEAU}?code_departement=22&en_service=true&size=200&fields=code_station,libelle_station`, 20000);
  return (d.data || [])
    .filter((s) => !suivies.has(s.code_station))
    .map((s) => ({ code: s.code_station, libelle: s.libelle_station }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

async function main() {
  const { stations } = JSON.parse(readFileSync(new URL('data/stations.json', RACINE)));
  const codes = Object.keys(stations);
  const troncons = await rattachementTroncons();
  // Communes en vigueur du département, et des départements voisins au besoin
  // (aucune station suivie n'en relève aujourd'hui : elles passeraient par les coordonnées).
  const communes = await fetchJson(`${GEO}/departements/22/communes?fields=nom,code&format=json`, 30000);
  if (!Array.isArray(communes) || communes.length < 300) throw new Error('geo.api.gouv.fr : liste des communes des Côtes-d’Armor au format inattendu');
  const actuelles = Object.fromEntries(communes.map((c) => [c.code, c.nom]));
  const releve = {};
  const erreurs = [];
  // Deux stations à la fois, sans charger les serveurs.
  for (let i = 0; i < codes.length; i += 2) {
    const lot = codes.slice(i, i + 2);
    const res = await Promise.allSettled(lot.map((c) => releverStation(c, actuelles)));
    res.forEach((r, j) => {
      if (r.status === 'fulfilled') releve[lot[j]] = r.value;
      else erreurs.push(`${lot[j]} : ${r.reason.message}`);
    });
  }
  for (const [code, r] of Object.entries(releve)) {
    const t = troncons[code] || [];
    if (t.length > 1) erreurs.push(`${code} : rattachée à plusieurs tronçons (${t.map((x) => x.code).join(', ')})`);
    r.troncon = t[0]?.code || null;
    r.troncon_libelle = t[0]?.libelle || null;
    if (r.en_service === false) erreurs.push(`${code} : station fermée le ${r.date_fermeture} (à retirer de data/stations.json)`);
  }
  if (erreurs.length) {
    console.error(`Relevé interrompu, data/referentiels.json inchangé :\n- ${erreurs.join('\n- ')}`);
    process.exit(1);
  }
  const sortie = {
    releve_le: new Date().toISOString().slice(0, 10),
    sources: {
      crues_reference: `${HYDROPORTAIL}/<code>/seuils — seuils de nature « Valeur historique – pic d'un événement historique daté », saisis par le SPC Vilaine et côtiers bretons (DREAL Bretagne)`,
      maximum_mesure: `${HYDROPORTAIL}/<code>/synthese — extrêmes connus, hauteur instantanée maximale`,
      station: `${VIGICRUES}/station.json/index.php?CdStationHydro=<code>`,
      troncons: `${VIGICRUES}/v1.1/TronEntVigiCru.json — rattachement officiel des stations aux tronçons du territoire ${TERRITOIRE_SPC}`,
      coordonnees: `${HUBEAU} — référentiel hydrométrique (Sandre)`,
      commune: `${GEO}/departements/22/communes — communes en vigueur (code officiel géographique) ; une station dont le référentiel porte une commune fusionnée est rattachée à la commune en vigueur à ses coordonnées, l'ancien code restant dans commune_insee_referentiel`,
    },
    stations: releve,
    stations_22_non_suivies: await stationsNonSuivies(new Set(codes)),
  };
  writeFileSync(new URL('data/referentiels.json', RACINE), `${JSON.stringify(sortie, null, 1)}\n`);
  console.log(`data/referentiels.json : ${codes.length} stations relevées le ${sortie.releve_le}.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
