/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('./lib/lego-stock', async original => ({
  ...await original<typeof import('./lib/lego-stock')>(), checkLegoStock: vi.fn(),
}));
vi.mock('./routes/set-detail-refresh', () => ({ scheduleSetDetailRefresh: vi.fn(), pushEbaySoldUpdate: vi.fn() }));
// A signed-in viewer is whoever the x-test-user header names.
vi.mock('./auth', async original => ({
  ...await original<typeof import('./auth')>(),
  optionalMember: async (c: any, next: () => Promise<void>) => { const u = c.req.header('x-test-user'); if (u) c.set('userId', u); await next(); },
}));
import { applyTestTables } from './test-schema';
import { checkLegoStock, legoStockUpdate, normalizeLegoStockResult } from './lib/lego-stock';
import { setsRoute as sets } from './routes/sets';
import { invalidateSetDetail } from './lib/edge-cache';
const db = (env as any).DB as D1Database;
beforeEach(async () => {
  vi.clearAllMocks();
  await invalidateSetDetail('12345-1');
  await applyTestTables(db, ['lego_sets', 'set_minifigs', 'set_market_ext', 'set_value_history']);
  await db.prepare(`INSERT INTO lego_sets (set_num,name,lego_in_stock,lego_retiring_soon,lego_availability,lego_checked_at,retail_price)
    VALUES ('12345-1','Set',1,1,'in_stock','2020-01-01',100)`).run();
  await db.prepare(`UPDATE lego_sets SET retired=0, brickset_enriched_at=datetime('now')`).run();
});
it.each([{ retail_price_usd: 90 }, { retiring_soon: false }])('set-detail waitUntil writer preserves unknown stock on %j', async observed => {
  vi.mocked(checkLegoStock).mockResolvedValue(normalizeLegoStockResult(observed));
  const ctx = createExecutionContext();
  const response = await sets.fetch(new Request('http://localhost/12345-1', { headers: { 'x-test-user': 'u1' } }), env as any, ctx);
  expect(response.status).toBe(200);
  await waitOnExecutionContext(ctx);
  expect(checkLegoStock).toHaveBeenCalled();
  const row = await db.prepare(`SELECT lego_in_stock,lego_retiring_soon,lego_availability,lego_checked_at FROM lego_sets`).first();
  expect(row).toEqual({ lego_in_stock: 1, lego_retiring_soon: 'retiring_soon' in observed ? 0 : 1, lego_availability: 'in_stock', lego_checked_at: '2020-01-01' });
});
it('does not spend the page budget on a visitor who is not signed in', async () => {
  await db.prepare(`UPDATE lego_sets SET brickset_enriched_at=NULL`).run();
  const fetched = vi.spyOn(globalThis, 'fetch');
  const ctx = createExecutionContext();
  const response = await sets.fetch(new Request('http://localhost/12345-1'), { ...env, BRICKSET_API_KEY: 'k' } as any, ctx);
  expect(response.status).toBe(200);
  await waitOnExecutionContext(ctx);
  expect(checkLegoStock).not.toHaveBeenCalled();
  expect(fetched).not.toHaveBeenCalled();
  fetched.mockRestore();
});
it('shared on-demand and scheduled writer preserves unknown stock and its clock on a price-only observation', async () => {
  const stock = normalizeLegoStockResult({ retail_price_usd: 90 })!;
  await legoStockUpdate(db, '12345-1', stock).run();
  expect(await db.prepare(`SELECT lego_in_stock,lego_retiring_soon,lego_availability,lego_checked_at,retail_price FROM lego_sets`).first())
    .toEqual({ lego_in_stock: 1, lego_retiring_soon: 1, lego_availability: 'in_stock', lego_checked_at: '2020-01-01', retail_price: 90 });
});
it('shared writer clears only an explicitly observed warning without rejuvenating old stock', async () => {
  await legoStockUpdate(db, '12345-1', normalizeLegoStockResult({ retiring_soon: false })!).run();
  expect(await db.prepare(`SELECT lego_in_stock,lego_retiring_soon,lego_checked_at FROM lego_sets`).first())
    .toEqual({ lego_in_stock: 1, lego_retiring_soon: 0, lego_checked_at: '2020-01-01' });
});
it('stamps when a set is first flagged retiring and clears it when the flag goes away', async () => {
  await db.prepare(`UPDATE lego_sets SET lego_retiring_soon=0, lego_retiring_since=NULL`).run();
  await legoStockUpdate(db, '12345-1', normalizeLegoStockResult({ retiring_soon: true })!).run();
  const first = await db.prepare(`SELECT lego_retiring_since FROM lego_sets`).first<{ lego_retiring_since: string | null }>();
  expect(first!.lego_retiring_since).toBeTruthy();
  await db.prepare(`UPDATE lego_sets SET lego_retiring_since='2026-01-01 00:00:00'`).run();
  await legoStockUpdate(db, '12345-1', normalizeLegoStockResult({ retiring_soon: true })!).run();
  expect(await db.prepare(`SELECT lego_retiring_since FROM lego_sets`).first()).toEqual({ lego_retiring_since: '2026-01-01 00:00:00' });
  await legoStockUpdate(db, '12345-1', normalizeLegoStockResult({ retiring_soon: false })!).run();
  expect(await db.prepare(`SELECT lego_retiring_since FROM lego_sets`).first()).toEqual({ lego_retiring_since: null });
});
