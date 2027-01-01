import { describe, expect, it } from 'vitest';
import { isExactPriceChartingMatch } from './lib/pricecharting';
import {
  freshnessWeight,
  buildForecastV3,
  hasNoRealRetail,
  legacySignalsFor,
  reconcileConditions,
  valueSignalsV3,
  type PricingSignal,
} from './lib/valuation-v3';
import { summarizeValueHistory } from './lib/price-trend';
import { GOLDEN_PRICING_CASES } from './fixtures/pricing-golden';
import { PRICING_WRITE_LIMITS, PRICING_WRITE_REFERENCE_PLAN, projectPricingWrites30d } from './lib/pricing-budget';
import { holdingValueForRollout, pricingV3ReadEnabled } from './lib/market-sources';

const now = new Date().toISOString();
const sold = (
  source: string,
  family: string,
  value: number,
  sampleCount: number,
  condition: PricingSignal['condition'] = 'new_sealed',
): PricingSignal => ({
  source,
  provider_family: family,
  condition,
  signal_type: 'sold',
  currency: 'USD',
  value,
  sample_count: sampleCount,
  source_observed_at: now,
  checked_at: now,
  match_status: 'verified',
});

describe('investment-grade valuation v3', () => {
  it('earns high confidence only from two independent fresh sold families', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 100, 5),
      sold('ebay_sold_new', 'ebay_market', 108, 3),
    ]);
    expect(result.fair_value).toBe(103.92);
    expect(result.confidence).toBe('high');
    expect(result.independent_family_count).toBe(2);
    expect(result.sample_count).toBe(8);
  });

  it.each([null, 'invalid', '2999-01-01', '2020-01-01'])('never earns fresh/high confidence from %s clocks', clock => {
    const result = valueSignalsV3('new_sealed', [
      { ...sold('bricklink_new', 'bricklink', 100, 5), checked_at: clock, source_observed_at: clock },
      { ...sold('ebay_sold_new', 'ebay_market', 108, 3), checked_at: clock, source_observed_at: clock },
    ]);
    expect(result.confidence).not.toBe('high');
    expect(result.basis.every(family => !family.fresh)).toBe(true);
  });

  it('does not borrow unrelated recompute clocks for stored modeled/asking prices', () => {
    const signals = legacySignalsFor({ set_num: 'CLOCK-1', be_value_new: 100, bl_ask_value: 110, cached_at: now });
    const retained = signals.filter(s => ['brickeconomy_new', 'bricklink_ask'].includes(s.source));
    expect(retained).toHaveLength(2);
    for (const signal of retained) {
      expect(signal.checked_at).toBeNull();
      expect(signal.source_observed_at ?? null).toBeNull();
    }
  });

  it('collapses eBay and PriceCharting into one family and never yields high', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('ebay_sold_new', 'ebay_market', 100, 7),
      sold('pricecharting', 'ebay_market', 104, 12),
    ]);
    expect(result.confidence).toBe('medium');
    expect(result.independent_family_count).toBe(1);
    // PriceCharting's 12 is yearly product volume, counted as a small guide (5),
    // so eBay's 7 real sales win the median and supply the family's count.
    expect(result.fair_value).toBe(100);
    expect(result.sample_count).toBe(7);
  });

  it('never reports PriceCharting yearly volume as that many verified sales', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 700, 52),
      sold('pricecharting', 'ebay_market', 720, 1064),
    ]);
    expect(result.independent_family_count).toBe(2);
    expect(result.sample_count).toBe(57);
  });

  it('does not promote explicitly unknown completeness to complete', () => {
    const result = valueSignalsV3('used_complete', [
      { ...sold('bricklink_used', 'bricklink', 100, 5, 'used_complete'), flags: ['completeness_unknown'] },
    ]);
    expect(result.completeness).toBe('unknown');
    expect(result.fair_value).toBeNull();
    expect(result.evidence_quality).toBe('insufficient');
  });

  it('does not headline incomplete evidence as used complete', () => {
    const result = valueSignalsV3('used_complete', [
      { ...sold('bricklink_used', 'bricklink', 100, 5, 'used_complete'), flags: ['incomplete'] },
    ]);
    expect(result.completeness).toBe('incomplete');
    expect(result.fair_value).toBeNull();
    expect(result.evidence_quality).toBe('insufficient');
  });

  it('marks one correlated family thin, not sufficient', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('ebay_sold_new', 'ebay_market', 100, 7),
      sold('pricecharting', 'ebay_market', 104, 12),
    ]);
    expect(result.evidence_quality).toBe('thin');
  });

  it('marks multiple independent fresh verified families sufficient', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 100, 5),
      sold('ebay_sold_new', 'ebay_market', 108, 3),
    ]);
    expect(result.evidence_quality).toBe('sufficient');
  });

  it('keeps asking-only data out of fair and liquidation values', () => {
    const result = valueSignalsV3('new_sealed', [{
      ...sold('ebay_asking', 'ebay_market', 180, 12),
      signal_type: 'asking',
    }]);
    expect(result.fair_value).toBeNull();
    expect(result.liquidation_value).toBeNull();
    expect(result.flags).toContain('asking_only');
  });

  it('drops a sold outlier that two agreeing sold comps contradict', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 100, 8),
      sold('ebay_sold_new', 'ebay_market', 110, 8),
      sold('other_sold', 'other_market', 1000, 8),
    ]);
    expect(result.fair_value).toBeGreaterThanOrEqual(100);
    expect(result.fair_value).toBeLessThanOrEqual(110);
    expect(result.flags).toContain('sold_outlier_rejected');
    expect(result.basis.some(family => family.provider_family === 'other_market')).toBe(false);
  });

  it('flags extreme disagreement it cannot resolve', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 100, 8),
      sold('other_sold', 'other_market', 1000, 8),
    ]);
    expect(result.confidence).toBe('low');
    expect(result.flags).toContain('source_conflict');
  });

  it('never reads legacy PriceCharting complete as sealed or used evidence', () => {
    const signals = legacySignalsFor({
      pc_new_value: 200,
      pc_complete_value: 150,
      pc_cached_at: now,
      valuation_method: 'market',
    });
    expect(signals).toHaveLength(0);
  });

  it('rebases an external forecast to the current fair value', () => {
    const state = valueSignalsV3('new_sealed', [sold('bricklink_new', 'bricklink', 100, 8)]);
    const forecast = buildForecastV3(state, {}, { twoYear: 300, sourceBaseline: 200, asOf: now });
    expect(forecast.status).toBe('external');
    expect(forecast.base_value).toBe(100);
    expect(forecast.base).toBe(150);
  });
});

describe('community comps as a blend family', () => {
  it('BrickLink sold + community sold = two independent families (high reachable)', () => {
    const state = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 100, 6),
      sold('community_comps', 'community', 104, 8),
    ]);
    expect(state.independent_family_count).toBe(2);
    expect(state.confidence).toBe('high'); // 2 fresh verified sold families, tight agreement
    expect(state.fair_value).toBeGreaterThanOrEqual(100);
    expect(state.fair_value).toBeLessThanOrEqual(104);
    expect(state.basis.map((b) => b.provider_family).sort()).toEqual(['bricklink', 'community']);
  });
});

describe('PriceCharting identity regressions', () => {
  it('never maps Finch Dallow #75188 to the standard 75188-1 set', () => {
    expect(isExactPriceChartingMatch(
      '75188-1',
      'Resistance Bomber',
      'LEGO Star Wars Finch Dallow Resistance Bomber #75188',
    )).toBe(false);
  });

  it('accepts an exact set-number and normalized-title match', () => {
    expect(isExactPriceChartingMatch(
      '10300-1',
      'Back to the Future Time Machine',
      'LEGO Back to the Future Time Machine #10300',
    )).toBe(true);
  });
});

describe('100-case pricing golden dataset', () => {
  it('covers the required risk categories with deterministic outcomes', () => {
    expect(GOLDEN_PRICING_CASES).toHaveLength(110);
    expect(new Set(GOLDEN_PRICING_CASES.map(c => c.set_num)).size).toBe(110);

    for (const [index, golden] of GOLDEN_PRICING_CASES.entries()) {
      const price = 80 + index;
      if (golden.scenario === 'identity_collision') {
        const result = valueSignalsV3('new_sealed', [{ ...sold('bricklink_new', 'bricklink', price, 8), match_status: 'quarantined' }]);
        expect(result.fair_value, golden.set_num).toBeNull();
        expect(result.flags, golden.set_num).toContain('identity_unverified');
      } else if (golden.scenario === 'asking_only') {
        const result = valueSignalsV3('new_sealed', [{ ...sold('retail_offer', 'retail', price, 10), signal_type: 'asking' }]);
        expect(result.fair_value, golden.set_num).toBeNull();
        expect(result.flags, golden.set_num).toContain('asking_only');
      } else if (golden.scenario === 'healthy_market') {
        const result = valueSignalsV3('new_sealed', [
          sold('bricklink_new', 'bricklink', price, 5),
          sold('ebay_sold_new', 'ebay_market', price * 1.05, 3),
        ]);
        expect(result.confidence, golden.set_num).toBe('high');
      } else if (golden.scenario === 'single_market' || golden.scenario === 'low_liquidity') {
        const result = valueSignalsV3('new_sealed', [sold('bricklink_new', 'bricklink', price, 5)]);
        expect(result.confidence, golden.set_num).toBe('medium');
        expect(result.liquidation_value, golden.set_num).toBeLessThan(result.fair_value!);
      } else if (golden.scenario === 'thin_market') {
        const result = valueSignalsV3('new_sealed', [sold('ebay_sold_new', 'ebay_market', price, 2)]);
        expect(result.fair_value, golden.set_num).toBeNull();
        expect(result.flags, golden.set_num).toContain('insufficient_sample');
      } else if (golden.scenario === 'history_spike') {
        const result = valueSignalsV3('new_sealed', [sold('bricklink_new', 'bricklink', price * 3, 5)], { recentMedian: price, points: 12 });
        expect(result.confidence, golden.set_num).toBe('low');
        expect(result.flags, golden.set_num).toContain('history_anomaly');
      } else if (golden.scenario === 'condition_divergence') {
        const signals = [
          sold('bricklink_new', 'bricklink', price * 2, 5, 'new_sealed'),
          sold('bricklink_used', 'bricklink', price, 5, 'used_complete'),
        ];
        expect(valueSignalsV3('new_sealed', signals).fair_value, golden.set_num).toBe(price * 2);
        expect(valueSignalsV3('used_complete', signals).fair_value, golden.set_num).toBe(price);
      }
    }
  });
});

describe('D1 pricing write plan', () => {
  it('stays under both the pricing pipeline and operational monthly targets', () => {
    const projected = projectPricingWrites30d(PRICING_WRITE_REFERENCE_PLAN);
    expect(projected).toBeLessThan(PRICING_WRITE_LIMITS.pricing_pipeline_monthly);
    expect(projected).toBeLessThan(PRICING_WRITE_LIMITS.operational_30d);
  });
});

describe('pricing v3 rollout consistency', () => {
  const holding = {
    set_num: '75192-1', condition: 'used_good', quantity: 1,
    blended_value: 800, ebay_used_value: 600,
    v3_new_fair: 900, v3_used_fair: 650,
  };

  it('uses one condition-aware chain at 0% and 100%', () => {
    expect(holdingValueForRollout(holding, 0)).toBe(600);
    expect(holdingValueForRollout(holding, 100)).toBe(650);

    expect(holdingValueForRollout({ ...holding, pc_new_value: 999 }, 0)).toBe(650);
  });

  it('assigns partial rollout deterministically by set number', () => {
    const first = pricingV3ReadEnabled(holding.set_num, 10);
    expect(pricingV3ReadEnabled(holding.set_num, 10)).toBe(first);
    expect(pricingV3ReadEnabled(holding.set_num, 0)).toBe(false);
    expect(pricingV3ReadEnabled(holding.set_num, 100)).toBe(true);
  });
});

describe('stale evidence', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const aged = (signal: PricingSignal, days: number): PricingSignal => ({
    ...signal, checked_at: daysAgo(days), source_observed_at: daysAgo(days),
  });

  it('takes a family count from the signal that set its price, not a stale loser', () => {
    const result = valueSignalsV3('new_sealed', [
      aged(sold('ebay_sold_new', 'ebay_market', 200, 100), 100),
      sold('ebay_sold_new_2', 'ebay_market', 105, 5),
    ]);
    expect(result.fair_value).toBe(105);
    expect(result.sample_count).toBe(5);
  });

  it('caps two stale families that disagree at low, like one stale family', () => {
    const result = valueSignalsV3('new_sealed', [
      aged(sold('bricklink_new', 'bricklink', 100, 10), 40),
      aged(sold('ebay_sold_new', 'ebay_market', 160, 10), 40),
    ]);
    expect(result.confidence).toBe('low');
  });
  const modeled = (value: number, days = 0): PricingSignal => ({
    ...aged(sold('brickeconomy_new', 'brickeconomy', value, 0), days), signal_type: 'modeled',
  });

  it('keeps a stale sold comp at medium when a fresh guide agrees', () => {
    const result = valueSignalsV3('new_sealed', [aged(sold('pricecharting', 'ebay_market', 100, 20), 40), modeled(110)]);
    expect(result.fair_value).toBe(100);
    expect(result.confidence).toBe('medium');
    expect(result.flags).toContain('stale_source');
  });

  it('stays low when the fresh guide disagrees with the stale sold comp', () => {
    const result = valueSignalsV3('new_sealed', [aged(sold('pricecharting', 'ebay_market', 100, 20), 40), modeled(140)]);
    expect(result.confidence).toBe('low');
  });

  it('stays low when the guide is stale too', () => {
    const result = valueSignalsV3('new_sealed', [aged(sold('pricecharting', 'ebay_market', 100, 20), 40), modeled(105, 30)]);
    expect(result.confidence).toBe('low');
  });

  it('lets a fresh sold family outweigh a stale one', () => {
    const result = valueSignalsV3('new_sealed', [
      sold('bricklink_new', 'bricklink', 100, 5),
      aged(sold('pricecharting', 'ebay_market', 120, 20), 40),
    ]);
    // Geometric mean with the stale family at half weight: nearer the fresh one.
    expect(result.fair_value).toBe(106.27);
  });

  it('drops a half-year-old sold comp when other evidence remains', () => {
    const result = valueSignalsV3('new_sealed', [aged(sold('ebay_sold_new', 'ebay_market', 300, 10), 200), modeled(100)]);
    expect(result.fair_value).toBe(100);
    expect(result.flags).toContain('expired_source');
  });

  it('keeps a half-year-old sold comp when it is the only evidence', () => {
    const result = valueSignalsV3('new_sealed', [aged(sold('ebay_sold_new', 'ebay_market', 300, 10), 200)]);
    expect(result.fair_value).toBe(300);
    expect(result.confidence).toBe('low');
    expect(result.flags).toContain('expired_source');
  });
});

describe('reliability round 5', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const modeled = (value: number): PricingSignal => ({ ...sold('brickeconomy_new', 'brickeconomy', value, 0), signal_type: 'modeled' });
  const ask = (value: number, source = 'ebay_asking', family = 'ebay_market'): PricingSignal => ({
    ...sold(source, family, value, 10), signal_type: 'asking',
  });

  it('keeps a re-confirmed PriceCharting figure fresh even when its value is months old', () => {
    const pc = { ...sold('pricecharting', 'ebay_market', 100, 20), source_observed_at: daysAgo(200), checked_at: daysAgo(2) };
    const result = valueSignalsV3('new_sealed', [pc]);
    expect(result.basis[0].fresh).toBe(true);
    expect(result.flags).not.toContain('stale_source');
  });

  it('still ages out an individual sold comp observed long ago', () => {
    const comp = { ...sold('ebay_sold_new', 'ebay_market', 100, 5), source_observed_at: daysAgo(120), checked_at: daysAgo(2) };
    const result = valueSignalsV3('new_sealed', [comp]);
    expect(result.basis[0].fresh).toBe(false);
    expect(result.flags).toContain('stale_source');
  });

  it('does not call PriceCharting fresh when nobody re-confirmed it', () => {
    const pc = { ...sold('pricecharting', 'ebay_market', 100, 20), source_observed_at: daysAgo(200), checked_at: daysAgo(30) };
    expect(valueSignalsV3('new_sealed', [pc]).basis[0].fresh).toBe(false);
  });

  it('does not flag stale data for an old row that lost to fresher evidence in its family', () => {
    const oldComp = { ...sold('ebay_sold_new', 'ebay_market', 100, 5), source_observed_at: daysAgo(60), checked_at: daysAgo(60) };
    const result = valueSignalsV3('new_sealed', [oldComp, sold('pricecharting', 'ebay_market', 104, 20)]);
    expect(result.basis[0].fresh).toBe(true);
    expect(result.flags).not.toContain('stale_source');
  });

  it('reads a listing priced above the market guide as a premium, not a conflict', () => {
    const result = valueSignalsV3('new_sealed', [modeled(100), ask(180)]);
    expect(result.flags).not.toContain('source_conflict');
    expect(result.confidence).toBe('low');
    expect(result.fair_value).toBe(100);
  });

  it('still flags listings far below, or wildly above, the market guide', () => {
    expect(valueSignalsV3('new_sealed', [modeled(100), ask(60)]).flags).toContain('source_conflict');
    expect(valueSignalsV3('new_sealed', [modeled(100), ask(300)]).flags).toContain('source_conflict');
  });

  it('keeps two guides of the same kind to the 1.4x agreement rule', () => {
    const result = valueSignalsV3('new_sealed', [ask(100), ask(150, 'stockx_ask', 'stockx')]);
    expect(result.flags).toContain('source_conflict');
  });

  it('does not flag a StockX ask above a sold headline', () => {
    const result = valueSignalsV3('new_sealed', [sold('pricecharting', 'ebay_market', 100, 20), ask(170, 'stockx_ask', 'stockx')]);
    expect(result.flags).not.toContain('source_conflict');
    const below = valueSignalsV3('new_sealed', [sold('pricecharting', 'ebay_market', 100, 20), ask(60, 'stockx_ask', 'stockx')]);
    expect(below.flags).toContain('source_conflict');
  });
});

describe('family freshness follows the selected value', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  it('a fresh PriceCharting sibling outweighs an old-observation eBay comp and keeps the family fresh', () => {
    const oldComp = { ...sold('ebay_sold_new', 'ebay_market', 300, 20), source_observed_at: daysAgo(120), checked_at: daysAgo(1) };
    const pc = { ...sold('pricecharting', 'ebay_market', 100, 3), source_observed_at: daysAgo(200), checked_at: daysAgo(1) };
    const result = valueSignalsV3('new_sealed', [oldComp, pc]);
    expect(result.basis[0].value).toBe(100);
    expect(result.basis[0].fresh).toBe(true);
  });

  it('a family whose value came from a stale comp is stale', () => {
    const oldComp = { ...sold('ebay_sold_new', 'ebay_market', 300, 20), source_observed_at: daysAgo(120), checked_at: daysAgo(1) };
    const stalePc = { ...sold('pricecharting', 'ebay_market', 100, 3), checked_at: daysAgo(40) };
    const result = valueSignalsV3('new_sealed', [oldComp, stalePc]);
    expect(result.basis[0].fresh).toBe(false);
    expect(result.flags).toContain('stale_source');
  });
});

describe('opened copies', () => {
  const row = { set_num: '10182-1', condition: 'new', blended_value: 3133, current_value: 3399, bl_new_value: 2122, bl_new_qty: 7 };
  it('caps an opened copy at the BrickLink new-sale average', () => {
    expect(holdingValueForRollout(row, 0)).toBe(2122);
    expect(holdingValueForRollout({ ...row, v3_new_fair: 3000 }, 100)).toBe(2122);
  });
  it('keeps the sealed value without BrickLink new sales, for sealed copies, and when BrickLink is higher', () => {
    expect(holdingValueForRollout({ ...row, bl_new_qty: 0 }, 0)).toBe(3133);
    expect(holdingValueForRollout({ ...row, condition: 'sealed' }, 0)).toBe(3133);
    expect(holdingValueForRollout({ ...row, bl_new_value: 4000 }, 0)).toBe(3133);
  });
});

describe('freshnessWeight', () => {
  const now = Date.parse('2026-11-12T00:00:00Z');
  const daysAgo = (d: number) => new Date(now - d * 86400000).toISOString();
  const sig = (checked: number, extra: Record<string, unknown> = {}) => ({
    set_num: 'X-1', source: 'bricklink_sold', provider_family: 'bricklink', condition: 'new_sealed',
    signal_type: 'sold', value: 100, checked_at: daysAgo(checked), source_observed_at: daysAgo(checked), ...extra,
  }) as any;

  it('decays smoothly instead of dropping at day 15', () => {
    expect(freshnessWeight(sig(5), now)).toBe(1);
    expect(freshnessWeight(sig(10), now)).toBe(1);
    const d14 = freshnessWeight(sig(14), now);
    const d15 = freshnessWeight(sig(15), now);
    expect(d14).toBeGreaterThan(0.8);
    expect(d14 - d15).toBeLessThan(0.05); // no cliff
    expect(freshnessWeight(sig(24), now)).toBeCloseTo(0.5, 2);
    expect(freshnessWeight(sig(60), now)).toBe(0.35);
  });

  it('keeps an old sold observation and a missing check date at the stale floor', () => {
    expect(freshnessWeight(sig(2, { source_observed_at: daysAgo(120) }), now)).toBe(0.35);
    expect(freshnessWeight(sig(2, { checked_at: null, source_observed_at: null }), now)).toBe(0.35);
  });
});

describe('used copies without used sales', () => {
  const state = (signals: PricingSignal[], condition: 'new_sealed' | 'used_complete') => valueSignalsV3(condition, signals);
  const year = new Date().getFullYear();

  it('estimates them from the sealed price by age instead of using the full sealed price', () => {
    const sealed = state([sold('bricklink_new', 'bricklink', 200, 8)], 'new_sealed');
    const none = state([], 'used_complete');
    const value = (y: unknown) => reconcileConditions(sealed, none, y).usedState;
    expect(value(year).fair_value).toBe(150);
    expect(value(year - 10).fair_value).toBe(128);
    expect(value(year - 15).fair_value).toBe(104);
    expect(value(year - 30).fair_value).toBe(84);
    expect(value(null).fair_value).toBe(128);
    expect(value(year)).toMatchObject({ confidence: 'estimated', liquidation_value: null });
    expect(value(year).flags).toContain('used_estimate');
    expect(value(year).low!).toBeLessThan(150);
    expect(value(year).high!).toBeGreaterThan(150);
  });

  it('never replaces real used sales, and re-derives a stored estimate when the sealed price moves', () => {
    const sealed = state([sold('bricklink_new', 'bricklink', 200, 8)], 'new_sealed');
    const used = state([sold('bricklink_used', 'bricklink', 90, 8, 'used_complete')], 'used_complete');
    expect(reconcileConditions(sealed, used, year)).toEqual({ newState: sealed, usedState: used });
    const stored = reconcileConditions(sealed, state([], 'used_complete'), year).usedState;
    const dearer = state([sold('bricklink_new', 'bricklink', 400, 8)], 'new_sealed');
    expect(reconcileConditions(dearer, stored, year).usedState.fair_value).toBe(300);
  });

  it('lifts a sealed ESTIMATE to what used copies sold for, but leaves sealed sales alone', () => {
    const used = state([sold('bricklink_used', 'bricklink', 65, 8, 'used_complete')], 'used_complete');
    const guess = state([{ ...sold('value_model', 'value_model', 9.4, 0), signal_type: 'estimate' }], 'new_sealed');
    const lifted = reconcileConditions(guess, used, 2000).newState;
    expect(lifted.fair_value).toBe(used.fair_value);
    expect(lifted.confidence).toBe('estimated');
    expect(lifted.high!).toBeGreaterThan(lifted.fair_value!);
    const sealed = state([sold('bricklink_new', 'bricklink', 50, 8)], 'new_sealed');
    expect(reconcileConditions(sealed, used, 2000).newState).toBe(sealed);
  });

  it('values a used holding the same way, with or without an engine state', () => {
    const holding = { set_num: '10179-1', condition: 'used_good', quantity: 1, year, blended_value: 200, current_value: 200 };
    expect(holdingValueForRollout(holding, 0)).toBe(150);
    expect(holdingValueForRollout({ ...holding, v3_new_fair: 300 }, 100)).toBe(225);
    expect(holdingValueForRollout({ ...holding, v3_new_fair: 300, v3_used_fair: 190 }, 100)).toBe(190);
    // The engine judged the raw used figure too thin: it must not come back.
    expect(holdingValueForRollout({ ...holding, v3_new_fair: 300, ebay_used_value: 20 }, 100)).toBe(225);
    expect(holdingValueForRollout({ ...holding, condition: 'sealed', v3_new_fair: 300 }, 100)).toBe(300);
  });
});

describe('estimates that rest on a placeholder retail', () => {
  const base = { set_num: 'X-1', valuation_method: 'formula_bulk', theme: 'Town', current_value: 11, model_value: 12, model_cached_at: now, cached_at: now };
  const estimate = (row: Record<string, unknown>) => valueSignalsV3('new_sealed', legacySignalsFor(row));

  it('gives no value without a retail price or a piece count', () => {
    const mask = { ...base, pieces: 0, retail_price: 11 };
    expect(hasNoRealRetail(mask)).toBe(true);
    expect(estimate(mask).fair_value).toBeNull();
    // Any real anchor brings the estimate back.
    for (const anchor of [{ brickset_msrp: 15 }, { bs_retail_alt: 15 }, { bundle_value: 30 }]) {
      expect(estimate({ ...mask, ...anchor }).fair_value).toBe(12);
    }
    // A projection without the retail columns proves nothing.
    expect(hasNoRealRetail({ set_num: 'X-1' })).toBe(false);
  });

  it('shows a much wider range than for a real retail price', () => {
    const real = estimate({ ...base, pieces: 100, retail_price: 15, brickset_msrp: 15 });
    const placeholder = estimate({ ...base, pieces: 100, retail_price: 11 });
    expect(real).toMatchObject({ fair_value: 12, confidence: 'estimated' });
    expect(real.high!).toBeCloseTo(12 * 1.35, 1);
    expect(placeholder).toMatchObject({ fair_value: 12, low: 6, high: 36, confidence: 'estimated' });
    expect(placeholder.flags).toContain('wide_range');
  });

  it('counts such a holding as unpriced, unless used copies of it sell', () => {
    const mask = { set_num: 'X-1', condition: 'sealed', quantity: 1, valuation_method: 'formula_bulk', pieces: 0, theme: 'Bionicle', retail_price: 11, brickset_msrp: null, current_value: 220 };
    expect(holdingValueForRollout(mask, 100)).toBe(0);
    expect(holdingValueForRollout({ ...mask, condition: 'used_good' }, 100)).toBe(0);
    expect(holdingValueForRollout({ ...mask, condition: 'used_good', v3_used_fair: 30 }, 100)).toBe(30);
    expect(holdingValueForRollout({ ...mask, brickset_msrp: 15 }, 100)).toBe(220);
  });
});

describe('estimates the engine no longer makes (2027-01-01)', () => {
  const row = { set_num: 'G-1', valuation_method: 'formula_bulk', pieces: 1, retail_price: 4.99, brickset_msrp: 4.99, current_value: 55, cached_at: now };
  const estimate = (r: Record<string, unknown>) => valueSignalsV3('new_sealed', legacySignalsFor(r));

  it('gives merchandise no formula estimate, but real sales still price it', () => {
    expect(estimate({ ...row, theme: 'Gear' }).fair_value).toBeNull();
    expect(estimate({ ...row, theme: 'Books' }).fair_value).toBeNull();
    expect(estimate({ ...row, theme: 'Town' }).fair_value).toBe(55);
    const withSale = valueSignalsV3('new_sealed', [...legacySignalsFor({ ...row, theme: 'Gear' }), sold('pricecharting', 'ebay_market', 20, 5)]);
    expect(withSale.fair_value).toBe(20);
  });

  it('ignores the retired AI price guess', () => {
    expect(estimate({ ...row, theme: 'Town', valuation_method: 'ai', current_value: 45 }).fair_value).toBeNull();
  });

  it('does not fall back to the stored number in a collection total', () => {
    const holding = { ...row, theme: 'Gear', condition: 'sealed', quantity: 1 };
    expect(holdingValueForRollout(holding, 100)).toBe(0);
    expect(holdingValueForRollout({ ...holding, theme: 'Town' }, 100)).toBe(55);
    expect(holdingValueForRollout({ ...holding, theme: 'Town', valuation_method: 'ai' }, 100)).toBe(0);
  });
});

describe('two or more sold families', () => {
  it('takes their geometric mean, not the heavier family', () => {
    // PriceCharting's volume used to decide alone; Brick Owl only widened the range.
    const r = valueSignalsV3('new_sealed', [sold('pricecharting', 'ebay_market', 80, 40), sold('bricklink_new', 'bricklink', 125, 6)]);
    expect(r.fair_value).toBe(100);
    expect(r.low).toBeLessThanOrEqual(80);
    expect(r.high).toBeGreaterThanOrEqual(125);
  });
});

describe('value history behind the forecast', () => {
  const DAY = 86_400_000;
  const end = Date.parse('2026-12-01');
  const series = (days: number, value: (daysAgo: number) => number) => Array.from({ length: days + 1 }, (_, i) => ({
    snapshot_date: new Date(end - (days - i) * DAY).toISOString().slice(0, 10), current_value: value(days - i),
  }));
  const sealed = () => valueSignalsV3('new_sealed', [sold('bricklink_new', 'bricklink', 110, 8)]);

  it('reaches past 180 days, so a steady set unlocks a forecast', () => {
    const history = summarizeValueHistory(series(300, (ago) => 110 - ago / 30), end);
    expect(history.days).toBe(300);
    expect(history.points).toBeLessThanOrEqual(92); // the 90-day guard is unchanged
    expect(history.recentMedian).toBeCloseTo(108.5, 0);
    expect(buildForecastV3(sealed(), history).status).toBe('ready');
  });

  it('never reads a re-pricing as growth', () => {
    // A source switched off 60 days ago: the value jumped 60% in one day.
    const history = summarizeValueHistory(series(300, (ago) => (ago > 60 ? 70 : 112)), end);
    expect(history.days).toBe(60);
    expect(history.firstValue).toBe(112);
    expect(buildForecastV3(sealed(), history).status).toBe('insufficient_history');
  });

  it('handles an empty history', () => {
    expect(summarizeValueHistory([], end)).toEqual({ recentMedian: null, points: 0, days: 0, firstValue: null, lastValue: null });
  });
});

describe('eBay asking prices are not a valuation signal (2026-12-31)', () => {
  it('legacySignalsFor emits no eBay ask, and an ask does not move confidence or range', async () => {
    const { legacySignalsFor, valueSignalsV3 } = await import('./lib/valuation-v3');
    const now = new Date().toISOString();
    const base = { set_num: '10001-1', year: 2015, brickset_msrp: 100, bl_ask_value: 150, bl_ask_qty: 6, bl_fallback_cached_at: now };
    const withAsk = { ...base, ebay_ask_value: 400, ebay_ask_qty: 9, ebay_ask_cached_at: now };
    expect(legacySignalsFor(withAsk).some(s => s.source.startsWith('ebay'))).toBe(false);
    const a = valueSignalsV3('new_sealed', legacySignalsFor(base));
    const b = valueSignalsV3('new_sealed', legacySignalsFor(withAsk));
    expect([b.fair_value, b.low, b.high, b.confidence, b.flags]).toEqual([a.fair_value, a.low, a.high, a.confidence, a.flags]);
  });
});
