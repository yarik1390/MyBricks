/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runBackfillUpc, sweepFields } from './jobs/backfill-upc';
import { QUOTA_CAPS } from './lib/api-quota';
import { applyTestTables } from './test-schema';

const db = (env as any).DB as D1Database;
const apiEnv = { ...env, BRICKSET_API_KEY: 'bs' } as any;
const used = async () => (await db.prepare(`SELECT used FROM api_quota WHERE service='brickset'`).first<{ used: number }>())?.used ?? 0;

describe('Brickset bulk sweep', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'api_quota', 'integration_health', 'import_runs']);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'success', matches: 2, sets: [
      { number: '10305', numberVariant: 1, year: 2022, rating: 4.7, reviewCount: 90, LEGOCom: { US: { retailPrice: 399.99, dateLastAvailable: '2025-12-31T00:00:00Z' } } },
      { number: '40000', numberVariant: 1, year: 2022, rating: 0, reviewCount: 0, LEGOCom: { US: { retailPrice: 0 } } },
    ] })));
  });

  it('refreshes sets not read for 30 days, leaves fresh ones, and books each page', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_msrp, brickset_rating, subtheme, brickset_enriched_at) VALUES
      ('10305-1','Lion Knights',2022,299.99,4.1,'Castle',datetime('now','-100 days')),
      ('40000-1','Gift',2022,NULL,3.9,NULL,datetime('now','-2 days'))`).run();
    const r = await runBackfillUpc(apiEnv);
    expect(r).toMatchObject({ processed: 2, enriched: 1, complete: true });
    const row = await db.prepare(`SELECT brickset_msrp m, brickset_rating r, subtheme s, exit_date e, retired_year y FROM lego_sets WHERE set_num='10305-1'`).first();
    expect(row).toEqual({ m: 399.99, r: 4.7, s: 'Castle', e: '2025-12-31', y: 2025 });
    expect((await db.prepare(`SELECT brickset_rating r FROM lego_sets WHERE set_num='40000-1'`).first<any>()).r).toBe(3.9);
    expect(await used()).toBe(1);
  });

  it('stops without calling Brickset once the daily budget is used, and says so', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year) VALUES ('10305-1','Lion Knights',2022)`).run();
    await db.prepare(`INSERT INTO api_quota (service, day, used, cap) VALUES ('brickset', ?1, ?2, ?2)`)
      .bind(new Date().toISOString().slice(0, 10), QUOTA_CAPS.brickset).run();
    const r = await runBackfillUpc(apiEnv);
    expect(r).toMatchObject({ processed: 0, complete: false });
    expect(r.note).toBeTruthy();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('wraps to page 1 when the saved page is past the last one Brickset serves', async () => {
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year) VALUES ('10305-1','Lion Knights',2022)`).run();
    // Brickset reports 23k matches but serves nothing past page 13.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const page = JSON.parse(new URL(url).searchParams.get('params') || '{}').pageNumber;
      return Response.json(page === '1'
        ? { status: 'success', matches: 2, sets: [{ number: '10305', numberVariant: 1, year: 2022 }] }
        : { status: 'success', matches: 0, sets: [] });
    }));
    const r = await runBackfillUpc(apiEnv, { startPage: 15 });
    expect(r.note).toBeUndefined();
    expect(r).toMatchObject({ processed: 1, complete: true });
    expect(await used()).toBe(2);
  });

  it('drops free-gift prices, empty ratings and impossible dates before they replace stored values', () => {
    const base = { msrp: 0, rating: 0, reviewCount: 0, launchDate: '2027-01-01T00:00:00Z', exitDate: '2028-06-30T00:00:00Z', description: 'N/A' } as any;
    const now = new Date('2026-12-26T00:00:00Z');
    expect(sweepFields(base, 2026, now)).toMatchObject({ msrp: null, rating: null, reviewCount: null, launchDate: '2027-01-01', exitDate: '2028-06-30', retiredYear: null, description: null });
    expect(sweepFields({ ...base, rating: 4.5, reviewCount: 150, exitDate: '2020-01-01' }, 2027, now)).toMatchObject({ rating: null, reviewCount: null, exitDate: null });
  });
});
