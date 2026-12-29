/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import app from './index';
import { USER_SCOPED_TABLES } from './routes/me';
import { recomputeBlendedValues } from './lib/market-sources';
import { applyTestTables } from './test-schema';

declare module 'cloudflare:test' {
  interface ProvidedEnv {
    DB: D1Database;
  }
}

// Supply a mock ExecutionContext so background tasks (c.executionCtx.waitUntil)
// don't blow up under the test pool.
const originalAppFetch = app.fetch;
app.fetch = (request: any, e?: any, executionCtx?: any) => {
  const mockCtx = executionCtx || {
    waitUntil: (p: Promise<any>) => { p.catch(() => {}); },
    passThroughOnException: () => {},
  };
  return originalAppFetch(request, e, mockCtx);
};

async function createMockJWT(userId: string, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { sub: userId, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 };
  const b64url = (json: any) => btoa(JSON.stringify(json)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const unsigned = `${b64url(header)}.${b64url(payload)}`;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${unsigned}.${sigB64}`;
}

describe('JWT nbf (not-before) validation', () => {
  const JWT_SECRET = 'test-secret-at-least-32-chars-long-and-super-secure';

  async function mint(claims: Record<string, unknown>): Promise<string> {
    const header = { alg: 'HS256', typ: 'JWT' };
    const payload = { sub: 'nbf-user', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600, ...claims };
    const b64url = (json: any) => btoa(JSON.stringify(json)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const unsigned = `${b64url(header)}.${b64url(payload)}`;
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(JWT_SECRET),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(unsigned));
    const sigB64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    return `${unsigned}.${sigB64}`;
  }

  beforeEach(async () => {
    (env as any).SUPABASE_JWT_SECRET = JWT_SECRET;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).SUPABASE_ANON_KEY = 'supabase-anon-key-mock';
    (env as any).ADMIN_USER_ID = 'admin-user';
  });

  it('accepts a token with no nbf claim (Supabase default sessions)', async () => {
    const t = await mint({});
    const res = await app.fetch(new Request('https://example.com/api/me', { headers: { Authorization: `Bearer ${t}` } }), env as any);
    expect(res.status).not.toBe(401);
  });

  it('rejects a token whose nbf is more than 60s in the future', async () => {
    const t = await mint({ nbf: Math.floor(Date.now() / 1000) + 300 });
    const res = await app.fetch(new Request('https://example.com/api/me', { headers: { Authorization: `Bearer ${t}` } }), env as any);
    expect(res.status).toBe(401);
  });

  it('allows a token whose nbf is within clock skew (30s)', async () => {
    const t = await mint({ nbf: Math.floor(Date.now() / 1000) + 30 });
    const res = await app.fetch(new Request('https://example.com/api/me', { headers: { Authorization: `Bearer ${t}` } }), env as any);
    expect(res.status).not.toBe(401);
  });

  it('allows a token whose nbf is in the past', async () => {
    const t = await mint({ nbf: Math.floor(Date.now() / 1000) - 300 });
    const res = await app.fetch(new Request('https://example.com/api/me', { headers: { Authorization: `Bearer ${t}` } }), env as any);
    expect(res.status).not.toBe(401);
  });
});

describe('Route coverage: me / wishlist / profile / collection', () => {
  const JWT_SECRET = 'test-secret-at-least-32-chars-long-and-super-secure';
  const userId = 'route-user-1';
  const otherUserId = 'route-user-2';
  const adminUserId = 'admin-user';
  let token: string;
  let otherToken: string;
  let adminToken: string;
  let db: D1Database;

  const auth = (t = token) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

  beforeEach(async () => {
    await applyTestTables((env as any).DB as D1Database, ['holding_copies', 'realized_sales', 'cron_runs']);
    (env as any).SUPABASE_JWT_SECRET = JWT_SECRET;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).SUPABASE_ANON_KEY = 'supabase-anon-key-mock';
    (env as any).ADMIN_USER_ID = 'admin-user';
    delete (env as any).GOOGLE_CLIENT_ID;
    delete (env as any).GOOGLE_CLIENT_SECRET;
    delete (env as any).EBAY_APP_ID;
    delete (env as any).EBAY_CLIENT_SECRET;
    delete (env as any).PRICING_V3_READ_PERCENT;

    token = await createMockJWT(userId, JWT_SECRET);
    otherToken = await createMockJWT(otherUserId, JWT_SECRET);
    adminToken = await createMockJWT(adminUserId, JWT_SECRET);
    db = (env as any).DB;

    const sqls = [
      'DROP TABLE IF EXISTS user_collection',
      'DROP TABLE IF EXISTS collection_stories',
      'DROP TABLE IF EXISTS price_guesses',
      'DROP TABLE IF EXISTS lego_sets',
      'DROP TABLE IF EXISTS user_wishlist',
      'DROP TABLE IF EXISTS wishlist_alerts',
      'DROP TABLE IF EXISTS kids_badges',
      'DROP TABLE IF EXISTS user_prefs',
      'DROP TABLE IF EXISTS user_showcase',
      'DROP TABLE IF EXISTS portfolio_snapshots',
      'DROP TABLE IF EXISTS integration_health',
      'DROP TABLE IF EXISTS import_runs',
      'DROP TABLE IF EXISTS minifigs',
      'DROP TABLE IF EXISTS minifig_value_history',
      'DROP TABLE IF EXISTS lego_sets_fts',
      'DROP TABLE IF EXISTS rate_limits',
      'DROP TABLE IF EXISTS admin_audit_log',
      'DROP TABLE IF EXISTS admin_operation_claims',
      'DROP TABLE IF EXISTS oauth_sessions',
      'DROP TABLE IF EXISTS oauth_states',
      'DROP TABLE IF EXISTS user_minifigs',
      'DROP TABLE IF EXISTS set_value_history',
      'DROP TABLE IF EXISTS set_market_ext',
      'DROP TABLE IF EXISTS set_valuation_state',
      'DROP TABLE IF EXISTS pricing_signals',
      'DROP TABLE IF EXISTS pricing_source_map',
      'DROP TABLE IF EXISTS pricing_write_ledger',
      'DROP TABLE IF EXISTS app_settings',
      'DROP TABLE IF EXISTS upcoming_sets',

      `CREATE TABLE lego_sets (
        set_num TEXT PRIMARY KEY, name TEXT NOT NULL, theme TEXT, year INTEGER,
        pieces INTEGER, minifigs INTEGER DEFAULT 0, retail_price REAL, current_value REAL,
        forecast_2y REAL, forecast_5y REAL, image_url TEXT, retired INTEGER DEFAULT 0,
        retirement_risk_score INTEGER, retirement_risk_updated_at TEXT, used_value REAL, ebay_value REAL, upc TEXT,
        ebay_new_value REAL, ebay_used_value REAL, ebay_new_qty INTEGER, ebay_used_qty INTEGER,
        ebay_new_cached_at TEXT, ebay_used_cached_at TEXT, ebay_new_last_sold TEXT, ebay_used_last_sold TEXT,
        bl_cached_at TEXT, be_cached_at TEXT,
        ebay_ask_value REAL, ebay_ask_qty INTEGER, ebay_ask_cached_at TEXT,
        valuation_method TEXT DEFAULT 'formula_bulk', bl_new_value REAL, bl_new_qty INTEGER, bl_used_qty INTEGER,
        bo_new_value REAL, bo_used_value REAL, bo_new_qty INTEGER, bo_used_qty INTEGER, bo_cached_at TEXT,
        brickinsights_rating INTEGER, brickinsights_review_count INTEGER, brickinsights_url TEXT, brickinsights_cached_at TEXT,
        valuation_expires_at TEXT, cached_at TEXT, source TEXT, ebay_cached_at TEXT, blended_value REAL,
        blended_confidence TEXT, blended_low REAL, blended_high REAL,
        subtheme TEXT, be_growth_12m REAL, bl_new_min REAL, bl_new_max REAL,
        be_value_new REAL, be_value_used REAL, be_forecast_2y REAL, be_forecast_5y REAL, be_retail REAL,
        bl_used_min REAL, bl_used_max REAL, lego_in_stock INTEGER, lego_retiring_soon INTEGER, lego_retiring_since TEXT, lego_availability TEXT,
        theme_group TEXT, category TEXT, brickset_tags TEXT,
        created_at TEXT, age_min INTEGER, age_max INTEGER, brickset_rating REAL,
        brickset_review_count INTEGER, retired_year INTEGER, lego_checked_at TEXT,
        brickset_msrp REAL, launch_date TEXT, exit_date TEXT, brickset_enriched_at TEXT,
        brickset_dimensions TEXT, packaging_type TEXT, instructions_count INTEGER,
        additional_image_count INTEGER, brickset_description TEXT, brickset_set_id INTEGER,
        brickset_image_urls TEXT, brickset_images_cached_at TEXT,
        deal_signal TEXT, deal_discount_pct REAL, deal_strong INTEGER, deal_cached_at TEXT,
        part_out_value REAL, part_out_coverage REAL, part_out_cached_at TEXT,
        pc_new_value REAL, pc_complete_value REAL, pc_id TEXT, pc_cached_at TEXT
      )`,
      `CREATE TABLE set_market_ext (
        set_num TEXT PRIMARY KEY,
        pc_loose_value REAL, pc_sales_volume INTEGER,
        pa_retail_value REAL, pa_lowest_offer REAL, pa_in_stock INTEGER,
        pa_best_merchant TEXT, pa_offer_count INTEGER, pa_market TEXT, pa_cached_at TEXT,
        stockx_ask REAL, stockx_cached_at TEXT, ebay_sold_attempted_at TEXT, ebay_used_attempted_at TEXT,
        bl_nodata_at TEXT, bl_thin_value REAL, bl_thin_qty INTEGER, bl_ask_value REAL, bl_ask_qty INTEGER, bl_fallback_cached_at TEXT, model_value REAL, model_cached_at TEXT, bs_retail_alt REAL, bundle_value REAL
      )`,
      `CREATE TABLE set_valuation_state (
        completeness TEXT NOT NULL DEFAULT 'unknown', evidence_quality TEXT NOT NULL DEFAULT 'insufficient',
        set_num TEXT NOT NULL, condition TEXT NOT NULL, fair_value REAL, low REAL, high REAL,
        liquidation_value REAL, confidence TEXT, confidence_score REAL, sample_count INTEGER,
        independent_family_count INTEGER, basis_json TEXT, flags_json TEXT, forecast_json TEXT,
        as_of TEXT, evidence_at TEXT, model_version TEXT, updated_at TEXT, PRIMARY KEY (set_num, condition)
      )`,
      `CREATE TABLE pricing_source_map (
        source TEXT NOT NULL, source_item_id TEXT NOT NULL, set_num TEXT,
        source_title TEXT, upc TEXT, variant_key TEXT, match_method TEXT,
        match_confidence REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'quarantined',
        verified_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (source, source_item_id)
      )`,
      `CREATE TABLE pricing_signals (
        set_num TEXT NOT NULL, source TEXT NOT NULL, source_item_id TEXT,
        provider_family TEXT NOT NULL, condition TEXT NOT NULL, signal_type TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD', value REAL NOT NULL, low REAL, high REAL,
        sample_count INTEGER, sales_volume INTEGER, source_observed_at TEXT,
        checked_at TEXT NOT NULL, match_status TEXT NOT NULL DEFAULT 'quarantined',
        flags_json TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (set_num, source, condition)
      )`,
      `CREATE TABLE set_value_history (
        set_num TEXT NOT NULL, snapshot_date TEXT NOT NULL,
        current_value REAL, ebay_value REAL, bl_value REAL,
        PRIMARY KEY (set_num, snapshot_date)
      )`,
      `CREATE TABLE pricing_write_ledger (
        day TEXT NOT NULL,
        job TEXT NOT NULL,
        rows_written INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (day, job)
      )`,
      `CREATE TABLE app_settings (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at TEXT
      )`,
      `CREATE TABLE upcoming_sets (
        set_num TEXT PRIMARY KEY, name TEXT NOT NULL, price_usd REAL,
        availability TEXT, first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP, scraped_at TEXT
      )`,
      `CREATE VIRTUAL TABLE lego_sets_fts USING fts5(set_num, name, theme)`,
      `CREATE TABLE user_collection (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1, condition TEXT NOT NULL DEFAULT 'new',
        purchase_price REAL, notes TEXT, added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        purchased_at TEXT, deleted_at TEXT, last_modified TEXT DEFAULT CURRENT_TIMESTAMP,
        storage_location TEXT, acquisition_source TEXT, is_complete INTEGER DEFAULT 1,
        missing_pieces INTEGER DEFAULT 0, spike_alerted_at TEXT, custom_image_url TEXT,
        sold_price REAL, sold_at TEXT, sold_fees REAL, sell_target REAL, sell_target_alerted_at TEXT,
        UNIQUE(user_id, set_num)
      )`,
      `CREATE TABLE collection_stories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        collection_id INTEGER, kind TEXT NOT NULL DEFAULT 'note' CHECK(kind IN ('note','photo')),
        body TEXT, r2_key TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE price_guesses (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, day TEXT NOT NULL,
        set_num TEXT NOT NULL, guessed_value REAL NOT NULL, actual_value REAL NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE user_wishlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        target_price REAL, notes TEXT, added_at TEXT DEFAULT CURRENT_TIMESTAMP, alerted_at TEXT, acknowledged_at TEXT,
        notify_target INTEGER NOT NULL DEFAULT 1, notify_retiring INTEGER NOT NULL DEFAULT 1, notify_stock INTEGER NOT NULL DEFAULT 1,
        UNIQUE(user_id, set_num)
      )`,
      `CREATE TABLE wishlist_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        set_name TEXT, target_price REAL, current_value REAL,
        triggered_at TEXT DEFAULT CURRENT_TIMESTAMP, read_at TEXT, alert_type TEXT DEFAULT 'drop'
      )`,
      `CREATE TABLE user_prefs (
        user_id TEXT PRIMARY KEY, handle TEXT, display_name TEXT, currency TEXT DEFAULT 'USD', retail_market TEXT DEFAULT 'FR',
        notify_price_drops INTEGER DEFAULT 1, notify_weekly_digest INTEGER DEFAULT 0, is_public INTEGER NOT NULL DEFAULT 0,
        notify_sell_targets INTEGER, notify_big_moves INTEGER, notify_retiring INTEGER, notify_back_in_stock INTEGER,
        quiet_hours INTEGER DEFAULT 0, quiet_start INTEGER DEFAULT 22, quiet_end INTEGER DEFAULT 8, timezone TEXT, email_off_at TEXT, contribute_community_comps INTEGER DEFAULT 0, training_photos INTEGER DEFAULT 0,
        expose_public_value INTEGER NOT NULL DEFAULT 1,
        google_refresh_token TEXT, google_spreadsheet_id TEXT,
        email TEXT, discord_webhook_url TEXT, brickset_user_hash TEXT, rebrickable_user_token TEXT,
        is_supporter INTEGER DEFAULT 0, supporter_since TEXT, stripe_customer_id TEXT,
        kids_pin_hash TEXT, kids_xp INTEGER NOT NULL DEFAULT 0, kids_level INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS kids_badges (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, badge_slug TEXT NOT NULL,
        awarded_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, badge_slug)
      )`,
      `CREATE TABLE user_showcase (
        user_id TEXT NOT NULL, set_num TEXT NOT NULL, display_order INTEGER NOT NULL DEFAULT 0,
        added_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, set_num)
      )`,
      `CREATE TABLE portfolio_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, snapshot_date TEXT NOT NULL,
        snapshot_at TEXT DEFAULT CURRENT_TIMESTAMP, total_value REAL DEFAULT 0,
        total_paid REAL DEFAULT 0, set_count INTEGER DEFAULT 0, UNIQUE(user_id, snapshot_date)
      )`,
      `CREATE TABLE integration_health (
        service TEXT PRIMARY KEY, last_ok_at TEXT, last_fail_at TEXT, last_error TEXT,
        ok_count INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT,
        blocked_until TEXT
      )`,
      `CREATE TABLE import_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_type TEXT,
        status TEXT DEFAULT 'running',
        started_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT,
        progress_current INTEGER DEFAULT 0,
        progress_total INTEGER,
        progress_label TEXT,
        themes_loaded INTEGER,
        sets_loaded INTEGER,
        sets_skipped INTEGER,
        figs_loaded INTEGER,
        error TEXT
      )`,
      `CREATE TABLE minifigs (
        fig_num TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        series TEXT,
        rarity TEXT DEFAULT 'common',
        current_value REAL,
        image_url TEXT,
        added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        source TEXT,
        year INTEGER,
        num_parts INTEGER,
        appears_in_sets INTEGER,
        cached_at TEXT,
        ebay_value REAL, ebay_qty INTEGER, ebay_cached_at TEXT, attempted_at TEXT
      )`,
      `CREATE TABLE minifig_value_history (
        fig_num TEXT NOT NULL, snapshot_date TEXT NOT NULL,
        current_value REAL, ebay_value REAL,
        PRIMARY KEY (fig_num, snapshot_date)
      )`,
      `CREATE TABLE rate_limits (
        user_id TEXT NOT NULL, endpoint TEXT NOT NULL, window_start TEXT NOT NULL,
        hit_count INTEGER DEFAULT 0, PRIMARY KEY (user_id, endpoint, window_start)
      )`,
      `CREATE TABLE admin_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        request_id TEXT NOT NULL, actor_user_id TEXT NOT NULL, action TEXT NOT NULL,
        target_type TEXT, target_id TEXT, before_json TEXT, after_json TEXT,
        outcome TEXT NOT NULL, error_code TEXT, source_ip_hash TEXT
      )`,
      `CREATE TABLE admin_operation_claims (
        operation_key TEXT NOT NULL, action TEXT NOT NULL, actor_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running', result_json TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (actor_user_id, action, operation_key)
      )`,
      `CREATE TABLE oauth_sessions (code TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE oauth_states (state TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE user_minifigs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, fig_num TEXT NOT NULL,
        quantity INTEGER DEFAULT 1,
        condition TEXT NOT NULL DEFAULT 'unknown' CHECK(condition IN ('unknown','new','used_good','used_acceptable')),
        purchase_price REAL CHECK(purchase_price IS NULL OR (purchase_price >= 0 AND purchase_price <= 1.7976931348623157e308)),
        purchased_at DATE, notes TEXT CHECK(notes IS NULL OR length(notes) <= 2000),
        added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, fig_num)
      )`,
      `CREATE TABLE IF NOT EXISTS set_minifigs (
        set_num TEXT NOT NULL, fig_num TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1,
        fig_name TEXT, fig_img_url TEXT, PRIMARY KEY (set_num, fig_num)
      )`,
      `CREATE TABLE IF NOT EXISTS set_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        rating INTEGER NOT NULL, title TEXT, body TEXT,
        status TEXT NOT NULL DEFAULT 'pending', reviewer_id TEXT, review_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME, deleted_at DATETIME
      )`,
      `CREATE TABLE IF NOT EXISTS set_photos (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        r2_key TEXT NOT NULL, caption TEXT,
        status TEXT NOT NULL DEFAULT 'pending', reviewer_id TEXT, review_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME, deleted_at DATETIME
      )`,
      `CREATE TABLE IF NOT EXISTS set_contributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, note TEXT,
        status TEXT NOT NULL DEFAULT 'pending', reviewer_id TEXT, review_note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP, reviewed_at DATETIME, deleted_at DATETIME
      )`,

      `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
       VALUES ('75192', 'Millennium Falcon', 'Star Wars', 2017, 7541, 849.99, 799.99, 1)`,
      `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
       VALUES ('10300', 'Back to the Future', 'Icons', 2022, 1872, 210.00, 199.99, 0)`,
      `INSERT INTO lego_sets_fts(rowid, set_num, name, theme)
       SELECT rowid, set_num, name, theme FROM lego_sets`,
    ];
    for (const sql of sqls) await db.prepare(sql).run();
  });

  describe('Set search', () => {
    // The unfiltered total is cached (the COUNT was a full catalog scan on every
    // page load). A cached total must never be served for a FILTERED query — that
    // would report the whole catalog as the result count.
    it('caches only the unfiltered total, never a filtered one', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value) VALUES ('CNT-1','One','Castle',2002,10)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value) VALUES ('CNT-2','Two','Castle',2003,20)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value) VALUES ('CNT-3','Three','City',2004,30)`),
      ]);

      // Other tests in this suite share the catalog, so compare against the DB
      // rather than hard-coded counts.
      const all = (await db.prepare(`SELECT COUNT(*) AS n FROM lego_sets`).first<{ n: number }>())!.n;
      const castle = (await db.prepare(`SELECT COUNT(*) AS n FROM lego_sets WHERE theme='Castle'`).first<{ n: number }>())!.n;
      expect(castle).toBeLessThan(all); // the filter must actually narrow

      const bare = await (await app.fetch(new Request('http://localhost/api/sets/search?limit=2'), env)).json<any>();
      expect(bare.total).toBe(all);

      // Filtered request while the unfiltered total is warm in KV.
      const filtered = await (await app.fetch(new Request('http://localhost/api/sets/search?theme=Castle&limit=50'), env)).json<any>();
      expect(filtered.total).toBe(castle);

      // Unfiltered again still reports the full catalog.
      const again = await (await app.fetch(new Request('http://localhost/api/sets/search?limit=2'), env)).json<any>();
      expect(again.total).toBe(all);
    });

    it('Biggest upside puts merchandise and low-confidence forecasts last', async () => {
      const ready = (base: number) => JSON.stringify({ status: 'ready', base });
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, forecast_2y, valuation_method, blended_confidence)
                    VALUES ('UP-BAG','Ninja Backpack','Gear',2025,0,28,380,'blend','medium')`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, forecast_2y, valuation_method, blended_confidence)
                    VALUES ('UP-LOW','Rough Ninja Set','UpsideTheme',2025,300,20,200,'blend','low')`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, forecast_2y, valuation_method, blended_confidence)
                    VALUES ('UP-OK','Solid Ninja Set','UpsideTheme',2025,500,100,180,'blend','medium')`),
        // A huge legacy forecast_2y (a fixed growth rule or an unlicensed
        // scrape) with no real projection behind it must not rank.
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, forecast_2y, valuation_method, blended_confidence)
                    VALUES ('UP-FAKE','Ninja Legacy Set','UpsideTheme',2025,500,100,900,'brickeconomy','medium')`),
        db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value, confidence, forecast_json) VALUES ('UP-BAG','new_sealed',28,'medium',?)`).bind(ready(380)),
        db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value, confidence, forecast_json) VALUES ('UP-LOW','new_sealed',20,'low',?)`).bind(ready(200)),
        db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value, confidence, forecast_json) VALUES ('UP-OK','new_sealed',100,'medium',?)`).bind(ready(180)),
        db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value, confidence, forecast_json) VALUES ('UP-FAKE','new_sealed',100,'medium',?)`)
          .bind(JSON.stringify({ status: 'insufficient_history', base: null })),
      ]);
      await db.prepare(`INSERT INTO lego_sets_fts(rowid, set_num, name, theme)
        SELECT rowid, set_num, name, theme FROM lego_sets WHERE set_num LIKE 'UP-%'`).run();
      const nums = async (qs: string) => (await (await app.fetch(new Request(`http://localhost/api/sets/search?${qs}`), env)).json<any>())
        .sets.map((s: any) => s.set_num).filter((n: string) => n.startsWith('UP-'));
      expect((await nums('sort=upside_desc&limit=100'))[0]).toBe('UP-OK');
      // Keyword search joins the FTS table, which also has a theme column.
      expect((await nums('q=ninja&sort=upside_desc&limit=100'))[0]).toBe('UP-OK');
      // The payload carries only the real projection as forecast_2y.
      const rows = (await (await app.fetch(new Request('http://localhost/api/sets/search?theme=UpsideTheme&sort=upside_desc&limit=100'), env)).json<any>()).sets;
      expect(rows.find((r: any) => r.set_num === 'UP-OK').forecast_2y).toBe(180);
      expect(rows.find((r: any) => r.set_num === 'UP-FAKE').forecast_2y).toBeNull();
    });

    it('smart search adds meaning-based matches when keywords come up short, honouring filters', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value) VALUES ('SM-1','Black Seas Barracuda','Pirates',1989,500)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value) VALUES ('SM-2','Barracuda Bay','Ideas',2020,250)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value) VALUES ('SM-3','Fire Station','City',2021,80)`),
      ]);
      const queried: number[][] = [];
      const smartEnv = {
        ...(env as any),
        AI: { run: async (_m: string, input: any) => ({ data: input.text.map(() => Array(1024).fill(0.01)) }) },
        SETS_INDEX: {
          query: async (v: number[]) => {
            queried.push(v);
            return { matches: [
              { id: 'SM-1', score: 0.81 }, { id: 'SM-2', score: 0.74 },
              { id: 'SM-3', score: 0.52 }, { id: 'NOPE-9', score: 0.7 }, { id: 'SM-LOW', score: 0.3 },
            ] };
          },
        },
      };
      const get = async (qs: string) => (await (await app.fetch(new Request(`http://localhost/api/sets/search?${qs}`), smartEnv)).json<any>());

      const res = await get('q=pirate%20ship%20with%20shark&limit=24');
      const similar = res.sets.filter((s: any) => s.match_kind === 'similar').map((s: any) => s.set_num);
      expect(similar).toEqual(['SM-1', 'SM-2', 'SM-3']); // best first, unknown + low-score ids dropped
      expect(queried.length).toBe(1);

      // Filters still apply to smart matches.
      const pirates = await get('q=pirate%20ship%20with%20shark&theme=Pirates&limit=24');
      expect(pirates.sets.filter((s: any) => s.match_kind === 'similar').map((s: any) => s.set_num)).toEqual(['SM-1']);

      // A set number is never sent to smart search.
      queried.length = 0;
      await get('q=10497&limit=24');
      expect(queried.length).toBe(0);
    });

    it('search results omit raw per-source inputs the client never reads', async () => {
      await db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, current_value, be_value_new, brickset_msrp) VALUES ('RAW-1','Raw Fields','RawTheme',2010,50,99,40)`).run();
      const res = await (await app.fetch(new Request('http://localhost/api/sets/search?theme=RawTheme&limit=5'), env)).json<any>();
      const row = res.sets.find((s: any) => s.set_num === 'RAW-1');
      expect(row).toBeTruthy();
      expect(row.name).toBe('Raw Fields');
      expect('be_value_new' in row).toBe(false);
      expect('brickset_msrp' in row).toBe(false);
    });

    it('trending ranks by real momentum and excludes sets with no 30-day snapshot', async () => {
      const d30 = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, current_value) VALUES ('TR-UP','Riser',200)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, current_value) VALUES ('TR-FLAT','Flat',100)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, current_value) VALUES ('TR-NOSNAP','No Snapshot',9999)`),
        db.prepare(`INSERT INTO set_value_history (set_num, snapshot_date, current_value) VALUES ('TR-UP', ?1, 100)`).bind(d30),
        db.prepare(`INSERT INTO set_value_history (set_num, snapshot_date, current_value) VALUES ('TR-FLAT', ?1, 100)`).bind(d30),
      ]);

      const res = await app.fetch(new Request('http://localhost/api/sets/search?sort=trending&limit=50'), env);
      expect(res.status).toBe(200);
      const nums = (await res.json<any>()).sets.map((s: any) => s.set_num);

      expect(nums.indexOf('TR-UP')).toBeLessThan(nums.indexOf('TR-FLAT')); // +100% beats flat
      // A set with no snapshot has no momentum, so it is absent rather than
      // padding the tail — that padding is what made this sort scan the catalog.
      expect(nums).not.toContain('TR-NOSNAP');
    });

    it('newest leads with real sets, not merch, promos or empty placeholders', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, theme, pieces) VALUES ('NW-TAG','Bag Tag',2027,'Gear',0)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, theme, pieces) VALUES ('NW-GWP','Gift',2027,'Promotional',27)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, theme, pieces) VALUES ('NW-TBA','Unannounced',2027,'Super Mario',0)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, theme, pieces) VALUES ('NW-REAL','Castle',2026,'Icons',3000)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, theme, pieces) VALUES ('NW-OLD','Old',2020,'City',500)`),
      ]);

      const nums = (await (await app.fetch(new Request('http://localhost/api/sets/search?sort=year_desc&limit=50'), env)).json<any>()).sets.map((s: any) => s.set_num);
      expect(nums.indexOf('NW-REAL')).toBeLessThan(nums.indexOf('NW-OLD'));
      for (const thin of ['NW-TAG', 'NW-GWP', 'NW-TBA']) expect(nums.indexOf('NW-OLD')).toBeLessThan(nums.indexOf(thin));

      // Keyword search joins the FTS table (which also has a theme column).
      const q = await app.fetch(new Request('http://localhost/api/sets/search?q=castle&sort=year_desc'), env);
      expect(q.status).toBe(200);
    });

    it('retiring=1 never lists a set that has not released yet', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, lego_retiring_soon) VALUES ('RT-OLD-1','Real Retiring',2020,0,1)`),
        // LEGO.com coming-soon feed row, wrongly flagged by a stock scrape.
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, lego_retiring_soon) VALUES ('RT-NEW-1','Coming Soon Set',2026,0,1)`),
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('RT-NEW-1','Coming Soon Set',799.99,'Coming Soon')`),
        // Pre-order status from the product page.
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, lego_retiring_soon, lego_availability) VALUES ('RT-PRE-1','Pre-order Set',2026,0,1,'pre_order')`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/sets/search?retiring=1&limit=50'), env);
      expect(res.status).toBe(200);
      const nums = (await res.json<any>()).sets.map((x: any) => x.set_num);
      expect(nums).toContain('RT-OLD-1');
      expect(nums).not.toContain('RT-NEW-1');
      expect(nums).not.toContain('RT-PRE-1');
    });

    it('retiring=1 drops sets whose exit date passed long ago with no live LEGO.com signal', async () => {
      await db.batch([
        // Risk model still scores it, but LEGO's exit date was 2023 and LEGO.com has nothing.
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, retirement_risk_score, exit_date) VALUES ('RT-GONE-1','Long Gone',2022,0,85,'2023-12-31T00:00:00Z')`),
        // Same old date, but LEGO.com still flags it retiring: keep.
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, lego_retiring_soon, exit_date) VALUES ('RT-FLAG-1','Still Flagged',2022,0,1,'2023-12-31T00:00:00Z')`),
        // Exit date only weeks ago: keep (LEGO.com may lag).
        db.prepare(`INSERT INTO lego_sets (set_num, name, year, retired, retirement_risk_score, exit_date) VALUES ('RT-RECENT-1','Just Past',2024,0,85,strftime('%Y-%m-%dT00:00:00Z','now','-20 days'))`),
      ]);
      const nums = (await (await app.fetch(new Request('http://localhost/api/sets/search?retiring=1&limit=100'), env)).json<any>()).sets.map((x: any) => x.set_num);
      expect(nums).not.toContain('RT-GONE-1');
      expect(nums).toContain('RT-FLAG-1');
      expect(nums).toContain('RT-RECENT-1');
    });

    it('handles exact set numbers with dashes as plain search text', async () => {
      await db.prepare(
        `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
         VALUES ('10039-1', 'Black Falcon''s Fortress', 'Castle', 2002, 430, 67.64, 39.99, 1)`
      ).run();
      await db.prepare(
        `INSERT INTO lego_sets_fts(rowid, set_num, name, theme)
         SELECT rowid, set_num, name, theme FROM lego_sets WHERE set_num='10039-1'`
      ).run();

      const res = await app.fetch(new Request('http://localhost/api/sets/search?q=10039-1&limit=5'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      const match = data.sets.find((set: any) => set.set_num === '10039-1');
      expect(match).toBeTruthy();
      expect(match.current_value).toBe(67.64);
    });

    it('ranks real sets above non-building "Gear" merch for a keyword query', async () => {
      // Both rows match "millennium falcon". The Gear bag tag is the shorter /
      // tighter bm25 match, so WITHOUT the theme demotion it would rank first —
      // this asserts the demotion overrides raw text relevance.
      await db.batch([
        db.prepare(
          `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
           VALUES ('RELSET-1', 'Millennium Falcon Deluxe Edition', 'Star Wars', 2023, 1500, 180.00, 169.99, 0)`
        ),
        db.prepare(
          `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
           VALUES ('RELGEAR-1', 'Millennium Falcon', 'Gear', 2019, 0, 9.99, 7.99, 0)`
        ),
      ]);
      await db.prepare(
        `INSERT INTO lego_sets_fts(rowid, set_num, name, theme)
         SELECT rowid, set_num, name, theme FROM lego_sets WHERE set_num IN ('RELSET-1', 'RELGEAR-1')`
      ).run();

      const res = await app.fetch(
        new Request('http://localhost/api/sets/search?q=Millennium%20Falcon&limit=20'),
        env,
      );
      expect(res.status).toBe(200);
      const data = await res.json<any>();

      const setIdx = data.sets.findIndex((s: any) => s.set_num === 'RELSET-1');
      const gearIdx = data.sets.findIndex((s: any) => s.set_num === 'RELGEAR-1');

      // The merch is demoted, not hidden: both are still returned…
      expect(setIdx).toBeGreaterThan(-1);
      expect(gearIdx).toBeGreaterThan(-1);
      // …and the real set outranks the Gear item.
      expect(setIdx).toBeLessThan(gearIdx);

      // Stronger invariant: no Gear-themed result appears before a non-Gear one.
      const firstGear = data.sets.findIndex((s: any) => s.theme === 'Gear');
      const nonGearAfterGear = data.sets
        .slice(firstGear + 1)
        .some((s: any) => s.theme !== 'Gear');
      expect(nonGearAfterGear).toBe(false);
    });
  });

  describe('GET /api/catalog/seed (offline seed)', () => {
    it('returns compact, image-backed top sets ordered by value', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, blended_value, retail_price, retired, image_url, upc)
          VALUES ('SEED-HI', 'High Value Set', 'Icons', 2021, 3000, 400, 450, 300, 0, 'https://cdn.rebrickable.com/x.jpg', '673419356190')`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, blended_value, retail_price, retired, image_url)
          VALUES ('SEED-LO', 'Low Value Set', 'City', 2021, 200, 20, 25, 20, 0, 'https://cdn.rebrickable.com/y.jpg')`),
        db.prepare(`INSERT INTO lego_sets (
            set_num, name, theme, year, pieces, current_value, blended_value,
            retail_price, retired, image_url, be_value_new, be_cached_at,
            pc_new_value, pc_cached_at
          ) VALUES (
            'SEED-PC', 'Quarantined Variant', 'Star Wars', 2018, 100,
            280, 2413.58, 20, 1, 'https://cdn.rebrickable.com/pc.jpg',
            280, datetime('now'), 2413.58, datetime('now')
          )`),
        db.prepare(`INSERT INTO set_valuation_state (
            set_num, condition, fair_value, low, high, confidence,
            confidence_score, sample_count, independent_family_count,
            basis_json, flags_json, as_of, model_version
          ) VALUES (
            'SEED-PC', 'new_sealed', 280, 266, 410, 'low',
            30, 5, 1, '[]', '["history_anomaly"]', datetime('now'), 'v3-shadow'
          )`),
        // No image → must be excluded from the seed.
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
          VALUES ('SEED-NOIMG', 'No Image Set', 'City', 2021, 100, 500, 20, 0)`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/catalog/seed?limit=50'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.model_version).toBe('v5');
      expect(data.valuation_generation).toMatch(/-1$/);
      const nums = data.sets.map((s: any) => s.set_num);
      expect(nums).toContain('SEED-HI');
      expect(nums).toContain('SEED-LO');
      expect(nums).not.toContain('SEED-NOIMG');           // no image_url → excluded
      expect(nums.indexOf('SEED-HI')).toBeLessThan(nums.indexOf('SEED-LO')); // value DESC
      const hi = data.sets.find((s: any) => s.set_num === 'SEED-HI');
      expect(hi.market_value).toBe(450);                  // shadow rollout keeps the legacy read path
      expect(hi.barcodes).toEqual(['673419356190']);      // offline barcode lookup
      expect(data.sets.find((s: any) => s.set_num === 'SEED-LO')).not.toHaveProperty('barcodes');
      const quarantined = data.sets.find((s: any) => s.set_num === 'SEED-PC');
      expect(quarantined.market_value).toBe(280);         // PriceCharting cannot leak into the offline headline
      expect(quarantined.market_value_confidence).toBe('low');
      const searchRes = await app.fetch(new Request('http://localhost/api/sets/search?sort=value_desc&limit=100'), env);
      const searchData = await searchRes.json<any>();
      const searchQuarantined = searchData.sets.find((s: any) => s.set_num === 'SEED-PC');
      expect(searchQuarantined.market_value).toBe(quarantined.market_value);
      expect(searchQuarantined.market_value_confidence).toBe(quarantined.market_value_confidence);
      expect(hi).not.toHaveProperty('bl_new_min');        // compact: pricing internals stripped
      expect(res.headers.get('ETag')).toBeTruthy();
    });
  });

  describe('Admin maintenance jobs', () => {
    it('v3-preview reports the 0-vs-100 rollout delta for seeded holdings', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, current_value, blended_value) VALUES ('PV-1','Preview Set', 100, 100)`),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity) VALUES (?, 'PV-1', 1)`).bind(userId),
        db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value, confidence, model_version) VALUES ('PV-1','new_sealed', 150, 'high', 'v3')`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/admin/pricing/v3-preview', {
        headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.holdings).toBeGreaterThanOrEqual(1);
      expect(data.users_with_delta).toBeGreaterThanOrEqual(1);
      expect(data.top_set_deltas[0].set_num).toBe('PV-1');
      expect(data.top_set_deltas[0].delta).toBe(50); // 150 v3 vs 100 legacy
    });

    it('recompute-blends fills a missing confidence band from existing sources', async () => {
      // A retired set with real market sources but a value persisted before the
      // band columns existed (blended_low/high NULL) — the v2.2-calibration gap.
      await db.prepare(
        `INSERT INTO lego_sets (set_num, name, theme, year, pieces, retired,
           bl_new_value, bl_cached_at, pc_new_value, pc_cached_at,
           ebay_new_value, ebay_new_qty, ebay_new_cached_at, ebay_ask_value, ebay_ask_cached_at,
           blended_value, blended_confidence, blended_low, blended_high)
         VALUES ('RECOMP-1', 'Recompute Test Set', 'Icons', 2020, 1000, 1,
           100, datetime('now'), 105, datetime('now'),
           102, 8, datetime('now'), 120, datetime('now'),
           103, NULL, NULL, NULL)`
      ).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/jobs/recompute-blends?limit=50', {
        method: 'POST', headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.ok).toBe(true);
      expect(data.recomputed).toBeGreaterThanOrEqual(1);

      const row = await db.prepare(
        `SELECT blended_low, blended_high FROM lego_sets WHERE set_num='RECOMP-1'`
      ).first<any>();
      expect(row.blended_low).not.toBeNull();
      expect(row.blended_high).not.toBeNull();
      expect(row.blended_high).toBeGreaterThan(row.blended_low);
    });

    it('brickinsights-ratings backfill prioritizes higher-value sets', async () => {
      // Two never-rated retired sets; with limit=1 only the highest-value one
      // (by the new COALESCE(blended_value,current_value) tiebreak) is processed.
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, retired, blended_value, current_value)
                    VALUES ('BIHI-1', 'High Value Set', 'Icons', 2018, 1, 9999, 9999)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, retired, blended_value, current_value)
                    VALUES ('BILO-1', 'Low Value Set', 'Icons', 2018, 1, 5, 5)`),
      ]);

      (env as any).BRICKINSIGHTS_ENABLED = '1';
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
        average_rating: '88', review_count: '10', url: 'https://brickinsights.com/sets/x',
      }), { status: 200 })) as any;
      try {
        const res = await app.fetch(new Request('http://localhost/api/admin/jobs/brickinsights-ratings?limit=1', {
          method: 'POST', headers: auth(adminToken),
        }), env);
        expect(res.status).toBe(200);
        const data = await res.json<any>();
        expect(data.ok).toBe(true);
        expect(data.processed).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
        delete (env as any).BRICKINSIGHTS_ENABLED;
      }

      // Run now on a scheduled job is recorded like its cron run, so a good
      // manual run clears a "failing" alert in Admin.
      const run = await db.prepare(
        `SELECT status, finished_at FROM cron_runs WHERE name='brickinsights-ratings' ORDER BY id DESC LIMIT 1`
      ).first<any>();
      expect(run).toMatchObject({ status: 'ok' });
      expect(run.finished_at).not.toBeNull();

      const hi = await db.prepare(`SELECT brickinsights_rating FROM lego_sets WHERE set_num='BIHI-1'`).first<any>();
      const lo = await db.prepare(`SELECT brickinsights_rating FROM lego_sets WHERE set_num='BILO-1'`).first<any>();
      expect(hi.brickinsights_rating).toBe(88);
      expect(lo.brickinsights_rating).toBeNull();
    });


    it('firecrawl-reset-pool clears the exhausted/drained latch on the key pool', async () => {
      // Was handled in the /jobs/:job dispatch chain but missing from the
      // JOB_LIMITS allowlist, so every call 400'd as "Unknown job" and never
      // reached resetFirecrawlKeyPool() — this asserts the whole round trip.
      await db.prepare(
        `CREATE TABLE IF NOT EXISTS firecrawl_keys (
           key_hash TEXT PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0, cap INTEGER NOT NULL DEFAULT 0,
           exhausted_at TEXT, last_used_at TEXT, updated_at TEXT
         )`
      ).run();
      await db.prepare(`DELETE FROM firecrawl_keys`).run();
      await db.prepare(
        `INSERT INTO firecrawl_keys (key_hash, used, cap, exhausted_at)
         VALUES ('fc-hash-a', 19000, 19000, datetime('now')),
                ('fc-hash-b', 26500, 650000, datetime('now'))`
      ).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/jobs/firecrawl-reset-pool', {
        method: 'POST', headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.ok).toBe(true);
      expect(data.reset).toBe(2);
      // Not a scheduled job: a manual reset leaves the job history alone.
      expect(await db.prepare(`SELECT COUNT(*) AS n FROM cron_runs WHERE name='firecrawl-reset-pool'`).first<any>())
        .toMatchObject({ n: 0 });

      const rows = await db.prepare(
        `SELECT used, exhausted_at FROM firecrawl_keys ORDER BY key_hash`
      ).all<any>();
      for (const r of rows.results) {
        expect(r.used).toBe(0);
        expect(r.exhausted_at).toBeNull();
      }
      await db.prepare(`DROP TABLE firecrawl_keys`).run();
    });

    it('per-service test probe: d1 passes and an unknown service 400s', async () => {
      const good = await app.fetch(new Request('http://localhost/api/admin/test/d1', {
        method: 'POST', headers: auth(adminToken),
      }), env);
      expect(good.status).toBe(200);
      const gd = await good.json<any>();
      expect(gd.service).toBe('d1');
      expect(gd.ok).toBe(true);
      expect(typeof gd.ms).toBe('number');

      // A passing test clears an old error's routing block (a fixed key stops being skipped).
      await db.prepare(`INSERT INTO integration_health (service, last_fail_at, last_error, ok_count, fail_count, updated_at, blocked_until)
        VALUES ('d1', datetime('now'), 'HTTP 401', 0, 1, datetime('now'), datetime('now', '+1 day'))
        ON CONFLICT(service) DO UPDATE SET blocked_until=excluded.blocked_until, last_error=excluded.last_error`).run();
      await app.fetch(new Request('http://localhost/api/admin/test/d1', { method: 'POST', headers: auth(adminToken) }), env);
      const row = await db.prepare(`SELECT blocked_until, last_ok_at FROM integration_health WHERE service='d1'`).first<any>();
      expect(row.blocked_until).toBeNull();
      expect(row.last_ok_at).toBeTruthy();

      const bad = await app.fetch(new Request('http://localhost/api/admin/test/not-a-service', {
        method: 'POST', headers: auth(adminToken),
      }), env);
      expect(bad.status).toBe(400);

      // The retired StockX probe is gone.
      const retired = await app.fetch(new Request('http://localhost/api/admin/test/stockx', {
        method: 'POST', headers: auth(adminToken),
      }), env);
      expect(retired.status).toBe(400);
    });
  });

  describe('GET /api/me', () => {
    it('requires authentication', async () => {
      const res = await app.fetch(new Request('http://localhost/api/me'), env);
      expect(res.status).toBe(401);
    });

    it('returns a seeded display name and zeroed stats for a new user', async () => {
      const res = await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(typeof data.display_name).toBe('string');
      expect(data.display_name.length).toBeGreaterThan(0);
      expect(data.handle).toBeNull();
      expect(data.is_public).toBe(false);
      expect(data.currency).toBe('USD');
      expect(data.portfolio_stats.set_count).toBe(0);
      expect(data.is_admin).toBe(false);
    });

    it('starts the AI trial once on first load and counts it down', async () => {
      const db = (env as any).DB as D1Database;
      await applyTestTables(db, ['ai_trials']);
      const uid = (await (await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env)).json<any>());
      expect(uid.ai_trial.started_at).toBeTruthy();
      expect(uid.ai_trial.days_left).toBe(14);
      // Simulate the account having opened the app 5 days ago: the start date
      // is kept (not reset by later loads) and the counter goes down.
      await db.prepare(`UPDATE ai_trials SET started_at = datetime('now', '-5 days')`).run();
      const later = await (await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env)).json<any>();
      expect(later.ai_trial.days_left).toBe(9);
      expect(later.ai_trial.active).toBe(true);
    });

    it('keeps price sharing off until the collector turns it on', async () => {
      const before = await (await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env)).json<any>();
      expect(before.contribute_community_comps).toBe(false);
      const patch = await app.fetch(new Request('http://localhost/api/me', {
        method: 'PATCH', headers: auth(), body: JSON.stringify({ contribute_community_comps: true }),
      }), env);
      expect(patch.status).toBe(200);
      const after = await (await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env)).json<any>();
      expect(after.contribute_community_comps).toBe(true);
    });

    it('reflects collection in portfolio_stats', async () => {
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 2, 'new', 700)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env);
      const data = await res.json<any>();
      expect(data.portfolio_stats.set_count).toBe(1);
      expect(data.portfolio_stats.total_value).toBeCloseTo(849.99 * 2, 1);
      expect(data.portfolio_stats.total_paid).toBeCloseTo(700 * 2, 1);
    });
  });

  it('collection ETag tracks non-price fields and preserves unchanged 304s', async () => {
    await db.prepare("INSERT INTO user_collection (user_id,set_num,quantity,condition) VALUES (?, '75192', 1, 'new')").bind(userId).run();
    const first = await app.fetch(new Request('https://x/api/collection', { headers: auth() }), env);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache, must-revalidate');
    expect(first.headers.get('Vary')).toContain('Authorization');
    const etag = first.headers.get('etag')!;
    const headers = new Headers(auth());
    headers.set('If-None-Match', etag);
    const unchanged = await app.fetch(new Request('https://x/api/collection', { headers }), env);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get('Cache-Control')).toBe('private, no-cache, must-revalidate');
    expect(unchanged.headers.get('Vary')).toContain('Authorization');
    expect(unchanged.headers.get('etag')).toBe(etag);
    await db.prepare("UPDATE lego_sets SET name='Renamed Falcon' WHERE set_num='75192'").run();
    const changed = await app.fetch(new Request('https://x/api/collection', { headers }), env);
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect(changed.headers.get('Cache-Control')).toBe('private, no-cache, must-revalidate');
    expect(changed.headers.get('Vary')).toContain('Authorization');
  });

  it('throttles guest game guesses without writing member analytics', async () => {
    await db.prepare("UPDATE lego_sets SET valuation_method='market', image_url='https://example.com/set.png' WHERE set_num='75192'").run();
    const daily = await app.fetch(new Request('https://x/api/game/daily'), env);
    const game = await daily.json<any>();
    expect(game.rounds.length).toBeGreaterThan(0);
    const request = () => new Request('https://x/api/game/guess', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1' },
      body: JSON.stringify({ set_num: game.rounds[0].set_num, guess: 100 }),
    });
    for (let i = 0; i < 25; i++) expect((await app.fetch(request(), env)).status).toBe(200);
    expect((await app.fetch(request(), env)).status).toBe(429);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM price_guesses').first<any>()).n).toBe(0);
  });

  it('serves a PNG replacement instead of a legacy JPEG and cleans up legacy R2 keys', async () => {
    await db.prepare("INSERT INTO user_collection (user_id,set_num,quantity,condition) VALUES (?, '75192', 1, 'new')").bind(userId).run();
    const row = await db.prepare('SELECT id FROM user_collection WHERE user_id=?').bind(userId).first<any>();
    const objects = new Map<string, { bytes: ArrayBuffer; type: string }>();
    objects.set(`${userId}/75192.jpg`, { bytes: new Uint8Array([1]).buffer, type: 'image/jpeg' });
    const photoEnv = { ...env, PHOTO_BUCKET: {
      put: async (key: string, bytes: ArrayBuffer, options: any) => { objects.set(key, { bytes, type: options.httpMetadata.contentType }); },
      get: async (key: string) => {
        const obj = objects.get(key);
        return obj ? { body: obj.bytes, httpMetadata: { contentType: obj.type }, httpEtag: '"test"' } : null;
      },
      delete: async (key: string) => { objects.delete(key); },
    } } as any;
    // A one-pixel PNG with a text note in front of the picture data.
    const bytes = (b64: string) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const clean = bytes('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
    const note = bytes('AAAABHRFWHRob21lAAAAAA==');
    const tagged = new Uint8Array([...clean.slice(0, 33), ...note, ...clean.slice(33)]);
    const send = (body: Uint8Array) => {
      const form = new FormData();
      form.append('photo', new File([body], 'new.png', { type: 'image/png' }));
      return app.fetch(new Request(`https://x/api/collection/${row.id}/photo`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
      }), photoEnv);
    };
    // Not a picture, whatever its name says: refused, and nothing is replaced.
    expect((await send(new Uint8Array(40).fill(65))).status).toBe(415);
    expect(objects.has(`${userId}/75192.jpg`)).toBe(true);
    const upload = await send(tagged);
    expect(upload.status).toBe(200);
    // Legacy key was cleaned up, while new .photo key is preserved
    expect(objects.has(`${userId}/75192.jpg`)).toBe(false);
    expect(objects.has(`${userId}/75192.photo`)).toBe(true);
    const photo = await app.fetch(new Request(`https://x/api/collection/${row.id}/photo`, { headers: auth() }), photoEnv);
    expect(photo.headers.get('content-type')).toBe('image/png');
    // Stored without the note.
    expect(Array.from(new Uint8Array(await photo.arrayBuffer()))).toEqual(Array.from(clean));
  });

  describe('PATCH /api/me', () => {
    it('rejects an invalid handle', async () => {
      const res = await app.fetch(new Request('http://localhost/api/me', {
        method: 'PATCH', headers: auth(), body: JSON.stringify({ handle: 'no' }),
      }), env);
      expect(res.status).toBe(400);
    });

    it('saves a valid handle and currency, then reflects them on GET', async () => {
      const patch = await app.fetch(new Request('http://localhost/api/me', {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({ handle: 'brick-master', currency: 'EUR', is_public: true }),
      }), env);
      expect(patch.status).toBe(200);

      const res = await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env);
      const data = await res.json<any>();
      expect(data.handle).toBe('brick-master');
      expect(data.currency).toBe('EUR');
      expect(data.is_public).toBe(true);
    });

    it('returns 409 when a handle is already taken by another user', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, handle) VALUES (?, 'taken-handle')`
      ).bind(otherUserId).run();
      const res = await app.fetch(new Request('http://localhost/api/me', {
        method: 'PATCH', headers: auth(), body: JSON.stringify({ handle: 'taken-handle' }),
      }), env);
      expect(res.status).toBe(409);
    });

    it('alert categories inherit the master switch until set, and quiet hours round-trip', async () => {
      await db.prepare(`INSERT INTO user_prefs (user_id, notify_price_drops) VALUES (?, 0)`).bind(userId).run();
      let data = await (await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env)).json<any>();
      expect(data.notify_price_drops).toBe(false);
      expect(data.notify_sell_targets).toBe(false); // inherited
      expect(data.quiet_hours).toBe(false);
      expect(data.quiet_start).toBe(22);
      expect(data.quiet_end).toBe(8);

      const patch = await app.fetch(new Request('http://localhost/api/me', {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({ notify_sell_targets: true, notify_big_moves: false, quiet_hours: true, quiet_start: 23, quiet_end: 7, timezone: 'Europe/Kyiv' }),
      }), env);
      expect(patch.status).toBe(200);
      data = await (await app.fetch(new Request('http://localhost/api/me', { headers: auth() }), env)).json<any>();
      expect(data.notify_price_drops).toBe(false); // untouched
      expect(data.notify_sell_targets).toBe(true);
      expect(data.notify_big_moves).toBe(false);
      expect(data.notify_retiring).toBe(false); // still inherited
      expect(data.quiet_hours).toBe(true);
      expect(data.quiet_start).toBe(23);
      expect(data.quiet_end).toBe(7);
      expect(data.timezone).toBe('Europe/Kyiv');
    });

    it('rejects malformed notification preferences', async () => {
      for (const body of [{ notify_retiring: 'yes' }, { quiet_start: 25 }, { quiet_end: 1.5 }, { timezone: 'Mars/Olympus' }]) {
        const res = await app.fetch(new Request('http://localhost/api/me', {
          method: 'PATCH', headers: auth(), body: JSON.stringify(body),
        }), env);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
    });
  });

  describe('Wishlist', () => {
    it('rejects POST without set_num', async () => {
      const res = await app.fetch(new Request('http://localhost/api/wishlist', {
        method: 'POST', headers: auth(), body: JSON.stringify({ target_price: 10 }),
      }), env);
      expect(res.status).toBe(400);
    });

    it('returns 404 when the set is not in the catalog', async () => {
      const res = await app.fetch(new Request('http://localhost/api/wishlist', {
        method: 'POST', headers: auth(), body: JSON.stringify({ set_num: '00000' }),
      }), env);
      expect(res.status).toBe(404);
    });

    it('creates, lists, and deletes a wishlist item', async () => {
      const create = await app.fetch(new Request('http://localhost/api/wishlist', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ set_num: '10300', target_price: 150 }),
      }), env);
      expect(create.status).toBe(201);

      const list = await app.fetch(new Request('http://localhost/api/wishlist', { headers: auth() }), env);
      const listData = await list.json<any>();
      expect(listData.wishlist).toHaveLength(1);
      expect(listData.wishlist[0].set_num).toBe('10300');
      const id = listData.wishlist[0].id;

      const del = await app.fetch(new Request(`http://localhost/api/wishlist/${id}`, {
        method: 'DELETE', headers: auth(),
      }), env);
      expect(del.status).toBe(204);

      const list2 = await app.fetch(new Request('http://localhost/api/wishlist', { headers: auth() }), env);
      expect((await list2.json<any>()).wishlist).toHaveLength(0);
    });

    it('shows the announced price immediately for an upcoming wishlisted set', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, retail_price, current_value, valuation_method)
          VALUES ('90001-1', 'Upcoming Set', 799.99, 9.9, 'formula_bulk')`),
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability)
          VALUES ('90001-1', 'Upcoming Set', 849.99, 'Pre-order')`),
        db.prepare(`INSERT INTO user_wishlist (user_id, set_num) VALUES (?, '90001-1')`).bind(userId),
      ]);

      const response = await app.fetch(new Request('http://localhost/api/wishlist', { headers: auth() }), env);
      expect(response.status).toBe(200);
      const item = (await response.json<any>()).wishlist[0];
      expect(item.current_value).toBe(849.99);
      expect(item.upcoming_price).toBe(849.99);
      expect(item.coming_soon).toBe(true);
      expect(item.lego_availability).toBe('pre_order');
    });

    it('PATCH /:id saves the price alert sheet and re-arms the alert', async () => {
      await db.prepare(`INSERT INTO user_wishlist (id, user_id, set_num, target_price, alerted_at, acknowledged_at)
        VALUES (41, ?, '10300', 150, datetime('now'), datetime('now'))`).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/wishlist/41', {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({ target_price: 120, notify_retiring: false, notify_stock: false }),
      }), env);
      expect(res.status).toBe(200);
      const row = await db.prepare('SELECT * FROM user_wishlist WHERE id = 41').first<any>();
      expect(row.target_price).toBe(120);
      expect(row.alerted_at).toBeNull();
      expect(row.acknowledged_at).toBeNull();
      expect(row.notify_target).toBe(1);
      expect(row.notify_retiring).toBe(0);
      expect(row.notify_stock).toBe(0);

      const list = await (await app.fetch(new Request('http://localhost/api/wishlist', { headers: auth() }), env)).json<any>();
      expect(list.wishlist[0].notify_retiring).toBe(0);

      // null clears the target; switches alone leave the target alone.
      await app.fetch(new Request('http://localhost/api/wishlist/41', {
        method: 'PATCH', headers: auth(), body: JSON.stringify({ target_price: null }),
      }), env);
      expect((await db.prepare('SELECT target_price FROM user_wishlist WHERE id = 41').first<any>()).target_price).toBeNull();
    });

    it('PATCH /:id with the same target keeps an acknowledged hit from firing again', async () => {
      await db.prepare(`INSERT INTO user_wishlist (id, user_id, set_num, target_price, alerted_at, acknowledged_at)
        VALUES (44, ?, '10300', 150, '2026-09-01 10:00:00', '2026-09-02 10:00:00')`).bind(userId).run();
      // The sheet always re-sends the target; only a switch changed here (and a
      // currency round-trip can land a fraction of a cent away).
      for (const target of [150, 150.004]) {
        await app.fetch(new Request('http://localhost/api/wishlist/44', {
          method: 'PATCH', headers: auth(), body: JSON.stringify({ target_price: target, notify_stock: false }),
        }), env);
        const row = await db.prepare('SELECT * FROM user_wishlist WHERE id = 44').first<any>();
        expect(row.alerted_at).toBe('2026-09-01 10:00:00');
        expect(row.acknowledged_at).toBe('2026-09-02 10:00:00');
        expect(row.notify_stock).toBe(0);
      }
    });

    it('POST keeps per-set switches, so a migrated or restored item is recreated as it was', async () => {
      const post = (body: Record<string, unknown>) => app.fetch(new Request('http://localhost/api/wishlist', {
        method: 'POST', headers: auth(), body: JSON.stringify(body),
      }), env);
      expect((await post({ set_num: '10300', target_price: 120, notify_retiring: false, notify_stock: false })).status).toBe(201);
      let row = await db.prepare('SELECT * FROM user_wishlist WHERE user_id = ? AND set_num = ?').bind(userId, '10300').first<any>();
      expect([row.notify_target, row.notify_retiring, row.notify_stock]).toEqual([1, 0, 0]);
      // A later add without switches leaves them as they are.
      await post({ set_num: '10300' });
      row = await db.prepare('SELECT * FROM user_wishlist WHERE user_id = ? AND set_num = ?').bind(userId, '10300').first<any>();
      expect([row.notify_target, row.notify_retiring, row.notify_stock]).toEqual([1, 0, 0]);
      expect((await post({ set_num: '10300', notify_stock: 'no' })).status).toBe(400);
    });

    it('PATCH /:id validates and never touches another user\'s row', async () => {
      await db.prepare(`INSERT INTO user_wishlist (id, user_id, set_num, target_price) VALUES (42, ?, '10300', 150)`).bind(otherUserId).run();
      const other = await app.fetch(new Request('http://localhost/api/wishlist/42', {
        method: 'PATCH', headers: auth(), body: JSON.stringify({ target_price: 10 }),
      }), env);
      expect(other.status).toBe(404);
      expect((await db.prepare('SELECT target_price FROM user_wishlist WHERE id = 42').first<any>()).target_price).toBe(150);
      await db.prepare(`INSERT INTO user_wishlist (id, user_id, set_num) VALUES (43, ?, '10300')`).bind(userId).run();
      for (const body of [{}, { target_price: -5 }, { target_price: 'cheap' }, { notify_target: 1 }]) {
        const res = await app.fetch(new Request('http://localhost/api/wishlist/43', {
          method: 'PATCH', headers: auth(), body: JSON.stringify(body),
        }), env);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
    });

    it('marks an alert as read via POST /:id', async () => {
      await db.prepare(
        `INSERT INTO wishlist_alerts (id, user_id, set_num, set_name, alert_type)
         VALUES (1, ?, '75192', 'Millennium Falcon', 'drop')`
      ).bind(userId).run();

      const before = await app.fetch(new Request('http://localhost/api/wishlist', { headers: auth() }), env);
      expect((await before.json<any>()).unread_alerts).toHaveLength(1);

      const mark = await app.fetch(new Request('http://localhost/api/wishlist/1', {
        method: 'POST', headers: auth(),
      }), env);
      expect(mark.status).toBe(200);

      const after = await app.fetch(new Request('http://localhost/api/wishlist', { headers: auth() }), env);
      expect((await after.json<any>()).unread_alerts).toHaveLength(0);
    });
  });

  describe('Public profile', () => {
    it('returns 404 for an unknown handle', async () => {
      const res = await app.fetch(new Request('http://localhost/api/users/nobody/profile'), env);
      expect(res.status).toBe(404);
    });

    it('returns 404 for a private profile', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, handle, display_name, is_public) VALUES (?, 'priv', 'Private', 0)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/users/priv/profile'), env);
      expect(res.status).toBe(404);
    });

    it('returns public profile data without auth, including themes and stats', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, handle, display_name, is_public, expose_public_value)
         VALUES (?, 'pub', 'Public Collector', 1, 1)`
      ).bind(userId).run();
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`
      ).bind(userId).run();
      await db.batch([
        db.prepare(`INSERT INTO user_showcase (user_id, set_num) VALUES (?, '75192')`).bind(userId),
        db.prepare(`INSERT INTO set_valuation_state (set_num, condition, fair_value, model_version)
                    VALUES ('75192', 'new_sealed', 899.5, 'v3-test')`),
      ]);
      (env as any).PRICING_V3_READ_PERCENT = '100';

      const res = await app.fetch(new Request('http://localhost/api/users/pub/profile'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.handle).toBe('pub');
      expect(data.display_name).toBe('Public Collector');
      expect(data.set_count).toBe(1);
      expect(data.total_value).toBeCloseTo(899.5, 1);
      expect(data.top_themes[0].theme).toBe('Star Wars');
      expect(data.showcase[0].market_value).toBeCloseTo(899.5, 1);
      expect(data.showcase[0].quantity).toBeUndefined();
      expect(data.showcase[0].condition).toBeUndefined();
    });

    it('hides value when expose_public_value is off', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, handle, display_name, is_public, expose_public_value)
         VALUES (?, 'shy', 'Shy Collector', 1, 0)`
      ).bind(userId).run();
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 3, 'new')`
      ).bind(userId).run();
      await db.prepare(`INSERT INTO user_showcase (user_id, set_num) VALUES (?, '75192')`).bind(userId).run();

      const res = await app.fetch(new Request('http://localhost/api/users/shy/profile'), env);
      const data = await res.json<any>();
      expect(data.set_count).toBe(1);
      expect(data.total_value).toBeNull();
      expect(data.top_themes[0].value).toBeNull();
      // The shelf still shows the set, but nothing that rebuilds the value.
      expect(data.showcase[0].set_num).toBe('75192');
      for (const key of ['market_value', 'quantity', 'condition', 'current_value', 'blended_value', 'v3_new_fair']) {
        expect(data.showcase[0][key]).toBeUndefined();
      }
    });

    it('check-handle rejects invalid handles and flags taken ones', async () => {
      const bad = await app.fetch(new Request('http://localhost/api/users/check-handle/no', { headers: auth() }), env);
      expect((await bad.json<any>()).available).toBe(false);

      await db.prepare(`INSERT INTO user_prefs (user_id, handle) VALUES (?, 'mine')`).bind(otherUserId).run();
      const taken = await app.fetch(new Request('http://localhost/api/users/check-handle/mine', { headers: auth() }), env);
      expect((await taken.json<any>()).available).toBe(false);

      const free = await app.fetch(new Request('http://localhost/api/users/check-handle/wide-open', { headers: auth() }), env);
      expect((await free.json<any>()).available).toBe(true);

      // Handles that collide with profile sub-routes still get an answer.
      const sub = await app.fetch(new Request('http://localhost/api/users/check-handle/showcase', { headers: auth() }), env);
      expect(sub.status).toBe(200);
      expect((await sub.json<any>()).available).toBe(true);
    });

    it('blocks editing a showcase that is not yours', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, handle, is_public) VALUES (?, 'owner', 1)`
      ).bind(otherUserId).run();
      const res = await app.fetch(new Request('http://localhost/api/users/owner/showcase', {
        method: 'POST', headers: auth(), body: JSON.stringify({ set_nums: ['75192'] }),
      }), env);
      expect(res.status).toBe(403);
    });

    it('lets the owner read their own shelf while the profile is private, and no one else', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public) VALUES (?, 'hush', 0)`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`).bind(userId),
        db.prepare(`INSERT INTO user_showcase (user_id, set_num) VALUES (?, '75192')`).bind(userId),
      ]);
      const mine = await app.fetch(new Request('http://localhost/api/users/hush/showcase', { headers: auth() }), env);
      expect(mine.status).toBe(200);
      expect((await mine.json<any>()).showcase.map((s: any) => s.set_num)).toEqual(['75192']);

      const anon = await app.fetch(new Request('http://localhost/api/users/hush/showcase'), env);
      expect(anon.status).toBe(401);

      await db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public) VALUES (?, 'someone', 1)`).bind(otherUserId).run();
      const theirs = await app.fetch(new Request('http://localhost/api/users/someone/showcase', { headers: auth() }), env);
      expect(theirs.status).toBe(403);
    });

    it('supporters wall lists public Pro members only', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, display_name, is_public, is_supporter) VALUES (?, 'patron', 'Pat', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, is_supporter) VALUES (?, 'quiet', 0, 1)`).bind(otherUserId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, is_supporter) VALUES ('free-user', 'free', 1, 0)`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/users/supporters'), env);
      expect(res.status).toBe(200);
      expect((await res.json<any>()).supporters).toEqual([{ handle: 'patron', name: 'Pat' }]);
    });

    // The ranking tests below use two collectors; production waits for five.
    const lbEnv = () => ({ ...env, LEADERBOARD_MIN_PUBLIC: '1' }) as any;

    it('leaderboard stays closed until enough collectors opt in', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, display_name, is_public, expose_public_value) VALUES (?, 'rich', 'Rich', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, display_name, is_public, expose_public_value) VALUES (?, 'modest', 'Modest', 1, 1)`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 2, 'new')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`).bind(otherUserId),
      ]);
      const data = await (await app.fetch(new Request('http://localhost/api/users/leaderboard?value=5000'), env)).json<any>();
      expect(data.warming_up).toBe(true);
      expect(data.needed).toBe(5);
      expect(data.leaders).toEqual([]);
      expect(data.would_rank).toBeNull();
      const open = await (await app.fetch(new Request('http://localhost/api/users/leaderboard'), lbEnv())).json<any>();
      expect(open.warming_up).toBeUndefined();
      expect(open.leaders.map((l: any) => l.handle)).toEqual(['rich', 'modest']);
    });

    it('leaderboard ranks opted-in public collections by value, excluding private ones', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, display_name, is_public, expose_public_value) VALUES (?, 'rich', 'Rich', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, display_name, is_public, expose_public_value, is_supporter) VALUES (?, 'modest', 'Modest', 1, 1, 1)`).bind(otherUserId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES ('lb-private', 'hidden', 0, 1)`),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 2, 'new')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES ('lb-private', '75192', 9, 'new')`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/users/leaderboard'), lbEnv());
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      // 'rich' (2×) outranks 'modest' (1×); the private profile is excluded
      // despite the highest value.
      expect(data.leaders.map((l: any) => l.handle)).toEqual(['rich', 'modest']);
      expect(data.leaders[0].rank).toBe(1);
      // Bounded CTE scan preserves exact JS holdingValueForRollout valuations
      expect(data.leaders[0].set_count).toBe(1);
      expect(data.leaders[0].total_value).toBeGreaterThan(0);
      expect(data.leaders[0].total_value).toBe(data.leaders[1].total_value * 2);
      expect(data.total).toBe(2);
    });

    it('leaderboard reports each collector\'s 30-day change when history exists', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'riser', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'fresh', 1, 1)`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '10300', 1, 'new')`).bind(otherUserId),
        // An older and a newer snapshot past the 30-day line: the newer one counts.
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value) VALUES (?, date('now', '-90 days'), 100)`).bind(userId),
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value) VALUES (?, date('now', '-31 days'), 700)`).bind(userId),
        // Too recent to compare against.
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value) VALUES (?, date('now', '-3 days'), 150)`).bind(otherUserId),
      ]);
      const data = await (await app.fetch(new Request('http://localhost/api/users/leaderboard'), lbEnv())).json<any>();
      const riser = data.leaders.find((l: any) => l.handle === 'riser');
      const fresh = data.leaders.find((l: any) => l.handle === 'fresh');
      expect(riser.change_30d_pct).not.toBeNull();
      expect(riser.change_30d_pct).toBeGreaterThan(0);
      expect(fresh.change_30d_pct).toBeNull();

      // Rising only ranks collectors with a month of history.
      const rising = await (await app.fetch(new Request('http://localhost/api/users/leaderboard?sort=rising'), lbEnv())).json<any>();
      expect(rising.sort).toBe('rising');
      expect(rising.leaders.map((l: any) => l.handle)).toEqual(['riser']);
      expect(rising.total).toBe(1);
    });

    it('leaderboard ranks by sets and tells a private collector where they would land', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'onebig', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'twosmall', 1, 1)`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '10300', 1, 'new')`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'used')`).bind(otherUserId),
      ]);
      const bySets = await (await app.fetch(new Request('http://localhost/api/users/leaderboard?sort=sets&sets=1'), lbEnv())).json<any>();
      expect(bySets.leaders.map((l: any) => l.handle)).toEqual(['twosmall', 'onebig']);
      expect(bySets.would_rank).toBe(2);
      const byValue = await (await app.fetch(new Request('http://localhost/api/users/leaderboard?value=5000'), lbEnv())).json<any>();
      expect(byValue.would_rank).toBe(1);
      const noProbe = await (await app.fetch(new Request('http://localhost/api/users/leaderboard'), lbEnv())).json<any>();
      expect(noProbe.would_rank).toBeNull();
    });

    it('leaderboard keeps a collection without valuations in the sets ranking only', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year) VALUES ('99001', 'Unpriced A', 'Other', 2026)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year) VALUES ('99002', 'Unpriced B', 'Other', 2026)`),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'priced', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'unpriced', 1, 1)`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '99001', 1, 'new')`).bind(otherUserId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '99002', 1, 'new')`).bind(otherUserId),
      ]);
      const bySets = await (await app.fetch(new Request('http://localhost/api/users/leaderboard?sort=sets&sets=1'), lbEnv())).json<any>();
      expect(bySets.leaders.map((l: any) => [l.handle, l.set_count])).toEqual([['unpriced', 2], ['priced', 1]]);
      expect(bySets.total).toBe(2);
      expect(bySets.would_rank).toBe(2);
      const byValue = await (await app.fetch(new Request('http://localhost/api/users/leaderboard'), lbEnv())).json<any>();
      expect(byValue.leaders.map((l: any) => l.handle)).toEqual(['priced']);
    });

    it('a private profile is visible to its owner as a preview and to nobody else', async () => {
      await db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public) VALUES (?, 'quiet', 0)`).bind(userId).run();
      const anon = await app.fetch(new Request('http://localhost/api/users/quiet/profile'), env);
      expect(anon.status).toBe(404);
      const other = await app.fetch(new Request('http://localhost/api/users/quiet/profile', { headers: auth(otherToken) }), env);
      expect(other.status).toBe(404);
      const own = await app.fetch(new Request('http://localhost/api/users/quiet/profile', { headers: auth() }), env);
      expect(own.status).toBe(200);
      expect(await own.json<any>()).toMatchObject({ handle: 'quiet', is_public: false, is_owner: true });
    });

    it('public profile adds piece count and the year collecting started', async () => {
      await db.batch([
        db.prepare(`INSERT INTO user_prefs (user_id, handle, is_public, expose_public_value) VALUES (?, 'pieces', 1, 1)`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition, added_at) VALUES (?, '75192', 2, 'new', '2019-04-02 10:00:00')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, condition, added_at) VALUES (?, '10300', 1, 'new', '2023-01-01 10:00:00')`).bind(userId),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/users/pieces/profile'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.piece_count).toBe(7541 * 2 + 1872);
      expect(data.collecting_since).toBe(2019);
    });
  });

  describe('Collection export & history', () => {
    it('imports duplicate rows once and preserves a zero purchase price', async () => {
      const res = await app.fetch(new Request('http://localhost/api/collection/import', {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({
          receipt: true,
          rows: [
            { set_num: '75192', quantity: 1, condition: 'new', purchase_price: 0 },
            { set_num: '75192', quantity: 5, condition: 'sealed', purchase_price: 500 },
          ],
        }),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.imported).toBe(1);
      expect(data.accepted).toEqual([0]);
      expect(data.skipped).toBe(1);

      const row = await db.prepare(
        `SELECT quantity, condition, purchase_price FROM user_collection WHERE user_id=? AND set_num='75192'`
      ).bind(userId).first<any>();
      expect(row.quantity).toBe(1);
      expect(row.condition).toBe('new');
      expect(row.purchase_price).toBe(0);
    });

    it('round-trips a sell target through CSV export and import', async () => {
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price, sell_target)
         VALUES (?, '75192', 1, 'new', 700, 1000)`
      ).bind(userId).run();
      const csv = await (await app.fetch(new Request('http://localhost/api/collection/export', { headers: auth() }), env)).text();
      const [header, row] = csv.split('\n');
      const cols = header.split(',');
      expect(cols).toContain('sell_target');
      expect(row.split(',')[cols.indexOf('sell_target')]).toBe('1000');

      await db.prepare(`DELETE FROM user_collection WHERE user_id=?`).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/collection/import', {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ rows: [
          { set_num: '75192', quantity: 1, sell_target: '1000' },
          { set_num: '10179', quantity: 1, sell_target: '-5' },
        ] }),
      }), env);
      expect(res.status).toBe(200);
      const saved = await db.prepare(`SELECT set_num, sell_target FROM user_collection WHERE user_id=? ORDER BY set_num`).bind(userId).all<any>();
      const byNum = Object.fromEntries(saved.results.map((r: any) => [r.set_num, r.sell_target]));
      expect(byNum['75192']).toBe(1000);
      if ('10179' in byNum) expect(byNum['10179']).toBeNull();
    });

    it('importing a sold set starts a fresh holding, keeps the sale, and drops impossible dates', async () => {
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price, sold_price, sold_at, deleted_at)
         VALUES (?, '75192', 1, 'new', 700, 900, '2026-02-01', '2026-02-01')`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/collection/import', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ rows: [{ set_num: '75192', quantity: 1, purchase_price: 800, purchased_at: '2999-01-01' }] }),
      }), env);
      expect(res.status).toBe(200);
      expect(await db.prepare(`SELECT purchase_price, purchased_at, sold_price, sold_at, deleted_at FROM user_collection WHERE user_id=? AND set_num='75192'`).bind(userId).first())
        .toEqual({ purchase_price: 800, purchased_at: null, sold_price: null, sold_at: null, deleted_at: null });
      expect(await db.prepare(`SELECT sold_price, cost_basis FROM realized_sales WHERE user_id=? AND set_num='75192'`).bind(userId).first())
        .toEqual({ sold_price: 900, cost_basis: 700 });
      const future = await app.fetch(new Request('http://localhost/api/collection/sell', {
        method: 'POST', headers: auth(), body: JSON.stringify({ set_num: '75192', sold_price: 900, sold_at: '2999-01-01' }),
      }), env);
      expect(future.status).toBe(400);
    });

    it('caps free-text fields at 500 chars server-side', async () => {
      const res = await app.fetch(new Request('http://localhost/api/collection', {
        method: 'POST',
        headers: auth(),
        body: JSON.stringify({ set_num: '75192', quantity: 1, notes: 'x'.repeat(5000) }),
      }), env);
      expect(res.status).toBe(201);
      const row = await db.prepare(
        `SELECT LENGTH(notes) AS n FROM user_collection WHERE user_id=? AND set_num='75192'`
      ).bind(userId).first<{ n: number }>();
      expect(row?.n).toBe(500);
    });

    it('caps external catalog lookups at 25 per import request', async () => {
      (env as any).REBRICKABLE_API_KEY = 'test-key';
      const originalFetch = globalThis.fetch;
      // Successful Rebrickable lookup for whichever set was requested.
      const fetchSpy = vi.fn(async (url: any) => {
        const m = String(url).match(/sets\/([^/]+)\//);
        const setNum = decodeURIComponent(m?.[1] || '999999-1');
        return new Response(JSON.stringify({
          set_num: setNum, name: `Set ${setNum}`, year: 2020,
          num_parts: 100, num_minifigs: 0, set_img_url: null,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      });
      globalThis.fetch = fetchSpy as any;
      try {
        // 28 unique unknown sets: only the first 25 may hit Rebrickable; the
        // remaining 3 must be skipped with an explicit lookup-limit reason
        // instead of firing 28 serial external subrequests.
        const rows = Array.from({ length: 28 }, (_, i) => ({ set_num: `99900${i}-1`, quantity: 1 }));
        const res = await app.fetch(new Request('http://localhost/api/collection/import', {
          method: 'POST',
          headers: auth(),
          body: JSON.stringify({ rows }),
        }), env);
        expect(res.status).toBe(200);
        const data = await res.json<any>();
        expect(fetchSpy.mock.calls.length).toBe(25);
        expect(data.imported).toBe(25);
        expect(data.errors.filter((e: any) => String(e.reason).includes('lookup limit'))).toHaveLength(3);
      } finally {
        globalThis.fetch = originalFetch;
        delete (env as any).REBRICKABLE_API_KEY;
      }
    });

    it('insurance report: Pro user gets printable HTML with set + totals', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)
         ON CONFLICT(user_id) DO UPDATE SET is_supporter=1`
      ).bind(userId).run();
      await db.prepare(
        `UPDATE lego_sets SET blended_value=850, blended_confidence='high' WHERE set_num='75192'`
      ).run();
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 1, 'new', 700)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/me/insurance-report', { headers: auth() }), env);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/html');
      const html = await res.text();
      expect(html).toContain('75192');
      expect(html).toContain('$850.00');
      expect(html).toContain('Verified market price');
      expect(html).toContain('methodology');
    });

    it('insurance report: free user gets a 403 naming the Pro gate', async () => {
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num) VALUES (?, '75192')`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/me/insurance-report', { headers: auth() }), env);
      expect(res.status).toBe(403);
      const data = await res.json<any>();
      expect(data.error).toMatch(/Pro/);
    });

    it('exports CSV with a header row and the owned set (Pro)', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)
         ON CONFLICT(user_id) DO UPDATE SET is_supporter=1`
      ).bind(userId).run();
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 1, 'new', 700)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/collection/export', { headers: auth() }), env);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/csv');
      const csv = await res.text();
      const lines = csv.split('\n');
      expect(lines[0]).toContain('set_num');
      expect(lines[0]).toContain('roi_pct');
      expect(csv).toContain('75192');
      expect(csv).toContain('Millennium Falcon');
    });

    it('exports the same headline value the set page shows, not the legacy column', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)
         ON CONFLICT(user_id) DO UPDATE SET is_supporter=1`
      ).bind(userId).run();
      await db.prepare(`UPDATE lego_sets SET current_value = 100, blended_value = 800 WHERE set_num = '75192'`).run();
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 1, 'new', 700)`
      ).bind(userId).run();
      const csv = await (await app.fetch(new Request('http://localhost/api/collection/export', { headers: auth() }), env)).text();
      const [header, row] = csv.split('\n');
      const cols = header.split(',');
      const cells = row.split(',');
      expect(Number(cells[cols.indexOf('current_value')])).toBe(800);
      expect(cells[cols.indexOf('roi_pct')]).toBe('14.29');
    });

    it('free export keeps the entered data but omits the Pro market columns', async () => {
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 1, 'new', 700)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/collection/export', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const csv = await res.text();
      const header = csv.split('\n')[0];
      // Data portability: everything the user typed in still exports…
      expect(header).toContain('set_num');
      expect(header).toContain('purchase_price');
      expect(header).toContain('notes');
      // …but the computed market-intelligence columns are Pro-only.
      expect(header).not.toContain('current_value');
      expect(header).not.toContain('roi_pct');
      expect(header).not.toContain('retail_price');
    });

    it('returns portfolio snapshots from history', async () => {
      await db.prepare(
        `INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value, total_paid, set_count)
         VALUES (?, DATE('now'), 1000, 800, 3)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/collection/history', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.snapshots).toHaveLength(1);
      expect(data.snapshots[0].total_value).toBe(1000);
    });

    it('caps history depth at 90 days for free users and unlocks 365 for Pro', async () => {
      await db.batch([
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value, total_paid, set_count)
                    VALUES (?, DATE('now', '-120 days'), 500, 400, 2)`).bind(userId),
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value, total_paid, set_count)
                    VALUES (?, DATE('now'), 1000, 800, 3)`).bind(userId),
      ]);
      // Free: the 120-day-old snapshot is outside the capped window.
      const free = await app.fetch(new Request('http://localhost/api/collection/history?days=365', { headers: auth() }), env);
      const freeData = await free.json<any>();
      expect(freeData.days).toBe(90);
      expect(freeData.pro).toBe(false);
      expect(freeData.snapshots).toHaveLength(1);
      // Pro: the same request returns the full year.
      await db.prepare(
        `INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)
         ON CONFLICT(user_id) DO UPDATE SET is_supporter=1`
      ).bind(userId).run();
      const pro = await app.fetch(new Request('http://localhost/api/collection/history?days=365', { headers: auth() }), env);
      const proData = await pro.json<any>();
      expect(proData.days).toBe(365);
      expect(proData.pro).toBe(true);
      expect(proData.snapshots).toHaveLength(2);
    });
  });

  describe('Admin integrations health', () => {
    it('rejects non-admin members', async () => {
      const res = await app.fetch(new Request('http://localhost/api/admin/integrations', { headers: auth() }), env);
      expect(res.status).toBe(403);
    });

    it('returns job progress fields for the admin job panel', async () => {
      await db.prepare(`
        INSERT INTO import_runs (job_type, status, progress_current, progress_total, progress_label, sets_loaded, sets_skipped, error)
        VALUES ('valuation', 'running', 2, 4, 'Revaluing 10300', 1, 2, 'method:valuation scope:all limit:4 processed:2 updated:1')
      `).run();
      const res = await app.fetch(new Request('http://localhost/api/admin/import-status', {
        headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.runs[0].job_type).toBe('valuation');
      expect(data.runs[0].progress_current).toBe(2);
      expect(data.runs[0].progress_total).toBe(4);
      expect(data.runs[0].progress_label).toBe('Revaluing 10300');
    });

    it('starts populate-everything and reports done when all source passes are complete', async () => {
      await db.prepare(`INSERT INTO minifigs (fig_num, name) VALUES ('fig-1', 'Test Fig')`).run();
      await db.prepare(`
        UPDATE lego_sets
        SET cached_at=datetime('now'),
            valuation_expires_at=datetime('now', '+1 day'),
            valuation_method='brickeconomy',
            ebay_new_cached_at=datetime('now'),
            ebay_used_cached_at=datetime('now')
      `).run();
      await db.prepare(`
        INSERT INTO import_runs (job_type, status, error)
        VALUES ('barcode_backfill', 'completed', 'method:bulk complete:true')
      `).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/populate-everything', {
        method: 'POST',
        headers: auth(adminToken),
        body: JSON.stringify({ valuation_limit: 1 }),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.done).toBe(false);
      expect(data.coverage.pricing_v3_missing).toBeGreaterThan(0);
      expect(data.run_id).toBeTruthy();
      await new Promise(resolve => setTimeout(resolve, 0));
      const row = await db.prepare(`SELECT job_type, progress_label, error FROM import_runs WHERE id=?`)
        .bind(data.run_id)
        .first<any>();
      expect(row.job_type).toBe('populate_everything');
      expect(row.error).toContain('complete:true');
    });

    it('does not block populate-everything completion when eBay sold-comps access is denied', async () => {
      (env as any).EBAY_APP_ID = 'real-ebay-app-id';
      (env as any).EBAY_CLIENT_SECRET = 'real-ebay-client-secret';
      await db.prepare(`INSERT INTO minifigs (fig_num, name) VALUES ('fig-1', 'Test Fig')`).run();
      await db.prepare(`
        UPDATE lego_sets
        SET cached_at=datetime('now'),
            valuation_expires_at=datetime('now', '+1 day'),
            valuation_method='brickeconomy'
      `).run();
      await db.prepare(`
        INSERT INTO import_runs (job_type, status, error)
        VALUES ('barcode_backfill', 'completed', 'method:bulk complete:true')
      `).run();
      await db.prepare(`
        INSERT INTO integration_health (service, last_fail_at, last_error, ok_count, fail_count, updated_at)
        VALUES ('ebay', datetime('now'), 'eBay Marketplace Insights HTTP 401: unauthorized', 0, 1, datetime('now'))
      `).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/populate-everything', {
        method: 'POST',
        headers: auth(adminToken),
        body: JSON.stringify({ valuation_limit: 1 }),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.done).toBe(false);
      expect(data.coverage.pricing_v3_missing).toBeGreaterThan(0);
      expect(data.coverage.ebay_access_blocked).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      const row = await db.prepare(`SELECT error FROM import_runs WHERE id=?`)
        .bind(data.run_id)
        .first<any>();
      expect(row.error).toContain('complete:true');
      expect(row.error).toContain('ebay_available:false');
      expect(row.error).toContain('ebay_blocked:true');
    });

    it('rotates formula rows when no trusted source valuation is available during populate-everything', async () => {
      await db.prepare(`INSERT INTO minifigs (fig_num, name) VALUES ('fig-1', 'Test Fig')`).run();
      await db.prepare(`
        UPDATE lego_sets
        SET cached_at=datetime('now'),
            valuation_expires_at=datetime('now', '+1 day'),
            valuation_method='brickeconomy',
            upc='test-upc-10300'
        WHERE set_num='10300'
      `).run();
      await db.prepare(`
        UPDATE lego_sets
        SET cached_at='2000-01-01',
            valuation_expires_at=datetime('now', '-1 day'),
            valuation_method='formula_bulk',
            upc='test-upc-75192'
        WHERE set_num='75192'
      `).run();
      await db.prepare(`
        INSERT INTO import_runs (job_type, status, error)
        VALUES ('barcode_backfill', 'completed', 'method:bulk complete:true')
      `).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/populate-everything', {
        method: 'POST',
        headers: auth(adminToken),
        body: JSON.stringify({ valuation_limit: 1 }),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.done).toBe(false);
      let run: any = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        run = await db.prepare(`SELECT status, sets_skipped, error FROM import_runs WHERE id=?`)
          .bind(data.run_id)
          .first<any>();
        if (run?.status !== 'running') break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(run.status, run.error).toBe('completed');
      expect(run.sets_skipped).toBeGreaterThanOrEqual(1);
      expect(run.error).toContain('formula_bulk:1');

      const set = await db.prepare(`
        SELECT cached_at, valuation_expires_at
        FROM lego_sets
        WHERE set_num='75192'
      `).first<any>();
      expect(set.cached_at).toBeTruthy();
      expect(new Date(set.cached_at).getTime()).toBeGreaterThan(new Date('2020-01-01').getTime());
      expect(new Date(set.valuation_expires_at).getTime()).toBeGreaterThan(Date.now());
    });

    it('returns recorded integration health for the admin', async () => {
      await db.prepare(
        `UPDATE lego_sets SET upc='0673419280310', used_value=725 WHERE set_num='75192'`
      ).run();
      await db.prepare(
        `UPDATE lego_sets SET ebay_new_value=180, ebay_used_value=140, ebay_new_qty=5, ebay_used_qty=4, bl_new_value=220 WHERE set_num='10300'`
      ).run();
      await db.prepare(
        `INSERT INTO integration_health (service, last_ok_at, ok_count, fail_count, updated_at)
         VALUES ('ebay', datetime('now'), 5, 1, datetime('now'))`
      ).run();
      const res = await app.fetch(new Request('http://localhost/api/admin/integrations', {
        headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.integrations.length).toBeGreaterThan(1);
      const ebay = data.integrations.find((row: any) => row.service === 'ebay');
      expect(ebay).toBeTruthy();
      expect(ebay.ok_count).toBe(5);
      expect(ebay.recommended_action).toBeTruthy();
      expect(Array.isArray(ebay.required_secrets)).toBe(true);
      const google = data.integrations.find((row: any) => row.service === 'google');
      expect(google.configured).toBe(false);
      expect(google.missing_secrets).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
      expect(google.recommended_action).toContain('GOOGLE_CLIENT_ID');
      expect(data.coverage.total_sets).toBe(2);
      // Firecrawl diagnostics block: credit ledger + bootstrap snapshot + action.
      expect(data.firecrawl).toBeTruthy();
      expect(typeof data.firecrawl.daily_cap).toBe('number');
      expect(typeof data.firecrawl.credits_used_today).toBe('number');
      expect(data.firecrawl.bootstrap).toBeTruthy();
      expect(data.firecrawl.recommended_action).toBeTruthy();
      expect(data.coverage.sets_with_upc).toBe(1);
      expect(data.coverage.sets_with_ebay).toBe(1);
      expect(data.coverage.sets_with_ebay_new).toBe(1);
      expect(data.coverage.sets_with_ebay_used).toBe(1);
      expect(data.coverage.sets_with_bricklink_new).toBe(1);
      expect(data.coverage.sets_with_bricklink_used).toBe(1);
      expect(data.coverage.sets_with_bricklink).toBe(2);
      expect(data.coverage.barcode_coverage_pct).toBe(50);
      expect(data.coverage.ebay_coverage_pct).toBe(50);
      expect(data.coverage.ebay_new_coverage_pct).toBe(50);
      expect(data.coverage.ebay_used_coverage_pct).toBe(50);
      expect(data.coverage.bricklink_coverage_pct).toBe(100);
      expect(data.coverage.quality.missing_msrp).toBe(0);
      expect(data.coverage.quality.missing_upc).toBe(1);
      expect(data.coverage.quality.low_confidence_values).toBe(2);
      expect(data.coverage.quality.needs_market_refresh).toBe(2);
      expect(data.api_routing.worker_base_url).toBe('http://localhost');
      // Blend-quality lens: 10300 has BrickLink + eBay (multi-source); 75192 has neither.
      expect(data.coverage.blend_quality).toBeTruthy();
      expect(data.coverage.blend_quality.multi_source).toBe(1);
      expect(data.coverage.blend_quality.src2).toBe(1);
      expect(data.coverage.blend_quality.src0).toBe(1);
      expect(data.coverage.blend_quality.blended_count).toBe(0);
      expect(data.coverage.blend_quality.confidence.estimated).toBe(1);
      expect(data.coverage.blend_quality.confidence.low).toBe(1);
    });

    it('expires running jobs when their progress heartbeat is stale', async () => {
      await db.prepare(`
        INSERT INTO import_runs (job_type, status, started_at, updated_at, progress_current, progress_total, progress_label)
        VALUES ('populate_everything', 'running', datetime('now', '-14 minutes'), datetime('now', '-12 minutes'), 433, 600, 'Refreshing 10057-1')
      `).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/import-status', {
        headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      const run = data.runs.find((row: any) => row.job_type === 'populate_everything');
      expect(run.status).toBe('expired');
      expect(run.progress_label).toBe('Stopped');
      expect(run.error).toContain('no progress heartbeat');
    });

    it('classifies provider access failures as degraded, not down', async () => {
      (env as any).EBAY_APP_ID = 'test-ebay-app-id';
      (env as any).EBAY_CLIENT_SECRET = 'test-ebay-client-secret';
      await db.prepare(
        `INSERT INTO integration_health (service, last_fail_at, last_error, ok_count, fail_count, updated_at)
         VALUES ('ebay', datetime('now'), 'HTTP 403', 0, 4, datetime('now'))`
      ).run();
      const res = await app.fetch(new Request('http://localhost/api/admin/integrations', {
        headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      const ebay = data.integrations.find((row: any) => row.service === 'ebay');
      expect(ebay.status).toBe('degraded');
      // Access refusal does not establish that the configured capability works.
      expect(ebay.reachable).toBeNull();
      expect(ebay.recommended_action).toContain('Marketplace Insights');
    });

    it('repairs the derived catalog search index with a narrow update trigger', async () => {
      const repair = await app.fetch(new Request('http://localhost/api/admin/repair-search-index', {
        method: 'POST',
        headers: auth(adminToken),
      }), env);
      expect(repair.status).toBe(200);
      const repairData = await repair.json<any>();
      expect(repairData.indexed_sets).toBe(2);

      const trigger = await db.prepare(
        `SELECT sql FROM sqlite_master WHERE type='trigger' AND name='lego_sets_au'`
      ).first<{ sql: string }>();
      // rebuildSearchIndex detects indexable columns via pragma_table_info, so the
      // narrow trigger covers whichever of (set_num, name, theme, subtheme,
      // theme_group, brickset_tags) the table actually has. This fixture now mirrors
      // production (subtheme + theme_group + brickset_tags all present), so the trigger
      // fires on all 6 FTS columns — still narrow (not upc, current_value, etc.).
      expect(trigger?.sql).toContain('AFTER UPDATE OF set_num, name, theme, subtheme, theme_group, brickset_tags ON lego_sets');

      await db.prepare(`UPDATE lego_sets SET upc='0673419280310' WHERE set_num='75192'`).run();
      const search = await app.fetch(new Request('http://localhost/api/sets/search?q=Millennium&limit=5'), env);
      expect(search.status).toBe(200);
      const searchData = await search.json<any>();
      expect(searchData.sets.some((set: any) => set.set_num === '75192')).toBe(true);
    });
  });

  describe('Minifigs route', () => {
    const seedFigs = async () => {
      await db.batch([
        db.prepare(`INSERT INTO minifigs (fig_num, name, series, rarity, current_value) VALUES ('sw0001', 'Luke Skywalker', 'Star Wars', 'legendary', 120)`),
        db.prepare(`INSERT INTO minifigs (fig_num, name, series, rarity, current_value) VALUES ('sw0002', 'Stormtrooper', 'Star Wars', 'common', NULL)`),
        db.prepare(`INSERT INTO minifigs (fig_num, name, series, rarity, current_value) VALUES ('cty001', 'Firefighter', 'City', 'uncommon', NULL)`),
      ]);
    };

    it('lists minifigs with rarity filter, returning raw current_value (null when unset)', async () => {
      await seedFigs();
      const res = await app.fetch(new Request('http://localhost/api/minifigs?rarity=common', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.minifigs).toHaveLength(1);
      expect(data.minifigs[0].fig_num).toBe('sw0002');
      // No stored value — returns null so the frontend can distinguish real prices from fallback.
      expect(data.minifigs[0].current_value).toBeNull();
      expect(data.total).toBe(1);
    });

    it('returns authoritative owned aggregates independent of filters and pagination', async () => {
      await seedFigs();
      await db.batch([
        db.prepare(`INSERT INTO user_minifigs (user_id, fig_num, quantity) VALUES (?, 'sw0001', 2)`).bind(userId),
        db.prepare(`INSERT INTO user_minifigs (user_id, fig_num, quantity) VALUES (?, 'cty001', 3)`).bind(userId),
      ]);

      const res = await app.fetch(new Request('http://localhost/api/minifigs?series=Star%20Wars&limit=1', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.minifigs).toHaveLength(1);
      // sw0001: legendary, 120 × 2 = 240; cty001: uncommon with NULL value
      // falls back to the rarity floor (7.50) × 3 = 22.5 → 262.5 total.
      expect(data.aggregates).toEqual({ owned_count: 5, owned_value: 262.5 });
    });

    it('marks a fig owned, filters by ownership, then removes it', async () => {
      await seedFigs();
      const put = await app.fetch(new Request('http://localhost/api/minifigs/sw0001', {
        method: 'PUT', headers: auth(), body: JSON.stringify({ quantity: 2 }),
      }), env);
      expect(put.status).toBe(200);
      expect((await put.json<any>()).quantity).toBe(2);

      const owned = await app.fetch(new Request('http://localhost/api/minifigs?owned=yes', { headers: auth() }), env);
      const ownedData = await owned.json<any>();
      expect(ownedData.minifigs.map((f: any) => f.fig_num)).toEqual(['sw0001']);
      expect(ownedData.minifigs[0].owned_qty).toBe(2);

      const unowned = await app.fetch(new Request('http://localhost/api/minifigs?owned=no', { headers: auth() }), env);
      expect((await unowned.json<any>()).total).toBe(2);

      // Ownership is per-user: another user sees nothing owned.
      const other = await app.fetch(new Request('http://localhost/api/minifigs?owned=yes', { headers: auth(otherToken) }), env);
      expect((await other.json<any>()).total).toBe(0);

      const del = await app.fetch(new Request('http://localhost/api/minifigs/sw0001', { method: 'DELETE', headers: auth() }), env);
      expect(del.status).toBe(204);
      const after = await app.fetch(new Request('http://localhost/api/minifigs?owned=yes', { headers: auth() }), env);
      expect((await after.json<any>()).total).toBe(0);
    });

    it('404s when marking an unknown fig owned', async () => {
      const res = await app.fetch(new Request('http://localhost/api/minifigs/nope999', {
        method: 'PUT', headers: auth(), body: JSON.stringify({}),
      }), env);
      expect(res.status).toBe(404);
    });

    it('returns distinct series with counts for the filter dropdown', async () => {
      await seedFigs();
      const res = await app.fetch(new Request('http://localhost/api/minifigs/series', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      // Most-populated series first; empty/null series excluded.
      expect(data.series).toEqual([
        { series: 'Star Wars', n: 2 },
        { series: 'City', n: 1 },
      ]);
    });

    it('sorts by scarcity: fewest set appearances first, unknown (null) last', async () => {
      await db.batch([
        db.prepare(`INSERT INTO minifigs (fig_num, name, appears_in_sets) VALUES ('a1', 'A One', 5)`),
        db.prepare(`INSERT INTO minifigs (fig_num, name, appears_in_sets) VALUES ('a2', 'A Two', 1)`),
        db.prepare(`INSERT INTO minifigs (fig_num, name, appears_in_sets) VALUES ('a3', 'A Three', NULL)`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/minifigs?sort=scarcity', { headers: auth() }), env);
      const data = await res.json<any>();
      expect(data.minifigs.map((f: any) => f.fig_num)).toEqual(['a2', 'a1', 'a3']);
    });

    it('blindbox resolves a CMF series barcode to its candidate figs', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, upc) VALUES ('71051-0', 'Series 28 - Random Box', 'Collectible Minifigures', '673419419536')`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme) VALUES ('71051-1', 'Peacock Suit', 'Collectible Minifigures')`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme) VALUES ('71051-2', 'Cat Suit', 'Collectible Minifigures')`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme) VALUES ('71051-13', 'Series 28 - Complete - All Sets', 'Collectible Minifigures')`),
        db.prepare(`INSERT INTO minifigs (fig_num, name, rarity) VALUES ('fig-peacock', 'Peacock Suit', 'rare')`),
        db.prepare(`INSERT INTO minifigs (fig_num, name, rarity) VALUES ('fig-cat', 'Cat Suit', 'rare')`),
        db.prepare(`INSERT INTO set_minifigs (set_num, fig_num, quantity) VALUES ('71051-1', 'fig-peacock', 1)`),
        db.prepare(`INSERT INTO set_minifigs (set_num, fig_num, quantity) VALUES ('71051-2', 'fig-cat', 1)`),
        // The "Complete" meta-entry also lists a fig — it must be excluded.
        db.prepare(`INSERT INTO set_minifigs (set_num, fig_num, quantity) VALUES ('71051-13', 'fig-peacock', 1)`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/minifigs/blindbox?code=673419419536'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.series).toBe('Series 28');
      expect(data.figs.map((f: any) => f.fig_num).sort()).toEqual(['fig-cat', 'fig-peacock']);
    });
  });

  describe('Collection item CRUD', () => {
    const addSet = async () => {
      const res = await app.fetch(new Request('http://localhost/api/collection', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ set_num: '75192', quantity: 1, condition: 'new', purchase_price: 700 }),
      }), env);
      expect(res.status).toBe(201);
      return (await res.json<any>()).item;
    };

    it('returns a single item with joined set fields', async () => {
      const item = await addSet();
      const res = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.item.set_num).toBe('75192');
      expect(data.item.name).toBe('Millennium Falcon');
      expect(data.item.purchase_price).toBe(700);
    });

    it('rolls up portfolio pricing confidence over priced holdings', async () => {
      await addSet();
      // Give the set a fresh single sold source → medium-confidence blend.
      await db.prepare(
        "UPDATE lego_sets SET valuation_method='market', bl_new_value=820, bl_new_qty=8, bl_cached_at=datetime('now'), blended_value=820 WHERE set_num='75192'"
      ).run();
      const res = await app.fetch(new Request('http://localhost/api/collection', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.pricing_confidence).toBeTruthy();
      expect(data.pricing_confidence.priced).toBe(1);
      expect(data.pricing_confidence.high_medium).toBe(1);
      expect(data.pricing_confidence.pct).toBe(75);       // medium confidence is weighted at 75%
    });

    it('uses the same complete market blend for collection cards and the portfolio total', async () => {
      await addSet();
      await db.prepare(
        "UPDATE lego_sets SET current_value=850, pc_new_value=1200, pc_cached_at=datetime('now'), blended_value=1200 WHERE set_num='75192'"
      ).run();
      await recomputeBlendedValues(db, ['75192']);
      const res = await app.fetch(new Request('http://localhost/api/collection', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.items[0].market_value).toBeCloseTo(850, 1); // unverified legacy PC cannot alter fair value
      expect(data.total_value).toBeCloseTo(data.items[0].market_value, 1);
    });

    it('values an opened copy on BrickLink even outside its 24h display window, like the daily snapshot', async () => {
      await addSet(); // condition 'new' = opened box
      await db.prepare(
        "UPDATE lego_sets SET current_value=900, blended_value=900, bl_new_value=700, bl_new_qty=8, bl_cached_at=datetime('now','-3 days') WHERE set_num='75192'"
      ).run();
      const res = await app.fetch(new Request('http://localhost/api/collection', { headers: auth() }), env);
      const data = await res.json<any>();
      expect(data.items[0].bl_new_value).toBeUndefined(); // still hidden from the payload
      expect(data.items[0].holding_market_value).toBeCloseTo(700, 1);
      expect(data.total_value).toBeCloseTo(700, 1);
    });

    it('records condition when adding a set as Used (drives used-vs-new valuation)', async () => {
      const add = await app.fetch(new Request('http://localhost/api/collection', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ set_num: '75192', quantity: 1, condition: 'used_good' }),
      }), env);
      expect(add.status).toBe(201);
      expect((await add.json<any>()).item.condition).toBe('used_good');
    });

    it('updates condition and storage, rejects invalid values', async () => {
      const item = await addSet();
      const patch = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({ condition: 'sealed', storage_location: 'Shelf A', missing_pieces: 0 }),
      }), env);
      expect(patch.status).toBe(200);
      const updated = (await patch.json<any>()).item;
      expect(updated.condition).toBe('sealed');
      expect(updated.storage_location).toBe('Shelf A');

      const bad = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, {
        method: 'PATCH', headers: auth(),
        body: JSON.stringify({ condition: 'mint' }),
      }), env);
      expect(bad.status).toBe(400);
    });

    it('soft-deletes: item vanishes from reads but row survives', async () => {
      const item = await addSet();
      const del = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, {
        method: 'DELETE', headers: auth(),
      }), env);
      expect(del.status).toBe(204);

      const get = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, { headers: auth() }), env);
      expect(get.status).toBe(404);

      const row = await db.prepare('SELECT deleted_at FROM user_collection WHERE id=?')
        .bind(item.id).first<{ deleted_at: string | null }>();
      expect(row?.deleted_at).toBeTruthy();
    });

    it("blocks access to another user's item", async () => {
      const item = await addSet();
      const res = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, { headers: auth(otherToken) }), env);
      expect(res.status).toBe(404);
      const patch = await app.fetch(new Request(`http://localhost/api/collection/${item.id}`, {
        method: 'PATCH', headers: auth(otherToken), body: JSON.stringify({ quantity: 5 }),
      }), env);
      expect(patch.status).toBe(404);
    });
  });

  describe('Themes route', () => {
    it('aggregates distinct themes, theme groups, and categories', async () => {
      await db.batch([
        db.prepare("UPDATE lego_sets SET theme_group='Star Wars Universe', category='Normal' WHERE set_num='75192'"),
        db.prepare("UPDATE lego_sets SET theme_group='Icons Group', category='Normal' WHERE set_num='10300'"),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/themes'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.themes).toEqual(expect.arrayContaining(['Star Wars', 'Icons']));
      expect(data.theme_groups).toEqual(expect.arrayContaining(['Star Wars Universe', 'Icons Group']));
      expect(data.categories).toEqual(['Normal']);
    });
  });

  describe('GET /api/upcoming', () => {
    it('returns empty array when table does not exist', async () => {
      const res = await app.fetch(new Request('http://localhost/api/upcoming'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(Array.isArray(data.upcoming)).toBe(true);
    });

    it('returns upcoming sets ordered by price descending', async () => {
      await db.prepare(
        `CREATE TABLE IF NOT EXISTS upcoming_sets (
          set_num TEXT PRIMARY KEY, name TEXT NOT NULL, price_usd REAL,
          availability TEXT, first_seen_at TEXT, scraped_at TEXT
        )`
      ).run();
      await db.batch([
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('99001-1', 'Cheap Set', 49.99, 'Pre-order')`),
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('99002-1', 'Expensive Set', 349.99, 'Coming Soon')`),
      ]);

      const res = await app.fetch(new Request('http://localhost/api/upcoming'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.upcoming).toHaveLength(2);
      expect(data.upcoming[0].set_num).toBe('99002-1');
      expect(data.upcoming[0].price_usd).toBe(349.99);
      expect(data.upcoming[0].availability).toBe('Coming Soon');
      expect(data.upcoming[1].set_num).toBe('99001-1');
    });

    it('carries the catalog photo and skips sets the catalog marks retired', async () => {
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, theme, image_url, retired) VALUES ('99101-1', 'Announced', 'Icons', 'https://cdn.rebrickable.com/media/sets/99101-1.jpg', 0)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, retired) VALUES ('99102-1', 'Already Out', 1)`),
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('99101-1', 'Announced', 99.99, 'Coming Soon')`),
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('99102-1', 'Already Out', 59.99, 'Coming Soon')`),
        db.prepare(`INSERT INTO upcoming_sets (set_num, name, price_usd, availability) VALUES ('99103-1', 'Not In Catalog', 19.99, 'Coming Soon')`),
      ]);
      const data = await (await app.fetch(new Request('http://localhost/api/upcoming'), env)).json<any>();
      const byNum = Object.fromEntries(data.upcoming.map((u: any) => [u.set_num, u]));
      expect(byNum['99101-1'].image_url).toContain('99101-1.jpg');
      expect(byNum['99101-1'].theme).toBe('Icons');
      expect(byNum['99102-1']).toBeUndefined();
      expect(byNum['99103-1'].image_url).toBeNull();
    });
  });

  describe('Admin coverage fields', () => {
    it('includes brickset_enrich_remaining in integration coverage', async () => {
      // One set has brickset_enriched_at set, one does not — both are year>=2000.
      await db.prepare(`UPDATE lego_sets SET brickset_enriched_at=datetime('now') WHERE set_num='75192'`).run();

      const res = await app.fetch(new Request('http://localhost/api/admin/integrations', {
        headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      // 75192 is year 2017 (enriched), 10300 is year 2022 (not enriched) → 1 remaining.
      expect(typeof data.coverage.brickset_enrich_remaining).toBe('number');
      expect(data.coverage.brickset_enrich_remaining).toBe(1);
    });

    it('rejects unknown job names from /api/admin/jobs/:job', async () => {
      const res = await app.fetch(new Request('http://localhost/api/admin/jobs/nonexistent-job', {
        method: 'POST', headers: auth(adminToken),
      }), env);
      expect(res.status).toBe(400);
      const data = await res.json<any>();
      expect(data.error).toContain('nonexistent-job');
    });
  });

  describe('Snapshot jobs', () => {
    it('never returns the retired raw BrickLink history column', async () => {
      await db.prepare(
        `INSERT INTO set_value_history (set_num, snapshot_date, current_value, ebay_value, bl_value)
         VALUES ('75192', DATE('now'), 850, 840, 845)`,
      ).run();
      const res = await app.fetch(new Request('http://localhost/api/sets/75192/history?days=90'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.history).toHaveLength(1);
      expect(data.history[0].current_value).toBe(850);
      expect(data.history[0].ebay_value).toBe(840);
      expect(data.history[0]).not.toHaveProperty('bl_value');
    });

    it('serves up to five years of set history and falls back on a bad range', async () => {
      await db.prepare(
        `INSERT INTO set_value_history (set_num, snapshot_date, current_value, ebay_value)
         VALUES ('75192', DATE('now', '-1000 days'), 700, 690), ('75192', DATE('now'), 850, 840)`,
      ).run();
      const all = await (await app.fetch(new Request('http://localhost/api/sets/75192/history?days=1825'), env)).json<any>();
      expect(all.days).toBe(1825);
      expect(all.history).toHaveLength(2);
      const capped = await (await app.fetch(new Request('http://localhost/api/sets/75192/history?days=99999'), env)).json<any>();
      expect(capped.days).toBe(1825);
      const bad = await (await app.fetch(new Request('http://localhost/api/sets/75192/history?days=abc'), env)).json<any>();
      expect(bad.days).toBe(90);
      expect(bad.history).toHaveLength(1);
    });

    it('snapshots each user portfolio at COALESCE(blended_value, current_value) x qty', async () => {
      const { runSnapshotPortfolios } = await import('./jobs/snapshot-portfolios');
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 2, 'new', 700)`
      ).bind(userId).run();

      const result = await runSnapshotPortfolios(env as any);
      expect(result.snapped).toBe(1);

      const snap = await db.prepare(
        'SELECT total_value, total_paid, set_count FROM portfolio_snapshots WHERE user_id=?'
      ).bind(userId).first<any>();
      // 75192 current_value 849.99, blended_value NULL -> COALESCE picks current_value
      expect(snap.total_value).toBeCloseTo(849.99 * 2, 1);
      expect(snap.total_paid).toBeCloseTo(700 * 2, 1);
      expect(snap.set_count).toBe(1);
    });

    it('records owned/wishlisted set values into set_value_history', async () => {
      const { runSnapshotSetValues } = await import('./jobs/snapshot-set-values');
      await db.prepare(
        "INSERT INTO user_collection (user_id, set_num, quantity, condition) VALUES (?, '75192', 1, 'new')"
      ).bind(userId).run();

      const result = await runSnapshotSetValues(env as any);
      expect(result.snapshotted).toBeGreaterThanOrEqual(1);

      const hist = await db.prepare(
        "SELECT current_value FROM set_value_history WHERE set_num='75192' AND snapshot_date = DATE('now')"
      ).first<any>();
      expect(hist).toBeTruthy();
      expect(hist.current_value).toBeCloseTo(849.99, 1);
    });

    it('snapshots high-value catalog sets (not owned/wishlisted) and prefers the blended value', async () => {
      const { runSnapshotSetValues } = await import('./jobs/snapshot-set-values');
      // A set that is neither owned nor wishlisted but high-value should still
      // accumulate history, and the snapshotted figure should be the blended
      // market value (250), not the legacy current_value (200).
      await db.prepare(
        "INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, blended_value, retired) VALUES ('D2TEST-1', 'Catalog Whale', 'Icons', 2020, 1000, 200, 250, 0)"
      ).run();

      await runSnapshotSetValues(env as any);

      const hist = await db.prepare(
        "SELECT current_value FROM set_value_history WHERE set_num='D2TEST-1' AND snapshot_date = DATE('now')"
      ).first<any>();
      expect(hist).toBeTruthy();
      expect(hist.current_value).toBeCloseTo(250, 1);
    });

    it('snapshots priced minifigs into minifig_value_history (and skips unpriced)', async () => {
      const { runSnapshotSetValues } = await import('./jobs/snapshot-set-values');
      await db.batch([
        db.prepare("INSERT INTO minifigs (fig_num, name, current_value, ebay_value) VALUES ('sw0010', 'Priced Fig', 42.5, 40)"),
        db.prepare("INSERT INTO minifigs (fig_num, name, current_value) VALUES ('sw0011', 'Unpriced Fig', NULL)"),
      ]);

      const result = await runSnapshotSetValues(env as any);
      expect(result.figSnapshotted).toBeGreaterThanOrEqual(1);

      const priced = await db.prepare(
        "SELECT current_value, ebay_value FROM minifig_value_history WHERE fig_num='sw0010' AND snapshot_date = DATE('now')"
      ).first<any>();
      expect(priced).toBeTruthy();
      expect(priced.current_value).toBeCloseTo(42.5, 1);

      const unpriced = await db.prepare(
        "SELECT 1 FROM minifig_value_history WHERE fig_num='sw0011'"
      ).first<any>();
      expect(unpriced).toBeFalsy();
    });
  });

  describe('minifig detail + history routes', () => {
  it('GET /api/minifigs/:fignum returns a real value + source when priced', async () => {
    const db = (env as any).DB as D1Database;
    await db.prepare(
      "INSERT INTO minifigs (fig_num, name, series, rarity, current_value, source, appears_in_sets, cached_at) VALUES ('sw0020', 'Boba Fett', 'Star Wars', 'legendary', 95, 'bricklink+ebay', 4, datetime('now'))"
    ).run();
    const res = await app.fetch(new Request('http://localhost/api/minifigs/sw0020'), env);
    expect(res.status).toBe(200);
    const body = await res.json<any>();
    expect(body.minifig.value).toBeCloseTo(95, 1);
    expect(body.minifig.value_is_estimate).toBe(false);
    expect(body.minifig.source).toBe('bricklink+ebay');

    // BrickLink figures may be shown for a day; later it is our own estimate.
    await db.prepare("UPDATE minifigs SET current_value = 93.4, cached_at = datetime('now','-2 days') WHERE fig_num = 'sw0020'").run();
    const later = await (await app.fetch(new Request('http://localhost/api/minifigs/sw0020'), env)).json<any>();
    expect(later.minifig).toMatchObject({ value: 95, value_is_estimate: true, source: null });
  });

  it('GET /api/minifigs/:fignum flags a rarity estimate when unpriced', async () => {
    const db = (env as any).DB as D1Database;
    await db.prepare(
      "INSERT INTO minifigs (fig_num, name, rarity, current_value) VALUES ('cty050', 'Common Cop', 'common', NULL)"
    ).run();
    const res = await app.fetch(new Request('http://localhost/api/minifigs/cty050'), env);
    const body = await res.json<any>();
    expect(body.minifig.value_is_estimate).toBe(true);
    expect(body.minifig.value).toBeCloseTo(3.5, 2);
  });

  it('GET /api/minifigs/:fignum/history returns ordered snapshots', async () => {
    const db = (env as any).DB as D1Database;
    await db.batch([
      db.prepare("INSERT INTO minifigs (fig_num, name) VALUES ('sw0021', 'Fig With History')"),
      db.prepare("INSERT INTO minifig_value_history (fig_num, snapshot_date, current_value) VALUES ('sw0021', DATE('now','-2 days'), 10)"),
      db.prepare("INSERT INTO minifig_value_history (fig_num, snapshot_date, current_value) VALUES ('sw0021', DATE('now'), 14)"),
    ]);
    const res = await app.fetch(new Request('http://localhost/api/minifigs/sw0021/history?days=90'), env);
    const body = await res.json<any>();
    expect(body.history.length).toBe(2);
    expect(body.history[0].current_value).toBeCloseTo(10, 1);
    expect(body.history[1].current_value).toBeCloseTo(14, 1);
  });
  });

  describe('Set stories', () => {
    let entryId: number;
    beforeEach(async () => {
      await db.prepare(`INSERT INTO lego_sets (set_num, name, current_value) VALUES ('75192-1', 'Millennium Falcon', 800)`).run();
      const row = await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, purchase_price) VALUES (?, '75192-1', 700) RETURNING id`
      ).bind(userId).first<{ id: number }>();
      entryId = row!.id;
    });

    it('adds a note and lists it on the timeline', async () => {
      const post = await app.fetch(new Request(`http://localhost/api/collection/${entryId}/story`, {
        method: 'POST', headers: auth(), body: JSON.stringify({ body: 'Built it with my son over the holidays.' }),
      }), env);
      expect(post.status).toBe(200);
      const list = await app.fetch(new Request(`http://localhost/api/collection/${entryId}/story`, { headers: auth() }), env);
      const data = await list.json<{ set_num: string; stories: Array<{ kind: string; body: string }> }>();
      expect(data.set_num).toBe('75192-1');
      expect(data.stories.length).toBe(1);
      expect(data.stories[0].kind).toBe('note');
      expect(data.stories[0].body).toContain('holidays');
    });

    it('rejects empty and over-long notes', async () => {
      const empty = await app.fetch(new Request(`http://localhost/api/collection/${entryId}/story`, {
        method: 'POST', headers: auth(), body: JSON.stringify({ body: '   ' }),
      }), env);
      expect(empty.status).toBe(400);
      const long = await app.fetch(new Request(`http://localhost/api/collection/${entryId}/story`, {
        method: 'POST', headers: auth(), body: JSON.stringify({ body: 'x'.repeat(1001) }),
      }), env);
      expect(long.status).toBe(400);
    });

    it("404s on another user's entry and deletes only own stories", async () => {
      const foreign = await app.fetch(new Request(`http://localhost/api/collection/${entryId}/story`, {
        method: 'POST', headers: auth(otherToken), body: JSON.stringify({ body: 'not mine' }),
      }), env);
      expect(foreign.status).toBe(404);

      const post = await app.fetch(new Request(`http://localhost/api/collection/${entryId}/story`, {
        method: 'POST', headers: auth(), body: JSON.stringify({ body: 'mine' }),
      }), env);
      const { id: storyId } = await post.json<{ id: number }>();
      const foreignDel = await app.fetch(new Request(`http://localhost/api/collection/story/${storyId}`, {
        method: 'DELETE', headers: auth(otherToken),
      }), env);
      expect(foreignDel.status).toBe(404);
      const del = await app.fetch(new Request(`http://localhost/api/collection/story/${storyId}`, {
        method: 'DELETE', headers: auth(),
      }), env);
      expect(del.status).toBe(204);
      const n = await db.prepare('SELECT COUNT(*) AS n FROM collection_stories').first<{ n: number }>();
      expect(n!.n).toBe(0);
    });
  });

  describe('GET /api/me/wrapped', () => {
    it('nets realized gain of fees and of every copy sold', async () => {
      const year = new Date().getUTCFullYear();
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, pieces, current_value) VALUES ('W3-1', 'Three Copies', 100, 150)`),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, quantity, purchase_price, sold_price, sold_fees, sold_at, deleted_at) VALUES (?, 'W3-1', 3, 100, 450, 20, ?, datetime('now'))`).bind(userId, `${year}-05-10`),
      ]);
      const w = await (await app.fetch(new Request('http://localhost/api/me/wrapped', { headers: auth() }), env)).json<Record<string, any>>();
      // The sale sheet previews 450 − 20 − 3 × 100; Wrapped must agree.
      expect(w.realized_gain).toBe(130);
    });

    it('aggregates the collector year: adds, sales, snapshots, best performer', async () => {
      const year = new Date().getUTCFullYear();
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, pieces, current_value, blended_value) VALUES ('W1-1', 'Winner', 1000, 200, 200)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, pieces, current_value) VALUES ('W2-1', 'Sold One', 500, 300)`),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, purchase_price, purchased_at) VALUES (?, 'W1-1', 100, '2020-03-01')`).bind(userId),
        db.prepare(`INSERT INTO user_collection (user_id, set_num, purchase_price, sold_price, sold_at, deleted_at) VALUES (?, 'W2-1', 100, 250, ?, datetime('now'))`).bind(userId, `${year}-05-10`),
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value) VALUES (?, ?, 1000)`).bind(userId, `${year}-01-05`),
        db.prepare(`INSERT INTO portfolio_snapshots (user_id, snapshot_date, total_value) VALUES (?, ?, 1500)`).bind(userId, `${year}-06-01`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/me/wrapped', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const w = await res.json<Record<string, any>>();
      expect(w.year).toBe(year);
      expect(w.sets_added).toBe(2);           // both rows added_at now
      expect(w.invested).toBe(200);
      expect(w.pieces_added).toBe(1500);
      expect(w.sets_sold).toBe(1);
      expect(w.sale_total).toBe(250);
      expect(w.realized_gain).toBe(150);
      expect(w.value_start).toBe(1000);
      expect(w.value_end).toBe(1500);
      expect(w.best_performer.set_num).toBe('W1-1');
      expect(w.best_performer.roi_pct).toBe(100);
      expect(w.longest_held.set_num).toBe('W1-1');
    });

    it('requires auth', async () => {
      const res = await app.fetch(new Request('http://localhost/api/me/wrapped'), env);
      expect(res.status).toBe(401);
    });
  });

  describe('Daily price game', () => {
    beforeEach(async () => {
      const stmts = [];
      for (let i = 1; i <= 8; i++) {
        stmts.push(db.prepare(
          `INSERT INTO lego_sets (set_num, name, theme, year, pieces, image_url, retail_price, blended_value, current_value, valuation_method)
           VALUES (?, ?, 'Icons', 2020, 1000, 'https://img/x.jpg', 100, ?, ?, 'market')`
        ).bind(`G${i}-1`, `Game Set ${i}`, 100 + i * 50, 100 + i * 50));
      }
      await db.batch(stmts);
    });

    it('serves five deterministic rounds with values withheld', async () => {
      const a = await (await app.fetch(new Request('http://localhost/api/game/daily'), env)).json<any>();
      const b = await (await app.fetch(new Request('http://localhost/api/game/daily'), env)).json<any>();
      expect(a.rounds.length).toBe(5);
      expect(a.rounds.map((r: any) => r.set_num)).toEqual(b.rounds.map((r: any) => r.set_num));
      for (const r of a.rounds) {
        expect(r.value).toBeUndefined();
        expect(r.name).toBeTruthy();
      }
    });

    it('sends slider bounds that always contain the real value', async () => {
      // A vintage set worth ~15x retail must still be reachable on the slider.
      await db.prepare(`UPDATE lego_sets SET retail_price = 27, blended_value = 450, current_value = 450`).run();
      const daily = await (await app.fetch(new Request('http://localhost/api/game/daily'), env)).json<any>();
      for (const r of daily.rounds) {
        expect(r.guess_min).toBeGreaterThan(0);
        expect(r.guess_max).toBeGreaterThanOrEqual(450 * 2);
        expect(r.guess_min).toBeLessThanOrEqual(450 / 2);
      }
    });

    it('scores a guess within ±20% as correct and records it for members', async () => {
      const daily = await (await app.fetch(new Request('http://localhost/api/game/daily'), env)).json<any>();
      const setNum = daily.rounds[0].set_num;
      const actualRow = await db.prepare('SELECT blended_value AS v FROM lego_sets WHERE set_num=?').bind(setNum).first<{ v: number }>();
      const res = await app.fetch(new Request('http://localhost/api/game/guess', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ set_num: setNum, guess: actualRow!.v * 1.1 }),
      }), env);
      expect(res.status).toBe(200);
      const out = await res.json<any>();
      expect(out.correct).toBe(true);
      expect(out.actual).toBe(actualRow!.v);
      const n = await db.prepare('SELECT COUNT(*) AS n FROM price_guesses WHERE user_id=?').bind(userId).first<{ n: number }>();
      expect(n!.n).toBe(1);
    });

    it('guests get scored but nothing is recorded', async () => {
      const daily = await (await app.fetch(new Request('http://localhost/api/game/daily'), env)).json<any>();
      const res = await app.fetch(new Request('http://localhost/api/game/guess', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ set_num: daily.rounds[0].set_num, guess: 10 }),
      }), env);
      expect(res.status).toBe(200);
      const out = await res.json<any>();
      expect(out.correct).toBe(false);
      const n = await db.prepare('SELECT COUNT(*) AS n FROM price_guesses').first<{ n: number }>();
      expect(n!.n).toBe(0);
    });

    it("404s a set that isn't in today's game and 400s junk guesses without burning rate limit", async () => {
      const rlBefore = await db.prepare("SELECT hit_count FROM rate_limits WHERE user_id=? AND endpoint='game_guess'").bind(userId).first<{ hit_count: number }>();
      const notInGame = await app.fetch(new Request('http://localhost/api/game/guess', {
        method: 'POST', headers: auth(), body: JSON.stringify({ set_num: 'NOPE-1', guess: 100 }),
      }), env);
      expect(notInGame.status).toBe(404);
      const rlAfter404 = await db.prepare("SELECT hit_count FROM rate_limits WHERE user_id=? AND endpoint='game_guess'").bind(userId).first<{ hit_count: number }>();
      expect(rlAfter404?.hit_count ?? 0).toBe(rlBefore?.hit_count ?? 0);

      const junk = await app.fetch(new Request('http://localhost/api/game/guess', {
        method: 'POST', headers: auth(), body: JSON.stringify({ set_num: 'G1-1', guess: -5 }),
      }), env);
      expect(junk.status).toBe(400);
      const rlAfter400 = await db.prepare("SELECT hit_count FROM rate_limits WHERE user_id=? AND endpoint='game_guess'").bind(userId).first<{ hit_count: number }>();
      expect(rlAfter400?.hit_count ?? 0).toBe(rlBefore?.hit_count ?? 0);
    });
  });
});

describe('DB hygiene job', () => {
  // Own schema setup — this suite is outside the route-coverage describe, so
  // it can't rely on that suite's beforeEach having run.
  beforeEach(async () => {
    const db = (env as any).DB as D1Database;
    const sqls = [
      'DROP TABLE IF EXISTS rate_limits',
      'DROP TABLE IF EXISTS scan_quota_reservations',
      'DROP TABLE IF EXISTS scan_requests',
      'DROP TABLE IF EXISTS oauth_sessions',
      'DROP TABLE IF EXISTS oauth_states',
      'DROP TABLE IF EXISTS import_runs',
      'DROP TABLE IF EXISTS lego_sets',
      `CREATE TABLE lego_sets (
        set_num TEXT PRIMARY KEY, name TEXT, retail_price REAL, brickset_msrp REAL, be_retail REAL,
        current_value REAL, valuation_method TEXT DEFAULT 'formula_bulk', lego_availability TEXT
      )`,
      `CREATE TABLE rate_limits (
        user_id TEXT NOT NULL, endpoint TEXT NOT NULL, window_start TEXT NOT NULL,
        hit_count INTEGER DEFAULT 0, PRIMARY KEY (user_id, endpoint, window_start)
      )`,
      `CREATE TABLE scan_requests (
        user_id TEXT NOT NULL, request_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'processing',
        response_json TEXT, quota_state TEXT NOT NULL DEFAULT 'none', quota_units INTEGER NOT NULL DEFAULT 0,
        quota_buckets_json TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, request_key)
      )`,
      `CREATE TABLE scan_quota_reservations (
        user_id TEXT NOT NULL, request_key TEXT NOT NULL, endpoint TEXT NOT NULL,
        window_start TEXT NOT NULL, units INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'reserved',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, request_key, endpoint, window_start)
      )`,
      `CREATE TABLE oauth_sessions (code TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE oauth_states (state TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
      `CREATE TABLE import_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_type TEXT, status TEXT DEFAULT 'running',
        started_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT, progress_current INTEGER DEFAULT 0, progress_total INTEGER,
        progress_label TEXT, themes_loaded INTEGER, sets_loaded INTEGER, sets_skipped INTEGER,
        figs_loaded INTEGER, error TEXT
      )`,
    ];
    for (const sql of sqls) await db.prepare(sql).run();
  });

  it('purges stale rate limits, expired oauth nonces, and old import runs', async () => {
    const db = (env as any).DB as D1Database;
    const { runDbHygiene } = await import('./jobs/db-hygiene');

    await db.batch([
      // rate_limits: one stale (3 days old), one live (current hour)
      db.prepare(`INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
                  VALUES ('u1', 'scan_image', datetime('now', '-3 days'), 5)`),
      db.prepare(`INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
                  VALUES ('u1', 'scan_image', datetime('now'), 2)`),
      // oauth nonces: one expired 2 days ago, one still valid
      db.prepare(`INSERT INTO oauth_sessions (code, user_id, expires_at) VALUES ('old', 'u1', unixepoch() - 172800)`),
      db.prepare(`INSERT INTO oauth_sessions (code, user_id, expires_at) VALUES ('live', 'u1', unixepoch() + 300)`),
      db.prepare(`INSERT INTO oauth_states (state, user_id, expires_at) VALUES ('old', 'u1', unixepoch() - 172800)`),
      // import_runs: one ancient (60 days), one recent
      db.prepare(`INSERT INTO import_runs (job_type, status, started_at) VALUES ('daily', 'completed', datetime('now', '-60 days'))`),
      db.prepare(`INSERT INTO import_runs (job_type, status, started_at) VALUES ('daily', 'completed', datetime('now'))`),
    ]);

    const result = await runDbHygiene(env as any);
    expect(result.deleted.rate_limits).toBe(1);
    expect(result.deleted.oauth_sessions).toBe(1);
    expect(result.deleted.oauth_states).toBe(1);

    const rl = await db.prepare('SELECT COUNT(*) AS n FROM rate_limits').first<{ n: number }>();
    expect(rl?.n).toBe(1);
    const sessions = await db.prepare('SELECT code FROM oauth_sessions').all<{ code: string }>();
    expect(sessions.results.map(r => r.code)).toEqual(['live']);
  });

  it('keeps the 20 most recent import runs even when older than 30 days', async () => {
    const db = (env as any).DB as D1Database;
    const { runDbHygiene } = await import('./jobs/db-hygiene');

    // 25 ancient runs: with only these in the table, the 20 newest survive.
    for (let i = 0; i < 25; i++) {
      await db.prepare(
        `INSERT INTO import_runs (job_type, status, started_at) VALUES ('daily', 'completed', datetime('now', ?))`
      ).bind(`-${40 + i} days`).run();
    }

    const result = await runDbHygiene(env as any);
    expect(result.deleted.import_runs).toBe(5);
    const remaining = await db.prepare('SELECT COUNT(*) AS n FROM import_runs').first<{ n: number }>();
    expect(remaining?.n).toBe(20);
  });

  it('backfills retail_price from brickset_msrp (never be_retail) without clobbering a real retail', async () => {
    const db = (env as any).DB as D1Database;
    const { runDbHygiene } = await import('./jobs/db-hygiene');
    await db.batch([
      db.prepare("INSERT INTO lego_sets (set_num, name, retail_price, brickset_msrp) VALUES ('A-1', 'From MSRP', NULL, 49.99)"),
      db.prepare("INSERT INTO lego_sets (set_num, name, retail_price, be_retail) VALUES ('B-1', 'From BE retail', 0, 120)"),
      db.prepare("INSERT INTO lego_sets (set_num, name, retail_price, brickset_msrp) VALUES ('C-1', 'Already set', 200, 180)"),
      db.prepare("INSERT INTO lego_sets (set_num, name) VALUES ('D-1', 'No source')"),
    ]);

    const result = await runDbHygiene(env as any);
    expect(result.retailBackfilled).toBe(1);

    const rows = await db.prepare('SELECT set_num, retail_price FROM lego_sets ORDER BY set_num').all<{ set_num: string; retail_price: number | null }>();
    const byNum = Object.fromEntries(rows.results.map(r => [r.set_num, r.retail_price]));
    expect(byNum['A-1']).toBeCloseTo(49.99, 2);
    expect(byNum['B-1']).toBe(0); // the stored BrickEconomy retail is never copied
    expect(byNum['C-1']).toBeCloseTo(200, 2); // not clobbered
    expect(byNum['D-1']).toBeNull();
  });

});

describe('Kids PIN and XP', () => {
  const JWT_SECRET = 'test-secret-at-least-32-chars-long-and-super-secure';
  const userId = 'kids-test-user';
  let token: string;
  let db: D1Database;

  const auth = (t = token) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

  beforeEach(async () => {
    (env as any).SUPABASE_JWT_SECRET = JWT_SECRET;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).SUPABASE_ANON_KEY = 'supabase-anon-key-mock';
    (env as any).ADMIN_USER_ID = 'admin-user';

    token = await createMockJWT(userId, JWT_SECRET);
    db = (env as any).DB;

    const sqls = [
      'DROP TABLE IF EXISTS kids_badges',
      'DROP TABLE IF EXISTS user_prefs',
      'DROP TABLE IF EXISTS user_collection',
      'DROP TABLE IF EXISTS lego_sets',
      'DROP TABLE IF EXISTS user_wishlist',
      'DROP TABLE IF EXISTS wishlist_alerts',
      'DROP TABLE IF EXISTS user_showcase',
      'DROP TABLE IF EXISTS portfolio_snapshots',
      'DROP TABLE IF EXISTS integration_health',
      'DROP TABLE IF EXISTS import_runs',
      'DROP TABLE IF EXISTS minifigs',
      'DROP TABLE IF EXISTS minifig_value_history',
      'DROP TABLE IF EXISTS lego_sets_fts',
      'DROP TABLE IF EXISTS rate_limits',
      'DROP TABLE IF EXISTS oauth_sessions',
      'DROP TABLE IF EXISTS oauth_states',
      'DROP TABLE IF EXISTS user_minifigs',
      'DROP TABLE IF EXISTS set_value_history',
      'DROP TABLE IF EXISTS set_market_ext',
      `CREATE TABLE user_prefs (
        user_id TEXT PRIMARY KEY, handle TEXT, display_name TEXT, currency TEXT DEFAULT 'USD',
        notify_price_drops INTEGER DEFAULT 1, notify_weekly_digest INTEGER DEFAULT 0, is_public INTEGER NOT NULL DEFAULT 0,
        notify_sell_targets INTEGER, notify_big_moves INTEGER, notify_retiring INTEGER, notify_back_in_stock INTEGER,
        quiet_hours INTEGER DEFAULT 0, quiet_start INTEGER DEFAULT 22, quiet_end INTEGER DEFAULT 8, timezone TEXT,
        expose_public_value INTEGER NOT NULL DEFAULT 1,
        google_refresh_token TEXT, google_spreadsheet_id TEXT,
        email TEXT, discord_webhook_url TEXT, brickset_user_hash TEXT, rebrickable_user_token TEXT,
        is_supporter INTEGER DEFAULT 0, supporter_since TEXT, stripe_customer_id TEXT,
        kids_pin_hash TEXT, kids_xp INTEGER NOT NULL DEFAULT 0, kids_level INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE kids_badges (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, badge_slug TEXT NOT NULL,
        awarded_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, badge_slug)
      )`,
      `CREATE TABLE lego_sets (
        set_num TEXT PRIMARY KEY, name TEXT NOT NULL, theme TEXT, year INTEGER, pieces INTEGER,
        minifigs INTEGER DEFAULT 0, retail_price REAL, current_value REAL,
        blended_value REAL, image_url TEXT, retired INTEGER DEFAULT 0, cached_at TEXT,
        valuation_method TEXT DEFAULT 'formula_bulk', valuation_expires_at TEXT
      )`,
      `CREATE VIRTUAL TABLE lego_sets_fts USING fts5(set_num, name, theme)`,
      `CREATE TABLE user_collection (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, set_num TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1, condition TEXT NOT NULL DEFAULT 'new',
        purchase_price REAL, notes TEXT, added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        purchased_at TEXT, deleted_at TEXT, last_modified TEXT DEFAULT CURRENT_TIMESTAMP,
        storage_location TEXT, acquisition_source TEXT, is_complete INTEGER DEFAULT 1,
        missing_pieces INTEGER DEFAULT 0, spike_alerted_at TEXT, custom_image_url TEXT,
        UNIQUE(user_id, set_num)
      )`,
      `CREATE TABLE rate_limits (
        user_id TEXT NOT NULL, endpoint TEXT NOT NULL, window_start TEXT NOT NULL,
        hit_count INTEGER DEFAULT 0, PRIMARY KEY (user_id, endpoint, window_start)
      )`,
      `CREATE TABLE set_market_ext (
        set_num TEXT PRIMARY KEY, pc_loose_value REAL, pc_sales_volume INTEGER,
        pa_retail_value REAL, pa_lowest_offer REAL, pa_in_stock INTEGER,
        pa_best_merchant TEXT, pa_offer_count INTEGER, pa_market TEXT, pa_cached_at TEXT,
        stockx_ask REAL, stockx_cached_at TEXT, ebay_sold_attempted_at TEXT, ebay_used_attempted_at TEXT,
        bl_nodata_at TEXT, bl_thin_value REAL, bl_thin_qty INTEGER, bl_ask_value REAL, bl_ask_qty INTEGER, bl_fallback_cached_at TEXT, model_value REAL, model_cached_at TEXT, bs_retail_alt REAL, bundle_value REAL
      )`,
      `INSERT INTO lego_sets (set_num, name, theme, current_value, retail_price)
       VALUES ('75192', 'Millennium Falcon', 'Star Wars', 849.99, 799.99)`,
    ];
    for (const sql of sqls) await db.prepare(sql).run();
  });

  it('sets a PIN and stores a 64-char hex hash', async () => {
    const res = await app.fetch(new Request('http://localhost/api/me/kids-pin/set', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ pin: '1234' }),
    }), env);
    expect(res.status).toBe(200);
    const row = await db.prepare('SELECT kids_pin_hash FROM user_prefs WHERE user_id=?')
      .bind(userId).first<{ kids_pin_hash: string }>();
    expect(row?.kids_pin_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('verifies the correct PIN', async () => {
    await app.fetch(new Request('http://localhost/api/me/kids-pin/set', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '4321' }),
    }), env);
    const res = await app.fetch(new Request('http://localhost/api/me/kids-pin/verify', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '4321' }),
    }), env);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).ok).toBe(true);
  });

  it('rejects an incorrect PIN', async () => {
    await app.fetch(new Request('http://localhost/api/me/kids-pin/set', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '4321' }),
    }), env);
    const res = await app.fetch(new Request('http://localhost/api/me/kids-pin/verify', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '0000' }),
    }), env);
    expect(res.status).toBe(200);
    expect((await res.json<any>()).ok).toBe(false);
  });

  it('rate-limits repeated kids PIN verification attempts', async () => {
    const windowMs = 15 * 60 * 1000;
    const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs).toISOString();
    await db.prepare(
      "INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count) VALUES (?, 'kids_pin_verify', ?, 10)"
    ).bind(userId, windowStart).run();

    const res = await app.fetch(new Request('http://localhost/api/me/kids-pin/verify', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '0000' }),
    }), env);
    expect(res.status).toBe(429);
  });

  it('adds XP when a set is added and a kids PIN is set', async () => {
    await app.fetch(new Request('http://localhost/api/me/kids-pin/set', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '9999' }),
    }), env);
    const res = await app.fetch(new Request('http://localhost/api/collection', {
      method: 'POST', headers: auth(), body: JSON.stringify({ set_num: '75192', quantity: 1 }),
    }), env);
    expect(res.status).toBe(201);
    const data = await res.json<any>();
    expect(data.kids?.xp_gained).toBe(10);
    const row = await db.prepare('SELECT kids_xp FROM user_prefs WHERE user_id=?')
      .bind(userId).first<{ kids_xp: number }>();
    expect(row?.kids_xp).toBe(10);
  });

  it('does not add XP when no kids PIN is set', async () => {
    const res = await app.fetch(new Request('http://localhost/api/collection', {
      method: 'POST', headers: auth(), body: JSON.stringify({ set_num: '75192', quantity: 1 }),
    }), env);
    expect(res.status).toBe(201);
    const data = await res.json<any>();
    expect(data.kids).toBeUndefined();
  });

  it('awards first_brick badge on the first set added in kids mode', async () => {
    await app.fetch(new Request('http://localhost/api/me/kids-pin/set', {
      method: 'POST', headers: auth(), body: JSON.stringify({ pin: '1111' }),
    }), env);
    const res = await app.fetch(new Request('http://localhost/api/collection', {
      method: 'POST', headers: auth(), body: JSON.stringify({ set_num: '75192', quantity: 1 }),
    }), env);
    const data = await res.json<any>();
    expect(data.kids?.new_badges).toContain('first_brick');
    const badge = await db.prepare('SELECT badge_slug FROM kids_badges WHERE user_id=?')
      .bind(userId).first<{ badge_slug: string }>();
    expect(badge?.badge_slug).toBe('first_brick');
  });

  describe('GET /api/sets/:setnum (detail)', () => {
    // Gate off the on-demand provider refresh + Rebrickable fallback so the
    // handler resolves synchronously from D1 with no network.
    beforeEach(() => {
      delete (env as any).BRICKLINK_CONSUMER_KEY;
      delete (env as any).REBRICKABLE_API_KEY;
      delete (env as any).BRICKSET_API_KEY;
    });

    it('returns the set with a null entry for an unauthenticated request', async () => {
      const res = await app.fetch(new Request('http://localhost/api/sets/75192'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.set.set_num).toBe('75192');
      expect(data.set.name).toBe('Millennium Falcon');
      expect(data.entry).toBeNull();
      expect(Array.isArray(data.set_minifigs)).toBe(true);
    });

    it('gives guests our estimate but not the per-source prices', async () => {
      // This suite's slim lego_sets lacks the source columns; add the few we assert on.
      for (const col of ['bl_new_value REAL', 'bl_new_qty INTEGER', 'ebay_ask_value REAL', 'ebay_ask_qty INTEGER', 'be_value_new REAL']) {
        await db.prepare(`ALTER TABLE lego_sets ADD COLUMN ${col}`).run();
      }
      await db.prepare(
        `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price,
                bl_new_value, bl_new_qty, ebay_ask_value, ebay_ask_qty, be_value_new)
         VALUES ('77001-1', 'Source Strip', 'City', 2020, 300, 60, 50, 70, 12, 95, 4, 82)`
      ).run();
      // A set no other test opens, so the shared edge cache has no older copy.

      const anonRes = await app.fetch(new Request('http://localhost/api/sets/77001-1'), env);
      expect(anonRes.headers.get('Vary') || '').toContain('Authorization');
      const anon = (await anonRes.json<any>()).set;
      for (const key of ['bl_new_value', 'bl_new_qty', 'ebay_ask_value', 'be_value_new', 'deal_available_price']) {
        expect(key in anon).toBe(false);
      }
      expect(anon.market_value).toBeGreaterThan(0);
      for (const src of anon.market_sources || []) {
        expect('value' in src).toBe(false);
        expect(src.name).toBeTruthy();
      }

      const mine = (await (await app.fetch(new Request('http://localhost/api/sets/77001-1', { headers: auth() }), env)).json<any>()).set;
      expect(mine.ebay_ask_value).toBe(95);
      expect('be_value_new' in mine).toBe(false); // BrickEconomy: for nobody
      expect(mine.market_value).toBe(anon.market_value);
    });

    it('includes the owner collection entry when authenticated', async () => {
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 3, 'sealed', 720)`
      ).bind(userId).run();
      const res = await app.fetch(new Request('http://localhost/api/sets/75192', { headers: auth() }), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.entry).toBeTruthy();
      expect(data.entry.quantity).toBe(3);
      expect(data.entry.condition).toBe('sealed');
      expect(data.entry.holding_market_value).toBe(849.99); // current value, retail is 799.99
      expect(data._holdingQuotes).toBeUndefined();
    });

    it('falls back to the -1 variant when the bare set number is not found', async () => {
      await db.prepare(
        `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price, retired)
         VALUES ('4002024-1', 'Employee Holiday Gift', 'Seasonal', 2024, 500, 300, 0, 1)`
      ).run();
      const res = await app.fetch(new Request('http://localhost/api/sets/4002024'), env);
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.set.set_num).toBe('4002024-1');
    });

    it('never serves one user the other user\'s collection entry', async () => {
      // THE safety property of splitting this response: the shared half (set,
      // valuation, minifigs) is cached across users, so if `entry` ever rode
      // along inside it, the first viewer's holdings would leak to everyone
      // else who opened that set.
      await db.prepare(
        `INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price)
         VALUES (?, '75192', 7, 'sealed', 640)`
      ).bind(userId).run();

      const mine = await (await app.fetch(new Request('http://localhost/api/sets/75192', { headers: auth() }), env)).json<any>();
      expect(mine.entry?.quantity).toBe(7);

      // Second user, same set, immediately after — must see the shared set data
      // but NOT the first user's entry.
      const otherToken = await createMockJWT('kids-other-user', JWT_SECRET);
      const theirs = await (await app.fetch(new Request('http://localhost/api/sets/75192', { headers: auth(otherToken) }), env)).json<any>();
      expect(theirs.set.set_num).toBe('75192');
      expect(theirs.entry).toBeNull();

      // ...and an anonymous viewer likewise.
      const anon = await (await app.fetch(new Request('http://localhost/api/sets/75192'), env)).json<any>();
      expect(anon.set.set_num).toBe('75192');
      expect(anon.entry).toBeNull();
      expect(anon._holdingQuotes).toBeUndefined();
    });

    it('prefers the exact set number when a -1 variant also exists', async () => {
      // The bare and -1 lookups were two sequential queries; they are now one
      // IN (...) with an ORDER BY tiebreak, so the exact match must still win
      // rather than whichever row SQLite happens to return first.
      await db.batch([
        db.prepare(`INSERT INTO lego_sets (set_num, name, current_value) VALUES ('8888','Exact Match',10)`),
        db.prepare(`INSERT INTO lego_sets (set_num, name, current_value) VALUES ('8888-1','Variant',20)`),
      ]);
      const res = await app.fetch(new Request('http://localhost/api/sets/8888'), env);
      expect(res.status).toBe(200);
      expect((await res.json<any>()).set.set_num).toBe('8888');
    });

    it('404s for an unknown set when the Rebrickable fallback is unavailable', async () => {
      const res = await app.fetch(new Request('http://localhost/api/sets/00000'), env);
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/sets/:setnum/listing-draft', () => {
    it('requires authentication', async () => {
      const res = await app.fetch(new Request('http://localhost/api/sets/75192/listing-draft', { method: 'POST' }), env);
      expect(res.status).toBe(401);
    });

    it('404s for an unknown set', async () => {
      const res = await app.fetch(new Request('http://localhost/api/sets/00000/listing-draft', {
        method: 'POST', headers: auth(),
      }), env);
      expect(res.status).toBe(404);
    });

    it('500s cleanly when no AI provider is configured', async () => {
      delete (env as any).OPENAI_API_KEY;
      const res = await app.fetch(new Request('http://localhost/api/sets/75192/listing-draft', {
        method: 'POST', headers: auth(),
      }), env);
      expect(res.status).toBe(500);
      expect(String((await res.json<any>()).error)).toMatch(/listing/i);
    });

    it('generates a draft via a BYOK Gemini key', async () => {
      const draft = { title: 'LEGO 75192 Millennium Falcon UCS', description: 'Huge sealed set.', suggested_price: 800, price_reasoning: 'Market comps.' };
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify(draft) }] } }],
      }), { status: 200 })) as any;
      try {
        const res = await app.fetch(new Request('http://localhost/api/sets/75192/listing-draft', {
          method: 'POST', headers: { ...auth(), 'X-Gemini-Key': 'byok-test-key' },
        }), env);
        expect(res.status).toBe(200);
        const data = await res.json<any>();
        expect(data.title).toContain('75192');
        expect(data.suggested_price).toBe(800);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('enforces the daily rate limit on the shared server key', async () => {
      // Pre-seed today's counter at the limit so the next server-key call trips 429
      // (before any AI call — a BYOK header would bypass this path entirely).
      const dws = new Date(); dws.setHours(0, 0, 0, 0);
      await db.prepare(
        `INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
         VALUES (?, 'listing-draft', ?, 30)`
      ).bind(userId, dws.toISOString()).run();
      const res = await app.fetch(new Request('http://localhost/api/sets/75192/listing-draft', {
        method: 'POST', headers: auth(),
      }), env);
      expect(res.status).toBe(429);
    });
  });
});

describe('Account deletion (DELETE /api/me)', () => {
  const JWT_SECRET = 'test-secret-at-least-32-chars-long-and-super-secure';
  const userId = 'del-user-1';
  const otherUserId = 'del-user-2';
  let token: string;
  let otherToken: string;
  let db: D1Database;

  const auth = (t = token) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

  beforeEach(async () => {
    (env as any).SUPABASE_JWT_SECRET = JWT_SECRET;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).SUPABASE_ANON_KEY = 'supabase-anon-key-mock';
    (env as any).ADMIN_USER_ID = 'admin-user';
    delete (env as any).SUPABASE_SERVICE_ROLE_KEY;
    delete (env as any).PHOTO_BUCKET;

    token = await createMockJWT(userId, JWT_SECRET);
    otherToken = await createMockJWT(otherUserId, JWT_SECRET);
    db = (env as any).DB;

    // Recreate every user-scoped table with a uniform minimal shape. This unit
    // tests the deletion MECHANISM (purge by user_id, scoped to the caller); the
    // production DDL of each table is validated by the schema + other route
    // tests, so a generic { user_id, r2_key } shape is sufficient and keeps the
    // seed/assert loop table-agnostic. Iterating USER_SCOPED_TABLES (imported
    // from the route) means adding/removing a table is covered automatically.
    for (const t of USER_SCOPED_TABLES) {
      await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
      await db.prepare(`CREATE TABLE ${t} (user_id TEXT NOT NULL, set_num TEXT, r2_key TEXT, aux TEXT)`).run();
      // One row for the caller and one for a different user, in every table.
      await db.prepare(`INSERT INTO ${t} (user_id, r2_key) VALUES (?, ?)`).bind(userId, `${userId}/1234-1.jpg`).run();
      await db.prepare(`INSERT INTO ${t} (user_id, r2_key) VALUES (?, ?)`).bind(otherUserId, `${otherUserId}/9999-1.jpg`).run();
    }
    for (const t of ['households', 'household_members', 'swap_requests', 'swap_messages', 'swap_blocks']) await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
    await applyTestTables(db, ['households', 'household_members', 'swap_requests', 'swap_messages', 'swap_blocks']);
    await db.prepare('DROP TABLE IF EXISTS partner_revenue_events').run();
    await applyTestTables(db, ['partner_revenue_events']);
  });

  async function countRows(uid: string): Promise<number> {
    let total = 0;
    for (const t of USER_SCOPED_TABLES) {
      const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id=?`).bind(uid).first<{ n: number }>();
      total += Number(row?.n ?? 0);
    }
    return total;
  }

  it('rejects an unauthenticated request', async () => {
    const res = await app.fetch(new Request('http://localhost/api/me', { method: 'DELETE' }), env);
    expect(res.status).toBe(401);
  });

  it('requires the typed DELETE confirmation', async () => {
    const res = await app.fetch(new Request('http://localhost/api/me', {
      method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'nope' }),
    }), env);
    expect(res.status).toBe(400);
    // Nothing was deleted.
    expect(await countRows(userId)).toBe(USER_SCOPED_TABLES.length);
  });

  it('purges every user-scoped table for the caller only', async () => {
    expect(await countRows(userId)).toBe(USER_SCOPED_TABLES.length);
    expect(await countRows(otherUserId)).toBe(USER_SCOPED_TABLES.length);

    const res = await app.fetch(new Request('http://localhost/api/me', {
      method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
    }), env);
    expect(res.status).toBe(200);
    const json = await res.json<{ ok: boolean; auth_deleted: boolean }>();
    expect(json.ok).toBe(true);

    // The caller's rows are gone from all tables; the other user is untouched.
    expect(await countRows(userId)).toBe(0);
    expect(await countRows(otherUserId)).toBe(USER_SCOPED_TABLES.length);
  });

  it('deletes R2 photos and the auth identity when a service-role key is set', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    (env as any).PHOTO_BUCKET = { delete: del };
    (env as any).SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    try {
      const res = await app.fetch(new Request('http://localhost/api/me', {
        method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
      }), env);
      expect(res.status).toBe(200);
      const json = await res.json<{ ok: boolean; auth_deleted: boolean }>();
      expect(json.ok).toBe(true);
      expect(json.auth_deleted).toBe(true);
      // Only the caller's photo key was deleted from R2.
      expect(del).toHaveBeenCalledWith(`${userId}/1234-1.jpg`);
      expect(del).toHaveBeenCalledTimes(1);
      // The Supabase Admin API was called to remove the auth user.
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://supabase.mock.io/auth/v1/admin/users/${userId}`,
        expect.objectContaining({ method: 'DELETE' }),
      );
    } finally {
      fetchSpy.mockRestore();
      delete (env as any).PHOTO_BUCKET;
      delete (env as any).SUPABASE_SERVICE_ROLE_KEY;
    }
  });

  it('deletes per-user R2 prefixes (collection photos, stories, backups)', async () => {
    const del = vi.fn().mockResolvedValue(undefined);
    const store: Record<string, string[]> = {
      [`${userId}/`]: [`${userId}/1234-1.photo`],
      [`stories/${userId}/`]: [`stories/${userId}/7.jpg`],
      [`backups/${userId}/`]: [`backups/${userId}/2026-10-12.json`],
    };
    const list = vi.fn(async ({ prefix }: { prefix: string }) => ({
      objects: (store[prefix] || []).map((key) => ({ key })), truncated: false,
    }));
    (env as any).PHOTO_BUCKET = { delete: del, list };
    try {
      const res = await app.fetch(new Request('http://localhost/api/me', {
        method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
      }), env);
      expect(res.status).toBe(200);
      expect(list.mock.calls.map(([o]) => o.prefix)).toEqual([`${userId}/`, `stories/${userId}/`, `backups/${userId}/`, `training/scans/${userId}/`]);
      expect(del).toHaveBeenCalledWith([`stories/${userId}/7.jpg`]);
      expect(del).toHaveBeenCalledWith([`backups/${userId}/2026-10-12.json`]);
      expect(del).not.toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining(otherUserId)]));
    } finally {
      delete (env as any).PHOTO_BUCKET;
    }
  });

  it('hands an owned family vault to the next member and drops swap requests', async () => {
    const h = await db.prepare("INSERT INTO households (owner_id, name, invite_code) VALUES (?, 'Fam', 'ABCDEFGH') RETURNING id")
      .bind(userId).first<{ id: number }>();
    await db.prepare("INSERT INTO household_members (household_id, user_id, role, joined_at) VALUES (?, ?, 'owner', '2026-01-01'), (?, ?, 'member', '2026-02-01')")
      .bind(h!.id, userId, h!.id, otherUserId).run();
    await db.prepare("INSERT INTO swap_requests (from_user, to_user, give_sets, get_sets) VALUES (?, ?, '[]', '[]'), (?, 'third', '[]', '[]'), ('third', 'fourth', '[]', '[]')")
      .bind(otherUserId, userId, userId).run();

    const res = await app.fetch(new Request('http://localhost/api/me', {
      method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
    }), env);
    expect(res.status).toBe(200);

    const members = await db.prepare('SELECT user_id, role FROM household_members').all<{ user_id: string; role: string }>();
    expect(members.results).toEqual([{ user_id: otherUserId, role: 'owner' }]);
    const owner = await db.prepare('SELECT owner_id FROM households WHERE id=?').bind(h!.id).first<{ owner_id: string }>();
    expect(owner?.owner_id).toBe(otherUserId);
    const swaps = await db.prepare('SELECT from_user, to_user FROM swap_requests').all();
    expect(swaps.results).toEqual([{ from_user: 'third', to_user: 'fourth' }]);
  });

  it('reports auth_deleted=false when no service-role key is configured', async () => {
    const res = await app.fetch(new Request('http://localhost/api/me', {
      method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
    }), env);
    expect(res.status).toBe(200);
    const json = await res.json<{ ok: boolean; auth_deleted: boolean }>();
    expect(json.auth_deleted).toBe(false);
    expect(await countRows(userId)).toBe(0);
  });

  it('asks the admin to finish by hand when the sign-in identity could not be removed', async () => {
    await db.prepare('DROP TABLE app_feedback').run();
    await applyTestTables(db, ['app_feedback']);
    await app.fetch(new Request('http://localhost/api/me', {
      method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
    }), env);
    const note = await db.prepare("SELECT user_id, message, email FROM app_feedback WHERE screen='account-deletion'").first<any>();
    expect(note).toMatchObject({ user_id: 'system', email: null });
    expect(note.message).toContain(userId);
  });

  it('keeps purchase amounts for the books but drops who paid', async () => {
    await db.prepare(`INSERT INTO partner_revenue_events (event_id, user_id, event_type, amount) VALUES ('e1', ?, 'INITIAL_PURCHASE', 4.99), ('e2', ?, 'RENEWAL', 4.99)`)
      .bind(userId, otherUserId).run();
    await app.fetch(new Request('http://localhost/api/me', {
      method: 'DELETE', headers: auth(), body: JSON.stringify({ confirm: 'DELETE' }),
    }), env);
    const { results } = await db.prepare('SELECT event_id, user_id, amount FROM partner_revenue_events ORDER BY event_id').all();
    expect(results).toEqual([{ event_id: 'e1', user_id: null, amount: 4.99 }, { event_id: 'e2', user_id: otherUserId, amount: 4.99 }]);
  });
});

describe('RevenueCat webhook', () => {
  const AUTH = 'rc-webhook-secret-123';
  const uid = 'rc-user-1';
  let db: D1Database;

  beforeEach(async () => {
    (env as any).REVENUECAT_WEBHOOK_AUTH = AUTH;
    db = (env as any).DB;
    await db.prepare('DROP TABLE IF EXISTS user_prefs').run();
    await db.prepare(`CREATE TABLE user_prefs (
      user_id TEXT PRIMARY KEY, handle TEXT, display_name TEXT, currency TEXT DEFAULT 'USD',
      notify_price_drops INTEGER DEFAULT 1, notify_weekly_digest INTEGER DEFAULT 0, is_public INTEGER NOT NULL DEFAULT 0,
      expose_public_value INTEGER NOT NULL DEFAULT 1, email TEXT, discord_webhook_url TEXT,
      brickset_user_hash TEXT, rebrickable_user_token TEXT, is_supporter INTEGER DEFAULT 0, supporter_since TEXT,
      stripe_customer_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).run();
    // Partner revenue meter (lib/partner-revenue.ts) writes here on every event.
    await db.prepare('DROP TABLE IF EXISTS partner_revenue_events').run();
    await applyTestTables(db, ['partner_revenue_events']);
  });

  const post = (evType: string, auth: string | null = AUTH) =>
    app.fetch(new Request('http://localhost/api/revenuecat/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
      body: JSON.stringify({ event: { type: evType, app_user_id: uid } }),
    }), env);

  const supporter = async () => (await db.prepare('SELECT is_supporter FROM user_prefs WHERE user_id=?')
    .bind(uid).first<{ is_supporter: number }>())?.is_supporter;

  it('rejects a wrong/missing auth header', async () => {
    expect((await post('INITIAL_PURCHASE', 'wrong')).status).toBe(401);
    expect((await post('INITIAL_PURCHASE', null)).status).toBe(401);
  });

  it('grants supporter on INITIAL_PURCHASE and keeps it on RENEWAL', async () => {
    expect((await post('INITIAL_PURCHASE')).status).toBe(200);
    expect(await supporter()).toBe(1);
    await post('RENEWAL');
    expect(await supporter()).toBe(1);
  });

  it('grants on the lifetime NON_RENEWING_PURCHASE', async () => {
    await post('NON_RENEWING_PURCHASE');
    expect(await supporter()).toBe(1);
  });

  it('revokes on EXPIRATION but not on CANCELLATION', async () => {
    await post('INITIAL_PURCHASE');
    await post('CANCELLATION');
    expect(await supporter()).toBe(1); // still active until it expires
    await post('EXPIRATION');
    expect(await supporter()).toBe(0);
  });

  it('503s when the webhook secret is not configured', async () => {
    delete (env as any).REVENUECAT_WEBHOOK_AUTH;
    expect((await post('INITIAL_PURCHASE')).status).toBe(503);
  });

  const send = async (event: Record<string, unknown>) => (await app.fetch(new Request('http://localhost/api/revenuecat/webhook', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: AUTH }, body: JSON.stringify({ event }),
  }), env)).status;
  const pro = async (id: string) => (await db.prepare('SELECT is_supporter FROM user_prefs WHERE user_id=?').bind(id).first<{ is_supporter: number }>())?.is_supporter;

  it('moves Pro to the account a purchase was restored on (TRANSFER has no app_user_id)', async () => {
    await send({ type: 'NON_RENEWING_PURCHASE', id: 'l1', app_user_id: uid, product_id: 'lifetime', price: 79.99 });
    expect(await send({ type: 'TRANSFER', id: 't1', transferred_from: [uid, '$RCAnonymousID:x'], transferred_to: ['rc-user-2'] })).toBe(200);
    expect(await pro(uid)).toBe(0);
    expect(await pro('rc-user-2')).toBe(1);
    // The lifetime purchase moved too: an old subscription ending changes nothing.
    await send({ type: 'EXPIRATION', id: 'x1', app_user_id: 'rc-user-2', product_id: 'monthly' });
    expect(await pro('rc-user-2')).toBe(1);
    expect(await pro('$RCAnonymousID:x')).toBeUndefined();
  });

  it('keeps Pro through a scheduled pause and until the subscription expires', async () => {
    await send({ type: 'INITIAL_PURCHASE', id: 'p1', app_user_id: uid, product_id: 'monthly', price: 4.99 });
    await send({ type: 'SUBSCRIPTION_PAUSED', id: 'p2', app_user_id: uid, product_id: 'monthly' });
    expect(await pro(uid)).toBe(1);
    await send({ type: 'EXPIRATION', id: 'p3', app_user_id: uid, product_id: 'monthly' });
    expect(await pro(uid)).toBe(0);
  });

  it('keeps lifetime buyers when their old subscription ends, and revokes a refunded lifetime', async () => {
    await send({ type: 'INITIAL_PURCHASE', id: 'a1', app_user_id: uid, product_id: 'monthly', price: 4.99 });
    await send({ type: 'NON_RENEWING_PURCHASE', id: 'a2', app_user_id: uid, product_id: 'lifetime', price: 79.99 });
    await send({ type: 'CANCELLATION', id: 'a3', app_user_id: uid, product_id: 'monthly', price: 4.99, cancel_reason: 'UNSUBSCRIBE', expiration_at_ms: 1 });
    await send({ type: 'EXPIRATION', id: 'a4', app_user_id: uid, product_id: 'monthly', price: 4.99 });
    expect(await pro(uid)).toBe(1);
    await send({ type: 'CANCELLATION', id: 'a5', app_user_id: uid, product_id: 'lifetime', price: -79.99, cancel_reason: 'CUSTOMER_SUPPORT', expiration_at_ms: null });
    expect(await pro(uid)).toBe(0);
    // Two charges in, one refund out; the unsubscribe and the expiry are not money.
    const sum = await db.prepare('SELECT ROUND(SUM(amount), 2) AS s FROM partner_revenue_events').first<{ s: number }>();
    expect(sum!.s).toBe(4.99);
  });

  it('counts dollars whatever the buyer paid in, and never test purchases', async () => {
    await send({ type: 'RENEWAL', id: 'c1', app_user_id: uid, product_id: 'monthly', price: 5.4, currency: 'EUR' });
    await send({ type: 'RENEWAL', id: 'c2', app_user_id: uid, product_id: 'monthly', price: 4.99, environment: 'SANDBOX' });
    const { results } = await db.prepare('SELECT event_id, amount, currency FROM partner_revenue_events').all();
    expect(results).toEqual([{ event_id: 'c1', amount: 5.4, currency: 'USD' }]);
  });

  it('records the purchase amount for the commercial-agreement meter', async () => {
    const res = await app.fetch(new Request('http://localhost/api/revenuecat/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: AUTH },
      body: JSON.stringify({
        event: { type: 'INITIAL_PURCHASE', app_user_id: uid, id: 'evt-1', product_id: 'supporter_monthly', price: 4.99, currency: 'USD' },
      }),
    }), env);
    expect(res.status).toBe(200);
    const row = await db.prepare('SELECT event_id, amount, currency, product_id FROM partner_revenue_events')
      .first<{ event_id: string; amount: number; currency: string; product_id: string }>();
    expect(row).toMatchObject({ event_id: 'evt-1', amount: 4.99, currency: 'USD', product_id: 'supporter_monthly' });
  });
});

describe('Core01 recognition validation route', () => {
  it('requires admin auth before probing the private backend', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn() as unknown as typeof fetch;
    try {
      const response = await app.fetch(new Request('https://example.com/api/scan/backend-health'), env as any);
      expect(response.status).toBe(401);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('lets an admin probe the optional private backend', async () => {
    const jwtSecret = 'test-secret-key-that-is-at-least-32-bytes-long';
    (env as any).SUPABASE_JWT_SECRET = jwtSecret;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).SUPABASE_ANON_KEY = 'supabase-anon-key-mock';
    (env as any).ADMIN_USER_ID = 'admin-user';
    (env as any).RECOGNITION_API_URL = 'https://recognition-api.bricksvault.app';
    (env as any).CF_ACCESS_CLIENT_ID = 'client-id';
    (env as any).CF_ACCESS_CLIENT_SECRET = 'client-secret';
    (env as any).RECOGNITION_ORIGIN_TOKEN = 'origin-token';
    const token = await createMockJWT('admin-user', jwtSecret);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      service: 'recognition-validation', version: 'validation-1.0.0',
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    try {
      const response = await app.fetch(new Request('https://example.com/api/scan/backend-health', {
        headers: { Authorization: `Bearer ${token}` },
      }), env as any);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        available: true, service: 'recognition-validation', version: 'validation-1.0.0',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
