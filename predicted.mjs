// predicted.mjs — PREDICTED.json bind-document handling for Hyperion Perp Guard.
// The repository ships a clearly invalid unbound development template. Live
// mode must refuse that template BEFORE any API key is read. A real bind
// document is { handle, order, receipt } with an mf1:<40-char base32> nonce
// and a signed receipt, and must stay within the 16,384-byte cap.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
export const PREDICTED_PATH = join(REPO_ROOT, 'PREDICTED.json');
export const PREDICTED_MAX_BYTES = 16384;

const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

/** True when the document is missing, the shipped template, or otherwise not a real bind receipt. */
export function isUnboundTemplate(doc) {
  if (!doc || typeof doc !== 'object') return true;
  if (doc.bound === false) return true;
  const handle = String(doc.handle ?? '');
  if (!handle || handle.startsWith('<')) return true;
  const nonce = String(doc.order?.client_order_id ?? '');
  if (!NONCE_RE.test(nonce)) return true;
  const sig = String(doc.receipt?.signature ?? '');
  if (!sig || sig.startsWith('<') || sig.includes('PLACEHOLDER') || sig.includes('NOT-A-REAL')) return true;
  return false;
}

export function loadBindDoc(file = PREDICTED_PATH) {
  if (!existsSync(file)) throw new Error('PREDICTED.json missing at repository root; run `node bind.mjs` first.');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('PREDICTED.json is not valid JSON.');
  }
}

/** Live-mode gate: throws on the unbound template; returns the bound document. */
export function assertBoundForLive(file = PREDICTED_PATH) {
  const doc = loadBindDoc(file);
  if (isUnboundTemplate(doc)) {
    throw new Error(
      'PREDICTED.json is the unbound development template; live mode refuses to start. Run `node bind.mjs` with a real fresh agent first.',
    );
  }
  return doc;
}

/** Write a real bind document (handle/order/receipt only), enforcing the 16,384-byte cap. */
export function writeBindDoc(doc, file = PREDICTED_PATH) {
  const out = { handle: doc.handle, order: doc.order, receipt: doc.receipt };
  const text = `${JSON.stringify(out, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > PREDICTED_MAX_BYTES) {
    throw new Error('Bind document exceeds the 16,384-byte PREDICTED.json cap');
  }
  writeFileSync(file, text, 'utf8');
}
