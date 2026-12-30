/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { runBrickOwlReblend, BO_REBLEND_SINCE_KEY, BO_REBLEND_CURSOR_KEY } from './jobs/brickowl-reblend';
import { resetSourceWeightMultipliers } from './lib/market-sources';
import { applyTestTables } from './test-schema';

const db = (env as any).DB as D1Database;
const setting = async (key: string) =>
  (await db.prepare('SELECT value FROM app_settings WHERE key=?').bind(key).first<{ value: string }>())?.value;
const boValue = async (setNum: string) =>
  (await db.prepare(`SELECT basis_json FROM set_valuation_state WHERE set_num=? AND condition='new_sealed'`)
    .bind(setNum).first<{ basis_json: string }>())?.basis_json ?? null;

function signal(setNum: string, value: number, updatedAt = "datetime('now')") {
  return db.prepare(`INSERT INTO pricing_signals
    (set_num, source, source_item_id, provider_family, condition, signal_type, currency, value,
     source_observed_at, checked_at, match_status, flags_json, updated_at)
    VALUES (?, 'brickowl_history', 'b', 'brickowl', 'new_sealed', 'sold', 'USD', ?,
     datetime('now'), datetime('now'), 'verified', '["six_month"]', ${updatedAt})
    ON CONFLICT(set_num, source, condition) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .bind(setNum, value);
}

describe('runBrickOwlReblend', () => {
  beforeEach(async () => {
    resetSourceWeightMultipliers();
    await applyTestTables(db, ['lego_sets', 'set_market_ext', 'user_collection', 'user_wishlist', 'user_prefs', 'set_value_history', 'set_valuation_state', 'pricing_write_ledger', 'pricing_signals', 'app_settings']);
    await db.batch(['A-1', 'B-1', 'C-1', 'D-1'].map(id =>
      db.prepare(`INSERT INTO lego_sets (set_num, name) VALUES (?, ?)`).bind(id, id)));
    // D-1 has no Brick Owl price: the lane never visits it.
    await db.batch([signal('A-1', 100), signal('B-1', 120), signal('C-1', 140)]);
  });

  it('first pass re-blends every set with a Brick Owl price, in bounded pages', async () => {
    const first = await runBrickOwlReblend(env as any, { limit: 2 });
    expect(first).toMatchObject({ candidates: 2, passComplete: false });
    expect(await setting(BO_REBLEND_CURSOR_KEY)).toBe('B-1');
    expect(await setting(BO_REBLEND_SINCE_KEY)).toBeUndefined();
    expect(await boValue('A-1')).toContain('brickowl');
    expect(await boValue('C-1')).toBeNull();

    const second = await runBrickOwlReblend(env as any, { limit: 2 });
    expect(second).toMatchObject({ candidates: 1, passComplete: true });
    expect(await boValue('C-1')).toContain('brickowl');
    expect(await boValue('D-1')).toBeNull();
    expect(await setting(BO_REBLEND_CURSOR_KEY)).toBe('');
    expect(await setting(BO_REBLEND_SINCE_KEY)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  });

  it('then only revisits sets whose Brick Owl price changed since the last pass', async () => {
    await db.prepare(`UPDATE pricing_signals SET updated_at = datetime('now', '-1 hour')`).run();
    await runBrickOwlReblend(env as any, { limit: 10 });
    expect((await runBrickOwlReblend(env as any, { limit: 10 })).candidates).toBe(0);
    await signal('B-1', 300, "datetime('now', '+1 minute')").run();
    const r = await runBrickOwlReblend(env as any, { limit: 10 });
    expect(r).toMatchObject({ candidates: 1, passComplete: true });
  });

  it('keeps a pass start so a row changed mid-pass behind the cursor is caught next pass', async () => {
    await db.prepare(`UPDATE pricing_signals SET updated_at = datetime('now', '-1 hour')`).run();
    await runBrickOwlReblend(env as any, { limit: 10 }); // seed watermark
    await db.prepare(`UPDATE pricing_signals SET updated_at = datetime('now', '+1 minute')`).run();
    expect((await runBrickOwlReblend(env as any, { limit: 2 })).candidates).toBe(2); // A, B
    // The import rewrites A-1 (behind the cursor) while the pass is still going.
    await signal('A-1', 90, "datetime('now', '+2 minutes')").run();
    expect(await runBrickOwlReblend(env as any, { limit: 2 })).toMatchObject({ candidates: 1, passComplete: true });
    const next = await runBrickOwlReblend(env as any, { limit: 10 });
    expect(next.candidates).toBe(3); // A-1 included, though it sat behind the cursor
  });
});
