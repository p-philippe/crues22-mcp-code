// Vérification du connecteur en ligne : node scripts/verif-production.js [adresse]
//
// Compare le connecteur publié au code de la branche (consignes, liste des
// outils), puis l'interroge comme un client MCP : la synthèse et la prévision
// doivent répondre sans erreur, et la prévision du jour ne doit pas être
// ancienne. Sort en erreur (code 1) au moindre écart, avec un message clair.

import { handleRpc } from '../lib/rpc.js';

const ADRESSE = process.argv[2] || process.env.MCP_URL || 'https://crues22-mcp-git.vercel.app/mcp';
const PREVISION_MAX_H = 30; // calcul quotidien vers 07 h UTC : au-delà, il a sauté un jour

let id = 0;
async function distant(method, params = {}) {
  const r = await fetch(ADRESSE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`${method} : réponse HTTP ${r.status}`);
  const corps = await r.json();
  if (corps.error) throw new Error(`${method} : ${corps.error.message}`);
  return corps.result;
}
const local = async (method, params = {}) => (await handleRpc({ jsonrpc: '2.0', id: 0, method, params })).result;

async function outil(name, args = {}) {
  const r = await distant('tools/call', { name, arguments: args });
  if (r.isError) throw new Error(`${name} en erreur : ${r.content?.[0]?.text}`);
  return r.structuredContent;
}

const ecarts = [];
const verifier = async (libelle, fn) => {
  try {
    const detail = await fn();
    console.log(`✓ ${libelle}${detail ? ` — ${detail}` : ''}`);
  } catch (e) {
    ecarts.push(`${libelle} : ${e.message}`);
    console.log(`✗ ${libelle} — ${e.message}`);
  }
};

await verifier('connecteur joignable et à jour', async () => {
  const [enLigne, ici] = await Promise.all([distant('initialize', { protocolVersion: '2025-06-18' }), local('initialize', { protocolVersion: '2025-06-18' })]);
  if (enLigne.serverInfo.version !== ici.serverInfo.version) throw new Error(`version en ligne ${enLigne.serverInfo.version}, attendue ${ici.serverInfo.version}`);
  if (enLigne.instructions !== ici.instructions) throw new Error('les consignes en ligne diffèrent de celles du code : la dernière version n’est pas publiée');
  return `version ${enLigne.serverInfo.version}`;
});

await verifier('liste des outils', async () => {
  const [enLigne, ici] = await Promise.all([distant('tools/list'), local('tools/list')]);
  const noms = (l) => l.tools.map((t) => t.name).sort().join(',');
  if (noms(enLigne) !== noms(ici)) throw new Error(`en ligne : ${noms(enLigne)} ; attendu : ${noms(ici)}`);
  if (JSON.stringify(enLigne.tools) !== JSON.stringify(ici.tools)) throw new Error('les descriptions d’outils en ligne diffèrent de celles du code');
  return `${ici.tools.length} outils`;
});

await verifier('synthèse (get_summary)', async () => {
  const d = await outil('get_summary');
  if (!d.verdict) throw new Error('pas de verdict');
  return `${d.verdict} [sources ${d.aide_decision?.etat_sources}]`;
});

await verifier('prévision du jour (get_prevision)', async () => {
  const d = await outil('get_summary');
  const age = d.previsions_experimentales?.age_h;
  if (typeof age !== 'number') throw new Error('âge de la prévision inconnu');
  if (age > PREVISION_MAX_H) throw new Error(`prévision vieille de ${age} h (calcul quotidien manqué)`);
  await outil('get_prevision');
  return `calculée il y a ${age} h`;
});

// Les sites et le connecteur doivent montrer les mêmes chiffres (demande du
// 29/12/2026). Une lecture peut être renouvelée entre deux appels : un écart de
// pluie n'est retenu que si les deux côtés portent la même heure de lecture, ou
// si l'un a plus de 2 h.
const SITES = { crues22: 'https://crues22.vercel.app', eau22: 'https://eau22.vercel.app', ruissellement22: 'https://ruissellement22.vercel.app' };
const COMMUN = new URL('/commun/', ADRESSE).href;
const lire = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`${new URL(url).host}${new URL(url).pathname} : HTTP ${r.status}`);
  return r.json();
};
const ageMin = (iso) => (Date.now() - Date.parse(iso)) / 60000;
function memeLecture(nom, iso, reference, maxMin) {
  if (!(ageMin(iso) < maxMin)) throw new Error(`${nom} : lecture du ${iso}, trop ancienne`);
  return Date.parse(iso) === Date.parse(reference);
}

await verifier('même pluie partout', async () => {
  const [meteo, communes, crues, ruiss] = await Promise.all([
    lire(`${COMMUN}meteo.json`), lire(`${COMMUN}pluie-communes.json`), lire(`${SITES.crues22}/api/meteo-pack`), lire(`${SITES.ruissellement22}/api/prevision`),
  ]);
  const secteur = meteo.meteo[0].hourly;
  const depuis = Date.now() / 1000;
  const pluie = new Map(secteur.time.map((t, i) => [t, secteur.precipitation[i]]));
  const ecart = (nom, paires) => {
    const faux = paires.filter(([t, v]) => t > depuis && v != null && pluie.get(t) != null && Math.abs(v - pluie.get(t)) > 0.051);
    if (faux.length) throw new Error(`${nom} : ${faux.length} heure(s) de pluie différentes à Saint-Brieuc`);
  };
  const vus = [];
  if (memeLecture('Eau 22 (pluie-communes)', communes.lu_le, meteo.lu_le, 125)) {
    const p = communes.pluie[communes.communes['22278']];
    ecart('Eau 22', communes.time.map((t, i) => [t, p[i] == null ? null : p[i] / 10])); vus.push('Eau 22');
  }
  if (crues.source !== 'open-meteo') throw new Error(`Crues 22 : source ${crues.source}`);
  // Le site a lu Open-Meteo lui-même : mêmes chiffres ou presque, donc invisible à l'écran.
  if (crues.lecteur === 'direct') throw new Error('Crues 22 lit Open-Meteo lui-même : la lecture du connecteur n’est pas reprise');
  if (memeLecture('Crues 22', crues.fetchedAt, meteo.lu_le, 125)) vus.push('Crues 22');
  if (memeLecture('Ruissellement 22', new Date(ruiss.recu).toISOString(), meteo.ville.lu_le, 185)) {
    ecart('Ruissellement 22', ruiss.h.map((v, i) => [ruiss.t0 + (i + 1) * 3600, v])); vus.push('Ruissellement 22');
  }
  return `mêmes lectures : ${vus.join(', ') || 'aucune en ce moment (relecture en cours)'}`;
});

await verifier('mêmes rivières et marées sur Crues 22', async () => {
  const [riv, hydro, marees, tides, previsions] = await Promise.all([
    lire(`${COMMUN}rivieres.json`), lire(`${SITES.crues22}/api/hydro`), lire(`${COMMUN}marees.json`), lire(`${SITES.crues22}/api/coefficient`), lire(`${SITES.crues22}/api/previsions`),
  ]);
  let compares = 0;
  for (const [code, o] of Object.entries(hydro.observations)) {
    const p = (riv.hauteurs[code] ?? []).find(([t]) => t === Date.parse(o.date) / 1000);
    if (!p) continue;
    compares++;
    if (p[1] !== o.heightMm) throw new Error(`${code} à ${o.date} : ${o.heightMm} mm sur le site, ${p[1]} mm au connecteur`);
  }
  // Lectures faites par le site lui-même : mêmes chiffres, donc invisible à l'écran.
  for (const [nom, x] of [['les rivières', hydro], ['les prévisions Vigicrues', previsions]]) {
    if (x.lecteur === 'direct') throw new Error(`Crues 22 lit lui-même ${nom} : la lecture du connecteur n’est pas reprise`);
  }
  if (tides.source !== 'api-maree.fr') throw new Error(`Crues 22 : marées de secours (${tides.source})`);
  if (compares < 15) throw new Error(`${compares} station(s) comparables seulement`);
  if (marees.source !== 'api-maree.fr') throw new Error(`marées du connecteur : secours en cours (${marees.avertissement ?? marees.source})`);
  const pm = marees.ports.perros.extrema.find((e) => e.type === 'pleine_mer' && Date.parse(e.a) > Date.now() + 15 * 60000);
  if (!tides.events.some((e) => e.kind === 'PM' && Date.parse(e.t) === Date.parse(pm.a))) throw new Error(`pleine mer de ${pm.a} absente du site`);
  return `${compares} stations, pleine mer de ${pm.a}`;
});

await verifier('nappes, restrictions et ruissellement (Eau 22, Ruissellement 22)', async () => {
  const [d, site, r, sols] = await Promise.all([outil('get_secheresse', { commune: '22278' }), lire(`${SITES.eau22}/etat.json`), outil('get_ruissellement'), lire(`${SITES.ruissellement22}/api/sols`)]);
  if (d.etat === 'ancien') throw new Error(d.avertissement);
  if (d.restrictions_lues_le === (site.restrictions_du ?? site.restrictions_lues_avec) && JSON.stringify(d.commune.restrictions) !== JSON.stringify(site.communes['22278'].restrictions)) throw new Error('restrictions différentes à Saint-Brieuc');
  if (Math.abs(r.sols.place_parmi_les_hivers - sols.valeur) > 0.1) throw new Error(`sols à Saint-Brieuc : ${r.sols.place_parmi_les_hivers} au connecteur, ${sols.valeur} sur le site`);
  if (r.pluie_prevue_48h.etat) throw new Error(`pluie prévue : ${r.pluie_prevue_48h.erreur}`);
  return `données au ${d.donnees_au}, sols ${r.sols.etat_face_aux_hivers}`;
});

await verifier('débits en direct d’Eau 22 par le connecteur', async () => {
  const [d, eau] = await Promise.all([lire(`${COMMUN}debits.json`), lire(`${SITES.eau22}/etat.json`)]);
  const sites = Object.keys(eau.rivieres);
  const lus = sites.filter((s) => d.debits[s]);
  if (lus.length < sites.length * 0.8) throw new Error(`${lus.length} rivières sur ${sites.length} : ${sites.filter((s) => !d.debits[s]).join(', ')} absentes`);
  return `${lus.length} rivières sur ${sites.length}`;
});

await verifier('un seul état des sols partout', async () => {
  const [commun, st, meteo, ruiss, eau] = await Promise.all([lire(`${COMMUN}sols-communes.json`), outil('get_sols', { commune: '22278' }), outil('get_meteo'), lire(`${SITES.ruissellement22}/api/sols`), lire(`${SITES.eau22}/etat.json`)]);
  const { indice, jour } = st.commune.sol;
  const z = meteo.secteurs.find((x) => x.id === 'st-brieuc').sol;
  if (z.jour === jour && z.indice !== indice) throw new Error(`Saint-Brieuc : ${z.indice} dans get_meteo, ${indice} dans get_sols`);
  if (ruiss.indice == null) throw new Error('Ruissellement 22 calcule les sols sans l’indice commun (secours)');
  if (ruiss.mesures === jour && ruiss.indice !== indice) throw new Error(`Saint-Brieuc : ${ruiss.indice} sur Ruissellement 22, ${indice} au connecteur`);
  if (eau.date !== commun.jusqua || eau.pluie_provisoire_apres) return `indice du ${jour} ; Eau 22 au ${eau.date}, pas comparable`;
  const faux = Object.entries(commun.communes).filter(([c, i]) => {
    const l = commun.swi[i];
    return eau.communes[c] && l.every((v) => v != null) && Math.abs(l.reduce((a, v) => a + v, 0) / l.length - eau.communes[c].sol_30j_indice.valeur) > 0.011;
  });
  if (faux.length) throw new Error(`Eau 22 : ${faux.length} commune(s) avec un autre indice (${faux.slice(0, 3).map(([c]) => eau.communes[c].nom).join(', ')})`);
  return `indice ${indice} à Saint-Brieuc le ${jour}, ${Object.keys(eau.communes).length} communes identiques sur Eau 22`;
});

await verifier('longues séries d’Eau 22 par le connecteur', async () => {
  const [st, sim2, eau] = await Promise.all([lire(`${COMMUN}series-stations.json`), lire(`${COMMUN}sim2-recent.json`), lire(`${SITES.eau22}/etat.json`)]);
  // Lectures faites par le site lui-même : mêmes chiffres, donc invisible à l'écran.
  if (eau.lectures_directes?.length) throw new Error(`Eau 22 a lu lui-même : ${eau.lectures_directes.slice(0, 5).join(', ')} (${eau.lectures_directes.length} en tout)`);
  const [r, n] = [Object.keys(eau.rivieres)[0], Object.keys(eau.nappes)[0]];
  const [q, h] = await Promise.all([lire(`${COMMUN}serie.json?type=debit&code=${encodeURIComponent(r)}`), lire(`${COMMUN}serie.json?type=nappe&code=${encodeURIComponent(n)}`)]);
  for (const x of [q, h]) if (ageMin(x.complet_le) > 9 * 24 * 60) throw new Error(`${x.code} : historique non relu depuis le ${x.complet_le}`);
  return `${st.rivieres.length} stations de rivière, ${st.nappes.length} nappes, pluie et sols au ${sim2.dates.at(-1)}`;
});

await verifier('restrictions, ruisseaux et seuils d’Eau 22 par le connecteur', async () => {
  const [v, o, q, p, eau] = await Promise.all([...['restrictions', 'ruisseaux', 'seuils-rivieres', 'pluie-stations'].map((x) => lire(`${COMMUN}${x}.json`)), lire(`${SITES.eau22}/etat.json`)]);
  // Fichier du jour attendu vers 5 h UTC ; cette vérification passe après 9 h.
  if ((Date.now() - Date.parse(`${v.jour}T05:00:00Z`)) / 3600000 > 30) throw new Error(`restrictions de VigiEau arrêtées au ${v.jour}`);
  if (eau.restrictions_du === v.jour) {
    const mots = { aucune: null, vigilance: 'vigilance', alerte: 'alerte', 'alerte renforcée': 'alerte_renforcee', crise: 'crise' };
    const faux = Object.entries(eau.communes).filter(([c, x]) => x.restrictions.robinet && mots[x.restrictions.robinet] !== v.communes[c]?.AEP);
    if (faux.length) throw new Error(`${faux.length} commune(s) avec d’autres restrictions sur Eau 22`);
  }
  return `restrictions du ${v.jour}, ${o.observations.length} ruisseaux, seuils de ${Object.keys(q.seuils).length} rivières, ${Object.keys(p.postes).length} stations de pluie`;
});

// Les sites relisent Vigicrues eux-mêmes si cette lecture manque : sans ce contrôle, la panne ne se voit pas.
await verifier('textes des bulletins Vigicrues par le connecteur', async () => {
  const b = await lire(`${COMMUN}bulletins.json`);
  for (const [nom, x] of [['local', b.local], ['national', b.national]]) if (!x?.commentaire) throw new Error(`bulletin ${nom} : ${x?.erreur ?? 'texte absent'}`);
  return `local du ${b.local.publie_le_texte}, national du ${b.national.publie_le_texte}`;
});

if (ecarts.length) {
  console.log(`\n${ecarts.length} écart(s) :\n- ${ecarts.join('\n- ')}`);
  process.exitCode = 1;
}
