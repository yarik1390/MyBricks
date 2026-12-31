import type { Env } from '../types';
import { fetchTracked, OUTAGE_HEADER, type FetchTrackedOptions } from './http';
import { isIntegrationBlocked } from './integration-health';
import { spendBrickLinkCall } from './api-quota';

// While BrickLink is paused (planned maintenance detected by fetchTracked, or
// any other circuit-breaker block) every call would fail and still spend the
// daily call budget, so skip the network. Memoized per isolate for a minute so
// a batch costs one D1 read, not one per set. Probes (recordHealth: false) are
// never skipped: they are how the pause ends early.
let pausedMemo: { at: number; paused: boolean } | null = null;
async function assertBrickLinkAvailable(env: Env, recordHealth: boolean | undefined): Promise<void> {
  if (recordHealth === false) return;
  if (!pausedMemo || Date.now() - pausedMemo.at > 60_000) {
    pausedMemo = { at: Date.now(), paused: await isIntegrationBlocked(env, 'bricklink') };
  }
  if (pausedMemo.paused) throw new BrickLinkOfflineError('BrickLink is paused while it is offline');
}

/** Thrown when BrickLink itself is offline (maintenance page or edge refusal). */
export class BrickLinkOfflineError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'BrickLinkOfflineError';
  }
}

/**
 * Thrown BEFORE a request is made when the BrickLink call budget (rolling 24
 * hours, see lib/api-quota.ts) has no room. Nothing was sent to BrickLink.
 */
export class BrickLinkQuotaError extends Error {
  constructor() {
    super('BrickLink daily call budget reached; call not made');
    this.name = 'BrickLinkQuotaError';
  }
}

// BrickLink blocks the whole account when its daily limit is passed, so a
// retry is never free: at most one, and never after 429 (that is BrickLink
// saying "too many", and retrying only digs deeper).
const BL_MAX_RETRIES = 1;
const BL_RETRY_STATUSES: ReadonlySet<number> = new Set([408, 500, 502, 503, 504]);
// HTTP 400 (malformed/unknown item number) is treated like 404: genuine
// no-data, so callers stamp their normal backoff. As a "failure" it was never
// stamped and the same bad numbers were re-asked every run, each one a call.


// Every BrickLink call goes through here so that:
//   * every real HTTP attempt (first try AND each retry) is booked in the
//     BrickLink call ledger before it is sent, and refused when there is no
//     room (BrickLinkQuotaError) - this is the only BrickLink meter;
//   * an outage is named as an outage: callers get BrickLinkOfflineError
//     instead of a generic "HTTP 403/503".
async function blFetch(env: Env, url: string, init: RequestInit, opts: FetchTrackedOptions = {}): Promise<Response> {
  const resp = await fetchTracked(env, 'bricklink', url, init, {
    ...opts,
    retries: Math.min(Math.max(0, opts.retries ?? BL_MAX_RETRIES), BL_MAX_RETRIES),
    retryStatuses: BL_RETRY_STATUSES,
    beforeAttempt: async () => {
      if (!(await spendBrickLinkCall(env))) throw new BrickLinkQuotaError();
    },
    edgeRefusalIsOutage: true,
  });
  const outage = resp.headers.get(OUTAGE_HEADER);
  if (outage) {
    pausedMemo = null;
    throw new BrickLinkOfflineError(outage);
  }
  return resp;
}

/** Tests only. */
export function __resetBrickLinkPauseMemo(): void { pausedMemo = null; }

export interface BrickLinkPricing {
  current_value: number;
  lot_count: number;
  min_price: number | null;
  max_price: number | null;
}

// KV-cached entries may predate fields added later (min/max price) — missing
// fields parse as undefined, which D1's bind() rejects. Normalize on read.
const finiteOrNull = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function normalizeNewPricing(raw: Partial<BrickLinkPricing> | null): BrickLinkPricing | null {
  if (!raw || typeof raw !== 'object') return null;
  const current_value = finiteOrNull(raw.current_value);
  if (current_value === null) return null;
  return {
    current_value,
    lot_count: finiteOrNull(raw.lot_count) ?? 0,
    min_price: finiteOrNull(raw.min_price),
    max_price: finiteOrNull(raw.max_price),
  };
}

const brickLinkPriceUrl = (type: 'SET' | 'MINIFIG' | 'PART', no: string) =>
  `https://api.bricklink.com/api/store/v1/items/${type}/${encodeURIComponent(no)}/price`;

export async function oauthHeader(
  method: string,
  url: string,
  queryParams: Record<string, string>,
  consumerKey: string,
  consumerSecret: string,
  token: string,
  tokenSecret: string,
): Promise<string> {
  const oauth: Record<string, string> = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ''),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: token,
    oauth_version: '1.0',
  };

  const all = { ...queryParams, ...oauth };
  const paramStr = Object.keys(all).sort()
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(all[k])}`)
    .join('&');

  const baseString = [method.toUpperCase(), encodeURIComponent(url), encodeURIComponent(paramStr)].join('&');
  const signingKey = `${encodeURIComponent(consumerSecret)}&${encodeURIComponent(tokenSecret)}`;

  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(signingKey),
    { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(baseString));
  oauth.oauth_signature = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));

  return 'OAuth ' + Object.entries(oauth)
    .map(([k, v]) => `${encodeURIComponent(k)}="${encodeURIComponent(v)}"`)
    .join(', ');
}

export interface BrickLinkUsedPricing {
  used_value: number;
  lot_count: number;
  min_price: number | null;
  max_price: number | null;
}

function normalizeUsedPricing(raw: Partial<BrickLinkUsedPricing> | null): BrickLinkUsedPricing | null {
  if (!raw || typeof raw !== 'object') return null;
  const used_value = finiteOrNull(raw.used_value);
  if (used_value === null) return null;
  return {
    used_value,
    lot_count: finiteOrNull(raw.lot_count) ?? 0,
    min_price: finiteOrNull(raw.min_price),
    max_price: finiteOrNull(raw.max_price),
  };
}

export async function fetchUsedPricing(
  setNum: string,
  env: Env,
  options: { recordHealth?: boolean; retries?: number; timeoutMs?: number } = {},
): Promise<BrickLinkUsedPricing | null> {
  if (!env.BRICKLINK_CONSUMER_KEY) return null;
  const blNum = setNum.includes('-') ? setNum : `${setNum}-1`;
  try {
    const cacheKey = `bl:used:${blNum}`;
    if (env.CACHE_KV) {
      const cached = normalizeUsedPricing(await env.CACHE_KV.get(cacheKey, 'json'));
      if (cached) return cached;
    }

    const baseUrl = brickLinkPriceUrl('SET', blNum);
    const queryParams = { guide_type: 'sold', new_or_used: 'U', currency_code: 'USD' };
    const authHeader = await oauthHeader(
      'GET', baseUrl, queryParams,
      env.BRICKLINK_CONSUMER_KEY, env.BRICKLINK_CONSUMER_SECRET,
      env.BRICKLINK_TOKEN, env.BRICKLINK_TOKEN_SECRET,
    );
    await assertBrickLinkAvailable(env, options.recordHealth);
    const resp = await blFetch(env, `${baseUrl}?${new URLSearchParams(queryParams)}`, {
      headers: { Authorization: authHeader, Accept: 'application/json' },
    }, {
      okStatuses: [400, 404],
      record: options.recordHealth !== false,
      retries: options.retries,
      timeoutMs: options.timeoutMs,
    });
    // 404 → set has no used sold-guide entry (genuine no-data). Any other non-ok
    // or API-error status is transient/credential — throw so a source outage is
    // distinguishable from real no-data and reported accurately in run health.
    if (resp.status === 404 || resp.status === 400) return null;
    if (!resp.ok) throw new Error(`bricklink used-sold HTTP ${resp.status}`);
    const body = await resp.json() as { meta?: { code: number }; data?: Record<string, unknown> };
    if (body.meta?.code !== 200) throw new Error(`bricklink used-sold API code ${body.meta?.code ?? 'none'}`);
    if (!body.data) return null;
    const d = body.data;
    const lotCount = Number(d.unit_quantity ?? 0);
    if (lotCount < 3) return null;
    const used = parseFloat(String(d.qty_avg_price || d.avg_price || '')) || null;
    if (!used) return null;
    const minPrice = parseFloat(String(d.min_price || '')) || null;
    const maxPrice = parseFloat(String(d.max_price || '')) || null;
    const result = { used_value: used, lot_count: lotCount, min_price: minPrice, max_price: maxPrice };
    if (env.CACHE_KV) env.CACHE_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 21600 }).catch(() => {});
    return result;
  } catch (err) {
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/**
 * A NEW sold guide with 1–4 lots: too thin for the BrickLink headline (which
 * needs 5), but real sales. Kept as a low-weight signal for sets that have
 * nothing better, instead of being thrown away.
 */
export interface BrickLinkThinSold {
  value: number;
  lot_count: number;
  min_price: number | null;
  max_price: number | null;
}

export async function fetchSetPricing(
  setNum: string,
  env: Env,
  options: { recordHealth?: boolean; retries?: number; timeoutMs?: number } = {},
): Promise<BrickLinkPricing | null> {
  return (await fetchSetPricingDetailed(setNum, env, options)).pricing;
}

/**
 * Same call as fetchSetPricing, but a guide with 1–4 sold lots comes back as
 * `thin` instead of being discarded. `pricing` keeps the ≥5-lot contract.
 */
export async function fetchSetPricingDetailed(
  setNum: string,
  env: Env,
  options: { recordHealth?: boolean; retries?: number; timeoutMs?: number } = {},
): Promise<{ pricing: BrickLinkPricing | null; thin: BrickLinkThinSold | null }> {
  const none = { pricing: null, thin: null };
  if (!env.BRICKLINK_CONSUMER_KEY) return none;

  // BrickLink item numbers always include the variant suffix (e.g. "75192-1")
  const blNum = setNum.includes('-') ? setNum : `${setNum}-1`;

  try {
    const cacheKey = `bl:new:${blNum}`;
    if (env.CACHE_KV) {
      const cached = normalizeNewPricing(await env.CACHE_KV.get(cacheKey, 'json'));
      if (cached) return { pricing: cached, thin: null };
    }

    const baseUrl = brickLinkPriceUrl('SET', blNum);
    const queryParams = { guide_type: 'sold', new_or_used: 'N', currency_code: 'USD' };

    const authHeader = await oauthHeader(
      'GET', baseUrl, queryParams,
      env.BRICKLINK_CONSUMER_KEY, env.BRICKLINK_CONSUMER_SECRET,
      env.BRICKLINK_TOKEN, env.BRICKLINK_TOKEN_SECRET,
    );

    await assertBrickLinkAvailable(env, options.recordHealth);

    const resp = await blFetch(env, `${baseUrl}?${new URLSearchParams(queryParams)}`, {
      headers: { Authorization: authHeader, Accept: 'application/json' },
    }, {
      okStatuses: [400, 404],
      record: options.recordHealth !== false,
      retries: options.retries,
      timeoutMs: options.timeoutMs,
    });
    // A 404 means the set genuinely has no BrickLink sold-guide entry → no data
    // (a legitimate reason to back the set off). Any OTHER non-ok status is a
    // transient/credential failure (429/5xx after retries, or 401/403) — THROW
    // so callers can tell "the source failed" apart from "the set has no data"
    // and never stamp a 90-day no-data backoff on a transient blip.
    if (resp.status === 404 || resp.status === 400) return none;
    if (!resp.ok) throw new Error(`bricklink new-sold HTTP ${resp.status}`);

    const body = await resp.json() as { meta?: { code: number }; data?: Record<string, unknown> };
    if (body.meta?.code !== 200) throw new Error(`bricklink new-sold API code ${body.meta?.code ?? 'none'}`);
    if (!body.data) return none; // code 200 but empty guide → genuine no-data

    const d = body.data;
    const lotCount = Number(d.unit_quantity ?? 0);
    const current = parseFloat(String(d.qty_avg_price || d.avg_price || '')) || null;
    if (!current || lotCount < 1) return none; // no usable price → no-data

    const minPrice = parseFloat(String(d.min_price || '')) || null;
    const maxPrice = parseFloat(String(d.max_price || '')) || null;

    // Require ≥5 sold lots for the reliable headline; fewer is a thin signal.
    if (lotCount < 5) {
      return { pricing: null, thin: { value: current, lot_count: lotCount, min_price: minPrice, max_price: maxPrice } };
    }

    const result = { current_value: current, lot_count: lotCount, min_price: minPrice, max_price: maxPrice };
    if (env.CACHE_KV) env.CACHE_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 21600 }).catch(() => {});
    return { pricing: result, thin: null };
  } catch (err) {
    // Re-throw transient failures (network/abort/HTTP/API) so the caller can
    // distinguish a source outage from genuine no-data. The no-key guard sits
    // outside the try, so "not configured" still returns null (not an error).
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/** What NEW sealed copies are listed for on BrickLink right now. */
export interface BrickLinkStockAsk {
  ask_value: number;
  lot_count: number;
  min_price: number | null;
  max_price: number | null;
}

/**
 * NEW current-listings ("stock") guide: an asking-price signal for sets with
 * too few sales to price from the sold guide. The headline is the median lot
 * price, so one wildly overpriced listing cannot drag it the way the average
 * would; the average is the fallback when the API omits per-lot detail.
 * 404/empty → null (no listings); other failures throw, like the sold guide.
 */
export async function fetchSetStockAsk(
  setNum: string,
  env: Env,
  options: { recordHealth?: boolean; retries?: number; timeoutMs?: number } = {},
): Promise<BrickLinkStockAsk | null> {
  if (!env.BRICKLINK_CONSUMER_KEY) return null;
  const blNum = setNum.includes('-') ? setNum : `${setNum}-1`;
  const baseUrl = brickLinkPriceUrl('SET', blNum);
  const queryParams = { guide_type: 'stock', new_or_used: 'N', currency_code: 'USD' };
  const authHeader = await oauthHeader(
    'GET', baseUrl, queryParams,
    env.BRICKLINK_CONSUMER_KEY, env.BRICKLINK_CONSUMER_SECRET,
    env.BRICKLINK_TOKEN, env.BRICKLINK_TOKEN_SECRET,
  );
  await assertBrickLinkAvailable(env, options.recordHealth);
  const resp = await blFetch(env, `${baseUrl}?${new URLSearchParams(queryParams)}`, {
    headers: { Authorization: authHeader, Accept: 'application/json' },
  }, {
    okStatuses: [400, 404],
    record: options.recordHealth !== false,
    retries: options.retries,
    timeoutMs: options.timeoutMs,
  });
  if (resp.status === 404 || resp.status === 400) return null;
  if (!resp.ok) throw new Error(`bricklink new-stock HTTP ${resp.status}`);
  const body = await resp.json() as { meta?: { code: number }; data?: Record<string, unknown> };
  if (body.meta?.code !== 200) throw new Error(`bricklink new-stock API code ${body.meta?.code ?? 'none'}`);
  return parseStockAsk(body.data);
}

/** Pure parse of a stock-guide `data` block (exported for tests). */
export function parseStockAsk(d: Record<string, unknown> | undefined): BrickLinkStockAsk | null {
  if (!d) return null;
  const detail = Array.isArray(d.price_detail) ? d.price_detail as Array<Record<string, unknown>> : [];
  const prices = detail
    .map(lot => parseFloat(String(lot.unit_price ?? '')))
    .filter(price => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const lotCount = prices.length || Number(d.unit_quantity ?? 0);
  if (!(lotCount > 0)) return null;
  const mid = Math.floor(prices.length / 2);
  const median = prices.length
    ? (prices.length % 2 ? prices[mid] : (prices[mid - 1] + prices[mid]) / 2)
    : null;
  const ask = median ?? (parseFloat(String(d.qty_avg_price || d.avg_price || '')) || null);
  if (!ask) return null;
  return {
    ask_value: Math.round(ask * 100) / 100,
    lot_count: lotCount,
    min_price: prices[0] ?? (parseFloat(String(d.min_price || '')) || null),
    max_price: prices[prices.length - 1] ?? (parseFloat(String(d.max_price || '')) || null),
  };
}

export interface PartPricing {
  price_new: number | null; // per-unit NEW sold avg (qty-weighted), USD
  qty_new: number;          // sold lot count backing the price
}

/**
 * NEW-condition per-unit sold price for a single part in a single color, from
 * the BrickLink price guide. Powers the part_prices cache behind the part-out
 * (sum-of-parts) value. NEW only (1 call/part) to stay light on the shared
 * BrickLink budget; the part-out headline is a sealed-set metric. KV-cached for
 * a week — part prices drift slowly, and the cache is reused across every set
 * containing the part.
 */
export async function fetchPartPricing(
  partNum: string,
  colorId: number,
  env: Env,
  options: { recordHealth?: boolean; retries?: number; timeoutMs?: number } = {},
): Promise<PartPricing | null> {
  if (!env.BRICKLINK_CONSUMER_KEY) return null;
  try {
    const cacheKey = `bl:part:${partNum}:${colorId}`;
    if (env.CACHE_KV) {
      const cached = await env.CACHE_KV.get(cacheKey, 'json') as PartPricing | null;
      if (cached && typeof cached.price_new === 'number') return cached;
    }

    const baseUrl = brickLinkPriceUrl('PART', partNum);
    const queryParams = { color_id: String(colorId), guide_type: 'sold', new_or_used: 'N', currency_code: 'USD' };
    const authHeader = await oauthHeader(
      'GET', baseUrl, queryParams,
      env.BRICKLINK_CONSUMER_KEY, env.BRICKLINK_CONSUMER_SECRET,
      env.BRICKLINK_TOKEN, env.BRICKLINK_TOKEN_SECRET,
    );
    await assertBrickLinkAvailable(env, options.recordHealth);
    const resp = await blFetch(env, `${baseUrl}?${new URLSearchParams(queryParams)}`, {
      headers: { Authorization: authHeader, Accept: 'application/json' },
    }, {
      okStatuses: [400, 404],
      record: options.recordHealth !== false,
      retries: options.retries,
      timeoutMs: options.timeoutMs,
    });
    if (resp.status === 404 || resp.status === 400) return null;
    if (!resp.ok) throw new Error(`BrickLink part guide failed: ${resp.status}`);
    const body = await resp.json() as { meta?: { code: number }; data?: Record<string, unknown> };
    if (body.meta?.code !== 200 || !body.data) return null;
    const d = body.data;
    const qty = Number(d.unit_quantity ?? 0);
    const price = parseFloat(String(d.qty_avg_price || d.avg_price || '')) || null;
    if (!price || price <= 0) return null;
    const result: PartPricing = { price_new: price, qty_new: qty };
    if (env.CACHE_KV) env.CACHE_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: 7 * 86400 }).catch(() => {});
    return result;
  } catch (error) {
    throw error;
  }
}

export interface MinifigPricing {
  value: number | null; // NEW-condition qty-weighted sold avg, USD
  lots: number;        // sold lot count (market liquidity / confidence signal)
}

// NEW-condition minifig sold price from the BrickLink guide. Now also returns
// the sold lot count (free from the same call) so the rarity model can factor
// market liquidity. Returns null only on a hard failure (no key / bad response).
export async function fetchMinifigPricing(
  figNum: string,
  env: Env,
  options: { recordHealth?: boolean } = {},
): Promise<MinifigPricing | null> {
  if (!env.BRICKLINK_CONSUMER_KEY) return null;
  try {
    const baseUrl = brickLinkPriceUrl('MINIFIG', figNum);
    const queryParams = { guide_type: 'sold', new_or_used: 'N', currency_code: 'USD' };
    const authHeader = await oauthHeader(
      'GET', baseUrl, queryParams,
      env.BRICKLINK_CONSUMER_KEY, env.BRICKLINK_CONSUMER_SECRET,
      env.BRICKLINK_TOKEN, env.BRICKLINK_TOKEN_SECRET,
    );
    await assertBrickLinkAvailable(env, options.recordHealth);
    const resp = await blFetch(env, `${baseUrl}?${new URLSearchParams(queryParams)}`, {
      headers: { Authorization: authHeader, Accept: 'application/json' },
    }, { okStatuses: [400, 404], record: options.recordHealth !== false });
    if (resp.status === 404 || resp.status === 400) return { value: null, lots: 0 };
    if (!resp.ok) throw new Error(`BrickLink minifig guide failed: ${resp.status}`);
    const body = await resp.json() as { meta?: { code: number }; data?: Record<string, unknown> };
    if (body.meta?.code !== 200 || !body.data) return null;
    const d = body.data;
    const value = parseFloat(String(d.qty_avg_price || d.avg_price || '')) || null;
    const lots = Number(d.unit_quantity ?? 0) || 0;
    return { value, lots };
  } catch (error) {
    throw error;
  }
}
