/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { purgeScrapedEbaySold } from './lib/ebay-sold-purge';
import { applyTestTables } from './test-schema';

const db = (env as any).DB as D1Database;

describe('purgeScrapedEbaySold', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'user_collection', 'user_wishlist', 'user_prefs',
      'set_value_history', 'minifig_value_history', 'minifigs', 'set_valuation_state', 'pricing_write_ledger',
      'pricing_signals', 'app_settings']);
    await db.batch([
      // Priced only by an old eBay sold comp.
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, valuation_method, current_value, blended_value,
        ebay_new_value, ebay_new_qty, ebay_new_cached_at, ebay_used_value, ebay_ask_value, ebay_ask_qty, ebay_ask_cached_at)
        VALUES ('E-1', 'Ebay only', 2015, 'ebay_sold', 432, 432, 432, 6, '2026-08-10', 200, NULL, NULL, NULL)`),
      // BrickLink-priced, with an old eBay comp beside it and a live eBay ask.
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, valuation_method, current_value, blended_value,
        bl_new_value, bl_new_qty, bl_cached_at, ebay_new_value, ebay_new_qty, ebay_new_cached_at,
        ebay_ask_value, ebay_ask_qty, ebay_ask_cached_at)
        VALUES ('B-1', 'BrickLink', 2018, 'market', 100, 100, 100, 8, datetime('now'), 150, 5, '2026-08-10',
        110, 4, datetime('now'))`),
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, valuation_method, current_value) VALUES ('C-1', 'Clean', 2020, 'formula_bulk', 50)`),
      db.prepare(`INSERT INTO set_value_history (set_num, snapshot_date, current_value, ebay_value) VALUES ('E-1', '2026-08-01', 432, 432)`),
    ]);
  });

  it('deletes the old sold prices, re-blends without them and keeps eBay asks', async () => {
    const r = await purgeScrapedEbaySold(env as any, { limit: 10 });
    expect(r).toMatchObject({ purged: 2, done: false, history: 1 });

    const e1 = await db.prepare(`SELECT * FROM lego_sets WHERE set_num='E-1'`).first<any>();
    expect(e1.ebay_new_value).toBeNull();
    expect(e1.ebay_used_value).toBeNull();
    expect(e1.ebay_new_cached_at).toBeNull();
    expect(e1.valuation_method).toBe('formula_bulk');
    expect(e1.blended_value ?? 0).not.toBe(432);
    expect(e1.current_value ?? 0).not.toBe(432);

    const b1 = await db.prepare(`SELECT * FROM lego_sets WHERE set_num='B-1'`).first<any>();
    expect(b1.ebay_new_value).toBeNull();
    expect(b1.ebay_ask_value).toBe(110);
    expect(b1.valuation_method).toBe('market');

    const hist = await db.prepare(`SELECT ebay_value FROM set_value_history WHERE set_num='E-1'`).first<any>();
    expect(hist.ebay_value).toBeNull();

    // Nothing left: the next run marks it finished, then stays idle.
    expect(await purgeScrapedEbaySold(env as any)).toEqual({ purged: 0, done: true });
    expect(await purgeScrapedEbaySold(env as any)).toEqual({ purged: 0, done: true });
    const flag = await db.prepare(`SELECT value FROM app_settings WHERE key='ebay_sold_purged_v1'`).first<any>();
    expect(flag.value).toBeTruthy();
  });

  it('works through the backlog a page at a time', async () => {
    const first = await purgeScrapedEbaySold(env as any, { limit: 1 });
    expect(first).toMatchObject({ purged: 1, done: false });
    const second = await purgeScrapedEbaySold(env as any, { limit: 1 });
    expect(second).toMatchObject({ purged: 1, done: false });
    expect(await purgeScrapedEbaySold(env as any, { limit: 1 })).toEqual({ purged: 0, done: true });
  });
});
