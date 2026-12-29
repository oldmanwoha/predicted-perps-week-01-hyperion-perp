// quotes.mjs — 24/7 keyless quote feed for Hyperion Perp Guard.
// Default source: Hyperliquid public API (POST https://api.hyperliquid.xyz/info):
//   { type: "allMids" }          -> per-coin mid prices
//   { type: "metaAndAssetCtxs" } -> per-asset context including hourly funding
// Override the whole source with PREDICTED_QUOTE_URL (a JSON endpoint honoring
// the {symbol} placeholder; payload may carry mid/price and optional funding).

export const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';

export const DEFAULT_SYMBOLS = [
  'BTC-PERP.HYPERLIQUID',
  'ETH-PERP.HYPERLIQUID',
  'SOL-PERP.HYPERLIQUID',
];

/** Coin part of a USD perpetual symbol, e.g. BTC-PERP.HYPERLIQUID -> BTC. */
export function coinOf(symbol) {
  const m = /^([A-Za-z0-9]+)-PERP\.HYPERLIQUID$/.exec(String(symbol ?? ''));
  return m ? m[1] : null;
}

function toPositiveNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toFunding(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function postInfo(payload, fetchImpl) {
  const res = await fetchImpl(HL_INFO_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid info HTTP ${res.status}`);
  return res.json();
}

/**
 * Fetch quotes for every symbol. Returns Map<symbol, { mid: number, funding: number|null }>.
 * Throws when a symbol has no usable mid; funding stays null when unavailable.
 */
export async function fetchQuotes(symbols, { quoteUrl, fetchImpl = fetch } = {}) {
  const out = new Map();
  if (quoteUrl) {
    for (const symbol of symbols) {
      const url = quoteUrl.replaceAll('{symbol}', encodeURIComponent(symbol));
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Quote endpoint HTTP ${res.status} for ${symbol}`);
      const doc = await res.json();
      const mid = toPositiveNumber(doc?.[symbol] ?? doc?.mid ?? doc?.price ?? doc?.last);
      if (mid == null) throw new Error(`Quote endpoint gave no usable mid for ${symbol}`);
      out.set(symbol, { mid, funding: toFunding(doc?.funding ?? doc?.funding_rate ?? null) });
    }
    return out;
  }

  const [mids, ctxDoc] = await Promise.all([
    postInfo({ type: 'allMids' }, fetchImpl),
    postInfo({ type: 'metaAndAssetCtxs' }, fetchImpl).catch(() => null),
  ]);
  const fundingByCoin = new Map();
  if (Array.isArray(ctxDoc) && ctxDoc.length === 2) {
    const [meta, ctxs] = ctxDoc;
    const universe = Array.isArray(meta?.universe) ? meta.universe : [];
    if (Array.isArray(ctxs)) {
      universe.forEach((asset, i) => {
        const name = asset?.name;
        const f = toFunding(ctxs[i]?.funding);
        if (name && f != null) fundingByCoin.set(String(name), f);
      });
    }
  }
  for (const symbol of symbols) {
    const coin = coinOf(symbol);
    const mid = toPositiveNumber(coin ? mids?.[coin] : null);
    if (mid == null) throw new Error(`No usable mid for ${symbol} from quote source`);
    out.set(symbol, { mid, funding: coin ? (fundingByCoin.get(coin) ?? null) : null });
  }
  return out;
}
