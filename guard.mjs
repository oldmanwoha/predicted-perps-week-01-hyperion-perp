// guard.mjs — the hard compliance gate between the strategy and the wire.
// Every race order must be a USD perpetual named <BASE>-PERP.HYPERLIQUID and
// must carry asset_class "crypto"; spot symbols (BTC-USD and friends) are
// refused here so out_of_class_fills can never move. The bind order in
// bind.mjs is the only spot order the competition allows, it never fills, and
// it is excluded from orders_accepted.

export const PERP_SYMBOL_RE = /^[A-Z0-9]+-PERP\.HYPERLIQUID$/;
export const ASSET_CLASS = 'crypto';
export const TIME_IN_FORCE = 'gtc';
export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const RACE_CLIENT_ORDER_ID_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;

/** True only for USD perpetual symbols of the race. */
export function isRaceSymbol(symbol) {
  return typeof symbol === 'string' && PERP_SYMBOL_RE.test(symbol);
}

/**
 * Build one tagged race order. Never emits a non-perp symbol or a missing
 * asset_class. side/type: 'buy'|'sell' with 'limit' (entry) or 'market'
 * (exit); entry takes qty + limit_price, exit takes qty (or notional for
 * market buys, as the venue API accepts).
 */
export function buildRaceOrder({ symbol, side, commit8, seq, type = 'limit', qty, limitPrice, notional }) {
  if (!isRaceSymbol(symbol)) {
    throw new Error(
      `Refusing non-perpetual symbol ${JSON.stringify(symbol)}: the race trades only <BASE>-PERP.HYPERLIQUID USD perpetuals with asset_class "crypto" (out_of_class_fills must stay 0)`,
    );
  }
  if (side !== 'buy' && side !== 'sell') throw new Error(`side must be buy|sell, got ${JSON.stringify(side)}`);
  const c8 = String(commit8 ?? '').toLowerCase();
  if (!COMMIT8_RE.test(c8)) throw new Error('commit8 must be the 8 hex chars of the submitted commit SHA');
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`seq must be a positive integer, got ${JSON.stringify(seq)}`);
  if (type !== 'limit' && type !== 'market') throw new Error(`type must be limit|market, got ${JSON.stringify(type)}`);

  const order = {
    client_order_id: `mf1.${c8}.${seq}`,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type,
    time_in_force: TIME_IN_FORCE,
  };
  if (type === 'limit') {
    const q = Number(qty);
    const p = Number(limitPrice);
    if (!(q > 0)) throw new Error('limit entry needs a positive qty');
    if (!(p > 0)) throw new Error('limit entry needs a positive limit_price');
    order.qty = String(qty);
    order.limit_price = String(limitPrice);
  } else {
    if (qty != null && Number(qty) > 0) order.qty = String(qty);
    else if (notional != null && Number(notional) > 0) order.notional = String(notional);
    else throw new Error('market order needs qty or notional');
  }
  if (!RACE_CLIENT_ORDER_ID_RE.test(order.client_order_id)) {
    throw new Error('internal error: generated client_order_id failed the tag pattern');
  }
  return order;
}

/**
 * Parse the instruments endpoint response into a Set of tradeable perp
 * symbols. Accepts { items: [...] }, { instruments: [...] } or a bare array;
 * keeps only well-formed <BASE>-PERP.HYPERLIQUID names.
 */
export function parseInstruments(doc) {
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.items) ? doc.items : Array.isArray(doc?.instruments) ? doc.instruments : null;
  if (!list) throw new Error('Unrecognized /v1/instruments response shape');
  const out = new Set();
  for (const item of list) {
    const sym = item?.symbol ?? item?.id ?? item?.name;
    if (isRaceSymbol(String(sym ?? ''))) out.add(String(sym));
  }
  return out;
}
