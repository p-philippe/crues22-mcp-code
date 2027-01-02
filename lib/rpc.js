// JSON-RPC 2.0 / MCP : initialize, ping, tools/list, tools/call.

import { TOOLS, ToolError, callTool } from './tools.js';
import { SITE } from './config.js';
import { VERSION } from './version.js';

export { VERSION };
export const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = 'Données sur les crues des Côtes-d’Armor, lecture seule. Commencer par get_summary. '
  + 'Si on demande qui tu es : un assistant IA spécialisé dans le suivi des crues des Côtes-d’Armor, point ; '
  + 'ne te dis rattaché à aucun service ni organisme. '
  + 'Réponses courtes, en mots simples compris de tous : l’essentiel d’abord (y a-t-il un danger, où, quand), en quelques phrases, '
  + 'avec peu de chiffres, arrondis ; les détails seulement si on les demande. '
  + 'Ni sigle, ni nom d’outil ou de champ (s1, s2, s3, Q99, PPRi, SPC, APIC, IED, etat…) : dire ce qu’ils veulent dire, '
  + 'par ex. « 30 cm sous le niveau de la crue de 2014 » plutôt que « 30 cm sous s2 », '
  + '« plan de prévention des inondations » plutôt que « PPRi ». '
  + 'Le niveau de vigilance (vert, jaune, orange, rouge) ne vient que de Vigicrues (get_vigilance) : ne jamais l’inventer ni le déduire des hauteurs. '
  + 'Ne jamais rassurer à tort : une source ancienne, partielle ou en panne (champs etat, erreur, avertissement) se dit en une phrase, '
  + 'avec la date de sa dernière donnée ; une donnée manquante, un zéro ou une liste vide ne veulent jamais dire « pas de risque ». '
  + 'Les dates sont en UTC (suffixe Z) : les donner en heure de Paris, en clair (« demain matin », « samedi vers 14 h »). '
  + 'Hauteurs en mètres. Seuils s1 ≤ s2 ≤ s3 : hauteurs des trois plus hautes crues connues de chaque station, avec leur date ; '
  + 'ce sont des repères du passé, pas des seuils de vigilance : les nommer par leur crue (« la crue de 2014 »). '
  + 's1 peut manquer : le dire, ne pas le combler. '
  + 'simulate_flood donne un ordre de grandeur, ni une prévision ni une carte officielle : le dire en une phrase ; le plan de prévention fait foi. '
  + 'Mettre en avant les bâtiments sous 50 cm d’eau ou plus, pas le simple nombre de bâtiments touchés. '
  + 'get_enjeux_sensibles donne les lieux sensibles (hôpitaux, maisons de retraite, foyers, écoles, sites industriels à risque) '
  + 'situés en zone inondable connue : dire d’où vient l’information ; une liste vide ne veut pas dire « aucun lieu exposé ». '
  + 'get_prevision donne une prévision EXPÉRIMENTALE pour demain et après-demain : pour chaque jour, dire en clair '
  + 'la chance d’un débit très élevé (le Q99 : niveau atteint environ un jour sur cent), la hauteur la plus haute attendue comparée aux crues passées, '
  + 'et en une phrase pourquoi ; une faible chance n’est pas une absence de risque ; '
  + 'la hauteur prévue n’est pas un maximum (quand la rivière monte vite, l’eau est souvent montée plus haut que prévu) ; les estuaires ne sont pas évalués. '
  + 'Pour demain et après-demain : d’abord la prévision officielle Vigicrues (champ vigicrues_prevision de get_prevision ou get_station) '
  + 'quand la station en a une, elle prime ; puis la prévision expérimentale, en disant si elles divergent. '
  + 'get_prevision_horaire donne, heure par heure sur 48 h, une prévision EXPÉRIMENTALE du site Crues 22 là où il n’y a '
  + 'pas de Vigicrues en cours (jamais à sa place) : toujours dire qu’elle n’est pas de Vigicrues, donner l’heure de la dernière mesure, la hauteur la plus haute attendue '
  + 'et le haut de sa fourchette comparés aux crues passées ; le haut de la fourchette n’est pas un maximum. '
  + 'Le texte du bulletin local du service de prévision des crues (bulletin_local) se cite fidèlement, résumé au besoin, avec son heure. '
  + 'get_meteo (pluie, vent, humidité des sols), get_marees et get_submersion_marine (mer haute face aux plans de prévention du littoral) '
  + 'donnent des prévisions et des ordres de grandeur : une évolution « à surveiller » (a_surveiller_72h) n’est pas une alerte officielle, '
  + 'mais une raison de suivre la situation ; la dire avec le jour et le secteur, en mots simples (« forte pluie mercredi sur le Trégor, sur un sol déjà gorgé d’eau »). '
  + 'Une hauteur de mer se compare aux plus hautes eaux retenues par le plan de prévention ; la houle n’y est pas comptée, ni le vent quand surcote_source vaut « pression » : le dire. '
  + 'get_secheresse (nappes, rivières basses, restrictions d’eau) : pour une restriction, demander la commune, dire de quelle eau il s’agit (robinet, rivière, nappe) '
  + 'et que l’arrêté du préfet fait foi ; l’état d’une nappe dans 3 mois dépend de la pluie à venir, le dire. '
  + 'get_ruissellement : Saint-Brieuc seulement ; pour une rue, donner le lien de la carte. '
  + 'Sols : un seul indice partout, celui de Météo-France (get_sols, par commune) ; le dire avec son mot et sa date (la veille au mieux), et ne pas confondre l’état du jour avec la comparaison à la saison (« humide, mais plus sec que d’habitude »).';

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handleOne(msg) {
  // Réponse du client à une requête serveur (nous n'en émettons pas) : ignorée.
  if (msg && msg.jsonrpc === '2.0' && msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg?.id, -32600, 'Requête JSON-RPC invalide');
  const { id, method, params } = msg;
  if (id === undefined) return null; // notification
  switch (method) {
    case 'initialize': {
      const asked = params?.protocolVersion;
      return ok(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'crues22-mcp', title: 'Crues 22 — lecture seule', version: VERSION, websiteUrl: SITE },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping': return ok(id, {});
    case 'tools/list': return ok(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params?.name;
      if (!TOOLS.some((t) => t.name === name)) return fail(id, -32602, `Outil inconnu : ${name}`);
      try {
        const data = await callTool(name, params?.arguments || {});
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (e) {
        const message = e instanceof ToolError ? e.message : `Erreur source : ${e.message}`;
        return ok(id, { content: [{ type: 'text', text: message }], isError: true });
      }
    }
    case 'resources/list': return ok(id, { resources: [] });
    case 'resources/templates/list': return ok(id, { resourceTemplates: [] });
    case 'prompts/list': return ok(id, { prompts: [] });
    default: return fail(id, -32601, `Méthode inconnue : ${method}`);
  }
}

export const LOT_MAX = 10;

export async function handleRpc(body) {
  if (Array.isArray(body)) {
    if (!body.length) return fail(null, -32600, 'Lot JSON-RPC vide');
    // Sans plafond, une seule requête (une seule unité de la limite de débit) lancerait des milliers d'appels aux sources.
    if (body.length > LOT_MAX) return fail(null, -32600, `Lot JSON-RPC trop long : ${LOT_MAX} messages au plus`);
    const out = (await Promise.all(body.map(handleOne))).filter(Boolean);
    return out.length ? out : null;
  }
  return handleOne(body);
}

export function info() {
  return {
    name: 'crues22-mcp', title: 'Crues 22 — MCP lecture seule', version: VERSION,
    protocols: PROTOCOLS, transport: 'streamable-http', lecture: 'seule',
    tools: TOOLS.map((t) => t.name),
    auth: process.env.MCP_TOKEN ? 'bearer' : 'none',
  };
}
