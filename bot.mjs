// bot.mjs — Hyperion Perp Guard runner for predicted-perps-week-01.
//
// Live mode (default): requires a BOUND PREDICTED.json (the unbound
// development template is refused BEFORE any key is read), an API key via
// secrets.mjs, and RACE_COMMIT8 (or git HEAD). It confirms the perp
// instrument list at startup and periodically, quotes 24/7 from the keyless
// Hyperliquid public API (PREDICTED_QUOTE_URL override), and trades only
// <BASE>-PERP.HYPERLIQUID with asset_class "crypto" through the guard, so
// out_of_class_fills stays 0. Every race order carries
// client_order_id "mf1.<commit8>.<n>" with <n> persisted monotonically.
//
// Dry-run mode (--dry-run): fully offline. No network call is made and no
// key is read; the same strategy/risk/decision code runs against a
// deterministic synthetic tape, with state separated under ...\dry\.

import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DEFAULT_SYMBOLS, fetchQuotes } from './quotes.mjs';
import { StateStore, statePath } from './state.mjs';
import { RiskGuard } from './risk.mjs';
import { decide } from './strategy.mjs';
import { buildRaceOrder, isRaceSymbol, parseInstruments } from './guard.mjs';
import { assertBoundForLive } from './predicted.mjs';
import { loadApiKey } from './secrets.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const POLL_SEC_DEFAULT = 60;
const PENDING_EXPIRY_TICKS = 10;
const INSTRUMENT_RECHECK_TICKS = 60;
const HISTORY_MAX = 48;

const ts = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiJson(baseUrl, apiKey, apiPath, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${apiPath}`;
  const res = await fetch(url, {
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
  if (!res.ok) throw new Error(`HTTP ${res.status} ${apiPath}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

function pushHistory(map, symbol, mid) {
  const arr = map.get(symbol) ?? [];
  arr.push(mid);
  if (arr.length > HISTORY_MAX) arr.shift();
  map.set(symbol, arr);
}

function resolveCommit8() {
  const env = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (env) return env;
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (/^[0-9a-f]{40}$/i.test(sha)) return sha.slice(0, 8).toLowerCase();
  } catch {
    /* fall through */
  }
  throw new Error('RACE_COMMIT8 is not set and git HEAD is unavailable');
}

function tradeSymbols() {
  const raw = process.env.TRADE_SYMBOLS?.trim();
  const list = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_SYMBOLS;
  const ok = list.filter(isRaceSymbol);
  if (!ok.length) throw new Error('TRADE_SYMBOLS contains no <BASE>-PERP.HYPERLIQUID symbol');
  return ok;
}

async function fetchTradeableSymbols(baseUrl, apiKey) {
  const doc = await apiJson(baseUrl, apiKey, '/v1/instruments?asset_class=crypto&instrument_type=perp');
  return parseInstruments(doc);
}

async function postOrder(ctx, order) {
  try {
    const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
    if (!accepted?.order || !accepted?.receipt) throw new Error('expected OrderAccepted { order, receipt }');
    console.log(`[${ts()}] ${order.side} ${order.qty ?? order.notional} ${order.symbol} tag=${order.client_order_id} order=${accepted.receipt.order_id ?? accepted.order.id} status=${accepted.order.status ?? 'accepted'}`);
    return accepted;
  } catch (err) {
    console.error(`[${ts()}] order refused ${order.symbol} tag=${order.client_order_id}: ${err.message}`);
    return null;
  }
}

async function tryCancelPending(ctx, pending) {
  if (!pending?.order_id) return;
  try {
    await apiJson(ctx.baseUrl, ctx.apiKey, `/v1/orders/${encodeURIComponent(pending.order_id)}`, { method: 'DELETE' });
    console.log(`[${ts()}] cancelled stale pending entry ${pending.client_order_id}`);
  } catch (err) {
    console.error(`[${ts()}] cancel of ${pending.client_order_id} failed (best effort): ${err.message}`);
  }
}

async function step(ctx) {
  const nowMs = Date.now();
  const quotes = await fetchQuotes(ctx.symbols, { quoteUrl: ctx.quoteUrl || undefined });
  const [account, posDoc] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable or non-positive');
  const items = Array.isArray(posDoc.items) ? posDoc.items : Array.isArray(posDoc) ? posDoc : [];
  const open = items
    .map((p) => ({
      symbol: String(p.symbol),
      qty: Number(p.qty ?? 0),
      qtyText: String(p.qty ?? '0'),
      entry: Number(p.avg_entry ?? p.entry_price ?? p.entry ?? 0),
    }))
    .filter((p) => p.qty !== 0);

  for (const s of ctx.symbols) {
    const q = quotes.get(s);
    if (q) pushHistory(ctx.history, s, q.mid);
  }

  // A filled entry becomes a position; clear the pending marker.
  let pending = ctx.store.get('pending');
  if (pending && open.length) {
    ctx.store.set('pending', null);
    pending = null;
  }
  if (pending && !open.length) {
    pending = { ...pending, ticks: (pending.ticks ?? 0) + 1 };
    ctx.store.set('pending', pending);
    if (pending.ticks > PENDING_EXPIRY_TICKS) {
      await tryCancelPending(ctx, pending);
      ctx.store.set('pending', null);
      pending = null;
    }
  }

  const hasOpen = open.length > 0; // one position at a time, across all symbols
  for (const s of ctx.symbols) {
    const q = quotes.get(s);
    if (!q) continue;
    const pos = open.find((p) => p.symbol === s) ?? null;
    if (!pos && hasOpen) break; // manage the open position only
    const position = pos
      ? { symbol: s, side: pos.qty > 0 ? 'long' : 'short', entry: pos.entry > 0 ? pos.entry : q.mid, qtyText: pos.qtyText }
      : null;
    const decision = decide({
      closes: ctx.history.get(s) ?? [],
      position,
      pendingEntry: pending,
      mark: q.mid,
      equity,
      funding: q.funding,
      risk: ctx.risk,
      nowMs,
    });

    if (decision.action === 'enter') {
      const seq = ctx.store.nextSeq();
      let order;
      try {
        order = buildRaceOrder({
          symbol: s,
          side: decision.side === 'long' ? 'buy' : 'sell',
          commit8: ctx.commit8,
          seq,
          type: 'limit',
          qty: decision.qty,
          limitPrice: String(decision.limitPrice),
        });
      } catch (err) {
        console.error(`[${ts()}] guard refused entry for ${s}: ${err.message}`);
        continue;
      }
      const accepted = await postOrder(ctx, order);
      if (accepted) {
        ctx.store.set('pending', {
          order_id: accepted.receipt.order_id ?? accepted.order.id ?? order.client_order_id,
          client_order_id: order.client_order_id,
          symbol: s,
          side: decision.side,
          ticks: 0,
        });
      }
    } else if (decision.action === 'exit' && position) {
      const seq = ctx.store.nextSeq();
      let order;
      try {
        order = buildRaceOrder({
          symbol: position.symbol,
          side: position.side === 'long' ? 'sell' : 'buy',
          commit8: ctx.commit8,
          seq,
          type: 'market',
          qty: position.qtyText,
        });
      } catch (err) {
        console.error(`[${ts()}] guard refused exit for ${s}: ${err.message}`);
        continue;
      }
      await postOrder(ctx, order);
    } else if (decision.action === 'hold' && /blocked/.test(decision.reason)) {
      console.log(`[${ts()}] ${s}: ${decision.reason}`);
    }
  }
}

async function liveLoop() {
  // Compliance order matters: refuse the unbound template BEFORE reading any key.
  const bindDoc = assertBoundForLive();
  const apiKey = loadApiKey();
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const commit8 = resolveCommit8();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('commit8 must be 8 hex characters');
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || POLL_SEC_DEFAULT);
  const quoteUrl = process.env.PREDICTED_QUOTE_URL?.trim() || '';
  let symbols = tradeSymbols();
  const store = new StateStore(statePath('live'));
  const risk = new RiskGuard(store);
  const ctx = { baseUrl, apiKey, commit8, quoteUrl, symbols, store, risk, history: new Map() };

  console.log(`[${ts()}] live start: bound=@${bindDoc.handle} symbols=${symbols.join(',')} commit8=${commit8} poll=${pollSec}s`);

  // Startup instrument confirmation: trade only whitelisted USD perps.
  try {
    const tradeable = await fetchTradeableSymbols(baseUrl, apiKey);
    const kept = symbols.filter((s) => tradeable.has(s));
    if (kept.length) symbols = ctx.symbols = kept;
    else console.error(`[${ts()}] WARNING: none of ${symbols.join(',')} appeared in /v1/instruments; keeping whitelist`);
  } catch (err) {
    console.error(`[${ts()}] WARNING: instrument check failed at startup (${err.message}); keeping whitelist`);
  }

  let tick = 0;
  while (true) {
    tick += 1;
    try {
      await step(ctx);
    } catch (err) {
      console.error(`[${ts()}] cycle error: ${err.message}`);
    }
    if (tick % INSTRUMENT_RECHECK_TICKS === 0) {
      try {
        const tradeable = await fetchTradeableSymbols(baseUrl, apiKey);
        const kept = ctx.symbols.filter((s) => tradeable.has(s));
        if (kept.length) ctx.symbols = kept;
      } catch (err) {
        console.error(`[${ts()}] instrument recheck failed (${err.message}); keeping list`);
      }
    }
    await sleep(pollSec * 1000);
  }
}

// ---- Dry-run: deterministic offline simulation, no network, no keys ----

function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

async function dryRun() {
  const store = new StateStore(statePath('dry'));
  const risk = new RiskGuard(store);
  const rand = lcg(0x5eed1234);
  const startMids = {
    'BTC-PERP.HYPERLIQUID': 90000,
    'ETH-PERP.HYPERLIQUID': 3000,
    'SOL-PERP.HYPERLIQUID': 150,
  };
  const symbols = Object.keys(startMids);
  const history = new Map();
  const now0 = Date.parse('2027-01-01T00:00:00Z'); // fixed clock: reproducible
  const TICKS = 720;
  let equity = 10000;
  let position = null; // { symbol, side, entry, qty }
  let pending = null; // { symbol, side, qty, limitPrice, ticks }
  const counts = { entries: 0, exits: 0, blocked: 0, breakerDays: 0 };

  for (let t = 0; t < TICKS; t += 1) {
    const nowMs = now0 + t * 60_000;
    const quotes = new Map();
    for (const s of symbols) {
      const prev = history.get(s)?.at(-1) ?? startMids[s];
      const drift = (startMids[s] - prev) * 0.02; // mean-reverting walk
      const next = prev + drift + (rand() - 0.5) * prev * 0.004;
      pushHistory(history, s, next);
      quotes.set(s, { mid: next, funding: 0.0001 });
    }

    if (pending) {
      const mid = quotes.get(pending.symbol).mid;
      const filled = pending.side === 'long' ? mid <= pending.limitPrice : mid >= pending.limitPrice;
      if (filled) {
        position = { symbol: pending.symbol, side: pending.side, entry: pending.limitPrice, qty: Number(pending.qty) };
        pending = null;
        counts.entries += 1;
      } else {
        pending = { ...pending, ticks: pending.ticks + 1 };
        if (pending.ticks > PENDING_EXPIRY_TICKS) pending = null; // expired: dropped
      }
    }

    if (position) {
      const mid = quotes.get(position.symbol).mid;
      const d = decide({
        closes: [],
        position: { side: position.side, entry: position.entry },
        pendingEntry: null,
        mark: mid,
        equity,
        funding: 0.0001,
        risk,
        nowMs,
      });
      if (d.action === 'exit') {
        const pnl =
          position.side === 'long' ? (mid - position.entry) * position.qty : (position.entry - mid) * position.qty;
        equity += pnl;
        console.log(`[${ts()}] dry ${d.kind}: ${position.side} ${position.symbol} qty=${position.qty} pnl=${pnl.toFixed(2)} equity=${equity.toFixed(2)}`);
        position = null;
        counts.exits += 1;
      }
    } else if (!pending) {
      const gate = risk.checkBreaker(equity, nowMs);
      if (gate.tripped) counts.breakerDays += gate.day === store.get('lastBreakerDay') ? 0 : 1;
      store.set('lastBreakerDay', gate.day);
      for (const s of symbols) {
        const mid = quotes.get(s).mid;
        const d = decide({
          closes: history.get(s),
          position: null,
          pendingEntry: pending,
          mark: mid,
          equity,
          funding: 0.0001,
          risk,
          nowMs,
        });
        if (d.action === 'enter') {
          pending = { symbol: s, side: d.side, qty: d.qty, limitPrice: d.limitPrice, ticks: 0 };
          break;
        }
        if (d.action === 'hold' && /blocked/.test(d.reason)) {
          counts.blocked += 1;
          break;
        }
      }
    }
    store.set('dryEquity', Number(equity.toFixed(2)));
  }

  console.log(`[${ts()}] dry-run complete: ticks=${TICKS} entries=${counts.entries} exits=${counts.exits} blocked=${counts.blocked} finalEquity=${equity.toFixed(2)}`);
  console.log(`[${ts()}] dry-run used no network and no keys; state under ${statePath('dry')}`);
}

const isDry = process.argv.includes('--dry-run') || process.env.DRY_RUN === '1';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const run = isDry ? dryRun() : liveLoop();
  run.catch((err) => {
    console.error(`[${ts()}] fatal: ${err.message}`);
    process.exit(1);
  });
}
