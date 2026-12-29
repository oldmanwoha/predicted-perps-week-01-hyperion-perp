// state.mjs — persistent order-counter and breaker state for Hyperion Perp Guard.
// Live state lives under %USERPROFILE%\predicted-perps-week-01-runtime\live\state.json;
// dry-run state is separated under ...\dry\. The counter <n> in
// client_order_id "mf1.<commit8>.<n>" is monotonically increasing across
// restarts; a corrupt state file is epoch-seeded so ids are never reused.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function runtimeRoot(env = process.env) {
  return (
    env.PREDICTED_RUNTIME_DIR?.trim() ||
    join(env.USERPROFILE || homedir(), 'predicted-perps-week-01-runtime')
  );
}

export function statePath(mode, env = process.env) {
  if (mode !== 'live' && mode !== 'dry') throw new Error('mode must be "live" or "dry"');
  return join(runtimeRoot(env), mode, 'state.json');
}

export class StateStore {
  constructor(file) {
    this.file = file;
    this.data = { n: 0 };
    this.load();
  }

  load() {
    let raw = null;
    try {
      if (existsSync(this.file)) raw = readFileSync(this.file, 'utf8');
    } catch {
      raw = null;
    }
    if (raw == null) {
      this.data = { n: 0 };
      return;
    }
    try {
      const doc = JSON.parse(raw);
      const n = doc?.n;
      if (Number.isSafeInteger(n) && n >= 0) this.data = { ...doc, n };
      else this.data = { n: Math.floor(Date.now() / 1000) }; // corrupt counter: epoch-seed
    } catch {
      this.data = { n: Math.floor(Date.now() / 1000) }; // corrupt file: epoch-seed
    }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const text = `${JSON.stringify(this.data, null, 2)}\n`;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, text, 'utf8');
    try {
      renameSync(tmp, this.file);
    } catch {
      writeFileSync(this.file, text, 'utf8');
    }
  }

  nextSeq() {
    const n = Number.isSafeInteger(this.data.n) && this.data.n >= 0 ? this.data.n : 0;
    this.data.n = n + 1;
    this.save();
    return this.data.n;
  }

  peekSeq() {
    return Number.isSafeInteger(this.data.n) ? this.data.n : 0;
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }
}
