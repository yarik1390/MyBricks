/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { reliabilityPage, reviewQuote, type ReviewInput } from './lib/pricing-reliability';
import { applyTestTables } from './test-schema';
import app from './index';

const now = Date.parse('2026-12-12T12:00:00Z');
const sold = {
  provider_family: 'ebay_market', signal_type: 'sold', sources: ['pricecharting'],
  identity_verified: true, fresh: true, sample_count: 5, completeness: 'sealed', value: 100,
};
const other = { ...sold, provider_family: 'bricklink', sources: ['bricklink_new'], value: 105 };
const quote: ReviewInput = {
  condition: 'new_sealed', fair_value: 100, completeness: 'sealed', as_of: '2026-12-10',
  basis_json: JSON.stringify([sold, other]), sales: 100, regional: 1,
};
const review = (input: Partial<ReviewInput>) => reviewQuote({ ...quote, ...input }, now);

describe('pricing reliability shadow', () => {
  it('reserves high support for current, independent, comparable evidence', () => {
    expect(review({})).toMatchObject({ score: 100, flags: [], proxy: false, spread: 1.05 });
    expect(review({ regional: 0, sales: 20 }).score).toBe(83);
    expect(review({ completeness: 'unknown' }).score).toBeLessThan(40);
    for (const as_of of ['2026-10-30', '2027-01-01', null]) {
      expect(review({ as_of })).toMatchObject({ stale: true, factors: { freshness: 0, agreement: 0 } });
    }
  });

  it('does not multiply republished guides, count synthetic samples or accept modeled inputs', () => {
    const basis_json = JSON.stringify([sold, { ...sold, provider_family: 'ebay', sources: ['ebay_sold_new'] },
      { ...other, signal_type: 'modeled' }, { ...other, sources: ['brickowl'] }]);
    expect(review({ basis_json, sales: null })).toMatchObject({ volume: null, spread: null, factors: { volume: 0 } });
    expect(review({ basis_json, sales: null, annual: 140 })).toMatchObject({ proxy: true, factors: { volume: 12 } });
    expect(review({ basis_json, sales: null, annual: 140 }).score).toBeLessThan(70);
    expect(review({ basis_json: '{' }).score).toBeLessThan(40);
  });

  it('excludes mismatched, stale and incomplete comparisons', () => {
    for (const patch of [{ completeness: 'unknown' }, { identity_verified: false }, { fresh: false }]) {
      const basis_json = JSON.stringify([sold, { ...other, ...patch, value: 400 }]);
      expect(review({ basis_json })).toMatchObject({ spread: null, flags: [] });
    }
    const dates = { pricecharting: '2025-01-01', bricklink_new: '2026-12-11' };
    expect(review({ dates, annual: 100, sales: null })).toMatchObject({ stale: true, volume: null });
  });

  it('shows review reasons without changing prices', () => {
    expect(review({ previous: 30, fair_value: 300 }).flags).toEqual(['jump']);
    expect(review({ previous: 300, fair_value: 30 }).flags).toEqual(['drop']);
    expect(review({ fair_value: 500, sales: 19, annual: 220 }).flags).toEqual(['thin']);
    expect(review({ fair_value: 500, sales: 20 }).flags).toEqual([]);
    expect(review({ condition: 'used_complete', sealed: 99 })).toMatchObject({ flags: ['inversion'], volume: null, factors: { region: 0 } });
    expect(review({ basis_json: JSON.stringify([sold, { ...other, value: 150 }]) })).toMatchObject({ flags: ['disagreement'], score: 49 });
  });

  it('requires admin access', async () => {
    const res = await app.fetch(new Request('https://example.test/api/admin/pricing/reliability'), env as any,
      { waitUntil: (p: Promise<unknown>) => p.catch(() => {}) } as any);
    expect(res.status).toBe(401);
  });

  it('pages unpriced keys, compares prior v3 history, and honors seller consent and market', async () => {
    const db = (env as { DB: D1Database }).DB;
    await applyTestTables(db, ['lego_sets','set_valuation_state','set_valuation_history_v2','realized_sales','user_prefs','pricing_signals']);
    await db.prepare("INSERT INTO lego_sets(set_num,name) VALUES ('1-1','One'), ('2-1','Two'), ('3-1','Three')").run();
    await db.prepare(`INSERT INTO set_valuation_state(set_num,condition,fair_value,basis_json,as_of,completeness)
      VALUES ('2-1','new_sealed',300,?,date('now'),'sealed'), ('2-1','used_complete',310,'[]',date('now'),'unknown')`)
      .bind(JSON.stringify([sold])).run();
    await db.prepare(`INSERT INTO pricing_signals(set_num,source,provider_family,condition,signal_type,value,sales_volume,checked_at,match_status)
      VALUES ('2-1','pricecharting','ebay_market','new_sealed','sold',100,125,date('now'),'verified')`).run();
    await db.prepare(`INSERT INTO set_valuation_history_v2(set_num,condition,snapshot_date,fair_value,model_version)
      VALUES ('2-1','new_sealed',date('now','-2 days'),30,'v3'),('2-1','new_sealed',date('now'),300,'v3'),
             ('2-1','new_sealed',date('now','-1 day'),300,'legacy')`).run();
    for (let i=0; i<5; i++) {
      await db.prepare('INSERT INTO user_prefs(user_id,contribute_community_comps) VALUES (?,?)').bind('seller'+i, i === 4 ? 0 : 1).run();
      await db.prepare(`INSERT INTO realized_sales(user_id,set_num,condition,sold_price,sold_at,sale_market)
        VALUES (?,'2-1','sealed',100,date('now'),'FR')`).bind('seller'+i).run();
    }
    const first = await reliabilityPage(db, '', 'FR', 2);
    expect(first).toMatchObject({ sets: 2, next: '2-1', quotes: [
      { flags: ['jump'], previous: 30, volume: 125, proxy: true, factors: { region: 0 } },
      { flags: ['inversion'], volume: null },
    ] });
    expect(JSON.stringify(first)).not.toContain('seller');
    expect(await reliabilityPage(db, '2-1', 'FR', 2)).toEqual({ sets: 1, quotes: [], next: null });
    await db.prepare('UPDATE user_prefs SET contribute_community_comps=1').run();
    expect((await reliabilityPage(db, '', 'FR')).quotes[0]).toMatchObject({ volume: 5, proxy: false, factors: { region: 10 } });
    expect((await reliabilityPage(db, '', 'DE')).quotes[0].factors.region).toBe(0);
    await db.prepare("UPDATE realized_sales SET deleted_at=date('now') WHERE user_id='seller0'").run();
    expect((await reliabilityPage(db, '', 'FR')).quotes[0].factors.region).toBe(0);
  });
});
