// MCP Streamable HTTP — lecture seule Crues 22
// POST/GET /api/mcp ou /mcp. La logique vit dans lib/ ; ce fichier n'est que
// l'adaptateur HTTP (signature Node `(req, res)` ou Web `Request → Response`).

import { createHash, timingSafeEqual } from 'node:crypto';

import { handleRpc, info } from '../lib/rpc.js';

const PARSE_ERROR = Symbol('parse');

// Limitation de débit par adresse IP : fenêtre fixe d'une minute, en mémoire
// de l'instance (donc au mieux : chaque instance Vercel compte de son côté).
// Protège les sources amont d'un client qui boucle. MCP_RATE_LIMIT règle le
// nombre de requêtes par minute ; 0 désactive.
const FENETRE_MS = 60 * 1000;
const MAX_IPS = 5000;
const compteurs = new Map(); // ip → { debut, n }

export function debit(ip, now = Date.now()) {
  const brut = process.env.MCP_RATE_LIMIT;
  const max = brut === undefined || brut === '' || !Number.isFinite(Number(brut)) ? 60 : Number(brut);
  if (max <= 0) return { ok: true };
  let c = compteurs.get(ip);
  if (!c || now - c.debut >= FENETRE_MS) {
    if (compteurs.size >= MAX_IPS) {
      for (const [k, v] of compteurs) if (now - v.debut >= FENETRE_MS) compteurs.delete(k);
      if (compteurs.size >= MAX_IPS) compteurs.clear();
    }
    c = { debut: now, n: 0 };
    compteurs.set(ip, c);
  }
  c.n++;
  return c.n <= max ? { ok: true } : { ok: false, attendre_s: Math.max(1, Math.ceil((c.debut + FENETRE_MS - now) / 1000)) };
}

// Vercel place l'adresse du client en tête de x-forwarded-for.
function clientIp(req) {
  const xff = String(header(req, 'x-forwarded-for') || header(req, 'x-real-ip') || '');
  return xff.split(',')[0].trim() || req.socket?.remoteAddress || 'inconnue';
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version, Accept, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
}
function header(req, name) {
  const h = req.headers || {};
  return typeof h.get === 'function' ? h.get(name) : h[name];
}
function authorized(req) {
  const token = process.env.MCP_TOKEN;
  if (!token) return true;
  // Comparaison à temps constant (condensats de même longueur).
  const h = (s) => createHash('sha256').update(String(s)).digest();
  return timingSafeEqual(h(header(req, 'authorization') || ''), h(`Bearer ${token}`));
}
async function readBody(req) {
  try {
    if (typeof req.json === 'function') return await req.json();
    if (typeof req.body === 'string') return JSON.parse(req.body);
    if (req.body && typeof req.body === 'object') return req.body;
  } catch { /* corps illisible */ }
  return PARSE_ERROR;
}

export default async function handler(req, res) {
  const node = res && typeof res.status === 'function';
  const reply = (status, body, extra = {}) => {
    const headers = { ...corsHeaders(), ...extra };
    if (node) {
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return body == null ? res.status(status).end() : res.status(status).json(body);
    }
    return new Response(body == null ? null : JSON.stringify(body), { status, headers });
  };

  const method = (req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') return reply(204, null);
  const quota = debit(clientIp(req));
  if (!quota.ok) {
    return reply(429, { jsonrpc: '2.0', id: null, error: { code: -32000, message: `Trop de requêtes : réessayer dans ${quota.attendre_s} s` } }, { 'Retry-After': String(quota.attendre_s) });
  }
  if (!authorized(req)) return reply(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  const allow = { Allow: 'GET, POST, OPTIONS' };
  if (method === 'GET') {
    // Un client MCP qui ouvre le flux SSE attend text/event-stream ou 405
    // (Streamable HTTP) ; ce serveur sans état n'émet pas de flux.
    const accept = String(header(req, 'accept') || '');
    if (accept.includes('text/event-stream') && !/application\/json|\*\/\*/.test(accept)) {
      return reply(405, { error: 'Flux SSE non proposé : utiliser POST' }, allow);
    }
    return reply(200, info());
  }
  if (method !== 'POST') return reply(405, { error: 'Method not allowed' }, allow);

  const body = await readBody(req);
  if (body === PARSE_ERROR) return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON illisible' } });
  try {
    const out = await handleRpc(body);
    return out == null ? reply(202, null) : reply(200, out);
  } catch (e) {
    return reply(200, { jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } });
  }
}

export { handler as GET, handler as POST, handler as OPTIONS };
