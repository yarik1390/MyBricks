/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTestTables } from './test-schema';
import { FIRST_YEAR, PAGE_SIZE, parseFact, runBricksetFacts } from './jobs/brickset-facts';

const db = (env as any).DB as D1Database;

function fakeBrickset(perYear: (year: number) => number) {
  const calls: { year: number; page: number }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const p = JSON.parse(url.searchParams.get('params') || '{}');
    const year = Number(p.year), page = Number(p.pageNumber);
    calls.push({ year, page });
    const total = perYear(year);
    const from = (page - 1) * PAGE_SIZE;
    const n = Math.max(0, Math.min(PAGE_SIZE, total - from));
    const sets = Array.from({ length: n }, (_, i) => ({
      number: `${year}${from + i}`, numberVariant: 1, year, theme: 'City', subtheme: 'Police', pieces: 100 + i,
    }));
    return Response.json({ status: 'success', matches: total, sets });
  });
  return calls;
}

describe('brickset-facts', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['brickset_facts', 'app_settings', 'api_quota']);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('parses a getSets row', () => {
    expect(parseFact({ number: '75192', numberVariant: 1, year: 2017, theme: 'Star Wars', subtheme: 'Ultimate Collector Series', pieces: 7541 }))
      .toEqual({ set_num: '75192-1', year: 2017, theme: 'Star Wars', subtheme: 'Ultimate Collector Series', pieces: 7541 });
    expect(parseFact({ number: '' })).toBeNull();
    expect(parseFact({ number: '5000', pieces: 0 })).toMatchObject({ set_num: '5000-1', pieces: null, year: null });
  });

  it('pages year by year, resumes from its cursor and wraps', async () => {
    const e = { ...(env as any), BRICKSET_API_KEY: 'k' };
    // FIRST_YEAR has two full pages plus a partial one; later years are small.
    const calls = fakeBrickset((y) => (y === FIRST_YEAR ? PAGE_SIZE * 2 + 3 : 2));
    const a = await runBricksetFacts(e, { maxCalls: 4 });
    expect(calls).toEqual([
      { year: FIRST_YEAR, page: 1 }, { year: FIRST_YEAR, page: 2 }, { year: FIRST_YEAR, page: 3 }, { year: FIRST_YEAR + 1, page: 1 },
    ]);
    expect(a).toMatchObject({ calls: 4, sets: PAGE_SIZE * 2 + 5, year: FIRST_YEAR + 2, page: 1 });
    const row = await db.prepare("SELECT year, theme, subtheme, pieces FROM brickset_facts WHERE set_num = ?").bind(`${FIRST_YEAR}0-1`).first();
    expect(row).toEqual({ year: FIRST_YEAR, theme: 'City', subtheme: 'Police', pieces: 100 });

    // Next run picks up where it stopped and, at the last year, starts over.
    calls.length = 0;
    const b = await runBricksetFacts(e, { maxCalls: 80 });
    expect(calls[0]).toEqual({ year: FIRST_YEAR + 2, page: 1 });
    expect(b.passComplete).toBe(true);
    expect(calls.at(-1)!.year).toBe(new Date().getUTCFullYear() + 1);
    const pass = await db.prepare("SELECT value FROM app_settings WHERE key = 'bs_facts_pass_at'").first();
    expect(pass).not.toBeNull();
  });

  it('stops when the shared Brickset budget is spent', async () => {
    const e = { ...(env as any), BRICKSET_API_KEY: 'k' };
    await db.prepare("INSERT INTO api_quota (service, day, used) VALUES ('brickset', date('now'), 90)").run();
    const calls = fakeBrickset(() => 2);
    expect(await runBricksetFacts(e, { maxCalls: 5 })).toMatchObject({ calls: 0 });
    expect(calls).toHaveLength(0);
  });

  it('skips without a key', async () => {
    expect(await runBricksetFacts({ ...(env as any), BRICKSET_API_KEY: undefined })).toMatchObject({ skipped: 'BRICKSET_API_KEY not set' });
  });
});
