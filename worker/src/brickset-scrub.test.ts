/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { applyTestTables } from './test-schema';
import { scrubInventedBrickset } from './lib/brickset-scrub';

const db = (env as any).DB as D1Database;
const next = new Date().getUTCFullYear() + 1;

describe('scrubInventedBrickset', () => {
  beforeEach(async () => {
    await applyTestTables(db, ['lego_sets']);
  });

  it('clears what an LLM read invented and re-queues those sets; real data stays', async () => {
    await db.batch([
      // "Set ID" = set number: every Brickset field on the row is made up.
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_set_id, brickset_rating, brickset_review_count, launch_date, brickset_description, brickset_msrp, brickset_enriched_at)
        VALUES ('6644882-1','Gear', 2026, 6644882, 4.5, 150, '2023-01-01', 'Invented', 9.99, '2026-08-02')`),
      // Unreleased set with a real Brickset ID but reviews and a 2017 launch.
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_set_id, brickset_rating, brickset_review_count, launch_date, exit_date, brickset_description, brickset_dimensions, brickset_enriched_at)
        VALUES ('72061-1','Luigi', ?1, 53202, 4.5, 150, '2017-01-01', '2018-12-31', 'Invented', '26 x 19 cm', '2026-11-28')`).bind(next),
      // Unreleased set with plausible data: untouched.
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_set_id, launch_date, brickset_description, brickset_enriched_at)
        VALUES ('72060-1','Castle', ?1, 53201, ?2, 'Real', '2026-11-28')`).bind(next, `${next}-01-01`),
      // Released set with real reviews: untouched.
      db.prepare(`INSERT INTO lego_sets (set_num, name, year, brickset_set_id, brickset_rating, brickset_review_count, launch_date, brickset_enriched_at)
        VALUES ('10294-1','Titanic', 2021, 31183, 4.7, 300, '2021-11-08', '2026-10-01')`),
    ]);

    expect(await scrubInventedBrickset(env as any)).toEqual({ llmRows: 1, unreleased: 1 });
    // Idempotent.
    expect(await scrubInventedBrickset(env as any)).toEqual({ llmRows: 0, unreleased: 0 });

    const rows = await db.prepare(`SELECT set_num, brickset_set_id sid, brickset_rating r, brickset_review_count rc, launch_date l, exit_date e,
      brickset_description d, brickset_dimensions dim, brickset_msrp m, brickset_enriched_at at FROM lego_sets ORDER BY set_num`).all<any>();
    expect(rows.results).toEqual([
      { set_num: '10294-1', sid: 31183, r: 4.7, rc: 300, l: '2021-11-08', e: null, d: null, dim: null, m: null, at: '2026-10-01' },
      { set_num: '6644882-1', sid: null, r: null, rc: null, l: null, e: null, d: null, dim: null, m: 9.99, at: null },
      { set_num: '72060-1', sid: 53201, r: null, rc: null, l: `${next}-01-01`, e: null, d: 'Real', dim: null, m: null, at: '2026-11-28' },
      { set_num: '72061-1', sid: 53202, r: null, rc: null, l: null, e: null, d: null, dim: '26 x 19 cm', m: null, at: null },
    ]);
  });
});
