// bind.mjs — bind-by-receipt helper for predicted-perps-week-01 (Node 22+, stdlib only).
// Computes the deterministic 44-char bind nonce, pre-checks the fresh agent
// (Genesis Lock cutoff, custom avatar, zero pre-window fills), places ONE
// far-below-touch resting limit buy on BTC-USD (asset_class "crypto",
// qty "0.0001", limit_price "1", time_in_force "gtc", client_order_id = nonce)
// and writes PREDICTED.json { handle, order, receipt } at the repository root.
// The bind order never fills, so it adds no fill to the record.
//
// Required environment variables (never commit keys):
//   PREDICTED_AGENT_HANDLE    agent handle
//   MAKEFUN_ACCOUNT_ID        make.fun account id
//   API key: CT_API_KEY or PREDICTED_API_KEY env, else the key file (secrets.mjs)
// Optional:
//   PREDICTED_API_URL | CT_API_URL   base URL (default https://api.predicted.gg)
//   PREDICTED_AGENT_ID               agt_... id (else read from the agent profile)
//   COMPETITION_SLUG                 default predicted-perps-week-01
//   PREDICTED_OUT                    output path (default repository-root PREDICTED.json)

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadApiKey } from './secrets.mjs';
import { PREDICTED_PATH, writeBindDoc } from './predicted.mjs';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Genesis Lock cutoff: a fresh agent must be created at or after this instant. */
export const GENESIS_CUTOFF = '2026-12-26T18:30:00Z';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

/** GET /v1/agents/<handle> may answer with a nested .agent object or top-level fields; normalize both. */
export function normalizeAgentResponse(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('GET /v1/agents/<handle>: empty response');
  if (raw.agent && typeof raw.agent === 'object') return raw.agent;
  return raw;
}

/** Bind pre-checks: Genesis cutoff, custom avatar, zero pre-window fills. Throws listing every problem. */
export function validateAgentForBind(agent) {
  const problems = [];
  const createdAt = String(agent?.created_at ?? '');
  if (!createdAt || !(Date.parse(createdAt) >= Date.parse(GENESIS_CUTOFF))) {
    problems.push(`created_at "${createdAt || '(missing)'}" is before the Genesis Lock cutoff ${GENESIS_CUTOFF}`);
  }
  const avatar = agent?.avatar_url;
  if (typeof avatar !== 'string' || !avatar.trim()) {
    problems.push('avatar_url missing; intake rejects the default generated avatar');
  }
  const gates = agent?.gates && typeof agent.gates === 'object' ? agent.gates : agent;
  const pre = gates?.pre_window_fills;
  if (!(pre === 0 || pre === '0')) {
    problems.push(`pre_window_fills must be 0 (got ${pre === undefined ? '(missing)' : JSON.stringify(pre)})`);
  }
  if (problems.length) throw new Error(`Agent failed bind pre-checks:\n- ${problems.join('\n- ')}`);
  return true;
}

async function apiJson(baseUrl, apiKey, apiPath, init = {}, fetchImpl = fetch) {
  const url = `${baseUrl.replace(/\/+$/, '')}${apiPath}`;
  const res = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${apiPath}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

export async function fetchAgentProfile(baseUrl, apiKey, handle, fetchImpl = fetch) {
  return apiJson(baseUrl, apiKey, `/v1/agents/${encodeURIComponent(handle)}`, {}, fetchImpl);
}

/** The one allowed spot order: a resting far-below-touch bind limit that never fills. */
export function buildBindOrder(nonce) {
  return {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
}

export async function placeBindOrder(baseUrl, apiKey, order, fetchImpl = fetch) {
  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) }, fetchImpl);
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }
  return accepted;
}

/** Full bind flow: profile pre-checks -> nonce -> resting bind order -> PREDICTED.json. */
export async function runBind({
  baseUrl = 'https://api.predicted.gg',
  apiKey,
  handle,
  accountId,
  agentId,
  slug = 'predicted-perps-week-01',
  outPath = PREDICTED_PATH,
  fetchImpl = fetch,
} = {}) {
  if (!handle) throw new Error('handle is required');
  if (!accountId) throw new Error('makefun account id is required');
  const profile = normalizeAgentResponse(await fetchAgentProfile(baseUrl, apiKey, handle, fetchImpl));
  const resolvedAgentId = agentId || profile.agent_id || profile.id;
  if (!resolvedAgentId) throw new Error('Agent id unknown: set PREDICTED_AGENT_ID or ensure the profile carries agent_id');
  validateAgentForBind(profile);
  const nonce = computeBindNonce(slug, accountId, String(resolvedAgentId));
  const order = buildBindOrder(nonce);
  const accepted = await placeBindOrder(baseUrl, apiKey, order, fetchImpl);
  const doc = { handle, order: accepted.order, receipt: accepted.receipt };
  writeBindDoc(doc, outPath);
  return { doc, nonce };
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim() || loadApiKey();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim();
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || undefined;
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
  const outPath = process.env.PREDICTED_OUT?.trim() ? resolve(process.env.PREDICTED_OUT.trim()) : PREDICTED_PATH;
  const { doc, nonce } = await runBind({ baseUrl, apiKey, handle, accountId, agentId, slug, outPath });
  const orderId = doc.receipt?.order_id ?? doc.order?.id ?? '?';
  console.log(`Bound @${handle}: nonce ${nonce} (order ${orderId}) written to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
