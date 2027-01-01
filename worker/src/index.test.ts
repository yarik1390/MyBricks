/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { applyTestTables } from './test-schema';
import { openSecret, sealSecret } from './lib/token-crypto';
import { integrationReadiness } from './lib/config-readiness';
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { apiErrorHandler, app } from './index';
import { clearLlmRoutesCache } from './lib/llm-routing';

declare module 'cloudflare:test' {
  interface ProvidedEnv {
    DB: D1Database;
  }
}

let sharedAmbiguousCalls = 0;
let scanProviderCalls = 0;
let brickognizeFallbackAiCalls = 0;
let brickognizeAcceptedAiCalls = 0;

// Mock openai module completely
vi.mock('openai', () => {
  class MockOpenAI {
    chat = {
      completions: {
        create: vi.fn().mockImplementation((args: any) => {
          const userMessage = args?.messages?.find((m: any) => m.role === 'user')?.content;
          const promptText = typeof userMessage === 'string' ? userMessage : JSON.stringify(userMessage || '');
          const systemMessage = args?.messages?.find((m: any) => m.role === 'system')?.content;
          const systemText = typeof systemMessage === 'string' ? systemMessage : '';
          if (promptText.includes('data:image/x-shared-primary-empty')) sharedAmbiguousCalls += 1;
          if (promptText.includes('data:image/x-idempotency')) scanProviderCalls += 1;
          if (promptText.includes('YnJpY2tvZ25pemUtcm91dGUtZmFsbGJhY2s=')) brickognizeFallbackAiCalls += 1;
          if (promptText.includes('YnJpY2tvZ25pemUtcm91dGUtYWNjZXB0ZWQ=')) brickognizeAcceptedAiCalls += 1;
          const content = promptText.includes('Generate an eBay listing')
            ? JSON.stringify({
                title: 'LEGO 75192 Millennium Falcon - Star Wars UCS',
                description: 'Complete LEGO Star Wars UCS Millennium Falcon set with collector appeal.',
                suggested_price: 849,
                price_reasoning: 'Suggested near current market value with room for offers.',
              })
            : promptText.includes('data:image/x-non-lego')
            ? JSON.stringify({ image_class: 'not_lego', sets: [], minifigs: [] })
            // Shelf Snap prompt -> many sets, including one not in the catalog
            // (must be dropped by matching, not returned).
            : systemText.includes('COLLECTION on a shelf')
            // No image_class and one off-schema row, as real models answer:
            // neither may throw the rest of the shelf away.
            ? JSON.stringify({
                sets: [
                  { set_num: '75192', name: 'Millennium Falcon', theme: 'Star Wars', year: 2017, confidence: 'high', reasoning: 'UCS dish visible' },
                  { set_num: '10294', name: 'Titanic', theme: 'Icons', year: '2021', confidence: 'certain' },
                  { set_num: '10497', name: 'Galaxy Explorer', theme: 'Icons', year: 2022, confidence: 'medium', reasoning: 'Classic space colors' },
                  { set_num: '55555', name: 'Not A Real Set', theme: null, year: null, confidence: 'low', reasoning: 'Partial view' },
                ],
                minifigs: [],
              })
            : promptText.includes('data:image/x-non-lego')
            ? JSON.stringify({ image_class: 'not_lego', sets: [], minifigs: [] })
            : promptText.includes('data:image/x-shared-primary-empty') && sharedAmbiguousCalls === 1
            ? JSON.stringify({ image_class: 'uncertain', sets: [], minifigs: [] })
            : promptText.includes('data:image/x-ambiguous-empty')
            ? JSON.stringify({ image_class: 'uncertain', sets: [], minifigs: [] })
            : JSON.stringify({
                image_class: 'lego',
                sets: [{ set_num: '75192', name: 'Millennium Falcon', theme: 'Star Wars', year: 2017, confidence: 'high', reasoning: 'Visual match' }],
                minifigs: [],
              });
          return Promise.resolve({ choices: [{ message: { content } }] });
        })
      }
    };
  }
  return {
    default: MockOpenAI
  };
});

// Monkeypatch app.fetch to automatically supply a mock ExecutionContext
const originalAppFetch = app.fetch;
app.fetch = (request: any, env?: any, executionCtx?: any) => {
  const mockCtx = executionCtx || {
    waitUntil: (promise: Promise<any>) => {
      // Keep track of background tasks if needed, or just let them resolve
      promise.catch((err) => console.error('[mock-ctx] Error in background task:', err));
    },
    passThroughOnException: () => {},
  };
  return originalAppFetch(request, env, mockCtx);
};

async function createMockJWT(userId: string, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    sub: userId,
    role: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 3600,
  };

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

describe('Public health check', () => {
  it('returns static, non-cacheable status without authentication or bindings', async () => {
    const response = await app.fetch(new Request('https://example.com/healthz'), {} as any);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('keeps existing member routes protected', async () => {
    const response = await app.fetch(new Request('https://example.com/api/me'), {} as any);

    expect(response.status).toBe(401);
  });
});

describe('BrickVault API Worker Tests', () => {
  const JWT_SECRET = 'test-secret-at-least-32-chars-long-and-super-secure';
  let token: string;
  const testUserId = 'test-user-123';
  let db: D1Database;

  beforeEach(async () => {
    await applyTestTables((env as any).DB as D1Database, ['holding_copies', 'realized_sales']);
    sharedAmbiguousCalls = 0;
    brickognizeFallbackAiCalls = 0;
    brickognizeAcceptedAiCalls = 0;
    // Inject secrets/configs into env
    (env as any).SUPABASE_JWT_SECRET = JWT_SECRET;
    (env as any).SUPABASE_URL = 'https://supabase.mock.io';
    (env as any).SUPABASE_ANON_KEY = 'supabase-anon-key-mock';
    (env as any).GOOGLE_CLIENT_ID = 'google-client-id-mock';
    (env as any).GOOGLE_CLIENT_SECRET = 'google-client-secret-mock';
    (env as any).OPENAI_API_KEY = 'openai-api-key-mock';
    // Shared scans no longer use the paid OpenAI step or OpenRouter; the free
    // Groq step goes through the same mocked 'openai' client. OpenRouter stays
    // configured for the text workloads that still use it.
    (env as any).OPENROUTER_API_KEY = 'openrouter-api-key-mock';
    (env as any).GROQ_API_KEY = 'groq-api-key-mock';
    // Route-level Brickognize tests opt in explicitly. Keeping the rest of this
    // broad suite isolated avoids accidental calls to the public recognition API.
    (env as any).BRICKOGNIZE_ENABLED = '0';

    token = await createMockJWT(testUserId, JWT_SECRET);
    db = (env as any).DB;

    const sqls = [
      'DROP TABLE IF EXISTS oauth_sessions',
      'DROP TABLE IF EXISTS oauth_states',
      'DROP TABLE IF EXISTS user_collection',
      'DROP TABLE IF EXISTS lego_sets',
      'DROP TABLE IF EXISTS set_market_ext',
      'DROP TABLE IF EXISTS set_valuation_state',
      'DROP TABLE IF EXISTS rate_limits',
      'DROP TABLE IF EXISTS scan_quota_reservations',
      'DROP TABLE IF EXISTS scan_requests',
      'DROP TABLE IF EXISTS admin_audit_log',
      'DROP TABLE IF EXISTS admin_operation_claims',
      'DROP TABLE IF EXISTS wishlist_alerts',
      'DROP TABLE IF EXISTS upcoming_sets',
      'DROP TABLE IF EXISTS user_wishlist',
      'DROP TABLE IF EXISTS user_minifigs',
      'DROP TABLE IF EXISTS kids_badges',
      'DROP TABLE IF EXISTS user_prefs',
      'DROP TABLE IF EXISTS training_scan_photos',
      'DROP TABLE IF EXISTS set_value_history',
      'DROP TABLE IF EXISTS minifigs',

      `CREATE TABLE set_value_history (
        set_num TEXT NOT NULL,
        snapshot_date TEXT NOT NULL,
        current_value REAL,
        ebay_value REAL,
        bl_value REAL,
        PRIMARY KEY (set_num, snapshot_date)
      )`,

      `CREATE TABLE minifigs (
        fig_num TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        series TEXT,
        rarity TEXT DEFAULT 'common',
        current_value REAL,
        image_url TEXT,
        added_at TEXT,
        source TEXT,
        cached_at TEXT,
        year INTEGER,
        num_parts INTEGER,
        appears_in_sets INTEGER
      )`,

      `CREATE TABLE oauth_sessions (
        code TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,

      `CREATE TABLE oauth_states (
        state TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,

      `CREATE TABLE lego_sets (
        set_num TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        theme TEXT,
        year INTEGER,
        pieces INTEGER,
        minifigs INTEGER DEFAULT 0,
        retail_price REAL,
        current_value REAL,
        forecast_2y REAL,
        forecast_5y REAL,
        image_url TEXT,
        retired INTEGER DEFAULT 0,
        retirement_risk_score INTEGER,
        retirement_risk_updated_at TEXT,
        used_value REAL,
        ebay_value REAL,
        ebay_new_value REAL,
        ebay_used_value REAL,
        ebay_new_qty INTEGER,
        ebay_used_qty INTEGER,
        ebay_new_cached_at TEXT,
        ebay_used_cached_at TEXT,
        ebay_new_last_sold TEXT,
        ebay_used_last_sold TEXT,
        ebay_cached_at TEXT,
        bl_new_value REAL,
        bl_new_qty INTEGER,
        bl_used_qty INTEGER,
        bl_cached_at TEXT,
        be_cached_at TEXT,
        ebay_ask_value REAL,
        ebay_ask_qty INTEGER,
        ebay_ask_cached_at TEXT,
        upc TEXT,
        cached_at TEXT,
        valuation_method TEXT DEFAULT 'formula_bulk',
        valuation_expires_at TEXT,
        source TEXT,
        be_growth_12m REAL,
        be_value_new REAL,
        be_value_used REAL,
        be_forecast_2y REAL,
        be_forecast_5y REAL,
        be_retail REAL,
        bo_new_value REAL,
        bo_used_value REAL,
        bo_new_qty INTEGER,
        bo_used_qty INTEGER,
        bo_cached_at TEXT,
        blended_value REAL,
        blended_confidence TEXT, blended_low REAL, blended_high REAL,
        subtheme TEXT,
        bl_new_min REAL,
        bl_new_max REAL,
        bl_used_min REAL,
        bl_used_max REAL,
        lego_in_stock INTEGER,
        lego_retiring_soon INTEGER, lego_retiring_since TEXT,
        lego_availability TEXT,
        age_min INTEGER, age_max INTEGER, brickset_rating REAL, brickset_review_count INTEGER,
        retired_year INTEGER, lego_checked_at TEXT,
        brickinsights_rating INTEGER, brickinsights_review_count INTEGER, brickinsights_url TEXT, brickinsights_cached_at TEXT,
        brickset_msrp REAL, launch_date TEXT, exit_date TEXT, brickset_enriched_at TEXT,
        theme_group TEXT, category TEXT, brickset_tags TEXT,
        brickset_dimensions TEXT, packaging_type TEXT, instructions_count INTEGER, additional_image_count INTEGER,
        brickset_description TEXT, brickset_set_id INTEGER, brickset_image_urls TEXT, brickset_images_cached_at TEXT,
        deal_signal TEXT, deal_discount_pct REAL, deal_strong INTEGER, deal_cached_at TEXT,
        part_out_value REAL, part_out_coverage REAL, part_out_cached_at TEXT,
        pc_new_value REAL, pc_complete_value REAL, pc_id TEXT, pc_cached_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,

      `CREATE TABLE set_market_ext (
        set_num TEXT PRIMARY KEY,
        pc_loose_value REAL, pc_sales_volume INTEGER,
        pa_retail_value REAL, pa_lowest_offer REAL, pa_in_stock INTEGER,
        pa_best_merchant TEXT, pa_offer_count INTEGER, pa_market TEXT, pa_cached_at TEXT,
        stockx_ask REAL, stockx_cached_at TEXT, ebay_sold_attempted_at TEXT, ebay_used_attempted_at TEXT,
        bl_thin_value REAL, bl_thin_qty INTEGER, bl_ask_value REAL, bl_ask_qty INTEGER, bl_fallback_cached_at TEXT,
        model_value REAL, model_cached_at TEXT, bs_retail_alt REAL
      )`,

      `CREATE TABLE set_valuation_state (
        set_num TEXT NOT NULL, condition TEXT NOT NULL, completeness TEXT NOT NULL DEFAULT 'unknown', evidence_quality TEXT NOT NULL DEFAULT 'insufficient', fair_value REAL, low REAL, high REAL,
        liquidation_value REAL, confidence TEXT, confidence_score REAL, sample_count INTEGER,
        independent_family_count INTEGER, basis_json TEXT, flags_json TEXT, forecast_json TEXT,
        as_of TEXT, evidence_at TEXT, model_version TEXT, updated_at TEXT, PRIMARY KEY (set_num, condition)
      )`,

      `CREATE TABLE user_collection (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        set_num TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        condition TEXT NOT NULL,
        purchase_price REAL,
        notes TEXT,
        added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        purchased_at TEXT,
        deleted_at TEXT,
        last_modified TEXT DEFAULT CURRENT_TIMESTAMP,
        storage_location TEXT,
        acquisition_source TEXT,
        is_complete INTEGER DEFAULT 1,
        missing_pieces INTEGER DEFAULT 0,
        spike_alerted_at TEXT,
        custom_image_url TEXT,
        sold_price REAL, sold_at TEXT, sell_target REAL, sell_target_alerted_at TEXT, sold_fees REAL,
        UNIQUE(user_id, set_num)
      )`,

      `CREATE TABLE rate_limits (
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        window_start TEXT NOT NULL,
        hit_count INTEGER NOT NULL,
        PRIMARY KEY (user_id, endpoint, window_start)
      )`,

      `CREATE TABLE training_scan_photos (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, r2_key TEXT NOT NULL, predicted_set_num TEXT,
        confirmed_set_num TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), confirmed_at TEXT
      )`,

      `CREATE TABLE scan_requests (
        user_id TEXT NOT NULL,
        request_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'processing',
        response_json TEXT,
        quota_state TEXT NOT NULL DEFAULT 'none',
        quota_units INTEGER NOT NULL DEFAULT 0,
        quota_buckets_json TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, request_key)
      )`,

      `CREATE TABLE scan_quota_reservations (
        user_id TEXT NOT NULL,
        request_key TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        window_start TEXT NOT NULL,
        units INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'reserved',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, request_key, endpoint, window_start)
      )`,

      `CREATE TABLE admin_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        request_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        before_json TEXT,
        after_json TEXT,
        outcome TEXT NOT NULL,
        error_code TEXT,
        source_ip_hash TEXT
      )`,

      `CREATE TABLE admin_operation_claims (
        operation_key TEXT NOT NULL,
        action TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        result_json TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (actor_user_id, action, operation_key)
      )`,

      `CREATE TABLE user_wishlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        set_num TEXT NOT NULL,
        target_price REAL,
        notes TEXT,
        added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        alerted_at TEXT,
        acknowledged_at TEXT,
        notify_target INTEGER NOT NULL DEFAULT 1,
        notify_retiring INTEGER NOT NULL DEFAULT 1,
        notify_stock INTEGER NOT NULL DEFAULT 1,
        UNIQUE(user_id, set_num)
      )`,

      `CREATE TABLE wishlist_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        set_num TEXT NOT NULL,
        set_name TEXT,
        target_price REAL,
        current_value REAL,
        triggered_at TEXT DEFAULT CURRENT_TIMESTAMP,
        read_at TEXT,
        alert_type TEXT DEFAULT 'drop'
      )`,

      `CREATE TABLE upcoming_sets (
        set_num TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        price_usd REAL,
        availability TEXT,
        first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
        scraped_at TEXT
      )`,

      `CREATE TABLE user_minifigs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        fig_num TEXT NOT NULL,
        quantity INTEGER DEFAULT 1,
        condition TEXT NOT NULL DEFAULT 'unknown' CHECK(condition IN ('unknown','new','used_good','used_acceptable')),
        purchase_price REAL CHECK(purchase_price IS NULL OR (purchase_price >= 0 AND purchase_price <= 1.7976931348623157e308)),
        purchased_at DATE,
        notes TEXT CHECK(notes IS NULL OR length(notes) <= 2000),
        added_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, fig_num)
      )`,

      `CREATE TABLE user_prefs (
        user_id TEXT PRIMARY KEY,
        training_photos INTEGER DEFAULT 0,
        google_refresh_token TEXT,
        google_spreadsheet_id TEXT,
        handle TEXT, display_name TEXT, currency TEXT DEFAULT 'USD',
        notify_price_drops INTEGER DEFAULT 1, notify_weekly_digest INTEGER DEFAULT 0, is_public INTEGER NOT NULL DEFAULT 0,
        notify_sell_targets INTEGER, notify_big_moves INTEGER, notify_retiring INTEGER, notify_back_in_stock INTEGER,
        quiet_hours INTEGER DEFAULT 0, quiet_start INTEGER DEFAULT 22, quiet_end INTEGER DEFAULT 8, timezone TEXT,
        expose_public_value INTEGER NOT NULL DEFAULT 1,
        email TEXT, discord_webhook_url TEXT, brickset_user_hash TEXT, rebrickable_user_token TEXT,
        is_supporter INTEGER DEFAULT 0, supporter_since TEXT, stripe_customer_id TEXT,
        kids_pin_hash TEXT, kids_xp INTEGER NOT NULL DEFAULT 0, kids_level INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`,

      `CREATE TABLE IF NOT EXISTS kids_badges (
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, badge_slug TEXT NOT NULL,
        awarded_at TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, badge_slug)
      )`,

      `INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price)
       VALUES ('75192', 'Millennium Falcon', 'Star Wars', 2017, 7541, 849.99, 799.99)`
    ];

    for (const sql of sqls) {
      await db.prepare(sql).run();
    }
  });

  describe('CORS Headers', () => {
    it('sets allowed domains and headers dynamically', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/config', {
          method: 'OPTIONS',
          headers: {
            'Origin': 'http://localhost:3000',
            'Access-Control-Request-Headers': 'X-OpenAI-Key',
            'Access-Control-Request-Method': 'GET'
          }
        }),
        env
      );
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000');
      expect(res.headers.get('Access-Control-Allow-Headers')).toContain('X-OpenAI-Key');
    });

    it('reflects the bundled Capacitor origins', async () => {
      for (const origin of ['https://localhost', 'capacitor://localhost']) {
        const res = await app.fetch(
          new Request('http://localhost/api/config', { headers: { Origin: origin } }),
          env,
        );
        expect(res.headers.get('Access-Control-Allow-Origin')).toBe(origin);
      }
    });

    it('sets CORS headers on unhandled error responses', async () => {
      const original = console.error;
      console.error = () => {};
      try {
        const responseHeaders = new Headers();
        const res = await apiErrorHandler(
          new Error('boom'),
          {
            env,
            req: { header: (name: string) => name === 'Origin' ? 'http://localhost:3000' : undefined },
            header: (name: string, value: string) => responseHeaders.set(name, value),
            json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: responseHeaders }),
          } as any,
        );
        expect(res.status).toBe(500);
        expect(res.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000');
        await expect(res.json()).resolves.toEqual({ error: 'Internal server error' });
      } finally {
        console.error = original;
      }
    });

    it('does not set Access-Control-Allow-Origin on error responses for a rejected origin', async () => {
      const original = console.error;
      console.error = () => {};
      try {
        const responseHeaders = new Headers();
        const res = await apiErrorHandler(
          new Error('boom'),
          {
            env,
            req: { header: (name: string) => name === 'Origin' ? 'https://evil.example.com' : undefined },
            header: (name: string, value: string) => responseHeaders.set(name, value),
            json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: responseHeaders }),
          } as any,
        );
        expect(res.status).toBe(500);
        expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
      } finally {
        console.error = original;
      }
    });

    // Regression guard: every request header the front-end sends to the worker MUST
    // be in the CORS allowHeaders (worker/src/index.ts), or the browser preflight
    // silently blocks the whole cross-origin request (this is exactly what broke
    // photo scanning when cf-turnstile-token was added but not allow-listed).
    // When the front-end starts sending a NEW header, add it to BOTH index.ts's
    // allowHeaders AND this list.
    it('allow-lists every header the front-end sends (CORS preflight)', async () => {
      const REQUIRED_HEADERS = ['Content-Type', 'Authorization', 'X-Gemini-Key', 'X-OpenAI-Key', 'Idempotency-Key', 'X-Request-Id', 'cf-turnstile-token'];
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'OPTIONS',
          headers: {
            'Origin': 'https://brickvault-5ub.pages.dev',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': REQUIRED_HEADERS.join(','),
          },
        }),
        env,
      );
      const allowed = (res.headers.get('Access-Control-Allow-Headers') || '').toLowerCase();
      for (const h of REQUIRED_HEADERS) {
        expect(allowed).toContain(h.toLowerCase());
      }
    });

    it('falls back to the safe default origin when the request origin is not allowed', async () => {
      // A foreign site AND an arbitrary *.pages.dev project (a different Cloudflare
      // tenant) must NOT be reflected — only this project's own origins are.
      for (const origin of ['https://evil-hacker.com', 'https://someone-else.pages.dev']) {
        const res = await app.fetch(
          new Request('http://localhost/api/config', { headers: { Origin: origin } }),
          env,
        );
        expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://bricksvault.app');
      }
    });

    it("reflects this project's own Pages preview deployments", async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/config', {
          headers: { Origin: 'https://abc123.brickvault-5ub.pages.dev' },
        }),
        env,
      );
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://abc123.brickvault-5ub.pages.dev');
    });
  });

  describe('Public Config Setup Checklist', () => {
    it('returns public config setup status flags', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/config'),
        env
      );
      expect(res.status).toBe(200);
      const data = await res.json<any>();
      expect(data.supabase_url).toBe('https://supabase.mock.io');
      expect(data.status).toBeDefined();
      expect(data.status.d1).toBe(true);
      expect(data.status.google).toBe(true);
      expect(data.setup.google.configured).toBe(true);
    });

    it('does not expose the integration map or missing-secret names publicly', async () => {
      const res = await app.fetch(new Request('http://localhost/api/config'), env);
      const data = await res.json<any>();
      expect(Object.keys(data.status).sort()).toEqual(['brickeconomy', 'bricklink', 'd1', 'ebay', 'google', 'native_push']);
      expect(Object.keys(data.setup)).toEqual(['google']);
      expect(Object.keys(data.setup.google)).toEqual(['configured']);
      expect(JSON.stringify(data)).not.toMatch(/missing_secrets|recommended_action|openai|firecrawl|gemini/);
    });

    it('/api/geo returns the visitor country without caching it', async () => {
      const res = await app.fetch(new Request('http://localhost/api/geo', { headers: { 'CF-IPCountry': 'fr' } }), env);
      expect(res.status).toBe(200);
      expect(await res.json<any>()).toEqual({ country: 'FR' });
      expect(res.headers.get('Cache-Control')).toContain('no-store');
      const unknown = await app.fetch(new Request('http://localhost/api/geo', { headers: { 'CF-IPCountry': 'XX' } }), env);
      expect(await unknown.json<any>()).toEqual({ country: null });
    });

    it('omits Stripe from public readiness (Patreon is the public supporter flow)', async () => {
      const res = await app.fetch(new Request('http://localhost/api/config'), env);
      const data = await res.json<any>();
      expect(data.status).not.toHaveProperty('stripe');
    });

    it('reflects PATREON_URL when configured', async () => {
      (env as any).PATREON_URL = 'https://patreon.com/brickvault';
      const res = await app.fetch(new Request('http://localhost/api/config'), env);
      const data = await res.json<any>();
      expect(data.patreon_url).toBe('https://patreon.com/brickvault');
      delete (env as any).PATREON_URL;
    });

    it('explains which Google secrets are missing when Sheets sync is disabled', async () => {
      delete (env as any).GOOGLE_CLIENT_ID;
      delete (env as any).GOOGLE_CLIENT_SECRET;
      const data = integrationReadiness(env as any);
      expect(data.status.google).toBe(false);
      expect(data.setup.google.configured).toBe(false);
      expect(data.setup.google.missing_secrets).toEqual(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']);
      expect(data.setup.google.recommended_action).toContain('GitHub Actions secrets');
    });

    it('reports optional Gemini, email, and push setup readiness', async () => {
      delete (env as any).GEMINI_API_KEY;
      delete (env as any).RESEND_API_KEY;
      delete (env as any).VAPID_PUBLIC_KEY;
      delete (env as any).VAPID_PRIVATE_KEY;
      delete (env as any).VAPID_SUBJECT;
      const data = integrationReadiness(env as any);
      expect(data.status.gemini).toBe(false);
      expect(data.status.email).toBe(false);
      expect(data.status.push).toBe(false);
      expect(data.setup.gemini.recommended_action).toContain('GEMINI_API_KEY');
      expect(data.setup.email.recommended_action).toContain('RESEND_API_KEY');
      expect(data.setup.push.missing_secrets).toEqual(['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']);
    });
  });

  describe('Per-IP API rate limit', () => {
    const limiter = (success: boolean) => ({ limit: vi.fn(async () => ({ success })) });

    it('returns 429 once the signed-out ceiling is hit, keyed by client IP', async () => {
      const pub = limiter(false);
      const authed = limiter(true);
      const res = await app.fetch(
        new Request('http://localhost/api/config', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }),
        { ...env, PUBLIC_RATE_LIMITER: pub, API_RATE_LIMITER: authed } as any,
      );
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('60');
      expect(pub.limit).toHaveBeenCalledWith({ key: '203.0.113.9' });
      expect(authed.limit).not.toHaveBeenCalled();
    });

    it('uses the signed-in ceiling with Authorization and skips image thumbnails', async () => {
      const pub = limiter(false);
      const authed = limiter(true);
      const e = { ...env, PUBLIC_RATE_LIMITER: pub, API_RATE_LIMITER: authed } as any;
      const res = await app.fetch(
        new Request('http://localhost/api/config', { headers: { 'CF-Connecting-IP': '203.0.113.9', Authorization: 'Bearer x' } }),
        e,
      );
      expect(res.status).toBe(200);
      expect(authed.limit).toHaveBeenCalledTimes(1);
      await app.fetch(new Request('http://localhost/api/img?u=x', { headers: { 'CF-Connecting-IP': '203.0.113.9' } }), e);
      expect(pub.limit).not.toHaveBeenCalled();
    });
  });

  describe('JWT algorithm and 401 reasons', () => {
    const b64url = (json: any) => btoa(JSON.stringify(json)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    const meWith = (bearer: string) => app.fetch(
      new Request('http://localhost/api/me', { headers: { Authorization: `Bearer ${bearer}` } }), env,
    );
    const claims = { sub: 'attacker', role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 };

    it('rejects alg=none and other unlisted algs with one generic reason', async () => {
      for (const alg of ['none', 'PS256', 'HS512']) {
        const forged = `${b64url({ alg, typ: 'JWT' })}.${b64url(claims)}.`;
        const res = await meWith(forged);
        expect(res.status).toBe(401);
        const body = await res.json<{ reason: string }>();
        expect(body.reason).toBe('token rejected');
      }
    });

    it('does not reveal which check failed for a wrong signature', async () => {
      const wrong = await createMockJWT('attacker', 'a-completely-different-secret-value-xyz');
      const res = await meWith(wrong);
      expect(res.status).toBe(401);
      expect((await res.json<{ reason: string }>()).reason).toBe('token rejected');
    });

    it('keeps the expired and malformed reasons the app uses to refresh the session', async () => {
      const expired = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ ...claims, exp: 1 })}.x`;
      expect((await (await meWith(expired)).json<{ reason: string }>()).reason).toBe('expired token');
      expect((await (await meWith('not-a-jwt')).json<{ reason: string }>()).reason).toBe('invalid token');
    });
  });

  describe('Google OAuth Flow Security', () => {
    it('generates secure auth-init sessions and verifies state nonces', async () => {
      // 1. Initialize auth session
      const initRes = await app.fetch(
        new Request('http://localhost/api/google/auth-init', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`
          }
        }),
        env
      );
      expect(initRes.status).toBe(200);
      const initData = await initRes.json<{ code: string }>();
      expect(initData.code).toBeDefined();
      expect(initData.code.length).toBeGreaterThan(16);

      // Verify it was saved to DB
      const session = await db.prepare('SELECT user_id FROM oauth_sessions WHERE code = ?')
        .bind(initData.code)
        .first<{ user_id: string }>();
      expect(session?.user_id).toBe(testUserId);

      // 2. Access auth endpoint
      const authRes = await app.fetch(
        new Request(`http://localhost/api/google/auth?code=${initData.code}`),
        env
      );
      expect(authRes.status).toBe(302);
      const redirectLocation = authRes.headers.get('Location') || '';
      const redirectUrl = new URL(redirectLocation);
      expect(redirectUrl.host).toBe('accounts.google.com');
      const state = redirectUrl.searchParams.get('state') || '';
      expect(state).toBeDefined();

      // Verify the short-lived session code was deleted on first use
      const sessionAfter = await db.prepare('SELECT user_id FROM oauth_sessions WHERE code = ?')
        .bind(initData.code)
        .first<{ user_id: string }>();
      expect(sessionAfter).toBeNull();

      // Verify state was saved to DB
      const stateRecord = await db.prepare('SELECT user_id FROM oauth_states WHERE state = ?')
        .bind(state)
        .first<{ user_id: string }>();
      expect(stateRecord?.user_id).toBe(testUserId);

      // 3. Callback with the state
      // Mock global fetch for token exchange
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation((url) => {
        if (url === 'https://oauth2.googleapis.com/token') {
          return Promise.resolve(new Response(JSON.stringify({
            refresh_token: 'mock-refresh-token',
            access_token: 'mock-access-token'
          }), { status: 200 }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      });

      // Google's redirect does not link anything by itself: it hands the code
      // back to the signed-in app.
      const callbackRes = await app.fetch(
        new Request(`http://localhost/api/google/oauth?code=oauth-code-123&state=${state}`),
        env
      );
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get('Location')).toContain('google_sync=finish');
      const finishParams = new URLSearchParams((callbackRes.headers.get('Location') || '').split('?')[1] || '');
      expect(finishParams.get('gcode')).toBe('oauth-code-123');
      expect(finishParams.get('gstate')).toBe(state);
      const notYet = await db.prepare('SELECT google_refresh_token FROM user_prefs WHERE user_id = ?')
        .bind(testUserId).first<{ google_refresh_token: string | null }>();
      expect(notYet?.google_refresh_token ?? null).toBeNull();

      const completeRes = await app.fetch(
        new Request('http://localhost/api/google/oauth/complete', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'oauth-code-123', state }),
        }),
        env
      );
      expect(completeRes.status).toBe(200);

      // Stored encrypted, and it opens back to the original token.
      const stored = await db.prepare('SELECT google_refresh_token FROM user_prefs WHERE user_id = ?')
        .bind(testUserId).first<{ google_refresh_token: string }>();
      expect(stored?.google_refresh_token.startsWith('enc1:')).toBe(true);
      expect(stored?.google_refresh_token).not.toContain('mock-refresh-token');
      expect(await openSecret(env as any, stored!.google_refresh_token)).toBe('mock-refresh-token');

      // Verify state was deleted after use
      const stateAfter = await db.prepare('SELECT user_id FROM oauth_states WHERE state = ?')
        .bind(state)
        .first<{ user_id: string }>();
      expect(stateAfter).toBeNull();

      // Restore fetch
      globalThis.fetch = originalFetch;
    });

    it('refuses to link a Google connection started by another account', async () => {
      await db.prepare('INSERT INTO oauth_states (state, user_id, expires_at) VALUES (?, ?, ?)')
        .bind('attacker-state', 'attacker-user', Math.floor(Date.now() / 1000) + 600).run();
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ refresh_token: 'victim-token' }), { status: 200 }));
      globalThis.fetch = fetchSpy;
      try {
        const res = await app.fetch(
          new Request('http://localhost/api/google/oauth/complete', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: 'victim-code', state: 'attacker-state' }),
          }),
          env
        );
        expect(res.status).toBe(403);
        expect(fetchSpy).not.toHaveBeenCalled();
        const rows = await db.prepare("SELECT COUNT(*) AS n FROM user_prefs WHERE google_refresh_token IS NOT NULL").first<{ n: number }>();
        expect(rows?.n).toBe(0);
        const burnt = await db.prepare("SELECT state FROM oauth_states WHERE state = 'attacker-state'").first();
        expect(burnt).toBeNull();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('reads legacy plain-text refresh tokens unchanged', async () => {
      expect(await openSecret(env as any, 'plain-old-token')).toBe('plain-old-token');
      const sealed = await sealSecret(env as any, 'x');
      expect(sealed).not.toBe(await sealSecret(env as any, 'x'));
    });

    it('rejects duplicate or invalid state nonces', async () => {
      const callbackRes = await app.fetch(
        new Request(`http://localhost/api/google/oauth?code=oauth-code-123&state=invalid-or-reused-state`),
        env
      );
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get('Location')).toContain('google_sync=error');
    });
  });

  describe('Rate Limiting & OpenAI BYOK', () => {
    it('bypasses rate limit if X-OpenAI-Key header is present', async () => {
      // Mock OpenAI API Response
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation((url) => {
        if (url.toString().includes('openai.com')) {
          return Promise.resolve(new Response(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  sets: [{ set_num: '75192', name: 'Millennium Falcon', confidence: 'high', reasoning: 'Visual match' }]
                })
              }
            }]
          }), { status: 200 }));
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      });

      // Hit scan identify with X-OpenAI-Key
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-OpenAI-Key': 'user-provided-key',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
        }),
        env
      );

      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean }>();
      expect(data.identified).toBe(true);

      // Verify no rate limit hits were recorded in the database
      const rateLimitHits = await db.prepare('SELECT COUNT(*) as count FROM rate_limits').first<{ count: number }>();
      expect(rateLimitHits?.count).toBe(0);

      globalThis.fetch = originalFetch;
    });

    it('shelf mode returns every catalog-matched set from one photo', async () => {
      await db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price)
        VALUES ('10497', 'Galaxy Explorer', 'Icons', 2022, 1254, 120, 99.99)`).run();

      // BYOK OpenAI goes through the mocked 'openai' module, whose shelf branch
      // returns three described sets — one of which (55555) is not in the
      // catalog and must be dropped by matching.
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-OpenAI-Key': 'user-provided-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode: 'shelf', image: 'data:image/png;base64,mock' }),
        }),
        env
      );

      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean; sets: Array<{ set_num: string; match_confidence?: string }> }>();
      expect(data.identified).toBe(true);
      const nums = data.sets.map(s => s.set_num);
      expect(nums).toContain('75192');
      expect(nums).toContain('10497');
      expect(nums).not.toContain('55555');
      // Per-set AI identification confidence survives the catalog match under
      // its own key (enrichSetRecord overwrites `confidence` with PRICING
      // confidence); the shelf checklist UI shows it per row.
      expect(data.sets.find(s => s.set_num === '10497')?.match_confidence).toBe('medium');
    });

    it('returns friendly copy promptly when a scan is definitely not LEGO', async () => {
      const started = Date.now();
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-OpenAI-Key': 'user-provided-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/x-non-lego;base64,mock' }),
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(1_000);
      await expect(res.json()).resolves.toMatchObject({
        identified: false,
        reason: 'not_lego',
        reasoning: "Plot twist: that doesn't look like a LEGO set. Try pointing me at some bricks!",
      });
    });

    it('does not classify an ambiguous empty response as not LEGO', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-OpenAI-Key': 'user-provided-key',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/x-ambiguous-empty;base64,mock' }),
        }),
        env,
      );

      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean; reasoning: string; reason?: string }>();
      expect(data).toMatchObject({
        identified: false,
        reasoning: 'The AI could not confidently classify this photo. Please try a clearer image.',
      });
      expect(data.reason).not.toBe('not_lego');
    });

    it('does not label an uncertain empty shared response as non-LEGO', async () => {
      // One free step only, so the single uncertain-empty answer ends the cascade.
      await db.prepare(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)`).run();
      await db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES ('llm_routing', ?)`)
        .bind(JSON.stringify({ scan: [{ provider: 'openrouter', model: 'google/gemma-4-31b-it:free', enabled: true }] })).run();
      clearLlmRoutesCache();
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/x-shared-primary-empty;base64,mock' }),
        }),
        env,
      );

      expect(res.status).toBe(503);
      const data = await res.json<{ identified: boolean; reason?: string }>();
      expect(sharedAmbiguousCalls).toBeGreaterThan(0);
      expect(data.reason).toBe('provider_unavailable');
      expect(data.reason).not.toBe('not_lego');
      await db.prepare(`DELETE FROM app_settings WHERE key='llm_routing'`).run();
      clearLlmRoutesCache();
    });

    it('rejects unknown scan modes', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'bogus', image: 'data:image/png;base64,mock' }),
        }),
        env
      );
      expect(res.status).toBe(400);
    });

    it('applies rate limit if X-OpenAI-Key header is missing', async () => {
      // Free users are capped per UTC day — seed today's bucket at the limit.
      const windowStart = new Date();
      windowStart.setUTCHours(0, 0, 0, 0);
      const ws = windowStart.toISOString();

      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_image', ?, 20)
      `).bind(testUserId, ws).run();

      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
        }),
        env
      );

      expect(res.status).toBe(429);
      const data = await res.json<{ error: string }>();
      expect(data.error).toContain('Rate limit: 20 scan units per day');
    });

    it('allows the 20th shared photo scan and blocks the 21st', async () => {
      // Free tier: 20 units per UTC day. Seed today's bucket at 19 so the next
      // single-photo scan is the 20th unit (allowed) and the one after is blocked.
      const windowStart = new Date();
      windowStart.setUTCHours(0, 0, 0, 0);
      const ws = windowStart.toISOString();

      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_image', ?, 19)
      `).bind(testUserId, ws).run();

      const first = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
        }),
        env
      );
      expect(first.status).toBe(200);
      expect((await first.json<{ identified: boolean }>()).identified).toBe(true);

      const second = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
        }),
        env
      );
      expect(second.status).toBe(429);
    });

    it('does not charge barcode scans against the shared AI quota', async () => {
      const windowStart = new Date();
      windowStart.setUTCHours(0, 0, 0, 0);
      const ws = windowStart.toISOString();
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_image', ?, 20)
      `).bind(testUserId, ws).run();
      await db.prepare(`UPDATE lego_sets SET upc='0673419280310' WHERE set_num='75192'`).run();

      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'barcode', barcode: '0673419280310' }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ identified: true });
      const row = await db.prepare(
        `SELECT hit_count FROM rate_limits WHERE user_id=? AND endpoint='scan_image' AND window_start=?`,
      ).bind(testUserId, ws).first<{ hit_count: number }>();
      expect(row?.hit_count).toBe(20);
    });

    const shelfRequest = (image = 'data:image/png;base64,mock') => app.fetch(
      new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'shelf', image }),
      }),
      env,
    );
    const monthStart = () => {
      const now = new Date();
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    };
    const consumed = async (endpoint: string) => (await db.prepare(`
      SELECT COALESCE(SUM(units), 0) AS used FROM scan_quota_reservations
      WHERE user_id=? AND endpoint=? AND state='consumed'
    `).bind(testUserId, endpoint).first<{ used: number }>())?.used ?? 0;

    it('charges a free Shelf Snap to the monthly allowance, not the photo bucket', async () => {
      const windowStart = new Date();
      windowStart.setUTCHours(0, 0, 0, 0);
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_image', ?, 20)
      `).bind(testUserId, windowStart.toISOString()).run();

      const allowed = await shelfRequest();
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toMatchObject({
        identified: true,
        quota: { used: 1, limit: 3, remaining: 2, period: 'month', pro: false },
      });
      expect(await consumed('scan_shelf_month')).toBe(1);
      expect(await consumed('scan_shelf')).toBe(1);
      expect(await consumed('scan_image')).toBe(0);
    });

    it('blocks the 4th free Shelf Snap in a month with the Pro upsell reason', async () => {
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_shelf_month', ?, 3)
      `).bind(testUserId, monthStart()).run();

      const blocked = await shelfRequest();
      expect(blocked.status).toBe(429);
      expect(await blocked.json()).toMatchObject({
        reason: 'shelf_pro',
        quota: { remaining: 0, limit: 3, period: 'month', pro: false },
      });
      // Nothing is held when a bucket blocks.
      expect(await consumed('scan_shelf')).toBe(0);
      const held = await db.prepare(`SELECT COUNT(*) AS n FROM scan_quota_reservations WHERE state IN ('reserved', 'consumed')`).first<{ n: number }>();
      expect(held?.n).toBe(0);
    });

    it('gives the free monthly shelf scan back when nothing was found', async () => {
      const miss = await shelfRequest('data:image/x-non-lego;base64,mock');
      expect(miss.status).toBe(200);
      expect(await miss.json()).toMatchObject({
        identified: false,
        quota: { used: 0, remaining: 3, period: 'month' },
      });
      expect(await consumed('scan_shelf_month')).toBe(0);
      expect(await consumed('scan_shelf')).toBe(1);
    });

    it('lets Pro members shelf scan past the free monthly allowance and raises their photo cap', async () => {
      await db.prepare(`INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)`).bind(testUserId).run();
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_shelf_month', ?, 3), (?, 'scan_image', ?, 20)
      `).bind(testUserId, monthStart(), testUserId, dayStart.toISOString()).run();

      const shelf = await shelfRequest();
      expect(shelf.status).toBe(200);
      expect(await shelf.json()).toMatchObject({ quota: { limit: 20, period: 'day', pro: true } });

      const photo = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' }),
        }),
        env,
      );
      expect(photo.status).toBe(200);
    });

    it('caps Pro Shelf Snap at 20 a day', async () => {
      await db.prepare(`INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)`).bind(testUserId).run();
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_shelf', ?, 20)
      `).bind(testUserId, dayStart.toISOString()).run();
      const blocked = await shelfRequest();
      expect(blocked.status).toBe(429);
      expect(await blocked.json()).toMatchObject({ reason: 'shelf_daily_limit', error: expect.stringContaining('20 shelf scans per day') });
    });

    it('atomically admits only one concurrent free Shelf Snap for the last monthly scan', async () => {
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_shelf_month', ?, 2)
      `).bind(testUserId, monthStart()).run();
      const responses = await Promise.all([shelfRequest(), shelfRequest()]);
      expect(responses.map(response => response.status).sort()).toEqual([200, 429]);
      expect(await consumed('scan_shelf_month')).toBe(1);
    });

    it('reports the remaining allowance on GET /api/scan/quota', async () => {
      await db.prepare(`
        INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
        VALUES (?, 'scan_shelf_month', ?, 1)
      `).bind(testUserId, monthStart()).run();
      const res = await app.fetch(
        new Request('http://localhost/api/scan/quota', { headers: { 'Authorization': `Bearer ${token}` } }),
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        pro: false,
        photo: { used: 0, limit: 20, remaining: 20, period: 'day' },
        shelf: { used: 1, limit: 3, remaining: 2, period: 'month' },
        ai_trial: { started_at: null, ends_at: null, active: true, days_left: 14 },
      });
      const anon = await app.fetch(new Request('http://localhost/api/scan/quota'), env);
      expect(anon.status).toBe(401);
    });
  });

  describe('Input Validation & Safe Operations', () => {
    it('rejects invalid inputs on collection add/update', async () => {
      // 1. Negative quantity
      let res = await app.fetch(
        new Request('http://localhost/api/collection', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ set_num: '75192', quantity: -5 })
        }),
        env
      );
      expect(res.status).toBe(400);
      expect((await res.json<{ error: string }>()).error).toContain('Quantity must be an integer');

      // 2. Negative purchase price
      res = await app.fetch(
        new Request('http://localhost/api/collection', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ set_num: '75192', purchase_price: -100 })
        }),
        env
      );
      expect(res.status).toBe(400);
      expect((await res.json<{ error: string }>()).error).toContain('Purchase price must be a number');

      // 3. Invalid condition
      res = await app.fetch(
        new Request('http://localhost/api/collection', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ set_num: '75192', condition: 'trash' })
        }),
        env
      );
      expect(res.status).toBe(400);
      expect((await res.json<{ error: string }>()).error).toContain('Invalid condition');

      // 4. Invalid purchased_at format
      res = await app.fetch(
        new Request('http://localhost/api/collection', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ set_num: '75192', purchased_at: '2026/06/05' })
        }),
        env
      );
      expect(res.status).toBe(400);
      expect((await res.json<{ error: string }>()).error).toContain('Purchased at must be a valid YYYY-MM-DD');
    });

    it('rejects invalid inputs on wishlist add', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/wishlist', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ set_num: '75192', target_price: -10 })
        }),
        env
      );
      expect(res.status).toBe(400);
      expect((await res.json<{ error: string }>()).error).toContain('Target price must be a number');
    });

    it('returns the same canonical sealed value from wishlist and set detail', async () => {
      (env as any).PRICING_V3_READ_PERCENT = '100';
      await db.batch([
        db.prepare(`INSERT INTO user_wishlist (user_id, set_num, target_price, notes)
          VALUES (?, '75192', 700, 'keep target separate')`).bind(testUserId),
        db.prepare(`INSERT INTO set_valuation_state
          (set_num, condition, fair_value, low, high, liquidation_value, confidence,
           confidence_score, sample_count, independent_family_count, basis_json,
           flags_json, forecast_json, as_of, model_version)
          VALUES ('75192', 'new_sealed', 912.34, 880, 940, 730, 'high',
                  91, 12, 3, '[]', '[]', NULL, '2026-09-01', 'v3')`),
      ]);

      const headers = { Authorization: `Bearer ${token}` };
      const [wishlistRes, detailRes] = await Promise.all([
        app.fetch(new Request('http://localhost/api/wishlist', { headers }), env),
        app.fetch(new Request('http://localhost/api/sets/75192', { headers }), env),
      ]);

      expect(wishlistRes.status).toBe(200);
      expect(detailRes.status).toBe(200);
      const wishlistBody = await wishlistRes.json<{ wishlist: Array<Record<string, any>> }>();
      const detailBody = await detailRes.json<{ set: Record<string, any> }>();
      const item = wishlistBody.wishlist[0];
      expect(item.valuation.read_enabled).toBe(true);
      expect(item.valuation.new.fair_value).toBe(detailBody.set.valuation.new.fair_value);
      expect(item.market_value).toBe(detailBody.set.market_value);
      expect(item.target_price).toBe(700);
    });
  });

  describe('ETag Correctness & Collection Cache', () => {
    it('returns 200 with new ETag, then 304 on matching ETag', async () => {
      // 1. Initial collection list
      const res1 = await app.fetch(
        new Request('http://localhost/api/collection', {
          headers: { 'Authorization': `Bearer ${token}` }
        }),
        env
      );
      expect(res1.status).toBe(200);
      const etag1 = res1.headers.get('ETag') || '';
      expect(etag1).toBeDefined();

      // 2. Fetch with If-None-Match matching etag1
      const res2 = await app.fetch(
        new Request('http://localhost/api/collection', {
          headers: {
            'Authorization': `Bearer ${token}`,
            'If-None-Match': etag1
          }
        }),
        env
      );
      expect(res2.status).toBe(304);

      // 3. Add item to collection
      const addRes = await app.fetch(
        new Request('http://localhost/api/collection', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ set_num: '75192', quantity: 1, condition: 'new', purchase_price: 799.99 })
        }),
        env
      );
      expect(addRes.status).toBe(201);

      // 4. Fetch list again, ETag should be different and status should be 200
      const res3 = await app.fetch(
        new Request('http://localhost/api/collection', {
          headers: { 'Authorization': `Bearer ${token}` }
        }),
        env
      );
      expect(res3.status).toBe(200);
      const etag2 = res3.headers.get('ETag') || '';
      expect(etag2).not.toBe(etag1);

      // 5. Fetch again with etag2, should be 304
      const res4 = await app.fetch(
        new Request('http://localhost/api/collection', {
          headers: {
            'Authorization': `Bearer ${token}`,
            'If-None-Match': etag2
          }
        }),
        env
      );
      expect(res4.status).toBe(304);

      // 6. Patch/update item (older item cached state changes)
      const collItem = (await addRes.json<{ item: { id: number } }>()).item;
      const patchRes = await app.fetch(
        new Request(`http://localhost/api/collection/${collItem.id}`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ quantity: 2 })
        }),
        env
      );
      expect(patchRes.status).toBe(200);

      // Manually increment last_modified in the database to simulate elapsed time since tests run in milliseconds
      await db.prepare("UPDATE user_collection SET last_modified = datetime('now', '+5 seconds') WHERE id = ?").bind(collItem.id).run();

      // 7. Fetch list again, ETag must be different because last_modified was updated
      const res5 = await app.fetch(
        new Request('http://localhost/api/collection', {
          headers: { 'Authorization': `Bearer ${token}` }
        }),
        env
      );
      expect(res5.status).toBe(200);
      const etag3 = res5.headers.get('ETag') || '';
      expect(etag3).not.toBe(etag2);
    });
    it('stores a sell target, rejects invalid ones, and re-arms its alert', async () => {
      const addRes = await app.fetch(new Request('http://localhost/api/collection', {
        method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ set_num: '75192', quantity: 1 }),
      }), env);
      const { item } = await addRes.json<{ item: { id: number } }>();
      await db.prepare(`UPDATE user_collection SET sell_target_alerted_at = datetime('now') WHERE id = ?`).bind(item.id).run();
      const patch = (body: unknown) => app.fetch(new Request(`http://localhost/api/collection/${item.id}`, {
        method: 'PATCH', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }), env);
      expect((await patch({ sell_target: -5 })).status).toBe(400);
      expect((await patch({ sell_target: 'lots' })).status).toBe(400);
      const ok = await patch({ sell_target: 1000 });
      expect(ok.status).toBe(200);
      const row = await db.prepare('SELECT sell_target, sell_target_alerted_at FROM user_collection WHERE id = ?').bind(item.id).first<{ sell_target: number; sell_target_alerted_at: string | null }>();
      expect(row).toEqual({ sell_target: 1000, sell_target_alerted_at: null });
      expect((await patch({ sell_target: null })).status).toBe(200);
      const cleared = await db.prepare('SELECT sell_target FROM user_collection WHERE id = ?').bind(item.id).first<{ sell_target: number | null }>();
      expect(cleared!.sell_target).toBeNull();
    });

    it('records sale fees and rejects fees at or above the price', async () => {
      await app.fetch(new Request('http://localhost/api/collection', {
        method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ set_num: '75192', quantity: 1 }),
      }), env);
      const sell = (body: unknown) => app.fetch(new Request('http://localhost/api/collection/sell', {
        method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }), env);
      expect((await sell({ set_num: '75192', sold_price: 100, sold_fees: 100 })).status).toBe(400);
      const res = await sell({ set_num: '75192', sold_price: 920, sold_fees: 120, sold_at: '2026-09-20' });
      expect(res.status).toBe(200);
      const row = await db.prepare(`SELECT sold_price, sold_fees, sold_at FROM user_collection WHERE set_num = '75192' ORDER BY id DESC LIMIT 1`).first<{ sold_price: number; sold_fees: number; sold_at: string }>();
      expect(row).toEqual({ sold_price: 920, sold_fees: 120, sold_at: '2026-09-20' });
    });
  });

  describe('Scanner — barcode mode', () => {
    it('returns match for known EAN-13 barcode', async () => {
      // Set upc on the existing seed row
      await db.prepare(`UPDATE lego_sets SET upc='0673419280310' WHERE set_num='75192'`).run();
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'barcode', barcode: '0673419280310' })
        }),
        env
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean; confidence: string }>();
      expect(data.identified).toBe(true);
      expect(data.confidence).toBe('high');
    });

    it('converts UPC-A to EAN-13 for lookup', async () => {
      await db.prepare(`UPDATE lego_sets SET upc='0673419280310' WHERE set_num='75192'`).run();
      // 12-digit UPC-A — scanner should prepend '0' and find the match
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'barcode', barcode: '673419280310' })
        }),
        env
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean }>();
      expect(data.identified).toBe(true);
    });

    it('returns identified:false for unknown barcode', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'barcode', barcode: '0000000000000' })
        }),
        env
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean; reasoning: string }>();
      expect(data.identified).toBe(false);
      expect(data.reasoning).toContain('Try a photo scan');
    });

    it('returns 400 when barcode field is missing', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'barcode' })
        }),
        env
      );
      expect(res.status).toBe(400);
    });
  });

  describe('Scanner — image mode', () => {
    it('returns 413 when image exceeds size limit', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'image', image: 'x'.repeat(2_100_000) })
        }),
        env
      );
      expect(res.status).toBe(413);
    });

    it('returns 400 when mode is invalid', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'unknown', image: 'data:image/png;base64,abc' })
        }),
        env
      );
      expect(res.status).toBe(400);
    });

    it('requires Turnstile for shared web scans when configured', async () => {
      const previous = (env as any).TURNSTILE_SECRET_KEY;
      (env as any).TURNSTILE_SECRET_KEY = 'turnstile-test-secret';
      try {
        const res = await app.fetch(
          new Request('http://localhost/api/scan/identify', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
          }),
          env
        );
        expect(res.status).toBe(403);
      } finally {
        (env as any).TURNSTILE_SECRET_KEY = previous;
      }
    });

    it('uses the authenticated per-user quota instead of Turnstile in Android', async () => {
      const previous = (env as any).TURNSTILE_SECRET_KEY;
      (env as any).TURNSTILE_SECRET_KEY = 'turnstile-test-secret';
      try {
        const res = await app.fetch(
          new Request('http://localhost/api/scan/identify', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json',
              'X-Brickvault-Platform': 'android',
            },
            body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
          }),
          env
        );
        expect(res.status).toBe(200);
        const data = await res.json<{ identified: boolean }>();
        expect(data.identified).toBe(true);
      } finally {
        (env as any).TURNSTILE_SECRET_KEY = previous;
      }
    });

    it('accepts one exact local OCR catalog match and skips Brickognize/AI', async () => {
      const previousFetch = globalThis.fetch;
      let brickognizeCalls = 0;
      (env as any).BRICKOGNIZE_ENABLED = 'true';
      (env as any).BRICKOGNIZE_URL = 'https://brickognize.local/predict';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('brickognize.local')) {
          brickognizeCalls += 1;
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return previousFetch(input, init);
      }) as typeof fetch;
      try {
        const res = await app.fetch(
          new Request('http://localhost/api/scan/identify', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Idempotency-Key': 'local-ocr-accepted-0001',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              mode: 'image',
              image: 'data:image/x-local-ocr;base64,mock',
              ocr_candidates: ['75192'], // exactly what collectOcrCandidates() emits
            }),
          }),
          env,
        );
        expect(res.status).toBe(200);
        const data = await res.json<{
          identified: boolean;
          model: string;
          source: string;
          sets: Array<{ set_num: string }>;
          local_recognition?: { outcome: string; method: string; set_num: string };
          timings?: Array<{ provider: string; outcome: string }>;
        }>();
        expect(data.identified).toBe(true);
        expect(data.model).toBe('ocr/set-number');
        expect(data.source).toBe('local-ocr');
        expect(data.sets[0]?.set_num).toBe('75192');
        expect(data.local_recognition).toEqual({ outcome: 'identified', method: 'ocr', set_num: '75192' });
        expect(data.timings?.[0]).toMatchObject({ provider: 'local-ocr', outcome: 'accepted' });
        expect(brickognizeCalls).toBe(0);
        expect(brickognizeAcceptedAiCalls).toBe(0);
        // A free on-device OCR hit must not use up a photo scan.
        const reserved = await db.prepare(
          "SELECT COUNT(*) AS n FROM scan_quota_reservations WHERE request_key='local-ocr-accepted-0001'",
        ).first<{ n: number }>();
        expect(reserved?.n).toBe(0);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    it('accepts an unlabelled box-front number backed by the piece count, at no quota cost', async () => {
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Idempotency-Key': 'local-ocr-boxfront-0001',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            mode: 'image',
            image: 'data:image/x-local-ocr-boxfront;base64,mock',
            ocr_lines: ['LEGO', 'STAR WARS', '75192', '7541 pcs/pzs', '18+', '\u00a9 2017 The LEGO Group'],
          }),
        }),
        env,
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ source: string; sets: Array<{ set_num: string }>; timings?: Array<{ provider: string; model: string }> }>();
      expect(data.source).toBe('local-ocr');
      expect(data.sets[0]?.set_num).toBe('75192');
      expect(data.timings?.[0]).toMatchObject({ provider: 'local-ocr', model: 'box-front' });
      const reserved = await db.prepare(
        "SELECT COUNT(*) AS n FROM scan_quota_reservations WHERE request_key='local-ocr-boxfront-0001'",
      ).first<{ n: number }>();
      expect(reserved?.n).toBe(0);
    });

    it('falls through when local OCR candidates map to multiple catalog sets', async () => {
      const previousFetch = globalThis.fetch;
      const previousTurnstile = (env as any).TURNSTILE_SECRET_KEY;
      await db.prepare(`INSERT INTO lego_sets (set_num, name, theme, year, pieces, current_value, retail_price)
        VALUES ('75192-1', 'Millennium Falcon Variant', 'Star Wars', 2017, 7541, 849.99, 799.99)`).run();
      (env as any).TURNSTILE_SECRET_KEY = undefined;
      (env as any).BRICKOGNIZE_ENABLED = 'true';
      try {
        const res = await app.fetch(
          new Request('http://localhost/api/scan/identify', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mode: 'image',
              image: 'data:image/x-brickognize-route-fallback;base64,YnJpY2tvZ25pemUtcm91dGUtZmFsbGJhY2s=',
              ocr_candidates: ['75192'], // real client token; both catalog variants present
            }),
          }),
          env,
        );
        expect(res.status).toBe(200);
        const data = await res.json<{ source?: string; model?: string }>();
        expect(data.source).not.toBe('local-ocr');
        expect(data.model).not.toBe('ocr/set-number');
        expect(brickognizeFallbackAiCalls).toBeGreaterThan(0);
      } finally {
        globalThis.fetch = previousFetch;
        (env as any).TURNSTILE_SECRET_KEY = previousTurnstile;
        await db.prepare("DELETE FROM lego_sets WHERE set_num='75192-1'").run();
      }
    });

    it('accepts a catalog-mapped Brickognize result after quota reservation and replays it without AI', async () => {
      const previousFetch = globalThis.fetch;
      (env as any).BRICKOGNIZE_ENABLED = '1';
      const requestKey = 'brickognize-route-accepted-0001';
      let brickognizeCalls = 0;
      globalThis.fetch = vi.fn().mockImplementation((url: RequestInfo | URL) => {
        if (url.toString().includes('api.brickognize.com')) {
          brickognizeCalls += 1;
          return Promise.resolve(new Response(JSON.stringify({
            items: [
              { id: '75192', name: 'Millennium Falcon', type: 'set', score: 0.96 },
              { id: '75257', name: 'Millennium Falcon', type: 'set', score: 0.40 },
            ],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return previousFetch(url);
      });

      const makeRequest = () => new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Idempotency-Key': requestKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,YnJpY2tvZ25pemUtcm91dGUtYWNjZXB0ZWQ=' }),
      });

      try {
        const first = await app.fetch(makeRequest(), env);
        const second = await app.fetch(makeRequest(), env);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        const data = await first.json<{ identified: boolean; model: string; sets: Array<{ set_num: string }>; diag?: { timings: unknown[] } }>();
        expect(data.identified).toBe(true);
        expect(data.model).toBe('brickognize/sets-v1');
        expect(data.sets[0]?.set_num).toBe('75192');
        expect(data.diag?.timings).toHaveLength(1);
        expect(brickognizeCalls).toBe(1);
        expect(brickognizeAcceptedAiCalls).toBe(0);

        const ledger = await db.prepare(
          `SELECT status, quota_state FROM scan_requests WHERE user_id=? AND request_key=?`,
        ).bind(testUserId, requestKey).first<{ status: string; quota_state: string }>();
        expect(ledger).toEqual({ status: 'completed', quota_state: 'consumed' });
        const reservations = await db.prepare(`
          SELECT state, COUNT(*) AS count FROM scan_quota_reservations
          WHERE user_id=? AND request_key=? GROUP BY state
        `).bind(testUserId, requestKey).all<{ state: string; count: number }>();
        expect(reservations.results).toEqual([{ state: 'consumed', count: 1 }]);
      } finally {
        globalThis.fetch = previousFetch;
        (env as any).BRICKOGNIZE_ENABLED = '0';
      }
    });

    it('falls back to AI when Brickognize is ambiguous', async () => {
      const previousFetch = globalThis.fetch;
      (env as any).BRICKOGNIZE_ENABLED = '1';
      let brickognizeCalls = 0;
      globalThis.fetch = vi.fn().mockImplementation((url: RequestInfo | URL) => {
        if (url.toString().includes('api.brickognize.com')) {
          brickognizeCalls += 1;
          return Promise.resolve(new Response(JSON.stringify({
            items: [
              { id: '75192', name: 'Millennium Falcon', type: 'set', score: 0.84 },
              { id: '75257', name: 'Millennium Falcon', type: 'set', score: 0.80 },
            ],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return previousFetch(url);
      });

      try {
        const res = await app.fetch(
          new Request('http://localhost/api/scan/identify', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,YnJpY2tvZ25pemUtcm91dGUtZmFsbGJhY2s=' }),
          }),
          env,
        );
        expect(res.status).toBe(200);
        const data = await res.json<{ identified: boolean; model: string }>();
        expect(data.identified).toBe(true);
        expect(data.model).not.toContain('brickognize');
        expect(brickognizeCalls).toBe(1);
        expect(brickognizeFallbackAiCalls).toBe(1);
      } finally {
        globalThis.fetch = previousFetch;
        (env as any).BRICKOGNIZE_ENABLED = '0';
      }
    });

    it('lets the SigLIP second opinion settle an ambiguous Brickognize answer', async () => {
      const previousFetch = globalThis.fetch;
      (env as any).BRICKOGNIZE_ENABLED = '1';
      await db.prepare(`INSERT OR IGNORE INTO lego_sets (set_num, name, year, theme, pieces) VALUES ('75257-1', 'Millennium Falcon', 2019, 'Star Wars', 1351)`).run();
      const unit = (i: number) => { const v = Array(768).fill(0); v[i] = 1; return v; };
      globalThis.fetch = vi.fn().mockImplementation((url: RequestInfo | URL) => {
        if (url.toString().includes('api.brickognize.com')) {
          return Promise.resolve(new Response(JSON.stringify({
            items: [
              { id: '75192', name: 'Millennium Falcon', type: 'set', score: 0.58 },
              { id: '75257', name: 'Millennium Falcon', type: 'set', score: 0.55 },
            ],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return previousFetch(url);
      });
      const siglipEnv = {
        ...(env as any),
        SIGLIP: { fetch: async () => Response.json({ vectors: [unit(0)] }) },
        SIGLIP_INDEX: {
          getByIds: async (ids: string[]) => ids.map((id) => ({ id, values: id === '75257-1' ? unit(0) : unit(1) })),
          query: async () => ({ matches: [{ id: '75257-1', score: 1 }] }),
        },
      };
      try {
        const res = await app.fetch(
          new Request('http://localhost/api/scan/identify', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,YnJpY2tvZ25pemUtc2lnbGlw' }),
          }),
          siglipEnv,
        );
        expect(res.status).toBe(200);
        const data = await res.json<{ identified: boolean; model: string; confidence: string; sets: Array<{ set_num: string }> }>();
        expect(data.identified).toBe(true);
        expect(data.model).toBe('brickognize+siglip');
        expect(data.confidence).toBe('medium');
        expect(data.sets[0]?.set_num).toBe('75257-1');
      } finally {
        globalThis.fetch = previousFetch;
        (env as any).BRICKOGNIZE_ENABLED = '0';
      }
    });

    it('keeps an opted-in photo scan for training and labels it on confirm', async () => {
      const previousFetch = globalThis.fetch;
      (env as any).BRICKOGNIZE_ENABLED = '1';
      globalThis.fetch = vi.fn().mockImplementation((url: RequestInfo | URL) => {
        if (url.toString().includes('api.brickognize.com')) {
          return Promise.resolve(Response.json({ items: [{ id: '75192', name: 'Millennium Falcon', type: 'set', score: 0.92 }] }));
        }
        return previousFetch(url);
      });
      const store = new Map<string, unknown>();
      const photoEnv = { ...(env as any), PHOTO_BUCKET: { put: async (k: string, v: unknown) => { store.set(k, v); }, delete: async () => {} } };
      await db.prepare('INSERT OR IGNORE INTO user_prefs (user_id) VALUES (?)').bind(testUserId).run();
      const scan = () => app.fetch(new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'image', image: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABQODxIPDRQSEBIXFRQYHjIhHhwcHj0sLiQySUBMS0dARkVQWnNiUFVtVkVGZIhlbXd7gYKBTmCNl4x9lnN+gXz/2wBDARUXFx4aHjshITt8U0ZTfHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHx8fHz/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDMooorkPoD/9k=' }),
      }), photoEnv);
      try {
        // Off by default: nothing kept.
        let data = await (await scan()).json<any>();
        expect(data.identified).toBe(true);
        expect(data.training_photo_id).toBeUndefined();
        expect(store.size).toBe(0);
        await db.prepare('UPDATE user_prefs SET training_photos=1 WHERE user_id=?').bind(testUserId).run();
        data = await (await scan()).json<any>();
        expect(data.training_photo_id).toMatch(/^[0-9a-f-]{36}$/);
        expect([...store.keys()][0]).toBe(`training/scans/${testUserId}/${data.training_photo_id}.jpg`);
        const confirm = await app.fetch(new Request(`http://localhost/api/scan/training-photo/${data.training_photo_id}/confirm`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ set_num: '75192-1' }),
        }), photoEnv);
        expect(await confirm.json()).toEqual({ ok: true });
        const row = await db.prepare('SELECT predicted_set_num, confirmed_set_num FROM training_scan_photos WHERE id=?').bind(data.training_photo_id).first<any>();
        expect(row).toEqual({ predicted_set_num: data.sets[0].set_num, confirmed_set_num: '75192-1' });
      } finally {
        globalThis.fetch = previousFetch;
        (env as any).BRICKOGNIZE_ENABLED = '0';
        await db.prepare('UPDATE user_prefs SET training_photos=0 WHERE user_id=?').bind(testUserId).run();
      }
    });

    it('uses BYOK OpenAI key and returns matched set', async () => {
      // 75192 already seeded by beforeEach; OpenAI module is fully mocked to return it
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-OpenAI-Key': 'user-provided-key',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
        }),
        env
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean; model: string }>();
      expect(data.identified).toBe(true);
      expect(data.model).toContain('gpt-4o');
    });

    it('replays a completed shared scan without charging quota or invoking a provider twice', async () => {
      const requestKey = 'scan-replay-test-0001';
      scanProviderCalls = 0;
      const makeRequest = () => new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Idempotency-Key': requestKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'image', image: 'data:image/x-idempotency;base64,mock' }),
      });

      const first = await app.fetch(makeRequest(), env);
      const second = await app.fetch(makeRequest(), env);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstData = await first.json<{ identified: boolean; model: string }>();
      const secondData = await second.json<{ identified: boolean; model: string }>();
      expect(secondData.identified).toBe(firstData.identified);
      expect(secondData.model).toBe(firstData.model);
      expect(scanProviderCalls).toBe(1);
      const ledger = await db.prepare(
        `SELECT status, response_json, quota_state FROM scan_requests WHERE user_id = ? AND request_key = ?`,
      ).bind(testUserId, requestKey).first<{ status: string; response_json: string; quota_state: string }>();
      expect(ledger?.status).toBe('completed');
      expect(ledger?.quota_state).toBe('consumed');
      expect(JSON.parse(ledger?.response_json || '{}').status).toBe(200);
      const quotaRows = await db.prepare(`
        SELECT state, COUNT(*) AS count
        FROM scan_quota_reservations
        WHERE user_id=? AND request_key=?
        GROUP BY state
      `).bind(testUserId, requestKey).all<{ state: string; count: number }>();
      expect(quotaRows.results).toEqual([{ state: 'consumed', count: 1 }]);
    });

    it('rejects reuse of a shared scan key for a different payload', async () => {
      const requestKey = 'scan-fingerprint-test-0001';
      const makeRequest = (image: string) => new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Idempotency-Key': requestKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'image', image }),
      });

      expect((await app.fetch(makeRequest('data:image/x-a;base64,mock'), env)).status).toBe(200);
      const prior = await db.prepare(
        `SELECT response_json FROM scan_requests WHERE user_id=? AND request_key=?`,
      ).bind(testUserId, requestKey).first<{ response_json: string }>();
      expect(prior?.response_json).toBeTruthy();
      const conflict = await app.fetch(makeRequest('data:image/x-b;base64,mock'), env);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ reason: 'key_conflict' });
    });

    it('reclaims an abandoned shared scan claim with no live quota lease', async () => {
      const requestKey = 'scan-stale-claim-test-0001';
      const image = 'data:image/x-stale-claim;base64,mock';
      const input = new TextEncoder().encode(JSON.stringify({ mode: 'image', image }));
      const digest = await crypto.subtle.digest('SHA-256', input);
      const fingerprint = Array.from(new Uint8Array(digest))
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');
      await db.prepare(`
        INSERT INTO scan_requests
          (user_id, request_key, request_fingerprint, status, quota_state, updated_at)
        VALUES (?, ?, ?, 'processing', 'none', datetime('now', '-31 minutes'))
      `).bind(testUserId, requestKey, fingerprint).run();

      const response = await app.fetch(new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Idempotency-Key': requestKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'image', image }),
      }), env);

      expect(response.status).toBe(200);
      const row = await db.prepare(`
        SELECT status, quota_state, response_json
        FROM scan_requests WHERE user_id=? AND request_key=?
      `).bind(testUserId, requestKey).first<{
        status: string;
        quota_state: string;
        response_json: string | null;
      }>();
      expect(row?.status).toBe('completed');
      expect(row?.quota_state).toBe('consumed');
      expect(row?.response_json).toBeTruthy();
    });

    it('reclaims stale shared quota reservations during admission', async () => {
      await db.prepare(`
        INSERT INTO scan_quota_reservations
          (user_id, request_key, endpoint, window_start, units, state, updated_at)
        VALUES (?, 'abandoned-scan-key', 'scan-image-hourly', strftime('%Y-%m-%dT%H:00:00Z','now'), 8, 'reserved', datetime('now', '-31 minutes'))
      `).bind(testUserId).run();

      const response = await app.fetch(new Request('http://localhost/api/scan/identify', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Idempotency-Key': 'stale-admission-test-0001',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'image', image: 'data:image/x-stale;base64,mock' }),
      }), env);
      expect(response.status).toBe(200);
      const stale = await db.prepare(`
        SELECT state FROM scan_quota_reservations WHERE user_id=? AND request_key='abandoned-scan-key'
      `).bind(testUserId).first<{ state: string }>();
      expect(stale?.state).toBe('released');
    });

    it('returns identified:false via Gemini when set not in catalog', async () => {
      // Mock Gemini to return a set number that doesn't exist in the DB
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes('generativelanguage.googleapis.com')) {
          return Promise.resolve(new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({
              sets: [{ set_num: '99999', name: 'Ghost Set', confidence: 'high', reasoning: 'Test' }]
            }) }] } }]
          }), { status: 200 }));
        }
        return originalFetch(url);
      });
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-Gemini-Key': 'user-gemini-key',
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,dGVzdA==' })
        }),
        env
      );
      globalThis.fetch = originalFetch;
      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean }>();
      expect(data.identified).toBe(false);
    });

    it('falls back to server OpenAI key under rate limit threshold', async () => {
      // 75192 already seeded by beforeEach; rate limit at 5 (under 20 cap)
      const windowStart = new Date();
      windowStart.setMinutes(0, 0, 0);
      await db.prepare(
        `INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count) VALUES (?, 'scan_image', ?, 5)`
      ).bind(testUserId, windowStart.toISOString()).run();
      const res = await app.fetch(
        new Request('http://localhost/api/scan/identify', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'image', image: 'data:image/png;base64,mock' })
        }),
        env
      );
      expect(res.status).toBe(200);
      const data = await res.json<{ identified: boolean }>();
      expect(data.identified).toBe(true);
    });
  });

  describe('AI listing drafts', () => {
    it('uses a user OpenAI key when the server key is absent', async () => {
      (env as any).OPENAI_API_KEY = '';

      const res = await app.fetch(
        new Request('http://localhost/api/sets/75192/listing-draft', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'X-OpenAI-Key': 'user-openai-key',
            'Content-Type': 'application/json',
          },
        }),
        env
      );

      expect(res.status).toBe(200);
      const data = await res.json<{ title: string; suggested_price: number }>();
      expect(data.title).toContain('75192');
      expect(data.suggested_price).toBeGreaterThan(0);
    });

    it('sends Gemini listing keys in headers, not URLs', async () => {
      const originalFetch = globalThis.fetch;
      let seenUrl = '';
      let seenHeader = '';
      globalThis.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.toString().includes('generativelanguage.googleapis.com')) {
          seenUrl = url.toString();
          seenHeader = String((init?.headers as Record<string, string>)?.['x-goog-api-key'] || '');
          return Promise.resolve(new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify({
              title: 'LEGO 75192 Millennium Falcon',
              description: 'A strong collector listing.',
              suggested_price: 849,
              price_reasoning: 'Priced near current market value.',
            }) }] } }]
          }), { status: 200 }));
        }
        return originalFetch(url, init);
      });

      try {
        const res = await app.fetch(
          new Request('http://localhost/api/sets/75192/listing-draft', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'X-Gemini-Key': 'user-gemini-key',
              'Content-Type': 'application/json',
            },
          }),
          env
        );

        expect(res.status).toBe(200);
        expect(seenHeader).toBe('user-gemini-key');
        expect(seenUrl).not.toContain('user-gemini-key');
        expect(seenUrl).not.toContain('key=');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Advisor rate limiting', () => {
    const advisorWindowStart = () => {
      const ws = new Date();
      ws.setHours(0, 0, 0, 0);
      return ws.toISOString();
    };

    it('blocks the 11th daily query on the server key with a 429', async () => {
      await db.prepare(
        `INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count) VALUES (?, 'advisor', ?, 10)`
      ).bind(testUserId, advisorWindowStart()).run();

      const res = await app.fetch(new Request('http://localhost/api/advisor', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'Which sets should I sell?' }),
      }), env);
      expect(res.status).toBe(429);
      const data = await res.json<{ error: string }>();
      expect(data.error).toContain('10 advisor queries per day');
    });

    it('gives Pro members 50 daily queries instead of 10', async () => {
      await db.prepare(
        `INSERT INTO user_prefs (user_id, is_supporter) VALUES (?, 1)
         ON CONFLICT (user_id) DO UPDATE SET is_supporter = 1`
      ).bind(testUserId).run();
      await db.prepare(
        `INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count) VALUES (?, 'advisor', ?, 50)`
      ).bind(testUserId, advisorWindowStart()).run();
      const res = await app.fetch(new Request('http://localhost/api/advisor', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'Which sets should I sell?' }),
      }), env);
      expect(res.status).toBe(429);
      const data = await res.json<{ error: string }>();
      expect(data.error).toContain('50 advisor queries per day');
    });

    it('bypasses the daily limit with a user Gemini key', async () => {
      await db.prepare(
        `INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count) VALUES (?, 'advisor', ?, 10)`
      ).bind(testUserId, advisorWindowStart()).run();

      // Stub the streaming Gemini call so no real network request happens.
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation((url: any, init?: RequestInit) => {
        if (url.toString().includes('generativelanguage.googleapis.com')) {
          return Promise.resolve(new Response('data: {"candidates":[]}\n\n', {
            status: 200, headers: { 'Content-Type': 'text/event-stream' },
          }));
        }
        return originalFetch(url, init);
      });
      try {
        const res = await app.fetch(new Request('http://localhost/api/advisor', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-Gemini-Key': 'user-gemini-key',
          },
          body: JSON.stringify({ q: 'Which sets should I sell?' }),
        }), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type') || '').toContain('text/event-stream');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('rejects an empty question before consuming the rate limit', async () => {
      const res = await app.fetch(new Request('http://localhost/api/advisor', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: '   ' }),
      }), env);
      expect(res.status).toBe(400);
      const hits = await db.prepare(
        `SELECT hit_count FROM rate_limits WHERE user_id=? AND endpoint='advisor'`
      ).bind(testUserId).first<{ hit_count: number }>();
      expect(hits).toBeNull();
    });

    it('sends earlier turns and live lookups for a named set to the model', async () => {
      await db.prepare(
        `INSERT INTO lego_sets (set_num, name, theme, year, retail_price, lego_retiring_soon) VALUES ('10316-1', 'Rivendell', 'Icons', 2023, 499.99, 1)`
      ).run();
      let sentBody: any = null;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockImplementation((url: any, init?: RequestInit) => {
        if (url.toString().includes('generativelanguage.googleapis.com')) {
          sentBody = JSON.parse(String(init?.body || '{}'));
          return Promise.resolve(new Response('data: {"candidates":[{"content":{"parts":[{"text":"Hold it."}]}}]}\n\n', {
            status: 200, headers: { 'Content-Type': 'text/event-stream' },
          }));
        }
        return originalFetch(url, init);
      });
      try {
        const res = await app.fetch(new Request('http://localhost/api/advisor', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Gemini-Key': 'user-gemini-key' },
          body: JSON.stringify({
            q: 'Is it retiring soon?',
            history: [
              { role: 'user', text: 'Tell me about 10316' },
              { role: 'ai', text: 'Rivendell is a big Icons set.' },
              { role: 'system', text: 'ignored' },
            ],
          }),
        }), env);
        const sse = await res.text();
        expect(sse).toContain('"meta":{"provider":"gemini_byok"');
        expect(sentBody.contents.map((c: any) => c.role)).toEqual(['user', 'model', 'user']);
        expect(sentBody.contents[2].parts[0].text).toBe('Is it retiring soon?');
        const sys = sentBody.system_instruction.parts[0].text as string;
        expect(sys).toContain('LIVE LOOKUPS FOR THIS QUESTION');
        expect(sys).toContain('Rivendell (10316-1)');
        expect(sys).toContain('RETIRING SOON at LEGO');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe('Advisor feedback', () => {
    beforeEach(async () => {
      await db.prepare('DROP TABLE IF EXISTS advisor_feedback').run();
      await applyTestTables(db, ['advisor_feedback']);
    });
    const post = (body: unknown) => app.fetch(new Request('http://localhost/api/advisor/feedback', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), env);

    it('keeps only the rating when the user did not opt in to sharing', async () => {
      const res = await post({ rating: -1, question: 'Sell 75192?', answer: 'Yes.', provider: 'groq', model: 'm1' });
      expect(res.status).toBe(200);
      const row = await db.prepare('SELECT * FROM advisor_feedback WHERE user_id=?').bind(testUserId).first<any>();
      expect(row.rating).toBe(-1);
      expect(row.provider).toBe('groq');
      expect(row.share_for_training).toBe(0);
      expect(row.question).toBeNull();
      expect(row.answer).toBeNull();
    });

    it('stores the chat text when the user opted in', async () => {
      const res = await post({ rating: 1, question: 'Best Icons set?', answer: 'Rivendell.', share: true });
      expect(res.status).toBe(200);
      const row = await db.prepare('SELECT * FROM advisor_feedback WHERE user_id=?').bind(testUserId).first<any>();
      expect(row.share_for_training).toBe(1);
      expect(row.question).toBe('Best Icons set?');
      expect(row.answer).toBe('Rivendell.');
    });

    it('erases shared chat text when the user turns sharing off', async () => {
      await post({ rating: 1, question: 'Best Icons set?', answer: 'Rivendell.', share: true });
      const res = await app.fetch(new Request('http://localhost/api/advisor/feedback/shared', {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` },
      }), env);
      expect(res.status).toBe(200);
      const row = await db.prepare('SELECT * FROM advisor_feedback WHERE user_id=?').bind(testUserId).first<any>();
      expect(row.rating).toBe(1);
      expect(row.share_for_training).toBe(0);
      expect(row.question).toBeNull();
      expect(row.answer).toBeNull();
    });

    it('rejects a rating that is not 1 or -1', async () => {
      const res = await post({ rating: 5 });
      expect(res.status).toBe(400);
    });
  });
});
