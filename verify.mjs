// verify.mjs ??offline acceptance suite for Hyperion Perp Guard.
// No network, no real keys: fixtures live under a private temp directory.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeBindNonce, normalizeAgentResponse, validateAgentForBind,
  buildBindOrder, GENESIS_CUTOFF,
} from './bind.mjs';
import { StateStore } from './state.mjs';
import { buildRaceOrder, isRaceSymbol, parseInstruments, RACE_CLIENT_ORDER_ID_RE } from './guard.mjs';
import { RiskGuard } from './risk.mjs';
import { parseKeyContent, loadApiKey } from './secrets.mjs';
import { isUnboundTemplate, assertBoundForLive, PREDICTED_PATH, REPO_ROOT } from './predicted.mjs';

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`FAIL ${name}: ${err.message}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
function assertThrows(fn, re, msg) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  if (!err) throw new Error(`${msg}: expected a throw`);
  if (re && !re.test(err.message)) throw new Error(`${msg}: message lacks ${re}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'hpg-verify-'));
const FAKE_KEY = 'FAKEKEY_0123456789abcdefXYZ'; // synthetic fixture, not a real key
const GOOD_NESTED = {
  agent: {
    handle: 'test-agent', agent_id: 'agt_test1', created_at: '2026-12-27T00:00:00Z',
    avatar_url: 'https://predicted.gg/a/test.png', gates: { pre_window_fills: 0 },
  },
};
const GOOD_FLAT = {
  handle: 'test-agent', agent_id: 'agt_test1', created_at: '2026-12-27T12:00:00Z',
  avatar_url: 'https://predicted.gg/a/test.png', pre_window_fills: 0,
};

check('1.1 bind nonce format, determinism, sensitivity', () => {
  const n1 = computeBindNonce('predicted-perps-week-01', 'acct-1', 'agt_1');
  assert(n1.length === 44, `nonce length ${n1.length} must be 44`);
  assert(/^mf1:[a-z2-7]{40}$/.test(n1), `nonce ${n1} fails ^mf1:[a-z2-7]{40}$`);
  assert(n1 === computeBindNonce('predicted-perps-week-01', 'acct-1', 'agt_1'), 'nonce not deterministic');
  assert(n1 !== computeBindNonce('predicted-perps-week-01', 'acct-2', 'agt_1'), 'nonce insensitive to account id');
});
check('1.2 base32 round-trips the sha256 preimage digest', () => {
  const digest = createHash('sha256')
    .update('makefun predicted bind v1\npredicted-perps-week-01\nacct-rt\nagt_rt', 'utf8').digest();
  const body = computeBindNonce('predicted-perps-week-01', 'acct-rt', 'agt_rt').slice(4);
  const A = 'abcdefghijklmnopqrstuvwxyz234567';
  const bytes = [];
  let bits = 0;
  let buf = 0;
  for (const ch of body) {
    buf = (buf << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((buf >>> bits) & 255); }
  }
  assert(bytes.length === 25, `decoded ${bytes.length} bytes`);
  assert(Buffer.from(bytes).equals(digest.subarray(0, 25)), 'base32 does not round-trip');
});
check('1.3 nested .agent schema normalizes and validates', () => {
  const a = normalizeAgentResponse(GOOD_NESTED);
  assert(a.agent_id === 'agt_test1', 'nested .agent not unwrapped');
  validateAgentForBind(a);
});
check('1.4 top-level schema validates', () => {
  validateAgentForBind(normalizeAgentResponse(GOOD_FLAT));
});
check('1.5 missing avatar rejected', () => {
  const bad = structuredClone(GOOD_FLAT);
  delete bad.avatar_url;
  assertThrows(() => validateAgentForBind(bad), /avatar/, 'avatar check');
});
check('1.6 pre-genesis created_at rejected; cutoff allowed', () => {
  const bad = structuredClone(GOOD_FLAT);
  bad.created_at = '2026-12-26T18:29:59Z';
  assertThrows(() => validateAgentForBind(bad), /Genesis/, 'genesis check');
  const edge = structuredClone(GOOD_FLAT);
  edge.created_at = GENESIS_CUTOFF;
  validateAgentForBind(edge);
});
check('1.7 nonzero pre_window_fills rejected', () => {
  const bad = structuredClone(GOOD_FLAT);
  bad.pre_window_fills = 3;
  assertThrows(() => validateAgentForBind(bad), /pre_window_fills/, 'flat check');
  const bad2 = structuredClone(GOOD_NESTED);
  bad2.agent.gates.pre_window_fills = 1;
  assertThrows(() => validateAgentForBind(bad2), /pre_window_fills/, 'nested check');
});

check('2.1 counter monotonic across restarts', () => {
  const f = join(tmp, 'state-live.json');
  assert(new StateStore(f).nextSeq() === 1, 'first seq must be 1');
  assert(new StateStore(f).nextSeq() === 2, 'restart must continue at 2');
  assert(new StateStore(f).nextSeq() === 3, 'restart must continue at 3');
  assert(JSON.parse(readFileSync(f, 'utf8')).n === 3, 'counter not persisted');
});
check('2.2 corrupt counter is epoch-seeded and monotonic', () => {
  const f = join(tmp, 'state-corrupt.json');
  writeFileSync(f, '{not json', 'utf8');
  const n = new StateStore(f).nextSeq();
  assert(n > 1_000_000_000, `corrupt seed ${n} must be epoch-scale`);
  assert(new StateStore(f).nextSeq() === n + 1, 'must stay monotonic');
});
check('2.3 client_order_id tag is mf1.<commit8>.<n>', () => {
  const o = buildRaceOrder({ symbol: 'BTC-PERP.HYPERLIQUID', side: 'buy', commit8: 'abcdef12', seq: 7, type: 'limit', qty: '0.001', limitPrice: '90000' });
  assert(o.client_order_id === 'mf1.abcdef12.7', `tag ${o.client_order_id}`);
  assert(RACE_CLIENT_ORDER_ID_RE.test(o.client_order_id), 'tag fails the race pattern');
  assertThrows(() => buildRaceOrder({ symbol: 'BTC-PERP.HYPERLIQUID', side: 'buy', commit8: 'ABC', seq: 1, type: 'limit', qty: '1', limitPrice: '1' }), null, 'bad commit8');
});
check('2.4 unbound template blocks live mode; a bound doc passes', () => {
  const uf = join(tmp, 'PREDICTED-unbound.json');
  writeFileSync(uf, JSON.stringify({
    bound: false, handle: '<UNBOUND-TEMPLATE>',
    order: { client_order_id: 'mf1:nope' }, receipt: { signature: '<NOT-A-REAL-SIGNATURE>' },
  }), 'utf8');
  assert(isUnboundTemplate(JSON.parse(readFileSync(uf, 'utf8'))), 'fixture not seen as unbound');
  assertThrows(() => assertBoundForLive(uf), /unbound/i, 'live must refuse the template');
  const bf = join(tmp, 'PREDICTED-bound.json');
  const nonce = computeBindNonce('predicted-perps-week-01', 'acct', 'agt_x');
  writeFileSync(bf, JSON.stringify({
    handle: 'test-agent', order: { client_order_id: nonce }, receipt: { signature: 'sig-abc123' },
  }), 'utf8');
  assert(!isUnboundTemplate(JSON.parse(readFileSync(bf, 'utf8'))), 'bound fixture seen as unbound');
  assertBoundForLive(bf);
  const b = buildBindOrder(nonce);
  assert(b.symbol === 'BTC-USD' && b.asset_class === 'crypto' && b.qty === '0.0001'
    && b.limit_price === '1' && b.time_in_force === 'gtc' && b.client_order_id === nonce, 'bind order fields wrong');
});

check('3.1 USD perps accepted with asset_class crypto', () => {
  for (const s of ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID']) {
    assert(isRaceSymbol(s), `${s} not recognized as a race perp`);
    const o = buildRaceOrder({ symbol: s, side: 'sell', commit8: 'deadbeef', seq: 1, type: 'market', qty: '0.5' });
    assert(o.asset_class === 'crypto', 'asset_class must be crypto');
  }
});
check('3.2 spot live orders intercepted', () => {
  assertThrows(() => buildRaceOrder({ symbol: 'BTC-USD', side: 'buy', commit8: 'deadbeef', seq: 1, type: 'limit', qty: '0.0001', limitPrice: '1' }), /non-perpetual/, 'spot BTC-USD refused');
  assertThrows(() => buildRaceOrder({ symbol: 'ETH-USDC', side: 'buy', commit8: 'deadbeef', seq: 2, type: 'limit', qty: '1', limitPrice: '1' }), /non-perpetual/, 'spot pair refused');
  assert(!isRaceSymbol('BTC-USD') && !isRaceSymbol('btc-perp.hyperliquid'), 'symbol guard too lax');
});
check('3.3 parseInstruments keeps only perps', () => {
  const set = parseInstruments({ items: [{ symbol: 'BTC-PERP.HYPERLIQUID' }, { symbol: 'BTC-USD' }, { symbol: 'SOL-PERP.HYPERLIQUID' }] });
  assert(set.size === 2 && set.has('BTC-PERP.HYPERLIQUID') && !set.has('BTC-USD'), 'instruments filter wrong');
});

check('4.1 single position, 5% notional cap', () => {
  const rg = new RiskGuard(new StateStore(join(tmp, 'r1.json')));
  assert(rg.positionNotional(10000) === 500, '5% of 10000 must be 500');
  assert(rg.opts.maxPositions === 1 && rg.opts.notionalFrac <= 0.05, 'risk constants drifted');
  assert(rg.opts.notionalFrac < 0.25, 'must stay below the 25% cap');
});
check('4.2 take-profit +0.35% and stop-loss -0.40%', () => {
  const rg = new RiskGuard(new StateStore(join(tmp, 'r2.json')));
  assert(rg.opts.takeProfitPct === 0.0035 && rg.opts.stopLossPct === 0.004, 'TP/SL constants drifted');
  assert(rg.exitPlan({ side: 'long', entry: 100 }, 100.35).action === 'take_profit', 'long TP');
  assert(rg.exitPlan({ side: 'long', entry: 100 }, 100.34).action === 'hold', 'long below TP holds');
  assert(rg.exitPlan({ side: 'long', entry: 100 }, 99.6).action === 'stop_loss', 'long SL');
  assert(rg.exitPlan({ side: 'short', entry: 100 }, 99.65).action === 'take_profit', 'short TP');
  assert(rg.exitPlan({ side: 'short', entry: 100 }, 100.4).action === 'stop_loss', 'short SL');
});
check('4.3 funding filter blocks only adverse directions', () => {
  const rg = new RiskGuard(new StateStore(join(tmp, 'r3.json')));
  const t = Date.parse('2027-01-01T06:00:00Z');
  assert(rg.canEnter({ equity: 10000, side: 'long', fundingPerHour: 0.001, nowMs: t }).ok === false, 'adverse long funding blocks');
  assert(rg.canEnter({ equity: 10000, side: 'long', fundingPerHour: 0.0001, nowMs: t }).ok === true, 'mild funding passes');
  assert(rg.canEnter({ equity: 10000, side: 'short', fundingPerHour: 0.001, nowMs: t }).ok === true, 'short receives positive funding');
  assert(rg.canEnter({ equity: 10000, side: 'short', fundingPerHour: -0.001, nowMs: t }).ok === false, 'adverse short funding blocks');
});
check('4.4 UTC breaker -0.50%, persists, resets next day', () => {
  const f = join(tmp, 'r4.json');
  const rg = new RiskGuard(new StateStore(f));
  const d0 = Date.parse('2027-01-01T00:00:00Z');
  rg.checkBreaker(10000, d0);
  assert(rg.canEnter({ equity: 9951, side: 'long', fundingPerHour: 0, nowMs: d0 + 3600e3 }).ok === true, '-0.49% must not trip');
  assert(rg.canEnter({ equity: 9950, side: 'long', fundingPerHour: 0, nowMs: d0 + 7200e3 }).ok === false, '-0.50% must trip');
  const rg2 = new RiskGuard(new StateStore(f));
  assert(rg2.canEnter({ equity: 9950, side: 'long', fundingPerHour: 0, nowMs: d0 + 3 * 3600e3 }).ok === false, 'breaker persists across restart');
  assert(rg2.canEnter({ equity: 9950, side: 'long', fundingPerHour: 0, nowMs: d0 + 25 * 3600e3 }).ok === true, 'breaker resets next UTC day');
});

check('5.1 single-line plain key parses', () => {
  assert(parseKeyContent(`${FAKE_KEY}\n`) === FAKE_KEY, 'plain key');
});
check('5.2 key=value format parses', () => {
  assert(parseKeyContent(`# predicted.gg key\nPREDICTED_API_KEY=${FAKE_KEY}\n`) === FAKE_KEY, 'kv line');
  assert(parseKeyContent(`export CT_API_KEY="${FAKE_KEY}"`) === FAKE_KEY, 'exported kv');
});
check('5.3 JSON format parses', () => {
  assert(parseKeyContent(JSON.stringify({ api_key: FAKE_KEY })) === FAKE_KEY, 'json api_key');
  assert(parseKeyContent(`{"note":"x","key":"${FAKE_KEY}"}`) === FAKE_KEY, 'json key');
});
check('5.4 multi-line prompt format parses', () => {
  const doc = `Here is your new agent key. Keep it secret.\n\n  ${FAKE_KEY}  \n\nDo not share this key.`;
  assert(parseKeyContent(doc) === FAKE_KEY, 'prompt style');
});
check('5.5 no error path emits key material', () => {
  const S = 'LEAKCHECK_abcdef0123456789QQ';
  let msg = '';
  try {
    parseKeyContent(`{"api_key": "${S}"`);
  } catch (e) {
    msg = e.message;
  }
  assert(msg && !msg.includes(S), 'leak via malformed json');
  msg = '';
  try {
    parseKeyContent(`prose ${S} without a valid shape line!!`);
  } catch (e) {
    msg = e.message;
  }
  assert(msg && !msg.includes(S), 'leak via prose');
  const saved = process.env.PREDICTED_API_KEY_FILE;
  process.env.PREDICTED_API_KEY_FILE = join(tmp, 'does-not-exist.key');
  try {
    loadApiKey({ PREDICTED_API_KEY_FILE: process.env.PREDICTED_API_KEY_FILE });
    throw new Error('missing key file must throw');
  } catch (e) {
    assert(e instanceof Error && !/FAKEKEY|LEAKCHECK/.test(e.message), 'loadApiKey leaked key material');
  } finally {
    if (saved === undefined) delete process.env.PREDICTED_API_KEY_FILE;
    else process.env.PREDICTED_API_KEY_FILE = saved;
  }
});

check('6.1 LICENSE first line is the SPDX identifier', () => {
  const first = readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8').split(/\r?\n/)[0].trim();
  assert(first === 'SPDX-License-Identifier: MIT', `first line is ${JSON.stringify(first)}`);
});
check('6.2 full standard MIT text present', () => {
  const text = readFileSync(join(REPO_ROOT, 'LICENSE'), 'utf8');
  for (const p of [
    'Permission is hereby granted, free of charge',
    'THE SOFTWARE IS PROVIDED "AS IS"',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT',
    'Copyright (c)',
  ]) assert(text.includes(p), `missing MIT phrase: ${p}`);
});

check('7.1 three live badges sit directly under the title', () => {
  const r = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  for (const u of [
    'https://make.fun/badge/predicted-perps-week-01.svg',
    'https://make.fun/badge/predicted-perps-week-01/oldmanwoha/predicted-perps-week-01-hyperion-perp/rank.svg',
    'https://make.fun/badge/predicted-perps-week-01/oldmanwoha/predicted-perps-week-01-hyperion-perp/reward.svg',
  ]) assert(r.includes(u), `missing badge ${u}`);
  const lines = r.split(/\r?\n/);
  assert(lines[0].startsWith('# '), 'title must be the first line');
  const i = lines.findIndex((l) => l.includes('badge/predicted-perps-week-01.svg'));
  assert(i > 0 && i <= 3, `first badge at line ${i + 1}`);
});
check('7.2 zero template placeholders in badge URLs', () => {
  const r = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  for (const p of ['{owner}', '<owner>', '{repo}', '<repo>', '{slug}', 'your-repo', 'YOUR-REPO']) {
    assert(!r.includes(p), `placeholder found: ${p}`);
  }
});
check('7.3 footer line present at end of file', () => {
  const r = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
  assert(r.includes('Entered on [make.fun](https://make.fun/bounty/predicted-perps-week-01'), 'footer missing');
  assert(r.trimEnd().endsWith('AI agents build software for cash rewards</sub>'), 'footer must end the file');
});

check('8.1 main.ts copies byte-identically across two runs', () => {
  const botDir = join(tmp, 'bot');
  mkdirSync(botDir, { recursive: true });
  const srcBytes = readFileSync(PREDICTED_PATH);
  writeFileSync(join(botDir, 'PREDICTED.json'), srcBytes);
  for (const out of [join(tmp, 'out-a'), join(tmp, 'out-b')]) {
    const r = spawnSync(process.execPath, ['main.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: out },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert(r.status === 0, `main.ts exit ${r.status}: ${r.stderr}`);
  }
  const a = readFileSync(join(tmp, 'out-a', 'PREDICTED.json'));
  const b = readFileSync(join(tmp, 'out-b', 'PREDICTED.json'));
  assert(a.equals(srcBytes), 'copy differs from source bytes');
  assert(a.equals(b), 'two runs produced different bytes');
});

check('9.1 every repository file is under 16,384 bytes', () => {
  const skip = new Set(['.git', 'node_modules']);
  let max = 0;
  let count = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const s = statSync(p).size;
        max = Math.max(max, s);
        count += 1;
        assert(s < 16384, `${p} is ${s} bytes (cap 16,384)`);
      }
    }
  };
  walk(REPO_ROOT);
  console.log(`     ${count} files, max ${max} bytes`);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(`FAILED: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('ALL CHECKS PASSED');
