/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTestTables } from './test-schema';

vi.mock('./lib/firecrawl', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lib/firecrawl')>(), firecrawlScrape: vi.fn(),
}));
vi.mock('./lib/market-sources', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lib/market-sources')>(), recomputeBlendedValues: vi.fn(async () => 0),
}));
import { firecrawlScrape } from './lib/firecrawl';
import { recomputeBlendedValues } from './lib/market-sources';
import { pickOffer, syncBestStoreOffer } from './lib/store-offers';
import { runStoreOffers } from './jobs/store-offers';
import app from './index';

const db = (env as { DB: D1Database }).DB;
const withKey = { ...env, FIRECRAWL_API_KEY: 'fc', FIRECRAWL_DAILY_CREDITS: '' } as any;
const ctx = { waitUntil: (p: Promise<unknown>) => { p.catch(() => {}); }, passThroughOnException: () => {} } as any;
const scrape = vi.mocked(firecrawlScrape);

describe('pickOffer', () => {
  it('takes the set itself, not accessories, other sets or implausible prices', () => {
    const offer = pickOffer([
      { title: 'LED Light Kit for LEGO 75313 AT-AT', price: 49.99, in_stock: true },
      { title: 'LEGO Star Wars AT-AT 753130 Bundle', price: 700, in_stock: true },
      { title: 'LEGO Star Wars UCS AT-AT 75313 Building Set', price: 849.99, in_stock: false, url: 'https://www.walmart.com/ip/1' },
      { title: 'LEGO Star Wars AT-AT 75313', price: '$799.99', in_stock: true, url: 'https://www.walmart.com/ip/2' },
      { title: 'LEGO Star Wars AT-AT 75313 keychain', price: 9.99 },
      { title: 'LEGO 75313 AT-AT', price: 99, in_stock: true },
    ], '75313-1', 849.99);
    expect(offer).toEqual({ price: 799.99, in_stock: true, url: 'https://www.walmart.com/ip/2', title: 'LEGO Star Wars AT-AT 75313' });
    expect(pickOffer([{ title: 'Building blocks 75313 compatible', price: 50 }], '75313-1', null)).toBeNull();
  });
});

describe('store offers', () => {
  beforeEach(async () => {
    scrape.mockReset();
    vi.mocked(recomputeBlendedValues).mockClear();
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'upcoming_sets', 'store_offers', 'user_wishlist', 'user_collection', 'api_quota', 'app_settings']);
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, retail_price, lego_in_stock, lego_checked_at, current_value)
      VALUES ('10001-1', 'Fresh', CAST(strftime('%Y','now') AS INTEGER), 0, 100, 1, datetime('now'), 120),
             ('10002-1', 'Old', 2015, 1, 50, 0, NULL, 300)`).run();
    await db.prepare(`INSERT INTO user_wishlist (user_id, set_num) VALUES ('u1', '10001-1'), ('u1', '10002-1')`).run();
  });

  it('mirrors the cheapest fresh in-stock offer into the live-offer layer and clears it when gone', async () => {
    await db.prepare(`INSERT INTO store_offers (set_num, store, price, in_stock, checked_at) VALUES
      ('10001-1', 'walmart', 89.99, 1, datetime('now')), ('10001-1', 'target', 79.99, 0, datetime('now'))`).run();
    await syncBestStoreOffer(db, '10001-1');
    expect(await db.prepare('SELECT pa_lowest_offer AS p, pa_best_merchant AS m, pa_in_stock AS s FROM set_market_ext WHERE set_num = ?').bind('10001-1').first())
      .toEqual({ p: 89.99, m: 'Walmart', s: 1 });
    await db.prepare(`UPDATE store_offers SET checked_at = datetime('now', '-10 days')`).run();
    await syncBestStoreOffer(db, '10001-1');
    expect(await db.prepare('SELECT pa_lowest_offer AS p FROM set_market_ext WHERE set_num = ?').bind('10001-1').first()).toEqual({ p: null });
  });

  it('checks current sets at both stores, records misses, and clears stale offers', async () => {
    await db.prepare(`INSERT INTO set_market_ext (set_num, pa_lowest_offer, pa_in_stock, pa_best_merchant, pa_cached_at)
      VALUES ('10002-1', 40, 1, 'Somewhere', '2026-08-23 17:00:32')`).run();
    scrape.mockImplementation(async (opts: any) => (opts.url.includes('walmart')
      ? { data: { products: [{ title: 'LEGO Icons 10001 Fresh', price: 84.5, in_stock: true, url: 'https://www.walmart.com/ip/9' }] } }
      : { data: { products: [] } }) as any);
    const out = await runStoreOffers(withKey, { limit: 5 });
    expect(out).toMatchObject({ processed: 2, found: 1, cleared: 1 });
    expect(scrape).toHaveBeenCalledTimes(2); // the retired set is never checked
    const rows = await db.prepare('SELECT store, price, in_stock FROM store_offers ORDER BY store').all();
    expect(rows.results).toEqual([{ store: 'target', price: null, in_stock: 0 }, { store: 'walmart', price: 84.5, in_stock: 1 }]);
    expect(await db.prepare('SELECT pa_lowest_offer AS p FROM set_market_ext WHERE set_num = ?').bind('10002-1').first()).toEqual({ p: null });
    expect(await db.prepare('SELECT pa_lowest_offer AS p, pa_best_merchant AS m FROM set_market_ext WHERE set_num = ?').bind('10001-1').first())
      .toEqual({ p: 84.5, m: 'Walmart' });
    expect(vi.mocked(recomputeBlendedValues).mock.calls.map((call) => call[1])).toEqual([['10002-1'], ['10001-1']]);

    // Checked today: the next run skips it.
    scrape.mockClear();
    await runStoreOffers(withKey, { limit: 5 });
    expect(scrape).not.toHaveBeenCalled();
  });

  it('stops at its time budget and leaves the rest for the next run', async () => {
    const out = await runStoreOffers(withKey, { limit: 5, budgetMs: -1 });
    expect(out).toMatchObject({ processed: 0, deferred: 1 });
    expect(scrape).not.toHaveBeenCalled();
  });

  it('GET /api/stores lists priced stores cheapest first and links the rest', async () => {
    await db.prepare(`INSERT INTO store_offers (set_num, store, price, in_stock, url, checked_at) VALUES
      ('10001-1', 'walmart', 89.99, 1, 'https://www.walmart.com/ip/1', datetime('now')),
      ('10001-1', 'target', NULL, 0, NULL, datetime('now'))`).run();
    const res = await app.fetch(new Request('https://example.test/api/stores/10001-1'), env as any, ctx);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.offers.map((o: any) => [o.store, o.price])).toEqual([['walmart', 89.99], ['lego', 100]]);
    expect(body.links.map((l: any) => l.store)).toEqual(['ebay', 'bricklink', 'brickowl']);
    expect(body.stores.map((s: any) => [s.store, s.status])).toEqual([['walmart', 'priced'], ['target', 'not_listed']]);
    expect(body.value).toBe(120);
  });

  it('GET /api/stores shows eBay asks and BrickLink sales we hold, and only recent ones', async () => {
    // A set of its own: earlier tests leave /api/stores/10001-1 in the edge cache.
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, retail_price, lego_in_stock, current_value,
        ebay_ask_value, ebay_ask_qty, ebay_ask_cached_at, bl_new_value, bl_new_qty, bl_cached_at)
      VALUES ('10003-1', 'Market', CAST(strftime('%Y','now') AS INTEGER), 0, 100, 0, 120,
        118, 23, datetime('now', '-1 day'), 125.5, 9, datetime('now', '-2 hours'))`).run();
    // Old set: the ask is past 7 days and the BrickLink guide is past its 24h display window.
    await db.prepare(`UPDATE lego_sets SET ebay_ask_value = 310, ebay_ask_qty = 4, ebay_ask_cached_at = datetime('now', '-9 days'),
      bl_new_value = 290, bl_new_qty = 3, bl_cached_at = datetime('now', '-30 hours') WHERE set_num = '10002-1'`).run();
    const fresh = await (await app.fetch(new Request('https://example.test/api/stores/10003-1'), env as any, ctx)).json() as any;
    expect(fresh.market.map((m: any) => [m.store, m.kind, m.price, m.count])).toEqual([['ebay', 'ask', 118, 23], ['bricklink', 'sold', 125.5, 9]]);
    // Out of stock at LEGO.com: its list price still shows, not a bare link.
    expect(fresh.offers.map((o: any) => [o.store, o.price, o.in_stock])).toEqual([['lego', 100, false]]);
    expect(fresh.links.map((l: any) => l.store)).toEqual(['brickowl']);
    // Never stock-checked: the list price shows with unknown stock.
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, retail_price, lego_in_stock, current_value)
      VALUES ('10004-1', 'Unchecked', CAST(strftime('%Y','now') AS INTEGER), 0, 59.99, NULL, 60)`).run();
    const unchecked = await (await app.fetch(new Request('https://example.test/api/stores/10004-1'), env as any, ctx)).json() as any;
    expect(unchecked.offers.map((o: any) => [o.store, o.price, o.in_stock])).toEqual([['lego', 59.99, null]]);
    expect(unchecked.links.some((l: any) => l.store === 'lego')).toBe(false);
    const old = await (await app.fetch(new Request('https://example.test/api/stores/10002-1'), env as any, ctx)).json() as any;
    expect(old.market).toEqual([]);
    expect(old.links.map((l: any) => l.store)).toEqual(['ebay', 'bricklink', 'brickowl']);
  });

  it('POST /api/stores/:set/check looks up a set nobody checked yet, for members only', async () => {
    const secret = 'store-check-test-secret-at-least-32-chars';
    const e = { ...withKey, SUPABASE_JWT_SECRET: secret, SUPABASE_URL: 'https://supabase.mock.io' };
    const encode = (v: unknown) => btoa(JSON.stringify(v)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: 'u1', role: 'authenticated', aud: 'authenticated', iss: 'https://supabase.mock.io/auth/v1', exp: Math.floor(Date.now() / 1000) + 3600 })}`;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned));
    const token = `${unsigned}.${btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')}`;
    const post = (auth: boolean) => app.fetch(new Request('https://example.test/api/stores/10001-1/check', {
      method: 'POST', headers: auth ? { Authorization: `Bearer ${token}` } : {},
    }), e, ctx);

    expect((await post(false)).status).toBe(401);
    scrape.mockImplementation(async (opts: any) => (opts.url.includes('target')
      ? { data: { products: [{ title: 'LEGO 10001 Fresh', price: 79.99, in_stock: true, url: 'https://www.target.com/p/1' }] } }
      : { data: { products: [] } }) as any);
    const body = await (await post(true)).json() as any;
    expect(body.checked).toBe(true);
    expect(body.offers.map((o: any) => [o.store, o.price])).toEqual([['target', 79.99], ['lego', 100]]);
    expect(body.stores.map((s: any) => [s.store, s.status])).toEqual([['walmart', 'not_listed'], ['target', 'priced']]);
    // Already checked: no second lookup.
    scrape.mockClear();
    expect((await (await post(true)).json() as any).checked).toBe(false);
    expect(scrape).not.toHaveBeenCalled();
  });
});
