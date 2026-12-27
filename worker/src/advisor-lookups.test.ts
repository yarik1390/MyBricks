/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyTestTables } from './test-schema';
import { buildAdvisorLookups, detectIntents, ebayOnlyValue, extractSetNumbers, sanitizeHistory, shownValue } from './lib/advisor-lookups';
import { chatMessages, geminiContents } from './routes/advisor';

const db = (env as any).DB as D1Database;

describe('extractSetNumbers', () => {
  it('finds set numbers and adds the -1 variant', () => {
    expect(extractSetNumbers('Is 10316 or 75192-1 a better buy?')).toEqual(['10316-1', '75192-1']);
    expect(extractSetNumbers('What about 375-2?')).toEqual(['375-2']);
  });
  it('skips years, amounts and piece counts', () => {
    expect(extractSetNumbers('Sets from 2024 under $500 or 300 euros')).toEqual([]);
    expect(extractSetNumbers('anything with 3000 pieces, up 15%?')).toEqual([]);
    expect(extractSetNumbers('under 200')).toEqual([]);
  });
});

describe('ebayOnlyValue', () => {
  it('flags eBay-only values and keeps mixed blends', () => {
    expect(ebayOnlyValue({ valuation_method: 'ebay_sold', blended_value: 50 })).toBe(true);
    expect(shownValue({ valuation_method: 'ebay_rss', blended_value: 50 })).toBeNull();
    const ebayBasis = [{ provider_family: 'ebay_market', sources: ['ebay_asking'] }];
    expect(ebayOnlyValue({ valuation_method: 'market', market_value_basis: ebayBasis })).toBe(true);
    const mixed = [...ebayBasis, { provider_family: 'pricecharting', sources: ['pricecharting_new'] }];
    expect(ebayOnlyValue({ valuation_method: 'market', market_value_basis: mixed })).toBe(false);
    expect(shownValue({ valuation_method: 'market', market_value_basis: mixed, blended_value: 80 })).toBe(80);
    expect(ebayOnlyValue({ valuation_method: 'market', valuation: { new: { basis: ebayBasis } } })).toBe(true);
  });
});

describe('detectIntents', () => {
  it('spots retiring, deals and upcoming questions', () => {
    expect(detectIntents('What is retiring soon?').retiring).toBe(true);
    expect(detectIntents('Any good deals right now?').deals).toBe(true);
    expect(detectIntents('What new releases are coming soon?').upcoming).toBe(true);
    expect(detectIntents('Які набори скоро не випускатимуться?').retiring).toBe(true);
    expect(detectIntents('How is my portfolio doing?').personal).toBe(true);
  });
});

describe('sanitizeHistory + message builders', () => {
  it('keeps the last 6 valid turns', () => {
    const raw = [
      { role: 'system', text: 'x' }, 'junk', { role: 'user', content: 'old style' },
      ...Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? 'ai' : 'user', text: `t${i}` })),
    ];
    const h = sanitizeHistory(raw);
    expect(h).toHaveLength(6);
    expect(h[h.length - 1].text).toBe('t6');
  });
  it('builds Gemini contents that open with a user turn', () => {
    const c = geminiContents([{ role: 'ai', text: 'hi' }, { role: 'user', text: 'a' }, { role: 'ai', text: 'b' }], 'q');
    expect(c.map((x) => x.role)).toEqual(['user', 'model', 'user']);
    const m = chatMessages('sys', [{ role: 'user', text: 'a' }, { role: 'ai', text: 'b' }], 'q');
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user']);
  });
});

describe('buildAdvisorLookups', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'set_valuation_state', 'set_value_history', 'user_collection', 'user_wishlist', 'upcoming_sets']);
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, retail_price, current_value, blended_value, bl_new_value, bl_new_qty, valuation_method, lego_retiring_soon, deal_signal, deal_discount_pct, deal_strong)
                  VALUES ('10316-1', 'Rivendell', 'Icons', 2023, 6167, 499.99, 520, 520, 520, 12, 'market', 1, 'buy', -12, 1)`),
      // Only BrickEconomy stands behind this number: it must not be shown.
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, valuation_method)
                  VALUES ('99999-1', 'Mystery Set', 'City', 2015, 300, 777, 'brickeconomy')`),
      db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity) VALUES ('u1', '10316-1', 1)`),
      db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('77777-1', 'Future Ship', 129.99, 'coming_soon')`),
    ]);
  });

  it('describes a named set with value, retirement, deal and ownership', async () => {
    const out = await buildAdvisorLookups(env as any, 'u1', 'Should I sell 10316?');
    expect(out).toContain('SETS IN THE QUESTION');
    expect(out).toContain('Rivendell (10316-1)');
    expect(out).toContain('LEGO retail $499.99');
    expect(out).toContain('RETIRING SOON at LEGO');
    expect(out).toContain('user OWNS it');
  });

  it('never passes on a value the app withholds', async () => {
    const out = await buildAdvisorLookups(env as any, 'u1', 'What is 99999 worth?');
    expect(out).toContain('Mystery Set (99999-1)');
    expect(out).not.toContain('$777');
    expect(out).toContain('no reliable market value yet');
  });

  it('says when a set is not in the catalog', async () => {
    const out = await buildAdvisorLookups(env as any, 'u1', 'Is 12345 good?');
    expect(out).toContain('12345-1 not found in the BricksVault catalog');
  });

  it('reuses the set from the previous turn for a follow-up', async () => {
    const out = await buildAdvisorLookups(env as any, 'u1', 'Is it worth it?', [{ role: 'user', text: 'Tell me about 10316' }]);
    expect(out).toContain('Rivendell (10316-1)');
  });

  it('adds the Retiring soon and Coming soon lists when asked', async () => {
    const r = await buildAdvisorLookups(env as any, 'u1', 'What is retiring soon?');
    expect(r).toContain('RETIRING SOON (BricksVault');
    expect(r).toContain('Rivendell');
    const u = await buildAdvisorLookups(env as any, 'u1', 'What is coming soon?');
    expect(u).toContain('Future Ship (77777-1) | $129.99 | coming soon');
  });
});
