/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  accuracyFlags, accuracyMetrics, ageBand, buildAccuracyReport, latestAccuracyReport,
  priceBand, runPriceAccuracy, segmentPairs, type AccuracyPair,
} from './lib/price-accuracy';
import { applyTestTables } from './test-schema';
import type { Env } from './types';

const pair = (o: Partial<AccuracyPair> = {}): AccuracyPair => ({
  set_num: 'S-1', name: 'Set', condition: 'new_sealed', source: 'pricecharting',
  predicted: 100, observed: 100, low: 80, high: 120, confidence: 'medium', sample_count: 10,
  year: 2020, theme: 'Star Wars', retired: 1, ...o,
});
const many = (n: number, o: Partial<AccuracyPair> = {}) =>
  Array.from({ length: n }, (_, i) => pair({ set_num: `S-${i}`, ...o }));

describe('accuracy maths', () => {
  it('reads direction and size of the miss in percent', () => {
    const high = accuracyMetrics(many(10, { predicted: 125, observed: 100 }));
    expect(high.bias_pct).toBe(25);
    expect(high.typical_miss_pct).toBe(25);
    expect(high.within_band_pct).toBe(100);
    const low = accuracyMetrics(many(10, { predicted: 50, observed: 100 }));
    expect(low.bias_pct).toBe(-50);
    expect(low.typical_miss_pct).toBe(100); // half the price = 2x off, log-symmetric
    expect(low.within_band_pct).toBe(0);
  });
  it('counts sales inside our stored range and stays null when thin', () => {
    const ps = many(10);
    ps[0].observed = 200;
    expect(accuracyMetrics(ps).in_range_pct).toBe(90);
    const thin = accuracyMetrics(many(9));
    expect(thin.n).toBe(9);
    expect(thin.typical_miss_pct).toBeNull();
    expect(thin.bias_pct).toBeNull();
  });
  it('bands price and age', () => {
    expect(priceBand(24.99)).toBe('Under $25');
    expect(priceBand(600)).toBe('$500+');
    const now = new Date('2026-12-27T05:00:00Z');
    expect(ageBand(2026, now)).toBe('This year');
    expect(ageBand(2024, now)).toBe('1-2 years old');
    expect(ageBand(2010, now)).toBe('Over 10 years old');
    expect(ageBand(null, now)).toBe('Unknown year');
  });
});

describe('flags', () => {
  const now = new Date('2026-12-27T05:00:00Z');
  it('flags a kind of set we consistently over-price', () => {
    const pairs = [...many(30, { theme: 'Duplo', predicted: 150 }), ...many(30, { theme: 'Technic' })];
    const segments = segmentPairs(pairs, now);
    const flags = accuracyFlags({ overall: accuracyMetrics(pairs), segments, collector_sales: accuracyMetrics([]) }, null, { theme: 'Theme' });
    const duplo = flags.find(f => f.segment === 'Theme: Duplo');
    expect(duplo?.kind).toBe('segment_bias');
    expect(duplo?.detail).toContain('50% too high');
    expect(flags.some(f => f.segment === 'Theme: Technic')).toBe(false);
  });
  it('flags a week that got clearly worse and a segment that slipped', () => {
    const good = many(40);
    const bad = many(40, { predicted: 135 });
    const prev = { overall: accuracyMetrics(good), segments: segmentPairs(good, now) };
    const cur = { overall: accuracyMetrics(bad), segments: segmentPairs(bad, now), collector_sales: accuracyMetrics([]) };
    const flags = accuracyFlags(cur, prev);
    expect(flags.some(f => f.kind === 'worse_than_last_week')).toBe(true);
    expect(flags.some(f => f.kind === 'band_drop')).toBe(true);
  });
  it('does not flag small segments', () => {
    const pairs = many(12, { predicted: 300 });
    const flags = accuracyFlags({ overall: accuracyMetrics(pairs), segments: segmentPairs(pairs, now), collector_sales: accuracyMetrics([]) }, null);
    expect(flags).toEqual([]);
  });
});

describe('weekly report from D1', () => {
  const e = env as unknown as Env;
  const asOf = new Date('2026-12-27T05:00:00Z');
  beforeEach(async () => {
    await applyTestTables(e.DB, ['lego_sets', 'pricing_signals', 'set_valuation_history_v2', 'set_value_history', 'realized_sales', 'price_accuracy_reports']);
    for (const t of ['lego_sets', 'pricing_signals', 'set_valuation_history_v2', 'set_value_history', 'realized_sales', 'price_accuracy_reports']) {
      await e.DB.exec(`DELETE FROM ${t}`);
    }
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 12; i++) {
      const set = `100${i}-1`;
      stmts.push(e.DB.prepare(`INSERT INTO lego_sets (set_num, name, year, theme, retired) VALUES (?, ?, 2021, 'City', 1)`).bind(set, `City ${i}`));
      // Snapshot on 2026-11-26 (on/before the 30-day origin 2026-11-27).
      stmts.push(e.DB.prepare(`INSERT INTO set_valuation_history_v2 (set_num, condition, snapshot_date, fair_value, low, high, confidence)
        VALUES (?, 'new_sealed', '2026-11-26', 120, 100, 140, 'medium')`).bind(set));
      // Sold after the snapshot: counts.
      stmts.push(e.DB.prepare(`INSERT INTO pricing_signals (set_num, source, provider_family, condition, signal_type, currency, value, sample_count, source_observed_at, checked_at, match_status)
        VALUES (?, 'pricecharting', 'ebay_market', 'new_sealed', 'sold', 'USD', 100, 8, '2026-12-20 04:30:00', '2026-12-20 04:30:00', 'verified')`).bind(set));
      // Asking price and a stale sold figure: never count.
      stmts.push(e.DB.prepare(`INSERT INTO pricing_signals (set_num, source, provider_family, condition, signal_type, currency, value, sample_count, source_observed_at, checked_at, match_status)
        VALUES (?, 'ebay_ask', 'ebay_market', 'new_sealed', 'asking', 'USD', 500, 8, '2026-12-20', '2026-12-20', 'verified')`).bind(set));
      stmts.push(e.DB.prepare(`INSERT INTO pricing_signals (set_num, source, provider_family, condition, signal_type, currency, value, sample_count, source_observed_at, checked_at, match_status)
        VALUES (?, 'ebay_sold_new', 'ebay_market', 'new_sealed', 'sold', 'USD', 10, 50, '2026-07-20', '2026-07-20', 'verified')`).bind(set));
    }
    // A set with sales but no snapshot is counted, not paired.
    stmts.push(e.DB.prepare(`INSERT INTO lego_sets (set_num, name, year, theme) VALUES ('999-1', 'New', 2026, 'City')`));
    stmts.push(e.DB.prepare(`INSERT INTO pricing_signals (set_num, source, provider_family, condition, signal_type, currency, value, sample_count, source_observed_at, checked_at, match_status)
      VALUES ('999-1', 'pricecharting', 'ebay_market', 'new_sealed', 'sold', 'USD', 50, 3, '2026-12-20', '2026-12-20', 'verified')`));
    await e.DB.batch(stmts);
  });

  it('pairs last month\'s value with later sales only', async () => {
    const r = await buildAccuracyReport(e.DB, { asOf });
    expect(r.counts.pairs).toBe(12);
    expect(r.counts.no_snapshot).toBe(1);
    expect(r.overall.bias_pct).toBe(20);
    expect(r.overall.in_range_pct).toBe(100);
    expect(r.segments.theme[0]).toMatchObject({ key: 'City', n: 12 });
    expect(r.biggest_misses[0]).toMatchObject({ our_value: 120, sold: 100, miss_pct: 20 });
  });

  it('stores one row a day and the next week compares against it', async () => {
    const first = await runPriceAccuracy(e, { asOf, notify: false });
    expect(first).toMatchObject({ report_date: '2026-12-27', pairs: 12, notified: false });
    await runPriceAccuracy(e, { asOf, notify: false });
    const rows = await e.DB.prepare('SELECT COUNT(*) AS n FROM price_accuracy_reports').first<{ n: number }>();
    expect(rows?.n).toBe(1);
    const latest = await latestAccuracyReport(e.DB);
    expect(latest?.report_date).toBe('2026-12-27');
    const next = await buildAccuracyReport(e.DB, { asOf: new Date('2027-01-03T05:00:00Z') });
    expect(next.previous?.report_date).toBe('2026-12-27');
  });
});
