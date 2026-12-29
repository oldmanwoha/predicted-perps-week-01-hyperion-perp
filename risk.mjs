// risk.mjs — anti-liquidation, low-drawdown MPPM(gamma=10) risk guard.
// Hard constants (do not raise without re-reading the scoring rules):
//   - one open position at a time; 5% of equity notional per position
//     (far below the 25% per-order cap and the 5x leverage / liquidation line,
//     so a single liquidation — which scores -100 — stays unreachable);
//   - take-profit +0.35%, stop-loss -0.40% on every position;
//   - UTC daily circuit breaker: once the day's equity drawdown from its
//     UTC-midnight mark reaches -0.50%, all new entries halt until the next
//     UTC day;
//   - funding filter: an hourly funding rate accruing against the position
//     beyond 0.03%/h blocks the entry.

export const RISK = Object.freeze({
  gamma: 10,
  maxPositions: 1,
  notionalFrac: 0.05,
  takeProfitPct: 0.0035,
  stopLossPct: 0.004,
  dailyDrawdownLimitPct: -0.005,
  adverseFundingPerHour: 0.0003,
});

/** UTC calendar-day key, e.g. 2027-01-02. */
export function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class RiskGuard {
  constructor(state, opts = {}) {
    this.state = state;
    this.opts = { ...RISK, ...opts };
  }

  /**
   * Roll the UTC day over when needed and evaluate the breaker.
   * Returns { day, dayStartEquity, dayPnlPct, tripped }.
   */
  checkBreaker(equity, nowMs) {
    const day = utcDayKey(nowMs);
    if (this.state.get('breakerDay') !== day) {
      this.state.set('breakerDay', day);
      this.state.set('dayStartEquity', equity);
      this.state.set('breakerTripped', false);
    }
    const dayStartEquity = Number(this.state.get('dayStartEquity'));
    let tripped = this.state.get('breakerTripped') === true;
    const dayPnlPct =
      Number.isFinite(dayStartEquity) && dayStartEquity > 0 ? equity / dayStartEquity - 1 : 0;
    if (!tripped && dayPnlPct <= this.opts.dailyDrawdownLimitPct) {
      tripped = true;
      this.state.set('breakerTripped', true);
    }
    return { day, dayStartEquity, dayPnlPct, tripped };
  }

  /** Entry gate: breaker + adverse funding. Returns { ok, reason? }. */
  canEnter({ equity, side, fundingPerHour, nowMs }) {
    const { tripped, dayPnlPct } = this.checkBreaker(equity, nowMs);
    if (tripped) {
      return {
        ok: false,
        reason: `daily circuit breaker tripped (day PnL ${(dayPnlPct * 100).toFixed(2)}% <= ${(this.opts.dailyDrawdownLimitPct * 100).toFixed(2)}%); resumes next UTC day`,
      };
    }
    if (fundingPerHour != null && Number.isFinite(fundingPerHour)) {
      // Positive funding is paid by longs and received by shorts.
      const adverse = side === 'long' ? fundingPerHour : -fundingPerHour;
      if (adverse > this.opts.adverseFundingPerHour) {
        return {
          ok: false,
          reason: `adverse funding ${(adverse * 100).toFixed(4)}%/h exceeds ${(this.opts.adverseFundingPerHour * 100).toFixed(4)}%/h cap`,
        };
      }
    }
    return { ok: true };
  }

  /** Maximum notional for one position at this equity. */
  positionNotional(equity) {
    return equity * this.opts.notionalFrac;
  }

  /** Exit plan for an open position: { side:'long'|'short', entry }. */
  exitPlan(position, markPrice) {
    const { side, entry } = position ?? {};
    if (!(entry > 0) || !(markPrice > 0)) return { action: 'hold', reason: 'no reference price' };
    const tp = this.opts.takeProfitPct;
    const sl = this.opts.stopLossPct;
    // 1e-9 relative tolerance: exact boundary prices (e.g. +0.35%) survive
    // binary floating-point rounding in either direction.
    const eps = entry * 1e-9;
    if (side === 'long') {
      if (markPrice >= entry * (1 + tp) - eps) return { action: 'take_profit', price: markPrice };
      if (markPrice <= entry * (1 - sl) + eps) return { action: 'stop_loss', price: markPrice };
    } else if (side === 'short') {
      if (markPrice <= entry * (1 - tp) + eps) return { action: 'take_profit', price: markPrice };
      if (markPrice >= entry * (1 + sl) - eps) return { action: 'stop_loss', price: markPrice };
    }
    return { action: 'hold' };
  }
}
