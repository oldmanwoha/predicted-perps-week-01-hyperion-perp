// secrets.mjs — predicted.gg API-key resolution for Hyperion Perp Guard.
// Resolution order: PREDICTED_API_KEY env value first; otherwise a key file:
// PREDICTED_API_KEY_FILE override, else the default out-of-repo path below.
// Supported file formats: single-line plain key, `key=value` lines, JSON
// object, and multi-line prompt-style text with an embedded token line.
// HARD RULE: no error path ever emits key characters.

import { existsSync, readFileSync } from 'node:fs';

export const DEFAULT_KEY_PATH =
  'C:\\Users\\oldman\\Desktop\\任務\\predicted-perps-week-01\\predicted-perps-week-01.key';

const JSON_KEY_FIELDS = ['api_key', 'apiKey', 'predicted_api_key', 'ct_api_key', 'key', 'token'];
const KV_RE =
  /^(?:export\s+)?(?:PREDICTED_API_KEY|CT_API_KEY|API_KEY|PREDICTED_KEY|api_key|key|token)\s*=\s*(.+)$/i;

export class KeyLoadError extends Error {}

/** A value is key-shaped when it is a single unquoted token of plausible length. */
export function looksLikeKey(value) {
  const s = String(value ?? '').trim();
  return s.length >= 16 && s.length <= 512 && !/\s/.test(s) && /^[A-Za-z0-9_\-.:]+$/.test(s);
}

/** Parse one key source (string content) into the bare key, in any supported format. */
export function parseKeyContent(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const trimmed = text.trim();
  if (!trimmed) throw new KeyLoadError('Key source is empty.');

  if (trimmed.startsWith('{')) {
    let doc;
    try {
      doc = JSON.parse(trimmed);
    } catch {
      throw new KeyLoadError('Key file JSON is malformed.');
    }
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      for (const field of JSON_KEY_FIELDS) {
        const v = doc[field];
        if (typeof v === 'string' && looksLikeKey(v)) return v.trim();
      }
      const strings = Object.values(doc).filter((v) => typeof v === 'string' && looksLikeKey(v));
      if (strings.length === 1) return strings[0].trim();
    }
    throw new KeyLoadError('Key JSON holds no recognizable single key field.');
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = KV_RE.exec(line);
    if (m) {
      const v = m[1].trim().replace(/^["']|["']$/g, '');
      if (looksLikeKey(v)) return v;
    }
  }
  if (lines.length === 1 && looksLikeKey(lines[0])) return lines[0];

  // Multi-line prompt-style source: the last standalone token-shaped line wins.
  const candidates = lines.filter((l) => looksLikeKey(l));
  if (candidates.length >= 1) return candidates[candidates.length - 1];
  throw new KeyLoadError('Key source has no recognizable key line in any supported format.');
}

/** Key file path: PREDICTED_API_KEY_FILE override, else the default out-of-repo path. */
export function resolveKeyFilePath(env = process.env) {
  const override = env.PREDICTED_API_KEY_FILE?.trim();
  return override || DEFAULT_KEY_PATH;
}

/** Resolve the API key. Never throws a message containing key material. */
export function loadApiKey(env = process.env) {
  const inline = env.PREDICTED_API_KEY?.trim();
  if (inline) {
    if (!looksLikeKey(inline)) {
      throw new KeyLoadError('PREDICTED_API_KEY environment value has an unsupported shape.');
    }
    return inline;
  }
  const file = resolveKeyFilePath(env);
  if (!existsSync(file)) {
    throw new KeyLoadError(
      'No API key found: set PREDICTED_API_KEY, or place a key file and point PREDICTED_API_KEY_FILE at it.',
    );
  }
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    throw new KeyLoadError('Key file exists but could not be read (check permissions).');
  }
  return parseKeyContent(content);
}
