/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { applyTestTables } from './test-schema';

vi.mock('./lib/firecrawl', () => ({ firecrawlScrape: vi.fn() }));
vi.mock('./lib/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lib/http')>(), fetchWithRetry: vi.fn(),
}));
import { firecrawlScrape } from './lib/firecrawl';
import { fetchWithRetry } from './lib/http';
import { runBricksetEnrich } from './jobs/brickset-enrich';
import { QUOTA_CAPS } from './lib/api-quota';

const db = (env as any).DB as D1Database;
const mockScrape = vi.mocked(firecrawlScrape);
const mockFetch = vi.mocked(fetchWithRetry);
const today = new Date().toISOString().slice(0, 10);
const withKey = { ...env, FIRECRAWL_API_KEY: 'fc', FIRECRAWL_DAILY_CREDITS: '' } as any;

const row = (setNum: string) =>
  db.prepare(`SELECT brickset_msrp AS msrp, retail_price AS retail, brickset_rating AS rating, brickset_tags AS tags, brickset_enriched_at AS at FROM lego_sets WHERE set_num=?`).bind(setNum).first<any>();

describe('runBricksetEnrich', () => {
  beforeEach(async () => {
    mockScrape.mockReset();
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(new Response('busy', { status: 503 }));
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'user_collection', 'user_wishlist', 'api_quota']);
  });

  it('reads Brickset directly and never asks Firecrawl when that works', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10305-1','Lion Knights', 2022, NULL)`).run();
    mockFetch.mockResolvedValue(new Response('<dl><dt>RRP</dt><dd>$399.99</dd></dl>', { status: 200 }));
    const r = await runBricksetEnrich({ ...env, FIRECRAWL_API_KEY: '', FIRECRAWL_API_KEYS: '' } as any);
    expect(r).toMatchObject({ processed: 1, updated: 1 });
    expect(mockScrape).not.toHaveBeenCalled();
  });

  it('skips only the Firecrawl lane once its daily credit ceiling is reached', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10305-1','Lion Knights', 2022, NULL)`).run();
    await db.prepare(`INSERT INTO api_quota (service, day, used, cap) VALUES ('firecrawl', ?1, ?2, ?2)`).bind(today, QUOTA_CAPS.firecrawl).run();
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 0, failed: 1 });
    expect(mockScrape).not.toHaveBeenCalled();
  });

  it('records a set Brickset has no page for as no data, without paid lanes', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('99998-1','Nope', 2020, NULL)`).run();
    mockFetch.mockResolvedValue(new Response('not found', { status: 404 }));
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, no_data: 1 });
    expect(mockScrape).not.toHaveBeenCalled();
  });

  it('sparse-writes plausible fields and seeds retail_price from MSRP', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10300-1','BTTF', 2022, NULL)`).run();
    mockScrape.mockResolvedValue({ data: { rawHtml:
      '<dl><dt>Theme group</dt><dd>Icons</dd><dt>RRP</dt><dd>$169.99</dd><dt>Rating</dt><dd>4.7 (500 ratings)</dd></dl>' } } as any);

    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 1 });
    // Firecrawl only fetches the page; our parser reads it (no LLM extraction).
    expect(mockScrape.mock.calls[0][0]).toMatchObject({ formats: ['rawHtml'] });
    expect(mockScrape.mock.calls[0][0]).not.toHaveProperty('jsonOptions');
    const x = await row('10300-1');
    expect(x.msrp).toBe(169.99);
    expect(x.retail).toBe(169.99); // seeded from MSRP
    expect(x.rating).toBe(4.7);
    expect(x.at).toBeTruthy();
  });

  it('does not claim enrichment when every extracted value is rejected', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('99999-1','Bogus', 2015, NULL)`).run();
    mockScrape.mockResolvedValue({ data: { rawHtml: '<dl><dt>RRP</dt><dd>$999999</dd><dt>Rating</dt><dd>9</dd></dl>' } } as any);

    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 0, no_data: 1 });
    const x = await row('99999-1');
    expect(x.msrp).toBeNull();   // 999999 > 2000 cap → dropped
    expect(x.retail).toBeNull(); // not seeded from an implausible MSRP
    expect(x.rating).toBeNull(); // 9 > 5 → dropped
    expect(x.at).toBeNull(); // rejected extraction is not a source observation
  });

  it('never stores reviews, a rating or an old launch date on a set that is not out yet', async () => {
    const next = new Date().getUTCFullYear() + 1;
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('67012-1','Joker Wall Art', ?1, NULL)`).bind(next).run();
    mockFetch.mockResolvedValue(new Response(
      '<dl><dt>Launch/exit</dt><dd>01 Oct 2022 - 31 Dec 2023</dd><dt>RRP</dt><dd>$169.99</dd><dt>Rating</dt><dd>4.5 (105 ratings)</dd></dl>', { status: 200 }));
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 1 });
    const x = await db.prepare(`SELECT brickset_msrp m, brickset_rating r, brickset_review_count rc, launch_date l, exit_date e FROM lego_sets WHERE set_num='67012-1'`).first<any>();
    expect(x).toEqual({ m: 169.99, r: null, rc: null, l: null, e: null });
  });

  it('does not stamp a provider scrape failure as enriched', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('00000-1','Missing', 2015, NULL)`).run();
    mockScrape.mockResolvedValue(null as any);
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 0 });
    const x = await row('00000-1');
    expect(x.at).toBeNull();
  });

  it('fills a missing piece count on a recent set weekly, never replacing a known one', async () => {
    const yr = new Date().getUTCFullYear();
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, pieces, brickset_enriched_at) VALUES
      ('21065-1','Sagrada', ?1, 0, datetime('now','-10 days')),
      ('21066-1','Known', ?1, 500, datetime('now','-10 days')),
      ('21067-1','Fresh', ?1, 0, datetime('now','-2 days'))`).bind(yr).run();
    mockScrape.mockResolvedValue(null as any);
    mockFetch.mockResolvedValue(new Response('<dl><dt>Pieces</dt><dd><a href="/inv">12,060</a></dd><dt>RRP</dt><dd>$799.99</dd></dl>', { status: 200 }));
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 1 });
    expect(mockFetch.mock.calls[0][0]).toBe('https://brickset.com/sets/21065-1');
    const pieces = async (n: string) => (await db.prepare('SELECT pieces FROM lego_sets WHERE set_num=?').bind(n).first<any>()).pieces;
    expect(await pieces('21065-1')).toBe(12060);
    expect(await pieces('21066-1')).toBe(500);
    expect(await pieces('21067-1')).toBe(0);
  });

  it('reads the Brickset page directly first', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10305-1','Lion Knights', 2022, NULL)`).run();
    mockScrape.mockResolvedValue(null as any);
    mockFetch.mockResolvedValue(new Response('<dl><dt>Theme group</dt><dd>Historical</dd><dt>RRP</dt><dd>$399.99, 349.99€</dd><dt>Rating</dt><dd>4.8 (120 ratings)</dd></dl>', { status: 200 }));
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 1 });
    expect(mockFetch.mock.calls[0][0]).toBe('https://brickset.com/sets/10305-1');
    const x = await row('10305-1');
    expect(x.msrp).toBe(399.99);
    expect(x.rating).toBe(4.8);
  });

  it.each([null, { data: {} }] as const)('rotates failed candidates without claiming enrichment (%s)', async response => {
    await db.prepare(`INSERT INTO lego_sets (set_num,name,year) VALUES ('MISS-1','Miss',2025),('GOOD-1','Good',2024)`).run();
    mockScrape.mockResolvedValueOnce(response as any);
    const first = await runBricksetEnrich(withKey, { limit: 1 });
    expect(first.updated).toBe(0);
    mockScrape.mockResolvedValueOnce({ data: { rawHtml: '<dl><dt>RRP</dt><dd>$50.00</dd></dl>' } } as any);
    expect(await runBricksetEnrich(withKey, { limit: 1 })).toMatchObject({ updated: 1 });
    expect((await row('MISS-1')).at).toBeNull();
    expect((await row('GOOD-1')).msrp).toBe(50);
    // No page came back either way: an hourly-retried provider error.
    await db.prepare(`UPDATE set_market_ext SET brickset_attempted_at=datetime('now','-2 hours') WHERE set_num='MISS-1'`).run();
    mockScrape.mockResolvedValue(null as any);
    expect((await runBricksetEnrich(withKey, { limit: 1 })).processed).toBe(1);
  });

  it('rotates daily provider failures after the hourly error cooldown expires', async () => {
    await db.prepare(`INSERT INTO lego_sets(set_num,name,year) VALUES('A-1','A',2025),('B-1','B',2024)`).run();
    mockScrape.mockResolvedValue(null);
    await runBricksetEnrich(withKey, { limit: 1 });
    await db.prepare(`UPDATE set_market_ext SET brickset_attempted_at=datetime('now','-25 hours')`).run();
    expect((await runBricksetEnrich(withKey, { limit: 1 })).processed).toBe(1);
    expect(await db.prepare(`SELECT set_num FROM set_market_ext ORDER BY set_num`).all()).toMatchObject({ results: [{ set_num: 'A-1' }, { set_num: 'B-1' }] });
  });

  it('refreshes a stale set from the free direct page, not a Firecrawl probe', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('21318-1','Tree', 2019, datetime('now','-100 days'))`).run();
    mockFetch.mockResolvedValue(new Response('<dl><dt>Rating</dt><dd>4.6 (300 ratings)</dd></dl>', { status: 200 }));
    const r = await runBricksetEnrich(withKey);
    expect(r).toMatchObject({ processed: 1, updated: 1 });
    expect(mockScrape).not.toHaveBeenCalled();
    expect((await row('21318-1')).rating).toBe(4.6);
  });
});

describe('runBricksetEnrich Brickset API lane', () => {
  const apiEnv = { ...env, BRICKSET_API_KEY: 'bs', FIRECRAWL_API_KEY: '', FIRECRAWL_API_KEYS: '' } as any;
  const apiBody = { status: 'success', sets: [{ numberVariant: 1, setID: 31234, rating: 4.4, themeGroup: 'Licensed',
    LEGOCom: { US: { retailPrice: 59.99 } }, extendedData: { tags: ['Castle'] } }] };

  beforeEach(async () => {
    mockScrape.mockReset();
    mockFetch.mockReset();
    mockFetch.mockResolvedValue(new Response('blocked', { status: 403 }));
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'user_collection', 'user_wishlist', 'api_quota', 'integration_health']);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('brickset.com/api/v3.asmx/getSets')) return Response.json(apiBody);
      return new Response('blocked', { status: 403 });
    }));
  });

  it('enriches from the Brickset API when the page lanes are blocked', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10305-1','Lion Knights', 2022, NULL)`).run();
    const r = await runBricksetEnrich(apiEnv);
    expect(r).toMatchObject({ processed: 1, updated: 1, failed: 0 });
    const x = await row('10305-1');
    expect(x.msrp).toBe(59.99);
    expect(x.rating).toBe(4.4);
    expect(x.tags).toBe(JSON.stringify(['Castle']));
    const q = await db.prepare(`SELECT used FROM api_quota WHERE service='brickset' AND day=?`).bind(today).first<any>();
    expect(q.used).toBe(1);
  });

  it('counts a set the Brickset API does not know as no data, not a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('brickset.com/api/v3.asmx/getSets')) return Response.json({ status: 'success', matches: 0, sets: [] });
      return new Response('blocked', { status: 403 });
    }));
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('HQ1325-1','Promo', 2025, NULL)`).run();
    const r = await runBricksetEnrich(apiEnv);
    expect(r).toMatchObject({ processed: 1, updated: 0, failed: 0, no_data: 1 });
  });

  it('takes a 403 from brickset.com as a no: no proxy, and no more page reads this run', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year) VALUES ('10305-1','Lion Knights', 2022), ('10306-1','Atari', 2022)`).run();
    mockScrape.mockResolvedValue({ data: { rawHtml: '<dl><dt>RRP</dt><dd>$1.00</dd></dl>' } } as any);
    const r = await runBricksetEnrich({ ...withKey, BRICKSET_API_KEY: '', DECODO_API_KEY: 'd', ZENROWS_API_KEY: 'z' });
    expect(r).toMatchObject({ processed: 2, updated: 0, failed: 0, deferred: 2 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockScrape).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('names the Brickset API error when every set fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('brickset.com/api/v3.asmx/getSets')) return Response.json({ status: 'error', message: 'API limit exceeded' });
      return new Response('blocked', { status: 403 });
    }));
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10305-1','Lion Knights', 2022, NULL)`).run();
    const r = await runBricksetEnrich(apiEnv) as { failed: number; reason?: string };
    expect(r.failed).toBe(1);
    expect(r.reason).toContain('Brickset API: API limit exceeded');
  });

  it('leaves the reserve for users: no API call once only the reserve is left', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES ('10305-1','Lion Knights', 2022, NULL)`).run();
    await db.prepare(`INSERT INTO api_quota (service, day, used, cap) VALUES ('brickset', ?1, ?2, ?3)`)
      .bind(today, QUOTA_CAPS.brickset - 20, QUOTA_CAPS.brickset).run();
    const r = await runBricksetEnrich(apiEnv);
    expect(r).toMatchObject({ processed: 1, updated: 0, failed: 0, deferred: 1 });
    const q = await db.prepare(`SELECT used FROM api_quota WHERE service='brickset' AND day=?`).bind(today).first<any>();
    expect(q.used).toBe(QUOTA_CAPS.brickset - 20);
  });

  it('defers, not fails, the sets beyond the API share of one run', async () => {
    const stmts = [];
    for (let i = 0; i < 37; i++) {
      stmts.push(db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_enriched_at) VALUES (?1, 'Set', 2022, NULL)`).bind(`${20000 + i}-1`));
    }
    await db.batch(stmts);
    const r = await runBricksetEnrich(apiEnv, { limit: 37 });
    expect(r).toMatchObject({ processed: 37, updated: 15, failed: 0, deferred: 22 });
  });
  it('drops a lane after two failures in a row and does not blame credits when everything times out', async () => {
    mockFetch.mockResolvedValue(new Response('busy', { status: 503 }));
    const apiCalls = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('brickset.com/api/v3.asmx/getSets')) { apiCalls(); throw new Error('The operation was aborted'); }
      return new Response('busy', { status: 503 });
    }));
    const stmts = [];
    for (let i = 0; i < 6; i++) stmts.push(db.prepare(`INSERT INTO lego_sets (set_num, name, year) VALUES (?1, 'Set', 2022)`).bind(`${30000 + i}-1`));
    await db.batch(stmts);
    const r = await runBricksetEnrich(apiEnv, { limit: 6 }) as { failed: number; deferred: number; reason?: string };
    expect(r).toMatchObject({ failed: 2, deferred: 4 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(apiCalls).toHaveBeenCalledTimes(2);
    expect(r.reason).toContain('Brickset API: timed out');
    expect(r.reason).not.toMatch(/credits/i);
  });
  it('reports a few failures next to real updates as partial, not a failed run', async () => {
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('brickset.com/api/v3.asmx/getSets')) {
        if (n++ === 0) throw new Error('The operation was aborted');
        return Response.json(apiBody);
      }
      return new Response('blocked', { status: 403 });
    }));
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year) VALUES ('10305-1','A',2022), ('10306-1','B',2022)`).run();
    const r = await runBricksetEnrich(apiEnv);
    expect(r).toMatchObject({ updated: 1, partial: 1, failed: 0 });
  });
});
