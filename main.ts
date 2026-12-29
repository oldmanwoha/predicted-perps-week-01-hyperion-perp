// Sandbox entrypoint for predicted-perps-week-01 — Hyperion Perp Guard.
// Copies the bind receipt byte-for-byte from /bot/PREDICTED.json to
// /output/PREDICTED.json. No network access, no secrets: live trading runs
// outside the sandbox via bot.mjs on the entrant's own infrastructure.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const src = join(BOT_DIR, 'PREDICTED.json');
const dst = join(OUTPUT_DIR, 'PREDICTED.json');

mkdirSync(OUTPUT_DIR, { recursive: true });
const before = readFileSync(src);
copyFileSync(src, dst);
const after = statSync(dst);
if (after.size !== before.byteLength) {
  console.error('Byte-length mismatch after copying PREDICTED.json');
  process.exit(1);
}
console.log(`Copied PREDICTED.json (${after.size} bytes) from ${BOT_DIR} to ${dst}`);
