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

if (ecarts.length) {
  console.log(`\n${ecarts.length} écart(s) :\n- ${ecarts.join('\n- ')}`);
  process.exitCode = 1;
}
