/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyTestTables } from './test-schema';
import { buildAdvisorContext } from './lib/advisor-context';

const db = (env as any).DB as D1Database;

describe('buildAdvisorContext', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'set_valuation_state', 'user_collection',
      'user_wishlist', 'set_value_history', 'minifigs', 'user_minifigs']);
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value, blended_value, bl_new_value, bl_new_qty)
                  VALUES ('FALL-1', 'Falling Set', 'City', 2020, 100, 100, 80, 6)`),
      db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
                  VALUES ('u1', 'FALL-1', 1, 'new', 50)`),
    ]);
    // 150 -> 200 -> ... -> 100: the set fell 33% over the window even though
    // its max-min spread is +100%.
    const vals = [150, 200, 180, 160, 140, 120, 110, 100];
    for (let i = 0; i < vals.length; i++) {
      await db.prepare(`INSERT INTO set_value_history (set_num, snapshot_date, current_value)
                        VALUES ('FALL-1', date('now', ?), ?)`).bind(`-${80 - i * 10} days`, vals[i]).run();
    }
  });

  it('reports chronological 90-day change and the vault holding value', async () => {
    const ctx = await buildAdvisorContext('u1', env as any);
    expect(ctx).toContain('-33.3%/90d');
    expect(ctx).not.toContain('+100%/90d');
    // An opened copy ('new') is capped at BrickLink's $80, like the vault total.
    expect(ctx).toContain('Total value: $80 | Total paid: $50');
    expect(ctx).toContain('- City: 1 sets, $80 value');
  });

  it('quotes a used copy at its used value and never a withheld number', async () => {
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value, blended_value, valuation_method) VALUES
        ('USED-1', 'Used Set', 'City', 2015, 300, 300, 'market'), ('HIDE-1', 'Hidden Set', 'City', 2015, 777, NULL, 'brickeconomy')`),
      db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value) VALUES ('USED-1', 'new_sealed', 300), ('USED-1', 'used_complete', 120)`),
      db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price) VALUES ('u1', 'USED-1', 1, 'used_good', 100)`),
      db.prepare(`INSERT INTO user_wishlist (user_id, set_num, target_price) VALUES ('u1', 'HIDE-1', 500)`),
    ]);
    const ctx = await buildAdvisorContext('u1', { ...(env as any), PRICING_V3_READ_PERCENT: '100' });
    const line = ctx.split('\n').find((l) => l.startsWith('- Used Set'))!;
    expect(line).toContain('used, good');
    expect(line).not.toContain('$300');
    expect(ctx).toContain('- Hidden Set (HIDE-1) | Value: unknown | Target: $500');
    expect(ctx).not.toContain('777');
  });
  it('keeps values that rest on eBay data alone out of the prompt', async () => {
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value, blended_value, valuation_method) VALUES
        ('EBAY-1', 'Ebay Set', 'City', 2012, 432, 432, 'ebay_sold'),
        ('EBUS-1', 'Ebay Used Set', 'City', 2012, 250, 250, 'market')`),
      db.prepare(`UPDATE lego_sets SET ebay_used_value = 111 WHERE set_num = 'EBUS-1'`),
      db.prepare(`INSERT INTO user_wishlist (user_id, set_num, target_price) VALUES ('u1', 'EBAY-1', 300)`),
      db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price) VALUES ('u1', 'EBUS-1', 1, 'used_good', 90)`),
    ]);
    const ctx = await buildAdvisorContext('u1', env as any);
    expect(ctx).toContain('- Ebay Set (EBAY-1) | Value: unknown | Target: $300');
    expect(ctx).not.toContain('432');
    const line = ctx.split('\n').find((l) => l.startsWith('- Ebay Used Set'))!;
    expect(line).toContain('Value: unknown');
    expect(line).not.toContain('$111');
  });
});
