import { describe, expect, it } from 'vitest';
import { ageWidening, reconcileConditions, valueSignalsV3, type PricingSignal } from './lib/valuation-v3';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-29T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

const soldComp = (value: number, observedDaysAgo: number, checkedDaysAgo = observedDaysAgo): PricingSignal => ({
  source: 'ebay_sold_new', provider_family: 'ebay_market', condition: 'new_sealed', signal_type: 'sold',
  currency: 'USD', value, sample_count: 6, match_status: 'verified',
  source_observed_at: daysAgo(observedDaysAgo), checked_at: daysAgo(checkedDaysAgo),
});

describe('price age widens the range', () => {
  it('adds nothing in the first month, then 2.5 points a month up to 20', () => {
    expect(ageWidening(null)).toBe(0);
    expect(ageWidening(0)).toBe(0);
    expect(ageWidening(30)).toBe(0);
    expect(ageWidening(31)).toBe(0.025);
    expect(ageWidening(60)).toBe(0.025);
    expect(ageWidening(61)).toBe(0.05);
    expect(ageWidening(165)).toBe(0.125);
    expect(ageWidening(400)).toBe(0.2);
  });

  it('keeps a fresh sold price tight and reports when it was seen', () => {
    const state = valueSignalsV3('new_sealed', [soldComp(100, 3)], {}, NOW);
    expect(state.low).toBe(85);
    expect(state.high).toBe(115);
    expect(state.evidence_at).toBe(daysAgo(3));
  });

  it('widens a five-month-old sold price and dates it by the sale, not the re-check', () => {
    const state = valueSignalsV3('new_sealed', [soldComp(100, 165, 165)], {}, NOW);
    expect(state.fair_value).toBe(100);
    // low confidence (stale) 30% + 12.5 points for five months of age
    expect(state.confidence).toBe('low');
    expect(state.low).toBe(57.5);
    expect(state.high).toBe(142.5);
    expect(state.evidence_at).toBe(daysAgo(165));
  });

  it('dates a re-published guide by its last re-check', () => {
    const guide: PricingSignal = { ...soldComp(100, 200, 1), source: 'pricecharting' };
    const state = valueSignalsV3('new_sealed', [guide], {}, NOW);
    expect(state.evidence_at).toBe(daysAgo(1));
    expect(state.low).toBe(85);
  });

  it('a fresh family next to an old one keeps the range tight', () => {
    const fresh: PricingSignal = { ...soldComp(104, 2), source: 'bricklink_new', provider_family: 'bricklink' };
    const state = valueSignalsV3('new_sealed', [soldComp(100, 150), fresh], {}, NOW);
    expect(state.evidence_at).toBe(daysAgo(2));
    expect(state.high! / state.fair_value!).toBeLessThan(1.35);
  });

  it('leaves the placeholder-retail estimate range alone', () => {
    const estimate: PricingSignal = {
      source: 'value_model', provider_family: 'value_model', condition: 'new_sealed', signal_type: 'estimate',
      currency: 'USD', value: 12, match_status: 'verified', checked_at: daysAgo(90), weak_anchor: true,
    };
    const state = valueSignalsV3('new_sealed', [estimate], {}, NOW);
    expect(state).toMatchObject({ low: 6, high: 36 });
  });

  it('has no evidence date without a headline, and the used estimate inherits the sealed one', () => {
    const empty = valueSignalsV3('used_complete', [], {}, NOW);
    expect(empty.evidence_at).toBeNull();
    const sealed = valueSignalsV3('new_sealed', [soldComp(100, 3)], {}, NOW);
    const { usedState } = reconcileConditions(sealed, empty, 2024);
    expect(usedState.evidence_at).toBe(sealed.evidence_at);
  });
});
