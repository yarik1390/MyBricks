/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { applyTestTables } from './test-schema';
import { isSynthesizedRetail, synthesizedRetail } from './lib/valuation';
import { displayRetail, enrichSetRecord } from './lib/market-sources';
import { healPlaceholderRetail } from './lib/retail-placeholder';

const db = (env as any).DB as D1Database;

// 67012 The Joker Wall Art Comic Cover: Rebrickable lists it with 0 parts, so
// the catalog import stored $11.00 as its retail; LEGO.com asks $169.99.
const JOKER = { set_num: '67012-1', theme: 'Super Heroes DC', pieces: 0, retail_price: 11, brickset_msrp: null };

describe('piece-count retail placeholder', () => {
  it('recognises the placeholder, including the 0-piece one left after Brickset filled pieces', () => {
    expect(synthesizedRetail(0, 'Super Heroes DC')).toBe(11);
    expect(synthesizedRetail(7541, 'Star Wars')).toBe(912.46);
    expect(isSynthesizedRetail(JOKER)).toBe(true);
    expect(isSynthesizedRetail({ ...JOKER, pieces: 196 })).toBe(true);
    expect(isSynthesizedRetail({ theme: 'Star Wars', pieces: 7541, retail_price: 912.46 })).toBe(true);
    expect(isSynthesizedRetail({ ...JOKER, retail_price: 169.99 })).toBe(false);
    // A Brickset MSRP equal to the stored retail makes it real.
    expect(isSynthesizedRetail({ ...JOKER, brickset_msrp: 11 })).toBe(false);
    expect(isSynthesizedRetail({ ...JOKER, retail_price: null })).toBe(false);
  });

  it('shows Brickset MSRP or the LEGO.com price instead, else no retail', () => {
    expect(displayRetail(JOKER)).toBeNull();
    expect(displayRetail({ ...JOKER, upcoming_price: 169.99 })).toBe(169.99);
    expect(displayRetail({ ...JOKER, pieces: 196, brickset_msrp: 19.99 })).toBe(19.99);
    expect(displayRetail({ ...JOKER, retail_price: 169.99 })).toBe(169.99);
    const out = enrichSetRecord({ ...JOKER, name: 'The Joker Wall Art', current_value: 170, upcoming_price: 169.99 }) as any;
    expect(out.retail_price).toBe(169.99);
  });
});

describe('healPlaceholderRetail', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'upcoming_sets', 'set_market_ext']);
  });

  it('replaces the placeholder with LEGO.com / Brickset prices and values unreleased sets at retail', async () => {
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, pieces, retail_price, current_value, valuation_method, lego_availability)
        VALUES ('67012-1','Joker','Super Heroes DC',0,11,11,'formula_bulk','coming_soon')`),
      db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('67012-1','Joker',169.99,'PreSale')`),
      // Brickset MSRP within 2x of the placeholder (db-hygiene's old rule missed it).
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, pieces, retail_price, brickset_msrp, current_value, valuation_method)
        VALUES ('72055-1','Mario','Super Mario',196,11,19.99,11,'formula_bulk')`),
      // A real retail stays, even with a different LEGO.com price listed.
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, pieces, retail_price, brickset_msrp, current_value, valuation_method)
        VALUES ('31398-1','Mecha','Creator',222,14.99,14.99,11,'formula_bulk')`),
      db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd) VALUES ('31398-1','Mecha',18.32)`),
      // Released set with a placeholder and nothing better: left for readers to hide.
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, pieces, retail_price, current_value, valuation_method)
        VALUES ('OLD-1','Old','Town',0,11,40,'formula_bulk')`),
    ]);

    const r = await healPlaceholderRetail(env as any);
    expect(r).toEqual({ msrp: 1, upcoming: 1, values: 2 });

    const rows = await db.prepare(`SELECT set_num, retail_price AS rrp, current_value AS cv FROM lego_sets ORDER BY set_num`).all<any>();
    expect(rows.results).toEqual([
      { set_num: '31398-1', rrp: 14.99, cv: 14.99 },
      { set_num: '67012-1', rrp: 169.99, cv: 169.99 },
      { set_num: '72055-1', rrp: 19.99, cv: 11 },
      { set_num: 'OLD-1', rrp: 11, cv: 40 },
    ]);
  });
});
