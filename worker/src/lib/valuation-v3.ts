import { independentRetailAnchor, isPlausibleMarketValue, isSynthesizedRetail, plausibleAskValue } from './valuation';

export type PricingCondition = 'new_sealed' | 'used_complete' | 'loose';
export type PricingCompleteness = 'sealed' | 'complete' | 'incomplete' | 'unknown';
export type EvidenceQuality = 'sufficient' | 'thin' | 'insufficient';
export type PricingSignalType = 'sold' | 'modeled' | 'asking' | 'estimate';
export type PricingMatchStatus = 'verified' | 'manual' | 'quarantined' | 'rejected';
export type PricingConfidence = 'high' | 'medium' | 'low' | 'estimated';

export interface PricingSignal {
  source: string;
  provider_family: string;
  condition: PricingCondition;
  signal_type: PricingSignalType;
  currency: string;
  value: number;
  low?: number | null;
  high?: number | null;
  sample_count?: number | null;
  sales_volume?: number | null;
  source_observed_at?: string | null;
  checked_at?: string | null;
  match_status: PricingMatchStatus;
  flags?: string[];
  /** Admin-configured per-source trust scaling from the Source Tuning console
   *  (1 = unchanged; e.g. 0.5 = half influence). Set by
   *  market-sources.ts#effectiveSignals from the live source-config; absent
   *  (defaults to 1) for signals that don't go through that path (tests,
   *  golden fixtures). A source can already be excluded outright via weight
   *  0/enabled:false — this only scales the ones that remain. */
  trust_multiplier?: number;
  /** An estimate whose only price anchor is the catalog import's piece-count
   *  placeholder, not a retail price anyone asked. Widens the shown range. */
  weak_anchor?: boolean;
  /** Our value model's estimate on a recent set (released in the last 3 years)
   *  with a real retail price, where it backtests well (0-3 yrs: 68.6% within
   *  -20%/+25% of BrickLink sold, mean log error 0.185). Used only to check a
   *  lone sold family, never to move it. */
  model_check?: boolean;
}

export interface ValuationBasis {
  provider_family: string;
  sources: string[];
  signal_type: PricingSignalType;
  value: number;
  sample_count: number;
  fresh: boolean;
  identity_verified: boolean;
  /** Representative trust multiplier for the family (see PricingSignal), used
   *  to scale this family's influence in the cross-family fair-value blend. */
  trust_multiplier: number;
  completeness: PricingCompleteness;
}

export interface ValuationStateV3 {
  condition: PricingCondition;
  completeness: PricingCompleteness;
  evidence_quality: EvidenceQuality;
  fair_value: number | null;
  low: number | null;
  high: number | null;
  liquidation_value: number | null;
  confidence: PricingConfidence;
  confidence_score: number;
  sample_count: number;
  independent_family_count: number;
  basis: ValuationBasis[];
  flags: string[];
  as_of: string;
  /** When the newest evidence behind the headline was observed: the sale date
   *  for an individual sold comp, the last re-check for a guide, listing or
   *  estimate. Null when there is no headline. Drives the age-based widening
   *  of low/high and the "price data from" line on the set page. */
  evidence_at?: string | null;
  model_version: 'v3';
}

export interface ValuationHistorySummary {
  recentMedian?: number | null;
  points?: number;
  days?: number;
  firstValue?: number | null;
  lastValue?: number | null;
}

export interface ForecastV3 {
  status: 'ready' | 'external' | 'insufficient_history';
  base_value: number | null;
  bear: number | null;
  base: number | null;
  bull: number | null;
  confidence: PricingConfidence;
  methodology: string;
  as_of: string;
}

const DAY_MS = 86_400_000;
const SOURCE_FRESH_DAYS = 14;
const SOLD_OBSERVATION_DAYS = 90;
// Rolling price guides re-publish a figure every day. An unchanged figure keeps
// its original source_observed_at (the benchmark freeze anchor), so for these
// an old observation date means "unchanged", not "unverified"
// (docs/pricing-partner-compliance.md). Their freshness is the re-confirmation
// clock (checked_at) alone. Individual sold comps keep the 90-day rule.
const REPUBLISHED_GUIDE_SOURCES = new Set(['pricecharting', 'brickowl_history']);
// Sale averages that publish no count of the sales behind them. Brick Owl
// (email 2026-12-30): its 6-month average is completed sales on Brick Owl,
// cancelled orders excluded, but the API has no number sold (current_* fields
// are listings; *_qty_average are quantity-weighted prices). Such a figure is
// sold evidence at reduced weight: it passes the sample gate, reports no sample
// count, never makes a set 'high' confidence, and alone it is 'low' unless
// another fresh family agrees within SOLD_AGREE_RATIO.
const UNCOUNTED_SALE_SOURCES = new Set(['brickowl_history']);
const UNCOUNTED_SALE_WEIGHT = 0.6;
const isUncountedSale = (signal: PricingSignal): boolean =>
  signal.signal_type === 'sold' && UNCOUNTED_SALE_SOURCES.has(signal.source);
const isUncountedFamily = (family: ValuationBasis): boolean =>
  family.signal_type === 'sold' && family.sources.length > 0
  && family.sources.every(source => UNCOUNTED_SALE_SOURCES.has(source));
// Listings normally sit above the market: an ask up to this multiple of a
// modeled or sold value is a seller premium, not a disagreement. An ask BELOW
// the value (you can buy it for less) still is.
const ASK_PREMIUM_CEILING = 2.5;
// A sold comp nobody has re-checked in half a year is history, not a market.
// It leaves the headline whenever other eligible evidence remains; a set whose
// only evidence is that old comp keeps it (flagged) rather than losing a value.
const SOLD_EXPIRED_DAYS = 180;
// Stale families still vote, at half strength, so fresher evidence wins ties.
const STALE_FAMILY_WEIGHT = 0.5;
// A fresh independent modeled family this close to a stale sold headline
// corroborates it: the price is still believable, just not freshly proven.
const STALE_CORROBORATION_RATIO = 1.25;
// Used-complete price as a share of the sealed price, by years since release.
// Medians over sets with both, 2026-12-26: PriceCharting 0.75 / 0.64 / 0.53 /
// 0.43 and BrickLink sold 0.78 / 0.63 / 0.51 / 0.39 for 0-3 / 4-10 / 11-20 / 21+.
const USED_TO_SEALED: Array<[maxAge: number, ratio: number]> = [[3, 0.75], [10, 0.64], [20, 0.52], [Infinity, 0.42]];
// Real sold price over the estimate for sets whose retail is only the piece-count
// placeholder: 0.5x at the 10th percentile, 3.2x at the 75th (272 sets,
// 2026-12-26). The usual +/-35% held for the real-retail ones only.
const WEAK_ANCHOR_LOW = 0.5;
const WEAK_ANCHOR_HIGH = 3;
const HISTORY_ANOMALY_HIGH = 2.5;
const HISTORY_ANOMALY_LOW = 0.4;

const positive = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const iso = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) return null;
  return value;
};

const ageDays = (value: unknown, now: number): number => {
  const stamp = iso(value);
  const elapsed = stamp ? now - Date.parse(stamp) : Number.NaN;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / DAY_MS : Number.POSITIVE_INFINITY;
};

/**
 * When a signal's price was actually observed. An individual sold comp is as
 * old as its sale (source_observed_at); a re-published guide (PriceCharting),
 * a listing or an estimate is as old as its last re-check.
 */
function evidenceTime(signal: PricingSignal): number {
  const stamp = signal.signal_type === 'sold' && !REPUBLISHED_GUIDE_SOURCES.has(signal.source)
    ? iso(signal.source_observed_at) || iso(signal.checked_at)
    : iso(signal.checked_at);
  return stamp ? Date.parse(stamp) : Number.NaN;
}

// Older evidence gets a wider range, so a months-old figure never reads as
// exact. Nothing for the first month, then 2.5 percentage points more on each
// side per month of age, up to 20 points (about 9 months; sold comps leave the
// headline at 180 days unless nothing else is left). Whole months only, so a
// stored range moves at most once a month instead of every day.
const AGE_WIDEN_GRACE_DAYS = 30;
const AGE_WIDEN_PER_MONTH = 0.025;
const AGE_WIDEN_MAX = 0.20;
export function ageWidening(evidenceAgeDays: number | null | undefined): number {
  const age = Number(evidenceAgeDays);
  if (!Number.isFinite(age) || age <= AGE_WIDEN_GRACE_DAYS) return 0;
  const months = Math.ceil((age - AGE_WIDEN_GRACE_DAYS) / 30);
  return Math.min(AGE_WIDEN_MAX, roundWidth(months * AGE_WIDEN_PER_MONTH));
}
const roundWidth = (value: number): number => Math.round(value * 1000) / 1000;

const roundMoney = (value: number): number => Math.round(value * 100) / 100;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function weightedMedian(points: Array<{ value: number; weight: number }>): number {
  const sorted = [...points].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, point) => sum + point.weight, 0);
  let running = 0;
  for (const point of sorted) {
    running += point.weight;
    if (running >= total / 2) return point.value;
  }
  return sorted.at(-1)?.value ?? 0;
}

// PriceCharting reports one product-wide "units sold per year" figure and the
// importers store it as the sample for every condition. That's liquidity, not
// a count of sales behind this condition's price, so it supports a family like
// a small guide (outside review 2026-10-30), never like 616 verified sales.
const AGGREGATE_GUIDE_SAMPLES = 5;

function observedSamples(signal: PricingSignal): number {
  if (isUncountedSale(signal)) return 0;
  const raw = Number(signal.sample_count || signal.sales_volume || 0);
  return signal.source === 'pricecharting' ? Math.min(raw, AGGREGATE_GUIDE_SAMPLES) : raw;
}

function minimumSample(signal: PricingSignal): number {
  if (signal.signal_type !== 'sold' || isUncountedSale(signal)) return 0;
  if (signal.source.startsWith('bricklink')) return 5;
  if (signal.provider_family === 'ebay_market') return 3;
  return 3;
}

/**
 * Re-checked within 14 days and, for an individual sold comp, observed within
 * 90. A re-published guide (PriceCharting) is judged on its re-check alone.
 */
function signalFresh(signal: PricingSignal, now: number): boolean {
  const checkedFresh = ageDays(signal.checked_at, now) <= SOURCE_FRESH_DAYS;
  const observedFresh = signal.signal_type !== 'sold'
    || REPUBLISHED_GUIDE_SOURCES.has(signal.source)
    || ageDays(signal.source_observed_at || signal.checked_at, now) <= SOLD_OBSERVATION_DAYS;
  return checkedFresh && observedFresh;
}

// Freshness weight: full for 10 days after a re-check, then halving every 14
// days down to the old stale floor of 0.35 (reached around day 31). It used to
// fall from 1.0 to 0.35 the moment a signal turned 15 days old, so a family
// could swing the blend overnight on age alone. A sold comp observed more
// than 90 days ago is still treated as stale outright.
const FRESH_PLATEAU_DAYS = 10;
const FRESH_HALF_LIFE_DAYS = 14;
const STALE_WEIGHT = 0.35;
export function freshnessWeight(signal: PricingSignal, now: number): number {
  const observedStale = signal.signal_type === 'sold'
    && !REPUBLISHED_GUIDE_SOURCES.has(signal.source)
    && ageDays(signal.source_observed_at || signal.checked_at, now) > SOLD_OBSERVATION_DAYS;
  if (observedStale) return STALE_WEIGHT;
  const age = ageDays(signal.checked_at, now);
  if (!Number.isFinite(age)) return STALE_WEIGHT;
  if (age <= FRESH_PLATEAU_DAYS) return 1;
  return Math.max(STALE_WEIGHT, Math.pow(0.5, (age - FRESH_PLATEAU_DAYS) / FRESH_HALF_LIFE_DAYS));
}

function signalWeight(signal: PricingSignal, now: number): number {
  const type = signal.signal_type === 'sold' ? 1
    : signal.signal_type === 'modeled' ? 0.65
      : signal.signal_type === 'asking' ? 0.35 : 0.2;
  const sample = Math.max(1, observedSamples(signal));
  const sampleFactor = signal.signal_type === 'sold' ? 0.65 + Math.min(sample, 20) / 40 : 1;
  const freshness = freshnessWeight(signal, now);
  const trust = Number.isFinite(signal.trust_multiplier) ? Math.max(0, signal.trust_multiplier as number) : 1;
  return type * sampleFactor * freshness * trust * (isUncountedSale(signal) ? UNCOUNTED_SALE_WEIGHT : 1);
}

/**
 * Completeness is deliberately conservative: explicit incomplete/unknown flags
 * win, and unknown is never promoted to complete. Legacy condition paths retain
 * their established sealed/complete meaning when no contradictory flag exists.
 */
function signalCompleteness(signal: PricingSignal): PricingCompleteness {
  const flags = new Set((signal.flags || []).map(flag => flag.toLowerCase()));
  if ([...flags].some(flag => flag === 'incomplete' || flag.includes('missing'))) return 'incomplete';
  if ([...flags].some(flag => flag === 'unknown' || flag.includes('completeness_unknown'))) return 'unknown';
  if (flags.has('sealed') || signal.condition === 'new_sealed') return 'sealed';
  if (flags.has('complete') || flags.has('used_complete') || signal.condition === 'used_complete') return 'complete';
  return 'unknown';
}

function completenessFor(condition: PricingCondition, signals: PricingSignal[]): PricingCompleteness {
  const values = signals.map(signalCompleteness);
  if (condition === 'new_sealed' && values.includes('sealed')) return 'sealed';
  if (condition === 'used_complete' && values.includes('complete')) return 'complete';
  if (values.includes('incomplete')) return 'incomplete';
  if (values.includes('unknown')) return 'unknown';
  return condition === 'loose' ? 'incomplete' : 'unknown';
}

function getEvidenceQuality(headline: ValuationBasis[], soldSampleCount: number): EvidenceQuality {
  const freshVerified = headline.length > 0 && headline.every(family => family.fresh && family.identity_verified);
  if (headline.length >= 2 && freshVerified && soldSampleCount >= 8) return 'sufficient';
  if (headline.length === 1 && freshVerified && headline[0].sample_count >= 3) return 'thin';
  return 'insufficient';
}

const SOLD_OUTLIER_RATIO = 2.5;
const LONE_ASK_DISCOUNT = 0.9;
const SOLD_AGREE_RATIO = 1.6;

const spread = (a: number, b: number): number => Math.max(a, b) / Math.min(a, b);

/** An ask disagrees with a value only when it is below it, or absurdly above it. */
function askConflicts(ask: number, value: number, tolerance: number): boolean {
  return ask * tolerance < value || ask > value * ASK_PREMIUM_CEILING;
}

/**
 * Do supporting (modeled/asking) families genuinely disagree? Two of the same
 * kind must agree within 1.4x. An ask against a modeled value is read
 * directionally: listings priced above a market guide are the norm.
 */
function supportingConflict(supporting: ValuationBasis[]): boolean {
  for (let i = 0; i < supporting.length; i++) {
    for (let j = i + 1; j < supporting.length; j++) {
      const [a, b] = [supporting[i], supporting[j]];
      if (a.signal_type === b.signal_type) {
        if (spread(a.value, b.value) > 1.4) return true;
        continue;
      }
      const [ask, other] = a.signal_type === 'asking' ? [a, b] : [b, a];
      if (askConflicts(ask.value, other.value, 1.4)) return true;
    }
  }
  return false;
}

/**
 * Headline from two or more independent sold families: their geometric mean,
 * each family counted once (a stale one at half weight, as everywhere else,
 * and scaled by its Source Tuning trust).
 * It used to be a weighted median, and with two families a weighted median is
 * simply the heavier one, so PriceCharting (weighted by its sales volume)
 * decided 92% of these sets and Brick Owl only widened the range. Backtest
 * 2027-01-01, 2,918 sets with both and a stored BrickLink new sold guide as
 * the hidden truth: within -20%/+25% of it 57.5% -> 71.4%, mean |log error|
 * 0.239 -> 0.177, spread (sd) 0.261 -> 0.191; where the families disagree by
 * more than 1.25x, 36.6% -> 61.1%. Also weighting by sales volume scored
 * worse (67.1%).
 */
function soldFamiliesBlend(families: ValuationBasis[]): number {
  let logSum = 0;
  let weightSum = 0;
  for (const family of families) {
    // Admin source tuning (trust_multiplier) still scales a family's say.
    const weight = (family.fresh ? 1 : STALE_FAMILY_WEIGHT) * family.trust_multiplier;
    logSum += weight * Math.log(family.value);
    weightSum += weight;
  }
  if (!(weightSum > 0)) return weightedMedian(families.map(family => ({ value: family.value, weight: 1 })));
  return Math.exp(logSum / weightSum);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Drop a sold comp that is grossly out of line with everything else we know,
 * but only when ANOTHER sold comp agrees with that consensus. Families collapse
 * by weighted median, so with two sold comps in one family the higher-volume one
 * wins outright: a mismatched PriceCharting product put a $170 BrickLink
 * Designer set at $23.83 over ten eBay sales at $232.50 (and a modeled $258.91),
 * while three contaminated eBay "new" sales at $375 disagreed with $1,800-$2,000
 * everywhere else for the Imperial Shuttle. With no agreeing sold comp there is
 * no way to tell which side is wrong, so nothing is dropped (see the conflict
 * cap in valueSignalsV3).
 */
function rejectSoldOutliers(signals: PricingSignal[], flags: Set<string>): PricingSignal[] {
  const sold = signals.filter(signal => signal.signal_type === 'sold');
  if (sold.length < 2 || signals.length < 3) return signals;
  const rejected = new Set<PricingSignal>();
  for (const candidate of sold) {
    // Market evidence only: a formula/AI estimate is not a witness.
    const others = signals.filter(signal => signal !== candidate && signal.signal_type !== 'estimate');
    if (others.length < 2) continue;
    const reference = median(others.map(signal => signal.value));
    if (spread(candidate.value, reference) <= SOLD_OUTLIER_RATIO) continue;
    const corroborated = sold.some(other => other !== candidate
      && spread(other.value, reference) <= SOLD_AGREE_RATIO);
    if (corroborated) rejected.add(candidate);
  }
  // Never empty the sold evidence: if every sold comp looks like an outlier the
  // reference itself is the problem.
  if (!rejected.size || rejected.size >= sold.length) return signals;
  flags.add('sold_outlier_rejected');
  return signals.filter(signal => !rejected.has(signal));
}

function collapseFamilies(signals: PricingSignal[], now: number): ValuationBasis[] {
  const families = new Map<string, PricingSignal[]>();
  for (const signal of signals) {
    const list = families.get(signal.provider_family) || [];
    list.push(signal);
    families.set(signal.provider_family, list);
  }

  return [...families.entries()].map(([providerFamily, familySignals]) => {
    const bestType: PricingSignalType = familySignals.some(s => s.signal_type === 'sold') ? 'sold'
      : familySignals.some(s => s.signal_type === 'modeled') ? 'modeled'
        : familySignals.some(s => s.signal_type === 'asking') ? 'asking' : 'estimate';
    const selected = familySignals.filter(s => s.signal_type === bestType);
    const value = weightedMedian(selected.map(signal => ({ value: signal.value, weight: signalWeight(signal, now) })));
    // Multiple APIs can expose the same underlying marketplace. Use the largest
    // sample in a family instead of summing and pretending those sales are unique,
    // taken only from the signal(s) that supplied the family value: a stale comp
    // the median outvoted must not lend its sample to the winner.
    const winners = selected.filter(s => s.value === value);
    const sampleCount = Math.max(0, ...(winners.length ? winners : selected).map(observedSamples));
    // Fresh only if the signal that supplied the family value is fresh, so a
    // stale comp cannot borrow freshness from a sibling it outvoted.
    const fresh = selected.some(signal => signal.value === value && signalFresh(signal, now));
    // Representative multiplier for the family. In the overwhelming common
    // case every signal here shares one owner/source-config entry (a family
    // only spans multiple admin-tunable owners in the rare cross-source
    // corroboration case), so the first selected signal's value stands in for
    // the family as a whole rather than averaging owners with different intent.
    const trustMultiplier = Number.isFinite(selected[0]?.trust_multiplier)
      ? Math.max(0, selected[0].trust_multiplier as number)
      : 1;
    return {
      provider_family: providerFamily,
      sources: [...new Set(selected.map(s => s.source))],
      signal_type: bestType,
      value: roundMoney(value),
      sample_count: sampleCount,
      fresh,
      identity_verified: selected.every(s => s.match_status === 'verified' || s.match_status === 'manual'),
      trust_multiplier: trustMultiplier,
      completeness: completenessFor(familySignals[0].condition, selected),
    };
  });
}

/**
 * Investment-grade condition-aware valuation.
 *
 * Identity is a hard gate. Signals are first collapsed by provider family, so
 * eBay and PriceCharting can never masquerade as two independent confirmations.
 * A robust weighted median supplies the headline; modeled/listing data only
 * widens a sold-led range by at most 15%.
 */
export function valueSignalsV3(
  condition: PricingCondition,
  input: PricingSignal[],
  history: ValuationHistorySummary = {},
  now = Date.now(),
): ValuationStateV3 {
  const flags = new Set<string>();
  const relevant = input.filter(signal => signal.condition === condition && signal.currency === 'USD' && positive(signal.value));
  const accepted = relevant.filter(signal => signal.match_status === 'verified' || signal.match_status === 'manual');
  const acceptedCompleteness = completenessFor(condition, accepted);
  for (const signal of relevant) {
    if (signal.match_status !== 'verified' && signal.match_status !== 'manual') flags.add('identity_unverified');
    if (signal.signal_type === 'sold' && observedSamples(signal) < minimumSample(signal)) {
      flags.add('insufficient_sample');
    }
    for (const flag of signal.flags || []) flags.add(flag);
  }

  // Identity/manual review is the first gate. Completeness is evaluated only
  // after that gate so rejected/quarantined evidence cannot contaminate the
  // reported state or suppress an accepted complete comp.
  const eligible = relevant.filter(signal => {
    if (signal.match_status !== 'verified' && signal.match_status !== 'manual') return false;
    if (condition === 'new_sealed' && signalCompleteness(signal) !== 'sealed') return false;
    if (condition === 'used_complete' && signalCompleteness(signal) !== 'complete') return false;
    if (signal.signal_type === 'sold') {
      return observedSamples(signal) >= minimumSample(signal);
    }
    return true;
  });
  const unexpired = eligible.filter(signal =>
    signal.signal_type !== 'sold' || ageDays(signal.checked_at, now) <= SOLD_EXPIRED_DAYS);
  const dropExpired = unexpired.length < eligible.length
    && unexpired.some(signal => signal.signal_type === 'sold' || signal.signal_type === 'modeled');
  if (unexpired.length < eligible.length) flags.add('expired_source');
  const screened = rejectSoldOutliers(dropExpired ? unexpired : eligible, flags);
  const families = collapseFamilies(screened, now);
  // Judge staleness on the evidence actually used. An old row that lost its
  // family to fresher evidence (or was never eligible) is not "stale data".
  if (families.some(family => !family.fresh)) flags.add('stale_source');
  const sold = families.filter(f => f.signal_type === 'sold');
  const supporting = families.filter(f => f.signal_type === 'modeled' || f.signal_type === 'asking');
  const estimates = families.filter(f => f.signal_type === 'estimate');

  let headlineFamilies: ValuationBasis[] = [];
  let confidence: PricingConfidence = 'estimated';
  if (sold.length) {
    headlineFamilies = sold;
    confidence = 'medium';
  } else if (supporting.length >= 2) {
    const values = supporting.map(f => f.value);
    const ratio = Math.max(...values) / Math.min(...values);
    headlineFamilies = supporting;
    confidence = ratio <= 1.4 ? 'medium' : 'low';
    if (supportingConflict(supporting)) flags.add('source_conflict');
  } else if (supporting.length === 1 && supporting[0].signal_type === 'modeled') {
    headlineFamilies = supporting;
    confidence = 'low';
  } else if (estimates.length) {
    headlineFamilies = estimates;
    confidence = 'estimated';
  } else if (supporting.length === 1 && supporting[0].provider_family === 'bricklink') {
    // A lone BrickLink listing median (sets with no sales, no model estimate)
    // is better than no price at all: discounted and shown as an estimate.
    // Asks run above what sells; the median listing sat ~8% over the old
    // BrickEconomy value on 745 sets with both (2026-10-18).
    headlineFamilies = [{ ...supporting[0], value: supporting[0].value * LONE_ASK_DISCOUNT }];
    confidence = 'estimated';
    flags.add('asking_only');
  } else if (supporting.length === 1) {
    // Any other lone asking/listing signal is not fair market value.
    flags.add('asking_only');
  }

  if (!headlineFamilies.length) {
    return {
      condition, completeness: acceptedCompleteness, evidence_quality: 'insufficient', fair_value: null, low: null, high: null, liquidation_value: null,
      confidence: 'estimated', confidence_score: 0, sample_count: 0,
      independent_family_count: 0, basis: families, flags: [...flags],
      as_of: new Date(now).toISOString(), evidence_at: null, model_version: 'v3',
    };
  }

  const fairValue = headlineFamilies === sold && sold.length >= 2
    ? roundMoney(soldFamiliesBlend(sold))
    : roundMoney(weightedMedian(headlineFamilies.map(family => ({
    value: family.value,
    weight: (family.signal_type === 'sold' ? 1 : family.signal_type === 'modeled' ? 0.65 : 0.25)
      * (0.7 + Math.min(family.sample_count, 20) / 50)
      * (family.fresh ? 1 : STALE_FAMILY_WEIGHT)
      * family.trust_multiplier
      * (isUncountedFamily(family) ? UNCOUNTED_SALE_WEIGHT : 1),
  }))));
  const soldValues = sold.map(f => f.value);
  const soldSampleCount = sold.reduce((sum, family) => sum + family.sample_count, 0);
  const soldDispersion = soldValues.length > 1 ? Math.max(...soldValues) / Math.min(...soldValues) : null;
  const allSoldFresh = sold.length > 0 && sold.every(f => f.fresh && f.identity_verified);

  const staleCorroborated = supporting.some(family => family.signal_type === 'modeled'
    && family.fresh && family.identity_verified
    && Math.max(family.value, fairValue) / Math.min(family.value, fairValue) <= STALE_CORROBORATION_RATIO);
  const countedSold = sold.filter(family => !isUncountedFamily(family));
  if (countedSold.length >= 2 && soldSampleCount >= 8 && allSoldFresh && soldDispersion != null && soldDispersion <= 1.4) {
    confidence = 'high';
  } else if (sold.length > 1 && soldDispersion != null && soldDispersion > 1.4) {
    confidence = soldDispersion > 2.2 ? 'low' : 'medium';
    flags.add('source_conflict');
  }
  // Staleness is its own cap, not an alternative to the conflict branch: two
  // old families that also disagree are no better than one old family.
  if (sold.length && !allSoldFresh && confidence !== 'low') {
    confidence = staleCorroborated ? 'medium' : 'low';
  }
  // Sold comps that disagree grossly INSIDE one family (eBay sold vs
  // PriceCharting, which collapse together) are invisible to the cross-family
  // dispersion check above, yet the family median then silently picks one.
  // When the screen could not settle which is right, say so.
  const soldSignalValues = screened.filter(signal => signal.signal_type === 'sold').map(signal => signal.value);
  if (soldSignalValues.length > 1 && Math.max(...soldSignalValues) / Math.min(...soldSignalValues) > SOLD_OUTLIER_RATIO) {
    confidence = 'low';
    flags.add('source_conflict');
  }

  // A lone sold family that our own model puts 1.6x away on a recent set is
  // not "medium": with BrickLink switched off, one PriceCharting figure alone
  // headlined 845 recent sets, and on 106 of them the model disagreed this much
  // (43258 Kakamora Barge $31.22 sold vs $66 model, $99.99 retail, LEGO.com
  // $59.99). The headline stays the sold figure; the confidence and the range
  // say that the evidence is contested.
  const modelCheck = sold.length === 1
    ? screened.find(signal => signal.signal_type === 'estimate' && signal.model_check && !signal.weak_anchor)
    : undefined;
  const modelConflict = modelCheck != null && spread(modelCheck.value, fairValue) >= SOLD_AGREE_RATIO;
  if (modelConflict) {
    if (confidence === 'medium' || confidence === 'high') confidence = 'low';
    flags.add('source_conflict');
  }

  // A lone sale average with no count behind it (Brick Owl) could be one sale.
  // It is 'medium' only when another fresh, verified family agrees within 1.4x.
  if (sold.length === 1 && isUncountedFamily(sold[0]) && confidence === 'medium') {
    const corroborated = families.some(family => family !== sold[0]
      && family.signal_type !== 'estimate' && family.fresh && family.identity_verified
      && Math.max(family.value, fairValue) / Math.min(family.value, fairValue) <= 1.4);
    if (!corroborated) confidence = 'low';
  }

  // Age of the newest evidence the headline stands on. A fresh family next to
  // an old one keeps the range tight: the price was confirmed recently.
  const headlineTimes = screened
    .filter(signal => headlineFamilies.some(family => family.provider_family === signal.provider_family
      && family.signal_type === signal.signal_type))
    .map(evidenceTime)
    .filter(Number.isFinite);
  const evidenceAt = headlineTimes.length ? Math.min(now, Math.max(...headlineTimes)) : null;
  const ageWiden = evidenceAt == null ? 0 : ageWidening((now - evidenceAt) / DAY_MS);
  const halfWidth = (confidence === 'high' ? 0.06 : confidence === 'medium' ? 0.15 : confidence === 'low' ? 0.30 : 0.35)
    + ageWiden;
  let low = fairValue * (1 - halfWidth);
  let high = fairValue * (1 + halfWidth);
  if (headlineFamilies === estimates && screened.some(signal => signal.signal_type === 'estimate' && signal.weak_anchor)) {
    low = fairValue * WEAK_ANCHOR_LOW;
    high = fairValue * WEAK_ANCHOR_HIGH;
    flags.add('wide_range');
  }
  for (const family of headlineFamilies) {
    low = Math.min(low, family.value);
    high = Math.max(high, family.value);
  }
  if (modelConflict && modelCheck) {
    low = Math.min(low, Math.max(modelCheck.value, fairValue / SOLD_AGREE_RATIO));
    high = Math.max(high, Math.min(modelCheck.value, fairValue * SOLD_AGREE_RATIO));
  }
  // Soft signals can explain uncertainty, but never move the sold headline and
  // never widen the range by more than 15% on either side.
  if (sold.length) {
    for (const family of supporting) {
      low = Math.min(low, clamp(family.value, fairValue * 0.85, fairValue * 1.15));
      high = Math.max(high, clamp(family.value, fairValue * 0.85, fairValue * 1.15));
      if (family.signal_type === 'asking') {
        if (askConflicts(family.value, fairValue, 1.5)) flags.add('source_conflict');
      } else if (spread(family.value, fairValue) >= 1.5) {
        flags.add('source_conflict');
      }
    }
  }

  const recentMedian = positive(history.recentMedian);
  if (recentMedian && Number(history.points || 0) >= 5) {
    const ratio = fairValue / recentMedian;
    const independentlyConfirmed = sold.length >= 2 && sold.every(f => f.fresh);
    if (!independentlyConfirmed && (ratio > HISTORY_ANOMALY_HIGH || ratio < HISTORY_ANOMALY_LOW)) {
      confidence = 'low';
      flags.add('history_anomaly');
      low = Math.min(low, recentMedian * 0.95);
      high = Math.max(high, recentMedian * 1.05);
    }
  }

  const lowerSold = soldValues.length
    ? [...soldValues].sort((a, b) => a - b)[Math.floor((soldValues.length - 1) * 0.25)]
    : null;
  const liquidityHaircut = soldSampleCount >= 20 ? 0.05 : soldSampleCount >= 8 ? 0.10 : 0.15;
  // PriceCharting publishes a LOOSE figure (item only — no box, no instructions).
  // It is not a used-complete comp, so it may never enter the used headline; but
  // it is exactly the right anchor for "sell now", which is what a no-box sale
  // actually realises. It can only CAP the sold-derived figure, never raise it,
  // and it stays visible in `basis` so the contribution is auditable.
  const looseFamilies = condition === 'used_complete'
    ? collapseFamilies(input.filter(signal =>
      signal.condition === 'loose'
      && signal.currency === 'USD'
      && positive(signal.value)
      && (signal.match_status === 'verified' || signal.match_status === 'manual')
      && (signal.signal_type !== 'sold'
        || observedSamples(signal) >= minimumSample(signal)),
    ), now)
    : [];
  const looseAnchor = looseFamilies.length
    ? Math.min(...looseFamilies.map(f => f.value).filter(v => v > 0))
    : null;
  const liquidationValue = lowerSold == null
    ? null
    : roundMoney(Math.min(
      lowerSold * (1 - 0.13 - liquidityHaircut),
      looseAnchor ?? Number.POSITIVE_INFINITY,
    ));
  const confidenceScore = confidence === 'high' ? 90 : confidence === 'medium' ? 70 : confidence === 'low' ? 40 : 20;
  const observedTimes = eligible
    .filter(signal => headlineFamilies.some(family => family.provider_family === signal.provider_family))
    .map(signal => Date.parse(signal.checked_at || ''))
    .filter(Number.isFinite);
  const asOf = observedTimes.length ? new Date(Math.max(...observedTimes)).toISOString() : new Date(now).toISOString();

  return {
    condition,
    completeness: acceptedCompleteness,
    evidence_quality: getEvidenceQuality(headlineFamilies, soldSampleCount),
    fair_value: fairValue,
    low: roundMoney(low),
    high: roundMoney(high),
    liquidation_value: liquidationValue,
    confidence,
    confidence_score: Math.max(0, confidenceScore - flags.size * 5),
    sample_count: soldSampleCount,
    independent_family_count: headlineFamilies.length,
    basis: [...families, ...looseFamilies],
    flags: [...flags],
    as_of: asOf,
    evidence_at: evidenceAt == null ? null : new Date(evidenceAt).toISOString(),
    model_version: 'v3',
  };
}

/** True when no price anyone ever asked is on record for the set: no Brickset MSRP
 *  or foreign retail, no priced contents, and retail_price is missing or only
 *  the import's piece-count placeholder. A projection that did not select the
 *  retail columns proves nothing and reads false. */
export function hasNoRealRetail(row: Record<string, unknown>): boolean {
  if (row.pieces === undefined || row.retail_price === undefined) return false;
  if (positive(row.brickset_msrp) || positive(row.bs_retail_alt) || positive(row.bundle_value)) return false;
  return !positive(row.retail_price) || isSynthesizedRetail(row);
}

/** Typical used-complete price as a share of sealed. Mirrors usedToSealedRatio()
 *  in public/js/lib/pure-core.js. */
export function usedToSealedRatio(year: unknown, nowYear = new Date().getFullYear()): number {
  const y = Number(year);
  if (!(y > 1900)) return USED_TO_SEALED[1][1];
  return USED_TO_SEALED.find(([maxAge]) => nowYear - y <= maxAge)![1];
}

/**
 * Settle the two conditions against each other, where one of them has no sales:
 *  - No used sales: estimate a used copy from the sealed value. It used to fall
 *    back to the full sealed price, which overstated 13,348 sets by a third to
 *    more than double.
 *  - The sealed value is only an estimate and sits under what used copies really
 *    sold for: raise it to that price. A sealed copy is not worth less.
 * Evidence is never overridden: two sold-led values stay as they are.
 */
export function reconcileConditions(
  sealed: ValuationStateV3,
  used: ValuationStateV3,
  year: unknown,
): { newState: ValuationStateV3; usedState: ValuationStateV3 } {
  if (used.fair_value && used.confidence !== 'estimated') {
    if (!sealed.fair_value || sealed.confidence !== 'estimated' || sealed.fair_value >= used.fair_value) {
      return { newState: sealed, usedState: used };
    }
    const value = used.fair_value;
    return {
      newState: {
        ...sealed,
        fair_value: value,
        low: roundMoney(Math.min(sealed.low ?? value, used.low ?? value)),
        high: roundMoney(Math.max(sealed.high ?? value, value * 1.35)),
        flags: [...new Set([...sealed.flags, 'wide_range'])],
      },
      usedState: used,
    };
  }
  if (!sealed.fair_value) return { newState: sealed, usedState: used };
  const ratio = usedToSealedRatio(year);
  const value = roundMoney(sealed.fair_value * ratio);
  return {
    newState: sealed,
    usedState: {
      ...used,
      fair_value: value,
      low: roundMoney(Math.min(value * 0.65, (sealed.low ?? sealed.fair_value) * ratio)),
      high: roundMoney(Math.max(value * 1.35, (sealed.high ?? sealed.fair_value) * ratio)),
      liquidation_value: null,
      confidence: 'estimated',
      confidence_score: 20,
      flags: [...new Set([...used.flags, 'used_estimate'])],
      as_of: sealed.as_of,
      evidence_at: sealed.evidence_at ?? null,
    },
  };
}

/** Convert the existing columns into normalized inputs during the dual-write period. */
/** Merchandise themes that get no estimate of any kind (jobs/train-value-model.ts). */
export const NO_ESTIMATE_THEMES = ['Gear', 'Books'];

export function legacySignalsFor(row: Record<string, unknown>): PricingSignal[] {
  const out: PricingSignal[] = [];
  const add = (signal: Omit<PricingSignal, 'currency' | 'match_status' | 'value'> & { value: number | null; match_status?: PricingMatchStatus }) => {
    if (!signal.value) return;
    out.push({ ...signal, value: signal.value, currency: 'USD', match_status: signal.match_status ?? 'verified' });
  };
  const method = String(row.valuation_method || '');
  const cached = iso(row.cached_at);

  add({ source: 'bricklink_new', provider_family: 'bricklink', condition: 'new_sealed', signal_type: 'sold', value: positive(row.bl_new_value), low: positive(row.bl_new_min), high: positive(row.bl_new_max), sample_count: positive(row.bl_new_qty), checked_at: iso(row.bl_cached_at) || cached, source_observed_at: iso(row.bl_cached_at) || cached });
  add({ source: 'bricklink_used', provider_family: 'bricklink', condition: 'used_complete', signal_type: 'sold', value: positive(row.used_value), low: positive(row.bl_used_min), high: positive(row.bl_used_max), sample_count: positive(row.bl_used_qty), checked_at: iso(row.bl_cached_at) || cached, source_observed_at: iso(row.bl_cached_at) || cached });
  add({ source: 'ebay_sold_new', provider_family: 'ebay_market', condition: 'new_sealed', signal_type: 'sold', value: positive(row.ebay_new_value), sample_count: positive(row.ebay_new_qty), checked_at: iso(row.ebay_new_cached_at) || cached, source_observed_at: iso(row.ebay_new_last_sold) || iso(row.ebay_new_cached_at) || cached });
  add({ source: 'ebay_sold_used', provider_family: 'ebay_market', condition: 'used_complete', signal_type: 'sold', value: positive(row.ebay_used_value), sample_count: positive(row.ebay_used_qty), checked_at: iso(row.ebay_used_cached_at) || cached, source_observed_at: iso(row.ebay_used_last_sold) || iso(row.ebay_used_cached_at) || cached });
  // The BrickEconomy figure is an LLM-extracted scrape: quarantine it (visible
  // in diagnostics, ineligible for the fair-value headline) when it is not
  // plausible against INDEPENDENT anchors — real comps, or Brickset's MSRP.
  // A lone $15,000 scrape on an uncorroborated 177-piece kit must never
  // become blended_value just because nothing contradicts it.
  const beNew = positive(row.be_value_new) || (method === 'brickeconomy' ? positive(row.current_value) : null);
  const beTrusted = beNew == null ? false : isPlausibleMarketValue(beNew, {
    retailPrice: independentRetailAnchor({ brickset_msrp: positive(row.brickset_msrp), retail_price: positive(row.retail_price), be_retail: positive(row.be_retail) }),
    pieces: Number(row.pieces) || null,
    corroborators: [positive(row.bl_new_value), positive(row.ebay_new_value), plausibleAskValue(row)],
  });
  add({ source: 'brickeconomy_new', provider_family: 'brickeconomy', condition: 'new_sealed', signal_type: 'modeled', value: beNew, checked_at: iso(row.be_cached_at) || (positive(row.be_value_new) ? null : cached), match_status: beTrusted ? 'verified' : 'quarantined' });
  add({ source: 'brickeconomy_used', provider_family: 'brickeconomy', condition: 'used_complete', signal_type: 'modeled', value: positive(row.be_value_used), checked_at: iso(row.be_cached_at) });
  // eBay asking prices (Browse API) are shown in Compare stores and the set's
  // market section but are not a valuation signal (owner decision 2026-12-31):
  // with the sold evidence hidden, values came out identical with and without
  // them on 9,119 sets, so they only moved confidence/range on ~500 sets.
  // BrickLink fallbacks for sets with fewer than 5 sold lots (StockX, retired
  // 2026-10-13, used to sit here). A 1-4 lot sold average is real sales but too
  // thin for the 5-lot sold gate, so it counts as a modeled guide: alone it gives
  // a low-confidence value, next to a sold family it only shapes the range. The
  // median current NEW listing is an asking signal: alone it is asking_only, never
  // a fair value. Both sit in the bricklink family, so they never pose as an
  // independent confirmation of BrickLink's own sold guide.
  add({ source: 'bricklink_thin_sold', provider_family: 'bricklink', condition: 'new_sealed', signal_type: 'modeled', value: positive(row.bl_thin_value), sample_count: positive(row.bl_thin_qty), checked_at: iso(row.bl_fallback_cached_at) });
  add({ source: 'bricklink_ask', provider_family: 'bricklink', condition: 'new_sealed', signal_type: 'asking', value: positive(row.bl_ask_value), sample_count: positive(row.bl_ask_qty), checked_at: iso(row.bl_fallback_cached_at) });

  // PriceCharting legacy columns are deliberately absent. Existing mappings are
  // quarantined; verified records enter through pricing_signals and collapse into
  // the same ebay_market family as eBay itself.
  // BricksVault value model (jobs/train-value-model.ts): our own estimate, fitted
  // on BrickLink-priced sets. Added for every set that has one, so it takes over
  // as the no-evidence fallback whenever other sources are absent or switched
  // off (source tuning filters signals after this point). As an estimate it never
  // outranks sold, modeled or multi-source asking evidence. It replaces the
  // heuristic formula / AI guess, which backtest worse.
  const model = positive(row.model_value);
  // Neither a real retail nor a piece count: the "retail" is the import's 100-piece
  // stand-in, so any estimate on it is invented (a mask pack at $220). No price
  // is better. ~5,000 catalog rows, mostly gear and books (2026-12-26).
  const weakAnchor = hasNoRealRetail(row);
  if (weakAnchor && !(Number(row.pieces) > 0)) return out;
  if (model) {
    const year = Number(row.year);
    const recent = year > 1900 && new Date().getUTCFullYear() - year <= 3;
    add({ source: 'value_model', provider_family: 'value_model', condition: 'new_sealed', signal_type: 'estimate', value: model, checked_at: iso(row.model_cached_at), weak_anchor: weakAnchor, model_check: recent && !weakAnchor && !positive(row.bundle_value) });
  } else if ((method === 'formula_bulk' || method === 'local') && !NO_ESTIMATE_THEMES.includes(String(row.theme ?? ''))) {
    // Keyrings, apparel, video games and books get no estimate (PR #110); the
    // model already skips them, and the old piece-count formula must not step
    // in for it: it still priced ~1,800 of them (a key chain at $55).
    // The retired AI price guess (PR #109) no longer counts at all: its last
    // stored guesses (~120 items, mostly video games and backpacks at a flat
    // $40-$50) are not evidence of anything.
    add({ source: 'formula', provider_family: 'formula', condition: 'new_sealed', signal_type: 'estimate', value: positive(row.current_value), checked_at: cached, weak_anchor: weakAnchor });
  }
  return out;
}

export function buildForecastV3(
  state: ValuationStateV3,
  history: ValuationHistorySummary = {},
  external?: { twoYear?: number | null; fiveYear?: number | null; sourceBaseline?: number | null; asOf?: string | null },
  now = Date.now(),
): ForecastV3 {
  const fair = state.fair_value;
  const asOf = new Date(now).toISOString();
  if (!fair) return { status: 'insufficient_history', base_value: null, bear: null, base: null, bull: null, confidence: 'estimated', methodology: 'A verified fair value is required before forecasting.', as_of: asOf };

  if (Number(history.points || 0) >= 12 && Number(history.days || 0) >= 180 && positive(history.firstValue) && positive(history.lastValue)) {
    const years = Math.max(0.5, Number(history.days) / 365.25);
    const annual = clamp(Math.pow(Number(history.lastValue) / Number(history.firstValue), 1 / years) - 1, -0.25, 0.25);
    const base = fair * Math.pow(1 + annual, 2);
    return {
      status: 'ready', base_value: fair,
      bear: roundMoney(fair * Math.pow(1 + clamp(annual - 0.08, -0.35, 0.17), 2)),
      base: roundMoney(base),
      bull: roundMoney(fair * Math.pow(1 + clamp(annual + 0.08, -0.17, 0.35), 2)),
      confidence: state.confidence === 'high' ? 'medium' : 'low',
      methodology: 'Two-year bear/base/bull scenarios from at least 180 days and 12 daily fair-value observations.',
      as_of: asOf,
    };
  }

  const sourceBaseline = positive(external?.sourceBaseline);
  const external2y = positive(external?.twoYear);
  if (external2y && sourceBaseline) {
    const ratio = clamp(external2y / sourceBaseline, 0.5, 2.5);
    const base = fair * ratio;
    return {
      status: 'external', base_value: fair,
      bear: roundMoney(base * 0.8), base: roundMoney(base), bull: roundMoney(base * 1.2),
      confidence: 'low',
      methodology: 'External growth scenario rebased to the current verified fair value; not an independent valuation.',
      as_of: external?.asOf || asOf,
    };
  }

  return {
    status: 'insufficient_history', base_value: fair, bear: null, base: null, bull: null,
    confidence: 'low', methodology: 'Forecasts unlock after 180 days of steady price history.', as_of: asOf,
  };
}
