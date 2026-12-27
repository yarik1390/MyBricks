/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { applyTestTables } from './test-schema';

vi.mock('./lib/upcoming', () => ({
  fetchUpcomingSets: vi.fn(),
  upcomingScrapersAvailable: vi.fn(async (e: any) => Boolean(e.FIRECRAWL_API_KEY || e.FIRECRAWL_API_KEYS)),
}));
import { fetchUpcomingSets } from './lib/upcoming';
import { runUpcomingRefresh } from './jobs/upcoming-refresh';

const db = (env as any).DB as D1Database;
const mockUpcoming = vi.mocked(fetchUpcomingSets);
const withKey = { ...env, FIRECRAWL_API_KEY: 'fc' } as any;

describe('runUpcomingRefresh', () => {
  beforeEach(async () => {
    mockUpcoming.mockReset();
    await applyTestTables(db, ['lego_sets', 'upcoming_sets', 'set_news']);
  });

  it('clears a retiring flag on coming-soon sets even when the scrape is off', async () => {
    await db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num, name, lego_retiring_soon, retirement_risk_score) VALUES ('UP-1','Listed Upcoming',1,75)`),
      // Flag already cleared, but a cached score still reads as "retiring".
      db.prepare(`INSERT INTO lego_sets (set_num, name, lego_retiring_soon, retirement_risk_score) VALUES ('UP-2','Score Only',0,80)`),
      db.prepare(`INSERT INTO upcoming_sets (set_num, name) VALUES ('UP-2','Score Only')`),
      db.prepare(`INSERT INTO lego_sets (set_num, name, lego_retiring_soon, lego_availability) VALUES ('PRE-1','Pre-order',1,'pre_order')`),
      db.prepare(`INSERT INTO lego_sets (set_num, name, lego_retiring_soon) VALUES ('RET-1','Really Retiring',1)`),
      db.prepare(`INSERT INTO upcoming_sets (set_num, name) VALUES ('UP-1','Listed Upcoming')`),
    ]);
    const r = await runUpcomingRefresh({ ...env, FIRECRAWL_API_KEY: '', FIRECRAWL_API_KEYS: '' } as any);
    expect(r.cleared).toBe(3);
    const rows = await db.prepare(`SELECT set_num, lego_retiring_soon AS f, COALESCE(retirement_risk_score, 0) AS risk FROM lego_sets ORDER BY set_num`).all<{ set_num: string; f: number; risk: number }>();
    expect(rows.results).toEqual([
      { set_num: 'PRE-1', f: 0, risk: 0 }, { set_num: 'RET-1', f: 1, risk: 0 },
      { set_num: 'UP-1', f: 0, risk: 0 }, { set_num: 'UP-2', f: 0, risk: 0 },
    ]);
  });

  it('prunes only positively released entries before clearing retirement flags', async () => {
    const cases = [
      ['FRESH-1', 0, 'retiring', "datetime('now', '-1 day')"],
      ['RETIRED-1', 1, 'coming_soon', "NULL"],
      ['STALE-1', 0, 'in_stock', "datetime('now', '-8 days')"],
      ['UNKNOWN-1', 0, null, "datetime('now')"],
      ['FUTURE-1', 0, 'sold_out', "datetime('now', '+1 day')"],
      ['INVALID-1', 0, 'back_order', "'invalid'"],
    ] as const;
    for (const [num, retired, availability, clock] of cases) {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num,name,retired,lego_retiring_soon,retirement_risk_score,lego_availability,lego_checked_at)
          VALUES (?, 'S', ?, 1, 75, ?, ${clock})`).bind(num, retired, availability),
        db.prepare(`INSERT INTO upcoming_sets (set_num,name) VALUES (?, 'S')`).bind(num),
      ]);
    }
    mockUpcoming.mockResolvedValue([{ set_num: 'NEW-1', name: 'New', price_usd: null, availability: 'coming_soon' }]);
    const r = await runUpcomingRefresh(withKey);
    expect(r).toMatchObject({ upserted: 1, removed: 2 });
    const rows = await db.prepare(`SELECT set_num FROM upcoming_sets ORDER BY set_num`).all();
    expect(rows.results.map((row) => row.set_num)).toEqual(['FUTURE-1', 'INVALID-1', 'NEW-1', 'STALE-1', 'UNKNOWN-1']);
    const released = await db.prepare(`SELECT lego_retiring_soon AS r, retirement_risk_score AS risk FROM lego_sets
      WHERE set_num IN ('FRESH-1','RETIRED-1')`).all();
    expect(released.results).toEqual([{ r: 1, risk: 75 }, { r: 1, risk: 75 }]);
  });

  it('releases sets on their launch day even when LEGO.com could not be read', async () => {
    const add = (num: string, launch: string | null, availability: string | null, checked: string, scraped: string, year = 2020) => db.batch([
      db.prepare(`INSERT INTO lego_sets (set_num,name,year,launch_date,lego_availability,lego_in_stock,lego_checked_at)
        VALUES (?1,'S',?2,${launch ?? 'NULL'},?3,0,${checked})`).bind(num, year, availability),
      db.prepare(`INSERT INTO upcoming_sets (set_num,name,scraped_at) VALUES (?1,'S',${scraped})`).bind(num),
    ]);
    const day = (n: number) => `strftime('%Y-%m-%dT00:00:00Z','now','${n} days')`;
    await add('TODAY-1', day(0), 'coming_soon', "datetime('now','-60 days')", day(-40));
    await add('NOCHECK-1', day(-1), 'coming_soon', 'NULL', 'NULL');
    await add('LATER-1', day(5), 'coming_soon', "datetime('now','-60 days')", day(-40));
    // LEGO.com itself still said "coming soon" after the date we hold.
    await add('DELAYED-1', day(-10), 'pre_order', "datetime('now','-2 days')", 'NULL');
    await add('LISTED-1', day(-10), null, 'NULL', day(-1));
    // Known from news only: out once the reported day and its year have come.
    await add('NEWS-1', null, null, 'NULL', 'NULL');
    await add('NEWS-2', null, null, 'NULL', 'NULL');
    await add('NEWS-3', null, null, 'NULL', 'NULL', 2999);
    await db.prepare(`INSERT INTO set_news (set_num,kind,url,domain,expected_date) VALUES
      ('NEWS-1','upcoming','a','a.example',date('now','-2 days')), ('NEWS-1','upcoming','b','b.example',date('now')),
      ('NEWS-2','upcoming','a','a.example',date('now','-2 days')), ('NEWS-2','upcoming','b','b.example',date('now','+9 days')),
      ('NEWS-3','upcoming','a','a.example',date('now','-2 days'))`).run();
    mockUpcoming.mockResolvedValue([]);
    const r = await runUpcomingRefresh(withKey);
    expect(r.removed).toBe(3);
    const left = await db.prepare('SELECT set_num FROM upcoming_sets ORDER BY set_num').all<{ set_num: string }>();
    expect(left.results.map((x) => x.set_num)).toEqual(['DELAYED-1', 'LATER-1', 'LISTED-1', 'NEWS-2', 'NEWS-3']);
    // The stale "coming soon" reading goes too; a current one stays.
    const flags = await db.prepare(`SELECT set_num, lego_availability AS a, lego_in_stock AS s FROM lego_sets
      WHERE set_num IN ('TODAY-1','NOCHECK-1','DELAYED-1','LATER-1') ORDER BY set_num`).all();
    expect(flags.results).toEqual([
      { set_num: 'DELAYED-1', a: 'pre_order', s: 0 }, { set_num: 'LATER-1', a: 'coming_soon', s: 0 },
      { set_num: 'NOCHECK-1', a: null, s: null }, { set_num: 'TODAY-1', a: null, s: null },
    ]);
  });

  it('skips when Firecrawl is disabled', async () => {
    const r = await runUpcomingRefresh({ ...env, FIRECRAWL_API_KEY: '', FIRECRAWL_API_KEYS: '' } as any);
    expect(r.skipped).toMatch(/Firecrawl and Bright Data disabled/);
    expect(mockUpcoming).not.toHaveBeenCalled();
  });

  it('does not prune the feed on an empty/failed scrape', async () => {
    await db.prepare(`INSERT INTO upcoming_sets (set_num, name, scraped_at) VALUES ('OLD-1','Old', '2020-01-01')`).run();
    mockUpcoming.mockResolvedValue([]);
    const r = await runUpcomingRefresh(withKey);
    expect(r.skipped).toMatch(/no items scraped/);
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM upcoming_sets`).first<{ n: number }>();
    expect(n!.n).toBe(1); // preserved — a transient miss must not wipe a good feed
  });

  it('upserts a partial scrape without deleting omitted rows', async () => {
    await db.prepare(`INSERT INTO upcoming_sets (set_num, name, scraped_at) VALUES ('OLD-1','Gone', '2020-01-01')`).run();
    mockUpcoming.mockResolvedValue([
      { set_num: 'NEW-1', name: 'Fresh Set', price_usd: 199.99, availability: 'coming_soon' },
    ]);

    const r = await runUpcomingRefresh(withKey);
    expect(r.upserted).toBe(1);
    expect(r.removed).toBe(0); // absence is not release evidence

    const rows = await db.prepare(`SELECT set_num, price_usd, availability FROM upcoming_sets ORDER BY set_num`).all<{ set_num: string; price_usd: number; availability: string }>();
    expect(rows.results).toEqual([
      { set_num: 'NEW-1', price_usd: 199.99, availability: 'coming_soon' },
      { set_num: 'OLD-1', price_usd: null, availability: null },
    ]);
  });
});
