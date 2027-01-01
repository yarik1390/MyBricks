import { recentValueMedian, recentValueMedians } from './price-trend';
import {
  buildForecastV3,
  legacySignalsFor,
  reconcileConditions,
  usedToSealedRatio,
  valueSignalsV3,
  type PricingSignal,
  type ValuationStateV3,
} from './valuation-v3';
import { recordPricingWrites } from './pricing-budget';
import { invalidateSetDetailMany } from './edge-cache';
import { plausibleAskValue, isSynthesizedRetail } from './valuation';
import { isValueWithheld, isBaselessEstimate, isRetiredEstimate, isTrivialEstimate, isPlaceholderRetail } from './value-withheld';

export type MarketConfidence = 'high' | 'medium' | 'low' | 'estimated';
export type MarketFreshness = 'fresh' | 'stale' | 'expired' | 'missing';

export interface MarketSource {
  id: string;
  name: string;
  value: number | null;
  condition: 'new' | 'used' | 'sold' | 'retail' | 'estimate';
  sample_count: number | null;
  last_updated: string | null;
  freshness: MarketFreshness;
  reliability: 'primary' | 'corroborating' | 'fallback';
  note: string;
}

function num(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function isPast(value: unknown): boolean {
  const ts = text(value);
  return !!ts && Date.parse(ts) < Date.now();
}

function olderThanDays(value: unknown, days: number): boolean {
  const ts = text(value);
  if (!ts) return false;
  return Date.now() - Date.parse(ts) > days * 24 * 3600 * 1000;
}

/**
 * BrickLink's written permission (Carl Perry, 2026-09-17) allows a free app to
 * display BrickLink price-guide content ONLY while the displayed item content
 * and prices are no more than 24 hours older than what brickLink.com shows
 * today. Our catalog-wide refresh cadence cannot meet that, so BrickLink guide
 * figures are re-published (named source, value, min/max, lot counts) only
 * inside the window. Outside it the row still informs OUR derived estimate —
 * a blend result is our own number, not their guide — but BrickLink is not
 * named, and none of its raw guide figures are emitted.
 *
 * This governs PRESENTATION only. It deliberately does not change blend inputs
 * (see references/pricing-permissions.md) so display compliance cannot silently
 * move prices; the counterfactual backtest in the same doc quantifies the
 * modelling question separately.
 */
export const BRICKLINK_DISPLAY_MAX_AGE_HOURS = 24;

export function bricklinkDisplayable(row: Record<string, unknown>, now = Date.now()): boolean {
  const parsed = Date.parse(text(row.bl_cached_at) ?? '');
  if (!Number.isFinite(parsed)) return false;
  return now - parsed <= BRICKLINK_DISPLAY_MAX_AGE_HOURS * 3600 * 1000;
}

export function marketFreshness(row: Record<string, unknown>): MarketFreshness {
  if (!num(row.current_value)) return 'missing';
  if (isPast(row.valuation_expires_at)) return 'expired';
  if (!row.cached_at) {
    return String(row.valuation_method || '') === 'formula_bulk' || String(row.source || '') === 'rebrickable'
      ? 'fresh'
      : 'stale';
  }
  if (olderThanDays(row.cached_at, 60)) return 'stale';
  return 'fresh';
}

function sourceFreshness(
  row: Record<string, unknown>,
  timestampField: string = 'cached_at',
  valueField: string = 'current_value',
): MarketFreshness {
  if (!num(row[valueField])) return 'missing';
  if (olderThanDays(row[timestampField], 60)) return 'stale';
  return row[timestampField] ? 'fresh' : marketFreshness(row);
}

export function buildMarketSources(row: Record<string, unknown>): MarketSource[] {
  const method = String(row.valuation_method || '');
  const cachedAt = text(row.cached_at);
  // Per-source timestamps when available; legacy rows fall back to cached_at.
  const blCachedAt = text(row.bl_cached_at) || cachedAt;
  const beCachedAt = text(row.be_cached_at) || cachedAt;
  const blFreshness = (valueField: string): MarketFreshness =>
    row.bl_cached_at ? sourceFreshness(row, 'bl_cached_at', valueField) : marketFreshness(row);
  const sources: MarketSource[] = [];

  if (method === 'brickeconomy' && brickEconomyOn() && num(row.current_value)) {
    sources.push({
      // `id` stays as the internal provider key (persisted in basis_json, keyed on
      // by the admin panels and source tuning). `name` is the USER-FACING label and
      // is deliberately generic — we surface the signal, not the upstream site.
      id: 'brickeconomy',
      name: 'Market guide',
      value: num(row.current_value),
      condition: 'new',
      sample_count: null,
      last_updated: beCachedAt,
      freshness: row.be_cached_at ? sourceFreshness(row, 'be_cached_at', 'current_value') : marketFreshness(row),
      reliability: 'primary',
      note: 'Primary new-condition market value and forecast source.',
    });
  }

  // BrickLink guide figures are emitted only inside the 24h display window
  // (see bricklinkDisplayable). Outside it we neither name the source nor
  // publish its value/min/max/lot counts.
  const blDisplayable = bricklinkDisplayable(row);

  if (blDisplayable && method === 'market' && num(row.current_value) && !num(row.bl_new_value)) {
    sources.push({
      id: 'bricklink_new',
      name: 'BrickLink',
      value: num(row.current_value),
      condition: 'new',
      sample_count: num(row.bl_new_qty),
      last_updated: blCachedAt,
      freshness: blFreshness('current_value'),
      reliability: 'primary',
      note: 'Sold new-condition BrickLink guide value.',
    });
  }

  if (blDisplayable && num(row.bl_new_value)) {
    sources.push({
      id: 'bricklink_new',
      name: 'BrickLink',
      value: num(row.bl_new_value),
      condition: 'new',
      sample_count: num(row.bl_new_qty),
      last_updated: blCachedAt,
      freshness: blFreshness('bl_new_value'),
      reliability: method === 'market' ? 'primary' : 'corroborating',
      note: 'Sold new-condition BrickLink guide value.',
    });
  }

  if (blDisplayable && num(row.used_value)) {
    sources.push({
      id: 'bricklink_used',
      name: 'Used market',
      value: num(row.used_value),
      condition: 'used',
      sample_count: num(row.bl_used_qty),
      last_updated: blCachedAt,
      freshness: blFreshness('used_value'),
      reliability: 'corroborating',
      note: 'Used-condition market comparison.',
    });
  }

  const ebayNew = num(row.ebay_new_value);
  const legacyEbay = !ebayNew ? num(row.ebay_value) : null;
  if (ebayNew || legacyEbay) {
    const legacy = !ebayNew && !!legacyEbay;
    sources.push({
      id: legacy ? 'ebay_legacy' : 'ebay_sold_new',
      name: legacy ? 'Legacy eBay' : 'eBay sold new',
      value: ebayNew || legacyEbay,
      condition: 'new',
      sample_count: legacy ? null : num(row.ebay_new_qty),
      last_updated: legacy
        ? text(row.ebay_cached_at) || cachedAt
        : text(row.ebay_new_last_sold) || text(row.ebay_new_cached_at) || cachedAt,
      freshness: legacy
        ? sourceFreshness(row, 'ebay_cached_at', 'ebay_value')
        : sourceFreshness(row, 'ebay_new_cached_at', 'ebay_new_value'),
      reliability: (method === 'ebay_rss' || method === 'ebay_sold') ? 'primary' : 'corroborating',
      note: legacy
        ? 'Older single eBay value kept until sold comps refresh.'
        : 'US/USD sold-listing median for new or sealed condition.',
    });
  }

  if (num(row.ebay_used_value)) {
    sources.push({
      id: 'ebay_sold_used',
      name: 'eBay sold used',
      value: num(row.ebay_used_value),
      condition: 'used',
      sample_count: num(row.ebay_used_qty),
      last_updated: text(row.ebay_used_last_sold) || text(row.ebay_used_cached_at) || cachedAt,
      freshness: sourceFreshness(row, 'ebay_used_cached_at', 'ebay_used_value'),
      reliability: 'corroborating',
      note: 'US/USD sold-listing median for used condition.',
    });
  }

  // Only an ask that is plausible for this set is shown; a keyword search that
  // mostly matched accessories (LED kits, stands) is not this set's price.
  const plausibleAsk = plausibleAskValue(row);
  if (plausibleAsk) {
    sources.push({
      id: 'ebay_ask',
      name: 'eBay asking',
      value: plausibleAsk,
      condition: 'new',
      sample_count: num(row.ebay_ask_qty),
      last_updated: text(row.ebay_ask_cached_at) || cachedAt,
      freshness: sourceFreshness(row, 'ebay_ask_cached_at', 'ebay_ask_value'),
      reliability: 'corroborating',
      note: 'Median asking price of current eBay listings — not sold prices.',
    });
  }

  // StockX was retired 2026-10-13 (scraped without a display licence, and its
  // lowest asks ran >25% above BrickLink sold for two thirds of sets). Stored
  // stockx_ask values are no longer listed; see RETIRED_PRICING_SOURCES.


  if (method === 'ai' && num(row.current_value)) {
    sources.push({
      id: 'ai_estimate',
      name: 'AI estimate',
      value: num(row.current_value),
      condition: 'estimate',
      sample_count: null,
      last_updated: cachedAt,
      freshness: marketFreshness(row),
      reliability: 'fallback',
      note: 'Fallback estimate used when market sources were unavailable.',
    });
  }

  if ((method === 'formula_bulk' || method === 'local') && num(row.current_value)) {
    sources.push({
      id: 'formula',
      name: 'Formula estimate',
      value: num(row.current_value),
      condition: 'estimate',
      sample_count: null,
      last_updated: cachedAt,
      freshness: marketFreshness(row),
      reliability: 'fallback',
      note: 'Rule-based catalog estimate until market pricing refreshes.',
    });
  }

  if (displayRetail(row)) {
    sources.push({
      id: 'retail',
      name: 'Retail MSRP',
      value: displayRetail(row),
      condition: 'retail',
      sample_count: null,
      last_updated: null,
      freshness: 'fresh',
      reliability: 'corroborating',
      note: 'Original retail price where known.',
    });
  }

  return sources;
}

export function marketConfidence(row: Record<string, unknown>, sources = buildMarketSources(row)): MarketConfidence {
  const method = String(row.valuation_method || '');
  const primaryId = primaryValueSource(row);
  const fresh = sources.find((source) => source.id === primaryId && source.value)?.freshness
    ?? marketFreshness(row);
  if (fresh === 'missing') return 'estimated';
  if (method === 'formula_bulk' || method === 'local') return 'estimated';
  if (method === 'ai') return fresh === 'fresh' ? 'low' : 'estimated';

  const hasEbay = sources.some(s => (s.id === 'ebay_sold_new' || s.id === 'ebay_sold_used' || s.id === 'ebay_legacy') && s.value);
  // Read from the RAW columns, not the display-gated source list: the 24h
  // BrickLink display gate must not silently move confidence tiers. Whether we
  // may re-publish the figures and how strong the evidence is are two separate
  // questions.
  const hasBrickLink = !!num(row.bl_new_value);
  const hasLots = Number(row.bl_new_qty || 0) >= 5 || Number(row.bl_used_qty || 0) >= 3;
  const isFresh = fresh === 'fresh';

  if (method === 'brickeconomy' && isFresh && (hasBrickLink || hasEbay)) return 'high';
  if (method === 'market' && isFresh && hasLots && hasEbay) return 'high';
  // Sold-comp methods carry their own market evidence; a BrickEconomy scrape
  // is "medium" only when something independent corroborates it — a lone
  // scraped figure must read as low so the UI never badges it "Market price".
  if ((method === 'market' || method === 'ebay_rss' || method === 'ebay_sold') && fresh !== 'expired') return 'medium';
  if (method === 'brickeconomy' && fresh !== 'expired') {
    return (hasBrickLink || hasEbay) ? 'medium' : 'low';
  }
  return 'low';
}

export function primaryValueSource(row: Record<string, unknown>): string {
  switch (String(row.valuation_method || '')) {
    // While the source is off, the headline is our own blend, not its figure.
    case 'brickeconomy': return brickEconomyOn() ? 'brickeconomy' : 'derived_market';
    // Naming BrickLink as the primary source is itself a display claim, so it
    // follows the same 24h window as the source list. Outside it the value is
    // reported as our own derived market estimate.
    case 'market': return bricklinkDisplayable(row) ? 'bricklink_new' : 'derived_market';
    case 'ebay_rss': return 'ebay_legacy';
    case 'ebay_sold': return 'ebay_sold_new';
    case 'ai': return 'ai_estimate';
    case 'formula_bulk': return 'formula';
    default: return 'unknown';
  }
}

export function valuationExplanation(row: Record<string, unknown>, confidence: MarketConfidence, freshness: MarketFreshness): string {
  const method = String(row.valuation_method || '');
  const prefix = confidence === 'high'
    ? 'High confidence'
    : confidence === 'medium'
      ? 'Medium confidence'
      : confidence === 'low'
        ? 'Low confidence'
        : 'Estimated';
  const stale = freshness === 'expired' ? ' The value is due for refresh.' : freshness === 'stale' ? ' The value is older than 60 days.' : '';
  const blNamed = bricklinkDisplayable(row);
  if (method === 'brickeconomy' && !brickEconomyOn()) {
    return `${prefix}: our own blended market estimate from sold comps, marketplace guides and similar sets.${stale}`;
  }
  if (method === 'brickeconomy') {
    return blNamed
      ? `${prefix}: a modeled market guide is primary, with BrickLink/eBay used when available.${stale}`
      : `${prefix}: a modeled market guide is primary, with sold comps and marketplace guides used when available.${stale}`;
  }
  if (method === 'market') {
    return blNamed
      ? `${prefix}: BrickLink sold data is primary, with eBay used as a cross-check.${stale}`
      : `${prefix}: our own blended market estimate from sold comps and marketplace guides.${stale}`;
  }
  if (method === 'ebay_rss') return `${prefix}: legacy eBay completed-listing data is the current fallback source until sold comps refresh.${stale}`;
  if (method === 'ebay_sold') return `${prefix}: eBay US/USD sold comps are the current fallback source.${stale}`;
  if (method === 'ai') return `${prefix}: AI estimated this value because market sources were unavailable.${stale}`;
  return `${prefix}: formula valuation is used until a market refresh completes.${stale}`;
}

// ---------------------------------------------------------------------------
// Valuation v2 — multi-source blended fair value (new condition)
// ---------------------------------------------------------------------------
export interface BlendedValue {
  value: number | null;
  low: number | null;
  high: number | null;
  confidence: MarketConfidence | null;
  basis: { id: string; name: string; value: number; weight: number }[];
  // Source-anonymized plain-language note when signals materially disagree or the
  // value moved sharply off its own recent trend (per the B1 convention — never
  // names a provider). null when there's nothing noteworthy to explain.
  note: string | null;
}

// Trailing price-history summary the blend consults so a value that has jumped
// off its own recent trend can't read as trustworthy. Supplied by the caller
// (async DB read) so blendMarketValue stays pure and testable.
export interface BlendHistory {
  recentMedian: number | null;
  points: number;
  days?: number;
  firstValue?: number | null;
  lastValue?: number | null;
}

// Admin-tunable per-source weight multipliers (default 1.0 = unchanged). Set
// from the DB source-config at the start of a blend pass (lib/source-config.ts).
const sourceWeightMultipliers: Record<string, number> = {};
// Direct library callers (tests/jobs) see the v3 result. HTTP requests always
// set the deployed rollout percentage in middleware before any route runs.
let pricingV3ReadPercent = 100;

export function setPricingV3ReadPercent(value: unknown): void {
  const parsed = Number(value);
  pricingV3ReadPercent = Number.isFinite(parsed) ? Math.min(100, Math.max(0, Math.floor(parsed))) : 0;
}

export function pricingV3ReadEnabled(setNum: unknown, percent = pricingV3ReadPercent): boolean {
  const bounded = Math.min(100, Math.max(0, Math.floor(Number(percent) || 0)));
  if (bounded <= 0) return false;
  if (bounded >= 100) return true;
  let hash = 2166136261;
  for (const char of String(setNum || '')) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 100 < bounded;
}

export interface HoldingValuationRow {
  set_num?: unknown;
  condition?: unknown;
  current_value?: unknown;
  blended_value?: unknown;
  used_value?: unknown;
  ebay_used_value?: unknown;
  pc_new_value?: unknown;
  pc_complete_value?: unknown;
  v3_new_fair?: unknown;
  v3_used_fair?: unknown;
  bl_new_value?: unknown;
  bl_new_qty?: unknown;
  /** From holdingBasisColumns(): the used estimate and the no-basis check. */
  year?: unknown;
  pieces?: unknown;
  theme?: unknown;
  retail_price?: unknown;
  brickset_msrp?: unknown;
  valuation_method?: unknown;
}

/** An OPENED copy (condition 'new': box open, not built) is capped at
 *  BrickLink's new-sale average when BrickLink has new sales; otherwise it
 *  keeps the sealed value. Mirrors openedCopyValue() in public/js/lib/pure.js. */
export function openedHoldingValue(row: { condition?: unknown; bl_new_value?: unknown; bl_new_qty?: unknown }, sealed: number): number {
  if (row.condition !== 'new') return sealed;
  const bl = num(row.bl_new_value);
  if (!bl || !(Number(row.bl_new_qty) > 0)) return sealed;
  return sealed > 0 ? Math.min(sealed, bl) : bl;
}

/** One rollout-aware value chain shared by collection, profile and snapshots. */
export function holdingValueForRollout(
  row: HoldingValuationRow,
  percent = pricingV3ReadPercent,
): number {
  // No sales and a swinging estimate: the holding counts as unpriced.
  if (isValueWithheld(row.set_num) || isTrivialEstimate(row)) return 0;
  const legacyNew = num(row.blended_value) || (isBaselessEstimate(row) || isRetiredEstimate(row) ? null : num(row.current_value)) || 0;
  const usedEstimate = (sealed: number) => Math.round(sealed * usedToSealedRatio(row.year) * 100) / 100;
  const legacyUsed = num(row.ebay_used_value) || num(row.used_value) || usedEstimate(legacyNew);
  const isUsed = String(row.condition || '').startsWith('used');
  const quarantineOverride = !!(num(row.pc_new_value) || num(row.pc_complete_value));
  if (!pricingV3ReadEnabled(row.set_num, percent) && !quarantineOverride) {
    return isUsed ? legacyUsed : openedHoldingValue(row, legacyNew);
  }

  if (!isUsed) return openedHoldingValue(row, num(row.v3_new_fair) || legacyNew);
  // With an engine state but no used value, the engine judged the raw used
  // figures too thin (or their source is switched off): do not bring them back.
  return num(row.v3_used_fair) || (num(row.v3_new_fair) ? usedEstimate(num(row.v3_new_fair)!) : legacyUsed);
}
export function setSourceWeightMultipliers(m: Record<string, number>): void {
  for (const k of Object.keys(sourceWeightMultipliers)) delete sourceWeightMultipliers[k];
  for (const [k, v] of Object.entries(m)) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) sourceWeightMultipliers[k] = n;
  }
}
// BrickEconomy's own forecast and value may only seed the "external" growth
// scenario while that source is enabled (it is retired in production).
// Fail-CLOSED: the data is unlicensed for display (legal review 2026-11-08),
// so an isolate that never loaded the source config (a failed settings read,
// a code path that skipped applySourceConfig) must treat it as off, not on.
export const brickEconomyOn = (): boolean => (sourceWeightMultipliers.brickeconomy ?? 0) > 0;
export function resetSourceWeightMultipliers(): void {
  for (const k of Object.keys(sourceWeightMultipliers)) delete sourceWeightMultipliers[k];
}

/** Providers retired from the pricing engine. Their signals are filtered out at
 *  read time so residual rows can never influence a valuation. */
export const RETIRED_PRICING_SOURCES: readonly string[] = ['brickpicker', 'brickowl', 'stockx'];
/** Exact source names exempt from RETIRED_PRICING_SOURCES. Brick Owl returned
 *  under licence on 2026-12-28 (jobs/brickowl-prices.ts) as `brickowl_history`;
 *  rows from the 2026 integration retired on 2026-09-25 stay filtered out. */
export const RELICENSED_PRICING_SOURCES: readonly string[] = ['brickowl_history'];

function isRetiredSignal(signal: { source: string; provider_family?: string }): boolean {
  const source = signal.source.toLowerCase();
  if (RELICENSED_PRICING_SOURCES.includes(source)) return false;
  return RETIRED_PRICING_SOURCES.some((retired) =>
    signal.provider_family?.toLowerCase() === retired || source.startsWith(retired));
}

function sourceOwner(signal: PricingSignal): string {
  if (signal.source.startsWith('bricklink')) return 'bricklink';
  if (signal.source.startsWith('ebay')) return 'ebay';
  if (signal.source.startsWith('brickeconomy')) return 'brickeconomy';
  if (signal.source.startsWith('pricecharting')) return 'pricecharting';
  if (signal.source.startsWith('brickowl')) return 'brickowl';
  if (signal.source.startsWith('stockx')) return 'stockx';
  return signal.source;
}

/** Aggregate metadata only: source_item_id is a product/catalog ID, never a
 * transaction ID. Callers scope signals to one set. We can remove exact repeated
 * aggregates, not detect shared individual sales across providers or aggregates.
 */
export type MarketPricingSignal = PricingSignal & { source_item_id?: string | null };

export function deduplicatePricingSignals(signals: MarketPricingSignal[]): MarketPricingSignal[] {
  const unique = new Map<string, MarketPricingSignal>();
  for (const signal of signals) {
    // Preserve every eligibility/weight input, including completeness flags and
    // checked_at (which affects freshness). Different products, observation dates,
    // sources, sample sizes or bounds are not proven copies of an aggregate.
    const key = JSON.stringify([
      signal.provider_family, signal.condition, signal.signal_type,
      signal.currency, signal.value, signal.low ?? null, signal.high ?? null,
      signal.sample_count ?? null, signal.sales_volume ?? null,
      signal.source_observed_at ?? null, signal.match_status,
      [...(signal.flags || [])].sort(), signal.trust_multiplier ?? 1,
    ]);
    if (!unique.has(key)) unique.set(key, signal);
  }
  return [...unique.values()];
}

/** Preserve the existing valuation/bands, but do not publish pooled sample counts
 * as independent evidence. Per-family sample counts remain available in basis;
 * independent_family_count is the effective number of independent opinions.
 */
export function valueMarketSignals(
  condition: PricingSignal['condition'],
  signals: MarketPricingSignal[],
  history?: BlendHistory,
): ValuationStateV3 {
  // Preserve sample_count; family independence has its own explicit field.
  const active = signals.filter((signal) => !isRetiredSignal(signal));
  return valueSignalsV3(condition, deduplicatePricingSignals(active), history);
}

export function effectiveSignals(row: Record<string, unknown>, extraSignals: MarketPricingSignal[] = []): MarketPricingSignal[] {
  return [...legacySignalsFor(row), ...extraSignals]
    // weight 0 (or the enabled:false → 0 kill switch in applySourceConfig) is a
    // hard exclusion, not just a very small weight — a weighted median with a
    // near-zero-but-present point could still pick it in some distributions.
    .filter((signal) => {
      const owner = sourceOwner(signal);
      // BrickEconomy only with an explicit positive weight (see brickEconomyOn).
      if (owner === 'brickeconomy') return brickEconomyOn();
      const multiplier = sourceWeightMultipliers[owner];
      return multiplier == null || multiplier > 0;
    })
    // Anything above 0 is a genuine scaling factor, not just on/off — attach
    // it so valuation-v3's weighting actually uses the configured trust level
    // instead of treating every non-zero weight as equivalent to 1.
    .map((signal) => {
      const multiplier = sourceWeightMultipliers[sourceOwner(signal)];
      return multiplier == null || multiplier === 1 ? signal : { ...signal, trust_multiplier: multiplier };
    });
}

function computeV3State(
  row: Record<string, unknown>,
  condition: 'new_sealed' | 'used_complete' | 'loose',
  history?: BlendHistory,
  extraSignals: PricingSignal[] = [],
): ValuationStateV3 {
  return valueMarketSignals(condition, effectiveSignals(row, extraSignals), history);
}

/**
 * Blend the available NEW-condition market signals into one fair value with a
 * confidence band. Sold comps (BrickLink, eBay) weigh highest, then a modeled
 * value, then live listings. A haircut eBay *asking* price is used only as a
 * soft fallback when none of those exist. Used, retail, and AI/formula
 * estimates are excluded.
 *
 * Accuracy guards (valuation v2.1):
 *  - Outlier rejection: with >=3 points, drop anything beyond [0.4, 2.5]x the
 *    median; with exactly 2 points (no median to anchor on) a gross >2.5x
 *    divergence across DIFFERENT reliability tiers resolves to the more
 *    trustworthy tier, so one bad listing/scrape can't drag the value halfway
 *    to a wrong number.
 *  - Confidence calibration: "high" is earned only when >=2 fresh sold comps
 *    actually corroborate (within ~40%); fresh comps that disagree materially
 *    are demoted to medium, and grossly (>2.2x) to low. Corroboration, not mere
 *    presence, drives the grade.
 *
 * Pure + read-side: it never writes and never mutates current_value.
 */
export function blendMarketValue(row: Record<string, unknown>, history?: BlendHistory): BlendedValue {
  const v3 = computeV3State(row, 'new_sealed', history);
  const v3Note = v3.flags.includes('history_anomaly')
    ? 'This value moved sharply away from its recent trend and is shown at low confidence until independent sales confirm it.'
    : v3.flags.includes('source_conflict')
      ? 'Market signals disagree materially; use the likely range rather than the headline alone.'
      : v3.flags.includes('identity_unverified')
        ? 'One or more source matches are quarantined and excluded from this value.'
        : null;
  return {
    value: v3.fair_value,
    low: v3.low,
    high: v3.high,
    confidence: v3.fair_value ? v3.confidence : null,
    basis: v3.basis.map((family) => ({
      id: family.provider_family,
      name: family.provider_family,
      value: family.value,
      weight: family.signal_type === 'sold' ? 1 : family.signal_type === 'modeled' ? 0.65 : 0.35,
    })),
    note: v3Note,
  };
}

// ---------------------------------------------------------------------------
// Deal signal (E3a) — buy / fair / premium from signals we already collect.
// ---------------------------------------------------------------------------
export type DealVerdict = 'buy' | 'fair' | 'premium';
export interface DealSignal {
  signal: DealVerdict | null;          // null when we can't responsibly assess
  available_price: number | null;       // cheapest price you can actually pay now
  available_channel: 'retail' | 'resale' | null; // INTERNAL — UI must stay source/channel-anonymized per B1
  available_merchant: string | null;    // named buy destination (e.g. "Target") when the cheapest channel is a live pricesAPI retail offer; null for anonymized channels
  discount_pct: number | null;          // % the available price sits below market (positive = below = good)
  strong: boolean;                       // extra conviction (below value AND about to retire)
  reason: string;                        // plain-language, no source names
}

// A buyable price this far below (above) the market value flips the verdict to
// buy (premium). Inside the band it reads "fair". 10% keeps noise from flipping
// the call while still catching genuine deals.
const DEAL_BUY_THRESHOLD = 0.10;
const DEAL_PREMIUM_THRESHOLD = 0.10;
const DEAL_MAX_CREDIBLE_DISCOUNT = 0.6;
const LEGO_STOCK_MAX_AGE_MS = 30 * 86_400_000;
// Sellers ask above what sells, so a median ask this far under the sold price
// means the listings are parts or incomplete copies, not a bargain.
const DEAL_MAX_CREDIBLE_RESALE_DISCOUNT = 0.35;

/**
 * Compare the authoritative market value against the cheapest price the user
 * could actually pay right now — the live retail price when the set is in stock
 * at retail, otherwise the current resale asking price — and call it buy / fair
 * / premium. A set selling below value that is also about to retire is a
 * "strong" buy (limited window).
 *
 * Only fires against a real market blend at medium+ confidence: a directional
 * buy/premium call on an estimated or thinly-supported value would be noise, so
 * those return a null signal. Pure + read-side; never names a source to users.
 */
export function computeDealSignal(
  row: Record<string, unknown>,
  market: { value: number | null; confidence: MarketConfidence | null },
): DealSignal {
  const none: DealSignal = { signal: null, available_price: null, available_channel: null, available_merchant: null, discount_pct: null, strong: false, reason: '' };
  const mv = market.value;
  if (!mv || mv <= 0) return none;
  // Need a corroborated value to judge a deal against — skip estimated/low.
  if (market.confidence !== 'high' && market.confidence !== 'medium') return none;

  // Cheapest retail channel right now: lego.com (when in stock) vs the cheapest
  // live pricesAPI merchant offer (when in stock). lego.com is unnamed; a
  // pricesAPI offer carries its merchant so the UI can show a buy destination.
  const legoRetail = legoStorePrice(row);
  const paInStock = Number(row.pa_in_stock) === 1;
  const paOffer = paInStock ? num(row.pa_lowest_offer) : null;
  const paMerchant = paInStock && typeof row.pa_best_merchant === 'string' ? row.pa_best_merchant : null;
  let retail: number | null = null;
  let retailMerchant: string | null = null;
  if (legoRetail != null && (paOffer == null || legoRetail <= paOffer)) { retail = legoRetail; retailMerchant = null; }
  else if (paOffer != null) { retail = paOffer; retailMerchant = paMerchant; }

  // …vs current resale asking; take the lower across retail and resale. Only
  // a plausible ask counts: accessory listings quoting the set number once
  // produced "selling 96% below market" buy calls on sets nobody sells cheap.
  const ask = plausibleAskValue(row);
  let availablePrice: number | null = null;
  let channel: 'retail' | 'resale' | null = null;
  let merchant: string | null = null;
  if (retail != null && (ask == null || retail <= ask)) { availablePrice = retail; channel = 'retail'; merchant = retailMerchant; }
  else if (ask != null) { availablePrice = ask; channel = 'resale'; merchant = null; }
  if (availablePrice == null) return none;

  const discount = (mv - availablePrice) / mv;          // >0 → below market
  // A buyable price under ~40% of a corroborated market value is a data
  // mismatch (wrong item, stale value), not a deal — never badge or alert it.
  if (discount > (channel === 'resale' ? DEAL_MAX_CREDIBLE_RESALE_DISCOUNT : DEAL_MAX_CREDIBLE_DISCOUNT)) return none;
  const discountPct = Math.round(discount * 1000) / 10; // one decimal
  const retiring = Number(row.retirement_risk_score) >= 70 || !!row.lego_retiring_soon;

  let signal: DealVerdict;
  if (discount >= DEAL_BUY_THRESHOLD) signal = 'buy';
  else if (discount <= -DEAL_PREMIUM_THRESHOLD) signal = 'premium';
  else signal = 'fair';

  const strong = signal === 'buy' && retiring;
  const absPct = Math.abs(discountPct);
  let reason: string;
  if (signal === 'buy') {
    reason = channel === 'retail'
      ? `Available at retail about ${absPct}% below its market value.`
      : `Selling about ${absPct}% below its market value.`;
    if (strong) reason += ' Retiring soon — limited buying window.';
  } else if (signal === 'premium') {
    reason = channel === 'retail'
      ? 'Currently priced above its market value.'
      : 'Asking prices sit above its market value.';
  } else {
    reason = 'Priced in line with its market value.';
  }

  return { signal, available_price: availablePrice, available_channel: channel, available_merchant: merchant, discount_pct: discountPct, strong, reason };
}

// Minimum quantity-weighted price coverage before a part-out value is shown.
// A figure built from <90% of a set's pieces understates badly, so withhold it.
const PART_OUT_MIN_COVERAGE = 0.9;

/**
 * The only outside growth scenario buildForecastV3 may rebase: BrickEconomy's
 * own forecast, and only while that source is switched on (off in production).
 * The legacy forecast_2y/forecast_5y columns are NOT one: the valuation jobs
 * fill them with value x 1.10^2 (still sold) or x 1.15^2 (retired), a fixed
 * rule rather than a forecast, so reading them as "external" would dress that
 * rule up as a market projection.
 */
export function externalForecastInput(row: Record<string, unknown>): {
  twoYear: number | null; fiveYear: number | null; sourceBaseline: number | null; asOf: string | null;
} | undefined {
  if (!brickEconomyOn()) return undefined;
  return {
    twoYear: num(row.be_forecast_2y),
    fiveYear: num(row.be_forecast_5y),
    sourceBaseline: num(row.be_value_new),
    asOf: text(row.be_cached_at),
  };
}

/** A 2-year projection that is real (history-based, or an enabled external
 *  scenario), else null. Everything that shows or ranks by "upside" reads this. */
export function realForecastBase(forecast: { status?: string; base?: number | null } | null | undefined): number | null {
  if (!forecast || (forecast.status !== 'ready' && forecast.status !== 'external')) return null;
  return num(forecast.base);
}

/** A row whose stored headline (current_value) is a BrickEconomy figure while
 *  that source is off: the number must not reach a surface. */
export function isRetiredBrickEconomyHeadline(row: Record<string, unknown>): boolean {
  return String(row.valuation_method || '') === 'brickeconomy' && !brickEconomyOn();
}

/** The retail a surface may show: Brickset MSRP or LEGO.com's announced price
 *  over the catalog import's piece-count placeholder, which is never shown
 *  ($11.00 on a $169.99 wall-art set, 2026-12-07). */
export function displayRetail(row: Record<string, unknown>): number | null {
  const rrp = num(row.retail_price);
  if (!rrp) return null;
  if (!isSynthesizedRetail(row)) return rrp;
  return num(row.brickset_msrp) || num(row.upcoming_price) || null;
}

/**
 * What LEGO.com charges for the set today, or null when nobody can buy it there.
 * Without a Brickset MSRP the stored figure is a gift-with-purchase's declared
 * value (Fruit Store 40684, "$19.99": 46 of the 118 retail "buy" badges on
 * 2026-12-26) or the import placeholder. A stock check older than a month proves
 * nothing about today.
 */
function legoStorePrice(row: Record<string, unknown>): number | null {
  if (Number(row.lego_in_stock) !== 1 || !num(row.brickset_msrp)) return null;
  if (Date.parse(String(row.lego_checked_at || '')) < Date.now() - LEGO_STOCK_MAX_AGE_MS) return null;
  return displayRetail(row);
}

export function enrichSetRecord<T extends Record<string, unknown>>(row: T, history?: BlendHistory): T {
  let enriched = enrichSetRecordInner(row, history);
  // Display only: pricing above still reads the stored row unchanged.
  if (num(row.retail_price) && isSynthesizedRetail(row)) {
    enriched = { ...enriched, retail_price: displayRetail(row) };
  }
  if (isValueWithheld(row.set_num)) return withholdSetValue(enriched);
  // Only a BrickEconomy scrape stands behind this set's number: show none.
  if (isRetiredBrickEconomyHeadline(row) && !num((enriched as Record<string, unknown>).market_value)) {
    return withholdSetValue(enriched, 'No market sales found yet, so no price is shown.');
  }
  if (isBaselessEstimate(row) && !num((enriched as Record<string, unknown>).market_value)) {
    const used = (enriched as { valuation?: { used?: { fair_value?: unknown } } }).valuation?.used?.fair_value;
    if (!num(used)) return withholdSetValue(enriched, 'No market sales and no real retail price, so no price is shown.');
    // Used copies sell, so that price stays; only the invented sealed one goes.
    enriched = { ...enriched, current_value: null };
  }
  if (isRetiredEstimate(row) && !num((enriched as Record<string, unknown>).market_value)) {
    const used = (enriched as { valuation?: { used?: { fair_value?: unknown } } }).valuation?.used?.fair_value;
    if (!num(used)) return withholdSetValue(enriched, 'No market sales found yet, so no price is shown.');
    enriched = { ...enriched, current_value: null };
  }
  if (isTrivialEstimate(row)) {
    const out = withholdSetValue(enriched, 'No market sales and no real retail price, so no price is shown.');
    if (isPlaceholderRetail(row)) (out as Record<string, unknown>).retail_price = null;
    return out;
  }
  return enriched;
}

/**
 * Strip every number a surface could show as this set's value, so the app
 * renders its existing "no market price" state. See lib/value-withheld.ts.
 */
function withholdSetValue<T extends Record<string, unknown>>(
  out: T,
  note = 'No market sales found and the estimate is unreliable, so no price is shown.',
): T {
  const o = out as Record<string, unknown>;
  for (const key of [
    'current_value', 'blended_value', 'blended_low', 'blended_high',
    'market_value', 'market_value_low', 'market_value_high', 'market_value_confidence',
    'forecast_2y', 'forecast_5y', 'deal_signal', 'deal_discount_pct', 'deal_strong',
  ]) o[key] = null;
  o.market_value_basis = [];
  o.market_value_note = note;
  o.value_withheld = true;
  const valuation = o.valuation as Record<string, unknown> | undefined;
  if (valuation && typeof valuation === 'object') {
    const blank = (state: unknown) => (state && typeof state === 'object'
      ? { ...(state as Record<string, unknown>), fair_value: null, low: null, high: null }
      : state);
    o.valuation = { ...valuation, new: blank(valuation.new), used: blank(valuation.used), forecast: null };
  }
  return out;
}

function enrichSetRecordInner<T extends Record<string, unknown>>(row: T, history?: BlendHistory): T {
  const sources = buildMarketSources(row);
  // Per-source refresh jobs update their own timestamps without necessarily
  // rewriting the legacy valuation_expires_at column. Trust the selected
  // primary source's freshness first so a fresh BrickEconomy/BrickLink value
  // is not mislabeled expired because an older aggregate deadline remained.
  const primaryId = primaryValueSource(row);
  const freshness = sources.find((source) => source.id === primaryId && source.value)?.freshness
    ?? marketFreshness(row);
  const storedNew = row.__valuation_new as ValuationStateV3 | undefined;
  const storedUsed = row.__valuation_used as ValuationStateV3 | undefined;
  const { newState, usedState } = reconcileConditions(
    storedNew?.model_version === 'v3' ? storedNew : computeV3State(row, 'new_sealed', history),
    storedUsed?.model_version === 'v3' ? storedUsed : computeV3State(row, 'used_complete'),
    row.year,
  );
  const rolloutReadEnabled = pricingV3ReadEnabled(row.set_num);
  const quarantineOverride = !!(
    newState.fair_value && (num(row.pc_new_value) || num(row.pc_complete_value))
  );
  const v3ReadEnabled = rolloutReadEnabled || quarantineOverride;
  const publicBasis = (basis: ValuationStateV3['basis']) => bricklinkDisplayable(row)
    ? basis
    : basis.filter(family => family.provider_family !== 'bricklink');
  const sourceBasis = publicBasis(newState.basis);
  const publicNewState = bricklinkDisplayable(row)
    ? newState
    : { ...newState, basis: sourceBasis };
  const publicUsedState = bricklinkDisplayable(row)
    ? usedState
    : { ...usedState, basis: publicBasis(usedState.basis) };
  const beHeadline = isRetiredBrickEconomyHeadline(row);
  const legacyValue = num(row.blended_value) || (beHeadline ? null : num(row.current_value));
  const legacyConfidence = String(row.blended_confidence || '') as MarketConfidence;
  const confidence = v3ReadEnabled && newState.fair_value
    ? publicNewState.confidence
    : legacyConfidence || marketConfidence(row, sources);
  const blend: BlendedValue = {
    value: publicNewState.fair_value,
    low: publicNewState.low,
    high: publicNewState.high,
    confidence: publicNewState.fair_value ? publicNewState.confidence : null,
    basis: publicNewState.basis.map(family => ({ id: family.provider_family, name: family.provider_family, value: family.value, weight: family.signal_type === 'sold' ? 1 : 0.5 })),
    note: publicNewState.flags.includes('source_conflict') ? 'Market signals disagree materially; use the likely range rather than the headline alone.' : null,
  };
  const publicBlend: BlendedValue = v3ReadEnabled
    ? blend
    : {
        value: legacyValue,
        low: num(row.blended_low),
        high: num(row.blended_high),
        confidence: legacyConfidence || (legacyValue ? marketConfidence(row, sources) : null),
        basis: [],
        note: null,
      };
  const deal = computeDealSignal(row, { value: blend.value, confidence: blend.confidence });
  // Part-out (E1): expose the stored sum-of-parts value only when coverage is
  // high enough to be trustworthy; always expose coverage so the UI can explain.
  const partOutCoverage = Number(row.part_out_coverage);
  const partOutValue = num(row.part_out_value);
  const storedForecast = row.__valuation_forecast as ReturnType<typeof buildForecastV3> | undefined;
  const forecast = storedForecast || buildForecastV3(newState, history, externalForecastInput(row));
  const acquisitionPrice = num(row.pa_lowest_offer)
    || legoStorePrice(row);
  const retailOffer = row.__retail_offer as Record<string, unknown> | undefined;
  const publicRow = { ...row } as Record<string, unknown>;
  delete publicRow.__valuation_new;
  delete publicRow.__valuation_used;
  delete publicRow.__valuation_forecast;
  delete publicRow.__retail_offer;
  delete publicRow.__pricecharting_item_id;
  for (const key of Object.keys(publicRow)) if (key.startsWith('v3_')) delete publicRow[key];
  // The 24h BrickLink display gate has to hold on the PAYLOAD, not just in
  // market_sources: the detail endpoint SELECT *s the row, so the raw guide
  // columns would reach the client and the frontend's fallback source list
  // would re-render them anyway. Outside the window they are removed here.
  if (!bricklinkDisplayable(row)) {
    for (const key of ['bl_new_value', 'bl_new_min', 'bl_new_max', 'bl_new_qty',
      'bl_used_min', 'bl_used_max', 'bl_used_qty', 'bl_cached_at', 'used_value']) {
      delete publicRow[key];
    }
  }
  // Same boundary for the provider-native PriceCharting price columns. Its
  // permission covers ATTRIBUTED estimates carrying a direct product link, and
  // none of the frontend reads these — the blend reads them server-side before
  // this point, and what ships instead is the attributed path
  // (pricecharting_item_id + pricecharting_contributes + the market_sources entry).
  for (const key of ['pc_new_value', 'pc_complete_value', 'pc_loose_value', 'pc_cached_at', 'pc_id']) {
    delete publicRow[key];
  }
  // BrickEconomy figures are unlicensed and switched off: no client gets them.
  for (const key of Object.keys(publicRow)) if (key.startsWith('be_')) delete publicRow[key];
  // current_value on a BrickEconomy-headed row is the scrape itself; every
  // client fallback (wishlist targets, scanner, flip calc) reads it, so it
  // carries our own fair value instead. The legacy forecast columns are a
  // fixed growth rule or BrickEconomy's forecast; only a real projection ships.
  if (beHeadline) publicRow.current_value = publicNewState.fair_value ?? num(row.blended_value);
  publicRow.forecast_2y = realForecastBase(forecast);
  publicRow.forecast_5y = null;
  return {
    ...publicRow,
    market_sources: sources,
    primary_value_source: primaryId,
    confidence,
    freshness,
    valuation_explanation: valuationExplanation(row, confidence, freshness),
    // Valuation v2 (additive; current_value is unchanged).
    market_value: publicBlend.value,
    market_value_low: publicBlend.low,
    market_value_high: publicBlend.high,
    market_value_confidence: publicBlend.confidence,
    market_value_basis: publicBlend.basis,
    market_value_note: publicBlend.note,
    // Pricing v3 contract. Legacy fields stay present during the dual-write
    // window, while every new surface reads one condition-aware object.
    valuation: {
      currency: 'USD',
      model_version: 'v3',
      read_enabled: v3ReadEnabled,
      read_reason: quarantineOverride ? 'pricecharting_quarantine' : (rolloutReadEnabled ? 'rollout' : 'legacy'),
      rollout_percent: pricingV3ReadPercent,
      as_of: newState.as_of,
      new: { ...publicNewState, independent_families: publicNewState.independent_family_count },
      used: { ...publicUsedState, independent_families: publicUsedState.independent_family_count },
      forecast,
      acquisition: {
        market: String(retailOffer?.market || row.pa_market || 'FR').toUpperCase(),
        currency: String(retailOffer?.currency || 'USD').toUpperCase(),
        msrp: num(retailOffer?.msrp) || num(row.brickset_msrp) || displayRetail(row),
        item_price: num(retailOffer?.item_price) || acquisitionPrice,
        delivered_price: num(retailOffer?.delivered_price) || acquisitionPrice,
        merchant: text(retailOffer?.merchant) || text(row.pa_best_merchant),
        offer_count: Number(retailOffer?.offer_count || row.pa_offer_count || 0),
        lowest_90d: num(retailOffer?.lowest_90d),
        all_time_low: num(retailOffer?.all_time_low),
        deal_score: deal.signal,
        checked_at: text(retailOffer?.checked_at) || text(row.pa_cached_at) || text(row.lego_checked_at),
      },
      part_out: {
        value: partOutValue != null && Number.isFinite(partOutCoverage) && partOutCoverage >= PART_OUT_MIN_COVERAGE
          ? partOutValue
          : null,
        coverage: Number.isFinite(partOutCoverage) ? partOutCoverage : null,
        source_age: text(row.part_out_cached_at),
      },
    },
    // Deal signal v1 (E3a; additive, read-side).
    deal_signal: deal.signal,
    deal_available_price: deal.available_price,
    deal_available_channel: deal.available_channel,
    deal_available_merchant: deal.available_merchant,
    deal_discount_pct: deal.discount_pct,
    deal_strong: deal.strong,
    deal_reason: deal.reason,
    // Part-out value (E1; additive, read-side). Value gated on high coverage.
    part_out_value: partOutValue != null && Number.isFinite(partOutCoverage) && partOutCoverage >= PART_OUT_MIN_COVERAGE
      ? partOutValue
      : null,
    part_out_coverage: Number.isFinite(partOutCoverage) ? partOutCoverage : null,
    // Liquidity (PriceCharting yearly units sold). Additive, read-side; the UI
    // turns this into a "sells fast / slow" badge (Phase 3).
    sales_volume: (() => { const v = Number(row.pc_sales_volume); return Number.isFinite(v) && v > 0 ? Math.round(v) : null; })(),
    // Partner attribution (additive, read-side — never persisted, no pricing
    // impact). `pricecharting_contributes` is true only when some persisted
    // valuation basis entry lists a pricecharting* source, i.e. PriceCharting
    // actually contributed to the shown fair value. `pricecharting_item_id` is
    // ONLY the verified/manual numeric id from pricing_source_map (merged into
    // the detail row by sets.ts) — never a legacy:* id, never a guessed slug.
    pricecharting_contributes: (newState.basis.some(family =>
      family.sources.some(source => /^pricecharting(?:_|$)/.test(String(source))))) ||
      (usedState.basis.some(family =>
        family.sources.some(source => /^pricecharting(?:_|$)/.test(String(source))))),
    pricecharting_item_id: typeof row.__pricecharting_item_id === 'string' && /^\d+$/.test(row.__pricecharting_item_id) ? row.__pricecharting_item_id : null,
    // Brick Owl licence (2026-12-28): credit with a link wherever its prices, or
    // estimates based on them, show. True when its family is in either basis.
    brickowl_contributes: [...newState.basis, ...usedState.basis].some(family =>
      family.provider_family === 'brickowl' || family.sources.some(source => /^brickowl(?:_|$)/.test(String(source)))),
  } as unknown as T;
}

// ---------------------------------------------------------------------------
// Persisting the blend — Approach A (portfolio basis = blended market value).
// blendMarketValue() is pure/read-side; these helpers also store the result on
// lego_sets.blended_value so the SQL-side portfolio sums (profile stat, daily
// snapshots) and the collection total can COALESCE(blended_value, current_value)
// without re-running the JS blend. Both FAIL OPEN: a blend write must never
// break a price refresh, and they no-op gracefully if the column has not been
// migrated onto the database yet.
// ---------------------------------------------------------------------------

// Columns blendMarketValue() reads. Re-selected after a price write so the
// blend reflects the freshly stored signals (no fragile in-memory merge).
export const BLEND_INPUT_COLUMNS =
  // pieces + brickset_msrp + be_retail feed the BrickEconomy plausibility
  // quarantine in legacySignalsFor (independent anchors for an LLM-scraped
  // value; be_retail marks a retail_price as scrape-derived, not independent).
  // theme + year: recognise the placeholder retail, estimate used copies by age.
  'pieces, brickset_msrp, be_retail, theme, year, ' +
  'valuation_method, current_value, used_value, bl_new_value, bl_new_qty, bl_new_min, bl_new_max, ' +
  'bl_used_qty, bl_used_min, bl_used_max, bl_cached_at, ' +
  'ebay_new_value, ebay_new_qty, ebay_new_cached_at, ebay_new_last_sold, ' +
  'ebay_used_value, ebay_used_qty, ebay_used_cached_at, ebay_used_last_sold, ' +
  'be_value_new, be_value_used, be_cached_at, cached_at, ' +

  'ebay_ask_value, ebay_ask_qty, ebay_ask_cached_at, ' +
  'pc_new_value, pc_complete_value, pc_cached_at, ' +
  // Extra inputs the deal signal needs (persisted alongside blended_value so the
  // catalog deal filter + deal alerts share one source of truth with the badge).
  'retail_price, lego_in_stock, lego_checked_at, retirement_risk_score, lego_retiring_soon';

// Extended market inputs that live in the set_market_ext side table (lego_sets is
// at D1's 100-column ceiling). LEFT JOINed into the blend reads below so the deal
// signal (pa_*) and the used/liquidity blend inputs (pc_loose/sales-volume) share
// the same row the pure functions consume.
export const BLEND_EXT_COLUMNS =
  'pc_loose_value, pc_sales_volume, pa_retail_value, pa_lowest_offer, pa_in_stock, ' +
  'pa_best_merchant, pa_offer_count, pa_market, pa_cached_at, ' +
  // BrickLink fallbacks for sets with <5 sold lots (thin sold + current listings).
  'bl_thin_value, bl_thin_qty, bl_ask_value, bl_ask_qty, bl_fallback_cached_at, ' +
  // BricksVault value model estimate (jobs/train-value-model.ts).
  'model_value, model_cached_at, ' +
  // Real price anchors behind that estimate (hasNoRealRetail).
  'bs_retail_alt, bundle_value';
// Blend inputs that never leave the server: raw BrickLink figures with no 24h
// display clock. The catalog projection omits them and relies on the persisted
// v3 state, which the recompute rotation keeps current.
export const SERVER_ONLY_BLEND_COLUMNS: readonly string[] = [
  'bl_thin_value', 'bl_thin_qty', 'bl_ask_value', 'bl_ask_qty', 'bl_fallback_cached_at',
  'bs_retail_alt', 'bundle_value',
  // Not secret: the catalog projection is at D1's 100-column limit.
  'lego_checked_at',
];
const BLEND_FROM = 'lego_sets ls LEFT JOIN set_market_ext ext ON ext.set_num = ls.set_num';

// Compute the blended value AND the deal signal together, so the persisted
// deal_* columns are produced by the exact same computeDealSignal used for the
// read-time badge — no SQL re-implementation, no divergence.
/**
 * Corrected legacy `valuation_method` for a row, or null to leave it alone.
 *
 * valuation_method is USER-VISIBLE (portfolio-detail-market.js renders "Formula" /
 * "Estimated from set details" from it), but only the valuation job writes it — so a
 * set whose real market data arrived via another job (e.g. pricecharting) keeps
 * saying `formula_bulk` and is shown to users as an estimate even though we
 * hold actual sold comps. That understates our own data: ~40% of $500+ sets
 * were still labelled formula despite 94% of that tier having a sold source.
 *
 * Deliberately relabels ONLY on hard SOLD evidence:
 *  - a PriceCharting-only set gets no label invented, as no valuation_method value
 *    describes that source;
 *  - BrickEconomy is excluded on purpose. When BE is trusted the valuation job
 *    already writes `brickeconomy`, so a row that still says formula_bulk while
 *    carrying be_value_new is precisely one where BE was REJECTED as implausible
 *    and the formula was used instead. Relabelling those would credit a value we
 *    deliberately threw away (caught by the no-data-backoff test).
 */
export function correctedValuationMethod(row: Record<string, unknown>): string | null {
  const method = String(row.valuation_method || '');
  if (method !== 'formula_bulk' && method !== 'local') return null;
  if (num(row.bl_new_value)) return 'market';
  if (num(row.ebay_new_value)) return 'ebay_sold';
  return null;
}

function blendAndDealRow(row: Record<string, unknown>, history?: BlendHistory, extraSignals: PricingSignal[] = []): {
  blended: number | null; signal: string | null; pct: number | null; strong: number;
  confidence: string | null; low: number | null; high: number | null;
  method: string | null;
  newState: ValuationStateV3; usedState: ValuationStateV3;
} {
  const { newState, usedState } = reconcileConditions(
    computeV3State(row, 'new_sealed', history, extraSignals),
    computeV3State(row, 'used_complete', undefined, extraSignals),
    row.year,
  );
  const blend: BlendedValue = {
    value: newState.fair_value,
    low: newState.low,
    high: newState.high,
    confidence: newState.fair_value ? newState.confidence : null,
    basis: newState.basis.map(family => ({
      id: family.provider_family,
      name: family.provider_family,
      value: family.value,
      weight: family.signal_type === 'sold' ? 1 : family.signal_type === 'modeled' ? 0.65 : 0.35,
    })),
    note: null,
  };
  const deal = computeDealSignal(row, { value: blend.value, confidence: blend.confidence });
  return {
    blended: blend.value, signal: deal.signal, pct: deal.discount_pct, strong: deal.strong ? 1 : 0,
    confidence: blend.confidence, low: blend.low, high: blend.high,
    method: correctedValuationMethod(row),
    newState, usedState,
  };
}

async function loadNormalizedSignals(db: D1Database, setNums: string[], strict = false): Promise<Map<string, PricingSignal[]>> {
  const out = new Map<string, PricingSignal[]>();
  if (!setNums.length) return out;
  try {
    const placeholders = setNums.map(() => '?').join(',');
    // Retired providers are excluded at READ time, not just at write time: rows
    // may survive in pricing_signals from an earlier release, and a retired
    // source must never influence a valuation even then.
    const retiredPatterns = RETIRED_PRICING_SOURCES.map((s) => `${s}%`);
    const relicensed = RELICENSED_PRICING_SOURCES.map(() => '?').join(',');
    const retiredClause = `(source IN (${relicensed}) OR (${retiredPatterns.map(() => 'source NOT LIKE ?').join(' AND ')}))`;
    const { results } = await db.prepare(`
      SELECT set_num, source, source_item_id, provider_family, condition, signal_type, currency,
             value, low, high, sample_count, sales_volume, source_observed_at,
             checked_at, match_status, flags_json
      FROM pricing_signals
      WHERE set_num IN (${placeholders})
        AND match_status IN ('verified','manual')
        AND ${retiredClause}
    `).bind(...setNums, ...RELICENSED_PRICING_SOURCES, ...retiredPatterns).all<Record<string, unknown>>();
    for (const row of results) {
      const setNum = String(row.set_num);
      const signal: MarketPricingSignal = {
        source: String(row.source),
        source_item_id: text(row.source_item_id),
        provider_family: String(row.provider_family),
        condition: row.condition as PricingSignal['condition'],
        signal_type: row.signal_type as PricingSignal['signal_type'],
        currency: String(row.currency || 'USD'),
        value: Number(row.value),
        low: num(row.low),
        high: num(row.high),
        sample_count: row.sample_count == null ? null : Number(row.sample_count),
        sales_volume: row.sales_volume == null ? null : Number(row.sales_volume),
        source_observed_at: text(row.source_observed_at),
        checked_at: text(row.checked_at),
        match_status: row.match_status as PricingSignal['match_status'],
        flags: (() => { try { return JSON.parse(String(row.flags_json || '[]')); } catch { return []; } })(),
      };
      out.set(setNum, [...(out.get(setNum) || []), signal]);
    }
  } catch (error) {
    if (strict) throw error;
    // Older/local schemas keep using legacy columns until migration lands.
  }
  return out;
}

const VALUATION_STATE_UPSERT_SQL = `
  INSERT INTO set_valuation_state (
    set_num, condition, fair_value, low, high, liquidation_value, confidence,
    confidence_score, sample_count, independent_family_count, basis_json,
    flags_json, forecast_json, as_of, model_version, completeness, evidence_quality, evidence_at, updated_at
  ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 'v3-shadow', ?15, ?16, ?17, datetime('now'))
  ON CONFLICT(set_num, condition) DO UPDATE SET
    fair_value=excluded.fair_value, low=excluded.low, high=excluded.high,
    liquidation_value=excluded.liquidation_value, confidence=excluded.confidence,
    confidence_score=excluded.confidence_score, sample_count=excluded.sample_count,
    independent_family_count=excluded.independent_family_count,
    basis_json=excluded.basis_json, flags_json=excluded.flags_json,
    forecast_json=excluded.forecast_json, as_of=excluded.as_of,
    model_version=excluded.model_version, completeness=excluded.completeness,
    evidence_quality=excluded.evidence_quality, evidence_at=excluded.evidence_at,
    updated_at=datetime('now')
  WHERE set_valuation_state.fair_value IS NOT excluded.fair_value
     OR set_valuation_state.low IS NOT excluded.low
     OR set_valuation_state.high IS NOT excluded.high
     OR set_valuation_state.liquidation_value IS NOT excluded.liquidation_value
     OR set_valuation_state.confidence IS NOT excluded.confidence
     OR set_valuation_state.confidence_score IS NOT excluded.confidence_score
     OR set_valuation_state.sample_count IS NOT excluded.sample_count
     OR set_valuation_state.independent_family_count IS NOT excluded.independent_family_count
     OR set_valuation_state.basis_json IS NOT excluded.basis_json
     OR set_valuation_state.flags_json IS NOT excluded.flags_json
     OR set_valuation_state.forecast_json IS NOT excluded.forecast_json
     OR set_valuation_state.completeness IS NOT excluded.completeness
     OR set_valuation_state.evidence_quality IS NOT excluded.evidence_quality
     -- The evidence date moves every day for a guide re-checked daily. Store it
     -- when it appears, disappears or drifts more than a week, so the set page
     -- age line stays right without rewriting every row every day.
     OR (set_valuation_state.evidence_at IS NULL) IS NOT (excluded.evidence_at IS NULL)
     OR abs(julianday(excluded.evidence_at) - julianday(set_valuation_state.evidence_at)) > 7`;

function valuationStateStatement(
  db: D1Database,
  setNum: string,
  state: ValuationStateV3,
  row: Record<string, unknown>,
  history?: BlendHistory,
): D1PreparedStatement {
  const forecast = state.condition === 'new_sealed'
    ? buildForecastV3(state, history, externalForecastInput(row))
    : null;
  return db.prepare(VALUATION_STATE_UPSERT_SQL).bind(
    setNum,
    state.condition,
    state.fair_value,
    state.low,
    state.high,
    state.liquidation_value,
    state.confidence,
    state.confidence_score,
    state.sample_count,
    state.independent_family_count,
    JSON.stringify(state.basis),
    JSON.stringify(state.flags),
    forecast ? JSON.stringify(forecast) : null,
    state.as_of, state.completeness, state.evidence_quality, state.evidence_at ?? null,
  );
}

// Single UPDATE shape for both persist paths (bind order: blended, signal, pct,
// strong, confidence, low, high, set_num). deal_cached_at marks when the signal
// was last recomputed (shared by the blend + confidence band).
// Numbered params so the trailing guard can re-reference the SET values:
// IS NOT = null-safe inequality, so a recompute that lands on identical
// numbers writes nothing (lego_sets is heavily indexed; the hourly valuate
// sweep re-blends up to ~170 sets and most blends don't move run-to-run).
// deal_cached_at is display metadata, not a scheduling gate, so skipping the
// stamp on unchanged rows is safe.
// ?9 is the corrected legacy valuation_method (see correctedValuationMethod) or NULL
// to leave it untouched — COALESCE keeps this a no-op for every already-correct row,
// and the change-detection clause still skips writes when nothing actually moved.
const BLEND_DEAL_UPDATE_SQL =
  `UPDATE lego_sets SET blended_value=?1, deal_signal=?2, deal_discount_pct=?3, deal_strong=?4, blended_confidence=?5, blended_low=?6, blended_high=?7, valuation_method=COALESCE(?9, valuation_method), deal_cached_at=datetime('now')
   WHERE set_num=?8 AND (
     blended_value IS NOT ?1 OR deal_signal IS NOT ?2 OR deal_discount_pct IS NOT ?3
     OR deal_strong IS NOT ?4 OR blended_confidence IS NOT ?5 OR blended_low IS NOT ?6
     OR blended_high IS NOT ?7
     OR (?9 IS NOT NULL AND valuation_method IS NOT ?9))`;

// Recompute + persist blended_value for one set (on-demand detail refresh /
// revalue). Reads the post-write row so it always reflects the latest signals.
export async function persistBlendedValue(db: D1Database, setNum: string): Promise<number | null> {
  try {
    const row = await db.prepare(
      `SELECT ${BLEND_INPUT_COLUMNS}, ${BLEND_EXT_COLUMNS} FROM ${BLEND_FROM} WHERE ls.set_num=?`,
    ).bind(setNum).first<Record<string, unknown>>();
    if (!row) return null;
    const history = await recentValueMedian(db, setNum).catch(() => undefined);
    const signals = await loadNormalizedSignals(db, [setNum]);
    const r = blendAndDealRow(row, history, signals.get(setNum) || []);
    await db.prepare(BLEND_DEAL_UPDATE_SQL).bind(r.blended, r.signal, r.pct, r.strong, r.confidence, r.low, r.high, setNum, r.method).run();
    // Side-table dual-write is fail-open for local/older schemas. The legacy
    // headline was already written above, so a migration race cannot break a
    // price refresh.
    await db.batch([
      valuationStateStatement(db, setNum, r.newState, row, history),
      valuationStateStatement(db, setNum, r.usedState, row),
    ]).catch((e) => console.warn(`[pricing-v3] state write failed for ${setNum}:`, (e as Error).message));
    return r.blended;
  } catch (e) {
    console.warn(`[blend] persist failed for ${setNum}:`, (e as Error).message);
    return null;
  }
}

// Recompute blended_value for many sets in one read + chunked batched writes
// per chunk (subrequest-lean for the cron; D1 caps bound params and batch
// size). Returns the number of rows written. Fails open.
export async function recomputeBlendedValues(db: D1Database, setNums: string[], options: { strict?: boolean } = {}): Promise<number> {
  const ids = [...new Set(setNums.filter(Boolean))];
  if (!ids.length) return 0;
  let written = 0;
  // Sets whose headline value actually MOVED. Callers hand in everything they
  // touched, but a set-detail cache purge is only warranted when the number a
  // user would see has changed — which is ~3.8% of sets on a given day.
  const valueChanged: string[] = [];
  try {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const placeholders = chunk.map(() => '?').join(',');
      const { results } = await db.prepare(
        `SELECT ls.set_num, ${BLEND_INPUT_COLUMNS}, ${BLEND_EXT_COLUMNS} FROM ${BLEND_FROM} WHERE ls.set_num IN (${placeholders})`,
      ).bind(...chunk).all<Record<string, unknown>>();
      // One history read per chunk feeds the anomaly guard (subrequest-lean).
      const medians = await recentValueMedians(db, chunk).catch((error) => {
        if (options.strict) throw error;
        return new Map();
      });
      const signals = await loadNormalizedSignals(db, chunk, options.strict);
      const computed = results.map(row => {
        const r = blendAndDealRow(row, medians.get(row.set_num as string), signals.get(row.set_num as string) || []);
        // `row` is the pre-update state, so this compares old against new with no
        // extra read. Rounded before comparing: float noise well below a cent
        // is not a price change anyone can see, and purging on it would throw
        // away the cache for nothing.
        const before = Math.round(Number(row.blended_value ?? 0) * 100);
        const after = Math.round(Number(r.blended ?? 0) * 100);
        if (before !== after) valueChanged.push(row.set_num as string);
        return { row, r, history: medians.get(row.set_num as string) };
      });
      const stmts = computed.map(({ row, r }) => db.prepare(BLEND_DEAL_UPDATE_SQL)
        .bind(r.blended, r.signal, r.pct, r.strong, r.confidence, r.low, r.high, row.set_num as string, r.method));
      if (stmts.length) {
        const legacyResults = await db.batch(stmts);
        written += legacyResults.reduce((sum, result) => sum + Number(result.meta?.changes || 0), 0);
      }
      // Keep batches modest so this job leaves ample room under the paid
      // Worker's 1,000 D1-query invocation budget. Change-only UPSERTs make the
      // steady-state write cost close to zero when the fair value has not moved.
      if (computed.length) {
        const newStates = computed.map(({ row, r, history }) => valuationStateStatement(db, row.set_num as string, r.newState, row, history));
        const usedStates = computed.map(({ row, r }) => valuationStateStatement(db, row.set_num as string, r.usedState, row));
        const stateResults = await db.batch(newStates).catch((error) => {
          if (options.strict) throw error;
          return [];
        });
        const usedResults = await db.batch(usedStates).catch((error) => {
          if (options.strict) throw error;
          return [];
        });
        written += [...stateResults, ...usedResults].reduce((sum, result) => sum + Number(result.meta?.changes || 0), 0);
      }
    }
    await recordPricingWrites(db, 'recompute-blends', written);
    // Purge the cached set-detail bodies for the sets that actually moved, so a
    // cron reprice shows up immediately instead of after the 15-minute TTL.
    // Bounded and fail-open inside the helper; never worth failing a cron over.
    if (valueChanged.length) {
      await invalidateSetDetailMany(db, valueChanged).catch(() => 0);
    }
    return written;
  } catch (e) {
    console.warn('[blend] batch recompute failed:', (e as Error).message);
    if (options.strict) throw e;
    return written;
  }
}
