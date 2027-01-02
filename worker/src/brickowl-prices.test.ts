/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { extractPrices, mapBoidsToSets, parseCsv, runBrickOwlPrices, BRICKOWL_SOURCE } from './jobs/brickowl-prices';
import { valueMarketSignals } from './lib/market-sources';
import { applyTestTables } from './test-schema';

const db = (env as any).DB as D1Database;

const CSV_HEADER = 'boid,current_total_lots_new,2year_average_new,6months_average_new,6months_average_used';

function fakeFetch(idList: unknown, csv: string, calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.pathname.endsWith('/catalog/id_list')) return new Response(JSON.stringify(idList));
    if (url.pathname.endsWith('/catalog/price_history_bulk')) return new Response(csv);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('Brick Owl parsing', () => {
  it('parses quoted CSV fields', () => {
    expect(parseCsv('a,b\n"1,5","x ""y"""\r\n')).toEqual([['a', 'b'], ['1,5', 'x "y"']]);
  });

  it('maps BOIDs to set numbers one-to-one and drops ambiguous pairs', () => {
    const { map, ambiguous } = mapBoidsToSets(JSON.stringify({ boids: {
      '100': ['75192-1'],
      '101': ['10179'], // bare number -> -1
      '102': ['6000-1', '6000-2'], // one BOID, two sets
      '103': ['7000-1'],
      '104': ['7000-1'], // one set, two BOIDs
    } }));
    expect(map.get('100')).toBe('75192-1');
    expect(map.get('101')).toBe('10179-1');
    expect(map.has('102')).toBe(false);
    expect(map.has('103') || map.has('104')).toBe(false);
    expect(ambiguous).toBe(3);
  });

  it('takes the 6-month average, else the 2-year one, for new and used, by header name', () => {
    const map = new Map([['100', '75192-1'], ['101', '10179-1'], ['102', '1-1']]);
    const csv = `${CSV_HEADER}\n100,12,610,600,400\n101,3,2500,,\n102,0,,,50\n999,1,5,5,5\n`;
    const { prices, rows } = extractPrices(csv, map);
    expect(rows).toBe(4);
    expect(prices).toEqual([
      { setNum: '75192-1', boid: '100', condition: 'new_sealed', gbp: 600, window: 'six_month', lots: 12 },
      { setNum: '75192-1', boid: '100', condition: 'used_complete', gbp: 400, window: 'six_month', lots: null },
      { setNum: '10179-1', boid: '101', condition: 'new_sealed', gbp: 2500, window: 'two_year', lots: 3 },
      { setNum: '1-1', boid: '102', condition: 'used_complete', gbp: 50, window: 'six_month', lots: null },
    ]);
  });
});

describe('runBrickOwlPrices', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'pricing_signals', 'app_settings', 'integration_health', 'user_collection', 'user_wishlist']);
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, brickset_msrp) VALUES ('75192-1', 'Falcon', 849.99)`),
      db.prepare(`INSERT INTO lego_sets (set_num, name) VALUES ('10179-1', 'Old Falcon')`),
      db.prepare(`INSERT INTO lego_sets (set_num, name, brickset_msrp) VALUES ('30001-1', 'Polybag', 3.99)`),
    ]);
  });

  it('skips without a key and makes no calls', async () => {
    const calls: string[] = [];
    const r = await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: '' }, fakeFetch({}, '', calls));
    expect(r.skipped).toMatch(/not set/);
    expect(calls).toEqual([]);
  });

  it('writes one brickowl signal per matched set and condition, in USD, and quarantines absurd values', async () => {
    const calls: string[] = [];
    const idList = { boids: { '100': ['75192-1'], '101': ['10179-1'], '102': ['30001-1'], '103': ['99999-1'] } };
    // 30001-1: £400 on a $3.99 polybag is held back; 99999-1 is not in our catalogue.
    const csv = `${CSV_HEADER}\n100,12,610,600,400\n101,3,2500,,\n102,1,400,400,\n103,1,10,10,\n`;
    const r = await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'k' }, fakeFetch(idList, csv, calls));
    expect(calls).toEqual(['/v1/catalog/id_list', '/v1/catalog/price_history_bulk']);
    expect(r.ok).toBe(true);
    expect(r.staged).toBe(5);
    expect(r.stagedUsed).toBe(1);
    const all = (await db.prepare(`SELECT * FROM pricing_signals ORDER BY set_num`).all<any>()).results;
    const used = all.filter((x) => x.condition === 'used_complete');
    expect(used.map((x) => x.set_num)).toEqual(['75192-1']);
    expect(used[0]).toMatchObject({ source: BRICKOWL_SOURCE, provider_family: 'brickowl', signal_type: 'sold', match_status: 'verified', sample_count: null });
    expect(used[0].value).toBeCloseTo(400 * (r.gbpUsd as number), 0);
    const rows = all.filter((x) => x.condition === 'new_sealed');
    expect(rows.map((x) => x.set_num)).toEqual(['10179-1', '30001-1', '75192-1']);
    for (const row of rows) {
      expect(row.source).toBe(BRICKOWL_SOURCE);
      expect(row.provider_family).toBe('brickowl');
      expect(row.sample_count).toBeNull();
      expect(row.sales_volume).toBeNull();
      expect(row.condition).toBe('new_sealed');
      expect(row.currency).toBe('USD');
    }
    const falcon = rows.find((x) => x.set_num === '75192-1');
    expect(falcon.value).toBeCloseTo(600 * (r.gbpUsd as number), 0);
    expect(falcon.match_status).toBe('verified');
    expect(JSON.parse(falcon.flags_json)).toEqual(['six_month']);
    expect(falcon.signal_type).toBe('sold'); // 6-month average = completed sales
    expect(rows.find((x) => x.set_num === '10179-1').signal_type).toBe('modeled'); // 2-year only
    expect(rows.find((x) => x.set_num === '10179-1').match_status).toBe('verified');
    expect(rows.find((x) => x.set_num === '30001-1').match_status).toBe('quarantined');
  });

  it('drops a set Brick Owl stops pricing on the next run', async () => {
    const idList = { boids: { '100': ['75192-1'], '101': ['10179-1'] } };
    await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'k' }, fakeFetch(idList, `${CSV_HEADER}\n100,1,600,600,\n101,1,2500,2500,\n`));
    await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'k' }, fakeFetch(idList, `${CSV_HEADER}\n100,1,600,600,\n`));
    const rows = (await db.prepare(`SELECT set_num FROM pricing_signals`).all<any>()).results;
    expect(rows.map((x) => x.set_num)).toEqual(['75192-1']);
  });

  it('drops a used price on its own when Brick Owl stops having one', async () => {
    const idList = { boids: { '100': ['75192-1'] } };
    await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'k' }, fakeFetch(idList, `${CSV_HEADER}\n100,1,600,600,400\n`));
    await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'k' }, fakeFetch(idList, `${CSV_HEADER}\n100,1,600,600,\n`));
    const rows = (await db.prepare(`SELECT condition FROM pricing_signals`).all<any>()).results;
    expect(rows.map((x) => x.condition)).toEqual(['new_sealed']);
  });

  it('holds back a used price far below retail', async () => {
    const idList = { boids: { '100': ['75192-1'] } };
    // £40 used for an $850 set is under a tenth of retail.
    await runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'k' }, fakeFetch(idList, `${CSV_HEADER}\n100,1,600,600,40\n`));
    const row = await db.prepare(`SELECT match_status FROM pricing_signals WHERE condition='used_complete'`).first<any>();
    expect(row.match_status).toBe('quarantined');
  });

  it('never prints the key in an error', async () => {
    const failing = (async () => new Response('bad key secret-key-123', { status: 401 })) as typeof fetch;
    await expect(runBrickOwlPrices({ ...(env as any), BRICKOWL_API_KEY: 'secret-key-123' }, failing))
      .rejects.toThrow(/HTTP 401: bad key \*\*\*/);
  });
});

describe('Brick Owl in the blend', () => {
  const now = new Date().toISOString();
  const bo = { source: BRICKOWL_SOURCE, provider_family: 'brickowl', condition: 'new_sealed' as const, signal_type: 'sold' as const, currency: 'USD', value: 120, match_status: 'verified' as const, checked_at: now, source_observed_at: now };
  const bl = (value: number, n = 12) => ({ source: 'bricklink_new', provider_family: 'bricklink', condition: 'new_sealed' as const, signal_type: 'sold' as const, currency: 'USD', value, sample_count: n, match_status: 'verified' as const, checked_at: now, source_observed_at: now });
  const pc = (value: number) => ({ source: 'pricecharting', provider_family: 'ebay_market', condition: 'new_sealed' as const, signal_type: 'sold' as const, currency: 'USD', value, sample_count: 40, match_status: 'verified' as const, checked_at: now, source_observed_at: now });

  it('counts the 6-month average as sold evidence with no sample count, low confidence alone', () => {
    const state = valueMarketSignals('new_sealed', [bo]);
    expect(state.fair_value).toBe(120);
    expect(state.confidence).toBe('low');
    expect(state.sample_count).toBe(0);
    const family = state.basis.find((b) => b.provider_family === 'brickowl')!;
    expect(family.signal_type).toBe('sold');
    expect(family.sample_count).toBe(0);
  });

  it('is medium alone when another fresh family agrees', () => {
    const ask = { ...bo, source: 'ebay_asking', provider_family: 'ebay_market', signal_type: 'asking' as const, value: 130, sample_count: 5 };
    expect(valueMarketSignals('new_sealed', [bo, ask]).confidence).toBe('medium');
  });

  it('weighs less than a counted sold family and never makes a set high on its own', () => {
    // Two sold families: their geometric mean, each family counted once.
    expect(valueMarketSignals('new_sealed', [bl(100), { ...bo, value: 110 }]).fair_value).toBe(104.88);
    // Two agreeing families, one of them Brick Owl: medium, not high.
    expect(valueMarketSignals('new_sealed', [bl(100), { ...bo, value: 105 }]).confidence).toBe('medium');
    // Two counted families agreeing: high (unchanged behaviour).
    expect(valueMarketSignals('new_sealed', [bl(100), pc(105)]).confidence).toBe('high');
  });

  it('keeps the 2-year average as modeled support only', () => {
    const twoYear = { ...bo, signal_type: 'modeled' as const, value: 150 };
    expect(valueMarketSignals('new_sealed', [bl(100), twoYear]).fair_value).toBe(100);
  });

  it('counts a used 6-month average the same way for used values', () => {
    const used = { ...bo, condition: 'used_complete' as const, value: 80 };
    const state = valueMarketSignals('used_complete', [used]);
    expect(state.fair_value).toBe(80);
    expect(state.confidence).toBe('low');
    expect(state.sample_count).toBe(0);
  });

  it('still filters rows from the retired 2026 Brick Owl integration', () => {
    const old = { ...bo, source: 'brickowl_new', value: 999 };
    expect(valueMarketSignals('new_sealed', [old]).fair_value).toBeNull();
  });
});
