// strategy.mjs — bidirectional short-horizon mean reversion with a momentum
// filter, plus the pure decision function shared by the live loop and the
// dry-run simulator. Tuned for MPPM(gamma=10): frequent small, low-variance
// round trips instead of leveraged directional bets.

export const WARMUP_TICKS = 12; // prices gathered before the first signal
export const Z_WINDOW = 24; // rolling window for the z-score
export const Z_ENTRY = 1.6; // |z| needed to trigger a reversion entry
export const MOM_BLOCK = 0.004; // opposing 4-tick momentum beyond this blocks entry
export const QTY_DECIMALS = 6; // lot precision for perp quantities
export const TOUCH_DRIFT = 0.0002; // resting-limit offset toward the touch

export function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stdev(xs) {
  const m = mean(xs);
  const v = xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length;
  return Math.sqrt(v);
}

/** Fractional change between the mean of the last k closes and the prior k. */
export function momentum(closes, k = 4) {
  if (closes.length < k + 1) return 0;
  const a = mean(closes.slice(-k));
  const b = mean(closes.slice(-k - 1, -1));
  return b === 0 ? 0 : (a - b) / b;
}

/** Mean-reversion signal: { side: 'buy'|'sell'|null, z, reason }. */
export function signal(closes) {
  if (closes.length < WARMUP_TICKS) return { side: null, z: 0, reason: 'warmup' };
  const win = closes.slice(-Z_WINDOW);
  const m = mean(win);
  const s = stdev(win);
  if (!(s > 0) || !(m > 0)) return { side: null, z: 0, reason: 'flat window' };
  const last = closes[closes.length - 1];
  const z = (last - m) / s;
  const mom = momentum(closes);
  if (z <= -Z_ENTRY) {
    if (mom < -MOM_BLOCK) return { side: null, z, reason: 'down-momentum opposes long' };
    return { side: 'buy', z, reason: `z=${z.toFixed(2)} <= -${Z_ENTRY} reversion long` };
  }
  if (z >= Z_ENTRY) {
    if (mom > MOM_BLOCK) return { side: null, z, reason: 'up-momentum opposes short' };
    return { side: 'sell', z, reason: `z=${z.toFixed(2)} >= +${Z_ENTRY} reversion short` };
  }
  return { side: null, z, reason: 'no z trigger' };
}

/** Quantity floored to lot precision, as the decimal string an order takes. */
export function floorQty(qty, decimals = QTY_DECIMALS) {
  const scale = 10 ** decimals;
  const v = Math.floor(qty * scale + 1e-9) / scale;
  return v.toFixed(decimals);
}

/**
 * Pure per-tick decision. ctx = { closes, position, pendingEntry, mark,
 * equity, funding, risk, nowMs } where position = { side:'long'|'short',
 * entry } or null. Returns { action:'hold'|'enter'|'exit', ... }.
 */
export function decide(ctx) {
  const { closes, position, pendingEntry, mark, equity, funding, risk, nowMs } = ctx;
  if (!(mark > 0) || !(equity > 0)) return { action: 'hold', reason: 'no price or equity' };

  if (position) {
    const plan = risk.exitPlan(position, mark);
    if (plan.action === 'take_profit' || plan.action === 'stop_loss') {
      return { action: 'exit', kind: plan.action, reason: plan.action };
    }
    return { action: 'hold', reason: 'managing open position' };
  }
  if (pendingEntry) return { action: 'hold', reason: 'entry order still pending' };

  const sig = signal(closes);
  if (!sig.side) return { action: 'hold', reason: sig.reason };

  const side = sig.side === 'buy' ? 'long' : 'short';
  const gate = risk.canEnter({ equity, side, fundingPerHour: funding, nowMs });
  if (!gate.ok) return { action: 'hold', reason: `entry blocked: ${gate.reason}` };

  const notional = risk.positionNotional(equity);
  const qtyText = floorQty(notional / mark);
  if (!(Number(qtyText) > 0)) return { action: 'hold', reason: 'notional below lot size' };
  const drift = side === 'long' ? -TOUCH_DRIFT : TOUCH_DRIFT; // rest near the touch
  const limitPrice = Number((mark * (1 + drift)).toFixed(QTY_DECIMALS));
  return {
    action: 'enter',
    side,
    qty: qtyText,
    limitPrice,
    notional: Number(notional.toFixed(2)),
    reason: sig.reason,
  };
}
