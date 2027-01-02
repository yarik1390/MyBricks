import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { affiliatePublicConfig } from './lib/affiliate-links';

import { meRoute } from './routes/me';
import { collectionRoute } from './routes/collection';
import { wishlistRoute } from './routes/wishlist';
import { setsRoute } from './routes/sets';
import { catalogSeedRoute } from './routes/catalog-seed';
import { themesRoute } from './routes/themes';
import { minifigsRoute } from './routes/minifigs';
import { subcollectionsRoute } from './routes/subcollections';
import { scanRoute } from './routes/scan';
import { adminRoute } from './routes/admin';
import { advisorRoute } from './routes/advisor';
import { profileRoute } from './routes/profile';
import { googleSyncRoute } from './routes/google-sync';
import { ratesRoute } from './routes/rates';
import { bricksetSyncRoute } from './routes/brickset-sync';
import { photosRoute } from './routes/photos';
import { gameRoute } from './routes/game';
import { contributionsRoute } from './routes/contributions';
import { imgRoute } from './routes/img';
import { rewriteImages } from './lib/img-proxy';
import { runBricksetFacts } from './jobs/brickset-facts';
import { runSetImageBackfill } from './jobs/set-image-backfill';
import { runEmbedSets } from './jobs/embed-sets';
import { runTrainingPhotos } from './jobs/training-photos';
import { runSiglipBackfill } from './jobs/siglip-backfill';
import { indexMissingAlts } from './lib/build-alts';
import { runUpcomingRefresh } from './jobs/upcoming-refresh';
import { runExaNewsScan, runExaRetirementLookups } from './jobs/exa-news';
import { upcomingRoute } from './routes/upcoming';
import type { ErrorHandler, MiddlewareHandler } from 'hono';
import { pushRoute } from './routes/push';
import { integrationReadiness, publicConfigStatus } from './lib/config-readiness';
import { ipRateLimit } from './lib/ip-rate-limit';
import { bricklinkImportRoute } from './routes/bricklink-import';
import { buildRoute } from './routes/build';
import { stripeRoute } from './routes/stripe';
import { revenuecatRoute } from './routes/revenuecat';

import { runValuateSets, runValuateMinifigs, runEbayAskBackfill } from './jobs/valuate-sets';
import { runSnapshotPortfolios } from './jobs/snapshot-portfolios';
import { runSnapshotSetValues, detectValueMovers } from './jobs/snapshot-set-values';
import { runModelRefresh } from './jobs/model-refresh';
import { runPartPriceBackfill } from './jobs/part-price-backfill';
import { runPartOutCompute } from './jobs/part-out-compute';
import { runTrainValueModel } from './jobs/train-value-model';
import { runBundleValues } from './jobs/bundle-values';
import { runWishlistAlerts } from './jobs/wishlist-alerts';
import { runWeeklyDigest } from './jobs/weekly-digest';
import { runPriceAccuracy } from './lib/price-accuracy';
import { runSetAnniversaries } from './jobs/set-anniversaries';
import { runAiTrialReminders } from './jobs/ai-trial-reminders';
import { runCollectionBackups } from './jobs/collection-backups';
import { runDailyCatalogMaintenance } from './jobs/catalog-maintenance';
import { runDbHygiene } from './jobs/db-hygiene';
import { runReblendAfterModel } from './jobs/reblend-after-model';
import { runAmazonOffers } from './jobs/amazon-offers';
import { runPriceChartingVerify } from './jobs/pricecharting-verify';
import { runPriceChartingEnrich } from './jobs/pricecharting-enrich';
import { runCommunityComps } from './jobs/community-comps';
import { runMinifigVerify } from './jobs/minifig-verify';
import { priceChartingBulkNeedsRetry, runPriceChartingBulkFetch } from './jobs/pricecharting-bulk';
import { runBrickOwlPrices } from './jobs/brickowl-prices';
import { runBrickOwlReblend } from './jobs/brickowl-reblend';
import { runPriceChartingTriage } from './jobs/pricecharting-triage';
import { importSets, importFigs } from './jobs/import-catalog';
import { runImportInventories } from './jobs/import-inventories';
import { runBrickInsightsBackfill } from './jobs/brickinsights';
import { runStoreOffers } from './jobs/store-offers';
import { runPromotionsRefresh } from './jobs/promotions-refresh';
import { runLegoStockRefresh } from './jobs/lego-stock-refresh';
import { runBricksetEnrich } from './jobs/brickset-enrich';
import { runBlendRecomputeBackfill } from './jobs/recompute-blends';
import { purgeScrapedEbaySold } from './lib/ebay-sold-purge';
import { runHealthProbes } from './jobs/health-probes';
import { loadWithheldValues } from './lib/value-withheld';
import { applySourceConfig } from './lib/source-config';
import { createCronRunner, runMissedJobs } from './lib/cron-runner';
import { CLIENT_EVENTS, logClientEvent, mirrorClientMetric } from './lib/analytics';
import { setPricingV3ReadPercent } from './lib/market-sources';

import { appBaseUrl, isAllowedOrigin } from './lib/app-url';
import type { Env, Variables } from './types';
import { d1Session, BOOKMARK_HEADER } from './lib/d1-session';

export const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Origin policy lives in lib/app-url.ts so the allowlist and the links we
// generate cannot drift apart. Both the legacy Pages origin and any configured
// custom domain are accepted, so a domain move is a redirect rather than a
// hard cutover that strands already-open tabs and installed PWAs.
app.use('*', cors({
  origin: (origin, c) => (origin && isAllowedOrigin(origin, c.env) ? origin : appBaseUrl(c.env)),
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'X-Gemini-Key', 'X-OpenAI-Key', 'X-Brickvault-Platform', 'X-Brickvault-Attestation', 'Idempotency-Key', 'X-Request-Id', 'cf-turnstile-token', 'X-Turnstile-Reason', BOOKMARK_HEADER],
  exposeHeaders: [BOOKMARK_HEADER],
}));

// One D1 session per request: shared catalog reads from the nearest read
// replica, the user's own data from the primary (lib/d1-session.ts).
app.use('/api/*', d1Session);

// Hono's CORS middleware adds response headers after `next()`. An unhandled
// route error skips that return path, so repeat the origin policy here to make
// error responses readable by approved browser/native clients as well.
export const apiErrorHandler: ErrorHandler<{ Bindings: Env; Variables: Variables }> = (err, c) => {
  console.error(err);
  // Count unhandled 500s per route so Admin health shows server failures, not
  // only the ones a client happened to report.
  try {
    const route = new URL(c.req.url).pathname.split('/').filter(Boolean)
      .filter((s, i) => !(i === 0 && s === 'api')).slice(0, 3)
      .map((s) => (/\d/.test(s) ? ':id' : s)).join('/');
    c.executionCtx.waitUntil(mirrorClientMetric(c.env, 'server_error', `${c.req.method} ${route}`));
  } catch { /* no execution context (tests) — never mask the original error */ }
  const origin = c.req.header('Origin');
  if (origin && isAllowedOrigin(origin, c.env)) {
    c.header('Access-Control-Allow-Origin', origin);
  }
  return c.json({ error: 'Internal server error' }, 500);
};
app.onError(apiErrorHandler);

// Per-IP ceiling on every API call (after CORS, so a 429 stays readable).
app.use('/api/*', ipRateLimit);

app.use('*', async (c, next) => {
  setPricingV3ReadPercent(c.env.PRICING_V3_READ_PERCENT);
  await next();
});

// Public, anonymous catalog GETs (sets / themes / minifigs / rates / config) are
// shared reference data that only changes on the hourly cron, so let browsers,
// proxies and the edge cache them briefly instead of forcing a D1 round-trip on
// every view. Any authenticated request (Authorization present), any mutation,
// and every non-catalog path (/api/me, /api/collection, /api/admin, ...) keep
// the hard no-store. We set Vary: Authorization (so a shared cache can never
// hand an anonymous-cached body to a signed-in request) and let the CORS
// middleware append Origin itself — setting "Origin, Authorization" here
// produced a duplicate "Origin" token once CORS appended its own.
// users/leaderboard + users/:handle/profile are public GROUP-BY aggregations —
// cacheable for the same short window so they can't be hammered per-request.
const PUBLIC_CACHEABLE_GET = /^\/api\/(sets|themes|minifigs|rates|config|users\/leaderboard|users\/[^/]+\/profile)(?:\/|$)/;

app.use('*', async (c, next) => {
  await next();
  const publicCacheableGet =
    c.req.method === 'GET' &&
    !c.req.header('authorization') &&
    c.res.status === 200 &&
    PUBLIC_CACHEABLE_GET.test(new URL(c.req.url).pathname);
  if (publicCacheableGet) {
    c.header('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    c.header('Vary', 'Authorization');
  } else if (!c.res.headers.get('Cache-Control')) {
    // Routes that set their own cacheability (e.g. /api/img serves
    // immutable product images) keep it; everything else stays no-store.
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    c.header('Pragma', 'no-cache');
    c.header('Expires', '0');
  }
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
});

// Client telemetry: anonymous, sampled client-side, event names allowlisted,
// detail capped at 120 chars, no user identifiers. Fire-and-forget on the
// client; a 204 either way so the endpoint can't be used as an oracle.
app.post('/api/telemetry', async (c) => {
  try {
    const body = await c.req.json<{ e?: string; d?: string }>();
    const event = String(body.e || '');
    if (CLIENT_EVENTS.has(event)) {
      const detail = String(body.d || '');
      logClientEvent(c.env, event, detail);
      c.executionCtx.waitUntil(mirrorClientMetric(c.env, event, detail));
    }
  } catch { /* ignore malformed */ }
  return c.body(null, 204);
});

// Public config for the frontend (Supabase URL + anon key are client-safe).
// Readiness detail (missing secrets, every provider) is admin-only — see
// lib/config-readiness.ts.
function visitorCountry(req: Request): string | null {
  const cf = (req as Request & { cf?: { country?: unknown } }).cf;
  const raw = String(cf?.country || req.headers.get('CF-IPCountry') || '').toUpperCase();
  return /^[A-Z]{2}$/.test(raw) && raw !== 'XX' && raw !== 'T1' ? raw : null;
}

// The visitor's country as Cloudflare sees it (two letters, or null). The
// first run asks once to start a new vault on the right shop and currency
// without a location permission. Public, never stored, and no-store (unlike
// /api/config, which shared caches may keep) so one visitor's country is never
// served to another.
app.get('/api/geo', (c) => c.json({ country: visitorCountry(c.req.raw) }));

app.get('/api/config', (c) => {
  const { status, setup } = integrationReadiness(c.env);
  return c.json({
    supabase_url: c.env.SUPABASE_URL,
    supabase_anon_key: c.env.SUPABASE_ANON_KEY,
    api_base: new URL(c.req.url).origin,
    // Public Turnstile site key (safe to expose). When present, the scanner adds
    // a Turnstile token to shared server-key scans; null leaves scanning as-is.
    turnstile_site_key: c.env.TURNSTILE_SITE_KEY || null,
    // Patreon creator page URL — set via `wrangler secret put PATREON_URL`.
    // When present, the Me tab Support card shows a "Support on Patreon" button.
    patreon_url: c.env.PATREON_URL || null,
    // Show the "Sign in with Apple" button when APPLE_SIGNIN_ENABLED=1. Gated so
    // the button stays hidden until the Apple provider is actually configured in
    // Supabase (otherwise clicking it would 400 at GoTrue). Required for the iOS
    // build since Apple mandates Sign in with Apple alongside Google (Guideline 4.8).
    apple_signin: c.env.APPLE_SIGNIN_ENABLED === '1',
    // Web OAuth client id of Supabase's Google provider (public, it is in every
    // Google sign-in URL). The Android app passes it to the native account sheet;
    // null keeps the browser sign-in.
    google_web_client_id: c.env.GOOGLE_WEB_CLIENT_ID || null,
    // Early-access free launch: the app hides paywalls and upgrade prompts
    // (lib/early-access.ts). Public so guests skip the Pro pitch too.
    early_access_pro: c.env.EARLY_ACCESS_PRO === '1',
    // Affiliate ids for store links (public by design: every tracked link
    // carries them). null until one is set up (lib/affiliate-links.ts).
    affiliate: affiliatePublicConfig(c.env),
    status: publicConfigStatus(status),
    setup: { google: { configured: setup.google.configured } },
  });
});

// Rewrite external product-image URLs to our R2-backed proxy (/api/img) on read
// responses, so images serve from Cloudflare (reliable + fast) instead of being
// hotlinked from external CDNs. Gated on R2 being configured; a cheap text probe
// skips responses with no image fields; fails open (leaves the response intact
// on any error). Image URLs the client renders need no change — they arrive
// pre-proxied. The /api/img route itself returns image bytes (not JSON) so it's
// skipped by the content-type guard.
const rewriteImageResponses: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
  await next();
  if (c.req.method !== 'GET' || !c.env.PHOTO_BUCKET) return;
  const res = c.res;
  if (!res || res.status !== 200) return;
  if (!(res.headers.get('content-type') || '').includes('application/json')) return;
  try {
    const text = await res.clone().text();
    if (!/image_url|img_url|"images"/.test(text)) return; // no image fields → leave untouched
    const rewritten = rewriteImages(JSON.parse(text), new URL(c.req.url).origin);
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    c.res = new Response(JSON.stringify(rewritten), { status: 200, headers });
  } catch { /* fail open — leave the original response */ }
};
app.use('/api/*', rewriteImageResponses);
// Load admin source tuning into this isolate before any API route runs, as
// scheduled() does for crons. Request-path writers (populate-everything, set
// refresh, collection adds) otherwise blend with code defaults and re-add a
// source that is switched off. Memoized for 60s; fails open to defaults.
app.use('/api/*', async (c, next) => {
  await applySourceConfig(c.env).catch(() => {});
  // Sets whose value is withheld ("No market price"); memoized, fails open.
  await loadWithheldValues(c.env);
  await next();
});

app.route('/api/me', meRoute);
app.route('/api/collection', collectionRoute);
app.route('/api/wishlist', wishlistRoute);
app.route('/api/sets', setsRoute);
app.route('/api/catalog', catalogSeedRoute);
app.route('/api/themes', themesRoute);
app.route('/api/minifigs', minifigsRoute);
app.route('/api/subcollections', subcollectionsRoute);
import { changesRoute } from './routes/changes'; app.route('/api/changes', changesRoute);
app.route('/api/scan', scanRoute);
import { adminScanVectorsRoute } from './routes/admin-scan-vectors'; app.route('/api/scan-vectors', adminScanVectorsRoute);
app.route('/api/admin', adminRoute);
app.route('/api/advisor', advisorRoute);
app.route('/api/users', profileRoute);
app.route('/api/google', googleSyncRoute);
app.route('/api/rates', ratesRoute);
app.route('/api/brickset', bricksetSyncRoute);
app.route('/api/collection', photosRoute);
import { copiesRoute } from './routes/copies'; app.route('/api/collection', copiesRoute);
import { salesRoute } from './routes/sales'; app.route('/api/sales', salesRoute);
import { storesRoute } from './routes/stores'; app.route('/api/stores', storesRoute);
import { promotionsRoute } from './routes/promotions'; app.route('/api/promotions', promotionsRoute);
import { rebrickableSyncRoute } from './routes/rebrickable-sync'; app.route('/api/rebrickable', rebrickableSyncRoute);
import { gradeRoute } from './routes/grade'; app.route('/api/grade', gradeRoute);
import { lotRoute } from './routes/lot'; app.route('/api/lot', lotRoute);
import { questsRoute } from './routes/quests'; app.route('/api/quests', questsRoute);
import { familyRoute } from './routes/family'; app.route('/api/family', familyRoute);
import { swapsRoute } from './routes/swaps'; app.route('/api/swaps', swapsRoute);
import { feedbackRoute } from './routes/feedback'; app.route('/api/feedback', feedbackRoute);
// PUBLIC (signed per-user token, no login): one-click email unsubscribe.
import { emailRoute } from './routes/email'; app.route('/api/email', emailRoute);
import { kidsRoute } from './routes/kids'; app.route('/api/kids', kidsRoute);
app.route('/api/game', gameRoute);
app.route('/api/contributions', contributionsRoute);
app.route('/api/push', pushRoute);
app.route('/api/bricklink', bricklinkImportRoute);
app.route('/api/build', buildRoute);
import { wantedListRoute } from './routes/wanted-list'; app.route('/api/wanted-list', wantedListRoute);
app.route('/api/stripe', stripeRoute);
app.route('/api/revenuecat', revenuecatRoute);
// Public image proxy (no auth — images load via <img src>). R2-backed + edge-cached.
app.route('/api/img', imgRoute);
// Public coming-soon release feed (G2b).
app.route('/api/upcoming', upcomingRoute);
import { seoRoute } from './routes/seo'; app.route('/api/seo', seoRoute);
import { trainingPhotosRoute } from './routes/training-photos'; app.route('/api/training', trainingPhotosRoute);
import { attestRoute } from './routes/attest'; app.route('/api/attest', attestRoute);

app.notFound((c) => c.json({ error: 'Not found' }, 404));

export default {
  fetch: app.fetch,

  async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext) {
    // Jobs are isolated from each other, raced against a deadline, and the
    // first error is rethrown once the slot is done (lib/cron-runner.ts).
    // High-frequency temporary jobs may pass a shorter stale-lease window.
    const runner = createCronRunner(env);
    const run = runner.run;
    // Apply admin source-tuning (blend weights + daily-cap overrides) for this
    // cron invocation before any job runs. Fail-open to code defaults.
    await applySourceConfig(env).catch(() => {});
    await loadWithheldValues(env);
    // Daily jobs that only touch D1, safe to run at any hour: the hourly :45
    // slot re-runs whichever of them has no successful run in the last day.
    // Order is priority (what users see first).
    const QUICK = { timeoutMs: 4 * 60_000 };
    const dailyCatchUp: Record<string, () => Promise<unknown>> = {
      'snapshot-set-values': () => runSnapshotSetValues(env),
      'train-value-model': () => runTrainValueModel(env),
      'bundle-values': () => runBundleValues(env),
      'reblend-after-model': () => runReblendAfterModel(env),
      'pricing-movers': () => detectValueMovers(env),
      'model-refresh': () => runModelRefresh(env),
      'part-out-compute': () => runPartOutCompute(env, { limit: 120 }),
    };
    switch (event.cron) {
      // Hourly: BrickLink-primary catalog sweep. scope:'all' so idle capacity
      // (once owned/wishlisted are fresh) steadily converts the formula_bulk
      // catalog to real market prices. BrickLink (4000/day) carries it. On Workers
      // Paid the packer can fit a much larger batch under the 1,000-subrequest
      // cap, so we lift the per-run limit to 80 (was the ~5 the free 50-cap
      // allowed); reserveQuota gates it to the remaining daily BrickLink budget
      // (~80/run × 24h ≈ within 4,000/day). Source-light (no supplemental/eBay)
      // to maximize sets/run; those run in daily maintenance + on-demand.
      case '0 * * * *': {
        // Pass 1 — user-visible slice. Fan out every working source
        // (BrickLink, stored BrickEconomy, eBay ask) over owned/wishlisted
        // sets still on a formula/stale value so the sets users actually see
        // get real-market coverage within the hour. The slice is tiny and
        // prioritized, so its own subrequest budget bounds it.
        await run('valuate-owned-deep', () => runValuateSets(env, {
          scope: 'owned',
          limit: 14,
          includeSupplemental: true,
          includeEbay: true,
          subrequestBudget: 240,
        }));
        // Pass 2 — catalog sweep. BrickLink-primary, source-light; idle
        // capacity steadily converts the formula_bulk catalog to real prices.
        // Capped budget so both passes share one invocation's subrequest cap.
        await run('valuate-sets', () => runValuateSets(env, {
          scope: 'all',
          limit: 80,
          includeSupplemental: false,
          includeEbay: false,
          subrequestBudget: 360,
        }));
        // Pass 3 — eBay ASK backfill (Browse basic scope).
        // Refreshes the free active-listing ask signal for ask-stale sets
        // (owned/wishlist + retired first), feeding the persisted blended
        // value. Small + bounded so all three passes fit one invocation's
        // subrequest cap; the eBay daily quota is wide open.
        await run('valuate-ebay-ask', () => runEbayAskBackfill(env, { limit: 40 }));
        // Pass 4 — high-value freshness. Real (non-formula) market values
        // worth >= $150 that have gone stale/expired, refreshed most-valuable
        // first so the visible top of the catalog (and the Value sort) reads
        // "Market price", not "Older price". reserveQuota shares the daily
        // BrickLink budget; the pass self-tapers as the head gets fresh.
        await run('valuate-topvalue', () => runValuateSets(env, {
          scope: 'all',
          prioritizeValue: true,
          minValue: 150,
          limit: 30,
          includeSupplemental: true,
          includeEbay: true,
          subrequestBudget: 320,
        }));
        // Change-only v3 shadow sweep. PriceCharting-era records are healed
        // first and the shared D1 pricing ledger can pause it automatically.
        await run('pricing-v3-shadow', () => runBlendRecomputeBackfill(env, { limit: 400 }));
        // One-time removal of the old scraped eBay sold prices, a page an
        // hour; a single cheap read once finished (lib/ebay-sold-purge.ts).
        await run('ebay-sold-purge', () => purgeScrapedEbaySold(env, { limit: 500 }));
        break;
      }
      case '0 2 * * *': await run('snapshot-portfolios', () => runSnapshotPortfolios(env)); break;
      case '0 3 * * *':
        await run('snapshot-set-values', () => runSnapshotSetValues(env), QUICK);
        // Day-over-day movers read today's snapshot, so they run right after it.
        await run('pricing-movers', () => detectValueMovers(env), QUICK);
        // Revalidate the OpenRouter free-model pools against the live catalog
        // so the AI cascades stay on free models as availability churns.
        await run('model-refresh', () => runModelRefresh(env), QUICK);
        break;
      case '0 8 * * *':
        await run('wishlist-alerts', () => runWishlistAlerts(env));
        await run('set-anniversaries', () => runSetAnniversaries(env));
        await run('ai-trial-reminders', () => runAiTrialReminders(env));
        break;
      case '0 8 * * SUN': await run('weekly-digest', () => runWeeklyDigest(env)); break;
      case '0 5 * * SUN':
        await run('collection-backups', () => runCollectionBackups(env));
        // Weekly price-accuracy report: our value ~30 days ago vs later sales.
        await run('price-accuracy', () => runPriceAccuracy(env));
        break;
      // Formula-head value converter, hourly at :15 — converts the high-value
      // formula ESTIMATE head (>= $50, value-first, not tried in 3d) to real
      // BrickLink market values using idle BrickLink budget (keep the formula
      // value if no market data; retry later). Complements
      // Pass 4, which refreshes already-real values.
      // Hourly BrickLink-staleness refresh: re-query sets whose BrickLink value has
      // aged past the blend's 14-day freshness window, eBay-corroborated ones first.
      // These are NOT "due" by the normal rule, so they previously starved while the
      // daily BrickLink budget went on probing sets that have no BrickLink data at
      // all. Sized against BrickLink's 5,000/day hard cap (ledger held at 4,500):
      // 24 sets/h x <=2 calls for retired sets is <=1,152/day on top of the ~3,230/day
      // the other jobs (including valuate-minifigs) actually used before this lane
      // existed — ~4,380 worst case, so the lane cannot starve the main valuation
      // crons. Measured at the previous 15/h the lane refreshed every set it touched
      // but needed ~8 days for the ~2,550-set stale backlog; this roughly halves it.
      case '45 * * * *':
        // Tie-breaker first, from the same BrickLink allowance: sets where two
        // sources disagree get a BrickLink guide as the deciding third source.
        // BrickLink is the only sanctioned third witness, so this lane gets 12/h (+96 calls/day worst case).
        // The 4,500 ledger fails closed, so any overshoot only trims the last
        // lanes of the day, never BrickLink's own 5,000 cap.
        await run('valuate-conflict-tiebreak', () => runValuateSets(env, {
          scope: 'all',
          conflictTiebreak: true,
          limit: 12,
          includeSupplemental: false,
          includeEbay: false,
          // packBatch: (budget - 20) / 7-8 per BrickLink-only set must fit 12.
          subrequestBudget: 120,
        }));
        await run('valuate-bl-refresh', () => runValuateSets(env, {
          scope: 'all',
          blStale: true,
          limit: 16,
          includeSupplemental: false,
          includeEbay: false,
          // packBatch sizes the batch to (budget - 20 overhead) / perSetCost, and
          // perSetCost is 7 for this BrickLink-only profile — so 200 would silently
          // clamp the 30 back to 25. 260 lets the full batch through.
          subrequestBudget: 260,
        }));
        // BrickEconomy replacement: a first BrickLink guide for sets whose only
        // market value is the scraped BrickEconomy figure (~4,200 never asked,
        // 2026-10-13). Uses BrickLink allowance the two lanes above leave idle:
        // other lanes spend ~1,800/day of the 4,000 cap. Each set now costs up to
        // 3 calls (sold, current listings, and the used guide for 4+ year old
        // sets), so 28 sets/h adds ~2,000/day and stays under the cap.
        await run('valuate-bl-discovery', () => runValuateSets(env, {
          scope: 'all',
          blDiscovery: true,
          limit: 28,
          includeSupplemental: false,
          includeEbay: false,
          // (360 - 20 overhead) / 7 per BrickLink-only set fits all 28.
          subrequestBudget: 360,
        }));
        // Catch-up: re-run daily D1 jobs that have no successful run in the
        // last day (their own slot threw, hung or was cut short). At most two
        // per hour, three attempts a day each.
        await runMissedJobs(env, runner, dailyCatchUp);
        break;
      // Brick Owl re-blend lane (jobs/brickowl-reblend.ts): new or changed
      // Brick Owl prices reach every set page within hours, not the ~3-day
      // rotation. Own invocations so the heavy :00 slot is untouched.
      case '5 * * * *': await run('brickowl-reblend', () => runBrickOwlReblend(env, { limit: 800 }), QUICK); break;
      case '35 * * * *': await run('brickowl-reblend', () => runBrickOwlReblend(env, { limit: 800 }), QUICK); break;
      case '15 * * * *':
        await run('valuate-formula-head', () => runValuateSets(env, {
          scope: 'all', formulaHead: true, minValue: 50, limit: 40,
          includeSupplemental: false, includeEbay: false,
          subrequestBudget: 300,
        }));
        // PriceCharting agreement-promotion drain: idempotent and change-only,
        // so once the backlog (couple thousand sets) is promoted, this costs a
        // single empty SELECT per hour (refreshSignals=false skips the signal
        // sweep when nothing promoted). The daily 04:00 run does the full
        // signal refresh.
        await run('pricecharting-verify-drain', () => runPriceChartingVerify(env, { limit: 400, refreshSignals: false }));
        // Quarantine triage: one SELECT per hour once its cursor is caught up.
        await run('pricecharting-triage', () => runPriceChartingTriage(env));
        // Retry today's PriceCharting download if the 04:30 attempt hit an
        // outage; a no-op settings read otherwise.
        if (await priceChartingBulkNeedsRetry(env)) {
          await run('pricecharting-bulk-fetch', () => runPriceChartingBulkFetch(env));
        }
        // No server-side image pre-warm: Rebrickable's Terms 5.2 forbid automated
        // bulk image downloads. /api/img caches each photo when someone views it.
        break;
      // Daily maintenance is split across dedicated slots (Workers Paid: 250-cron
      // cap) so each heavy job runs in its own invocation — own subrequest budget
      // and failure isolation, and each can do more than the old packed 0 4 slot.
      // Minifig valuation runs in two daily slots (200 each = ~400 figs/day) to
      // cover the browsable population — owned + Collectible-Minifigures + popular
      // figs — within BrickLink's daily headroom; stale-first cycling (14-day TTL).
      case '0 1 * * *':
        await run('valuate-minifigs', () => runValuateMinifigs(env, { limit: 200 }));
        // Brickset year/theme/pieces for the value model (Rebrickable content may
        // not train models). Early in the UTC day so the shared Brickset budget
        // has room. A getSets year page takes ~28 s (first run 2027-01-02: 14
        // calls in 6.5 min), so it gets a 10-minute budget here and at 05:30.
        await run('brickset-facts', () => runBricksetFacts(env, { maxCalls: 30, budgetMs: 10 * 60_000 }), { timeoutMs: 12 * 60_000 });
        break;
      case '0 5 * * *': await run('valuate-minifigs', () => runValuateMinifigs(env, { limit: 200 })); break;
      case '0 6 * * *': await run('brickinsights-ratings', () => runBrickInsightsBackfill(env, { limit: 80 })); break;
      case '30 5 * * *':
        await run('build-alts-index', () => indexMissingAlts(env, { limit: 120 }));
        await run('brickset-facts', () => runBricksetFacts(env, { maxCalls: 30, budgetMs: 10 * 60_000 }), { timeoutMs: 12 * 60_000 });
        break;
      // Scraping budget (2026-10-27): Brickset reads go direct first (free),
      // then Decodo/ZenRows (free monthly plans), then the Brickset API (Firecrawl
      // retired 2026-12-02), so the ~5,000
      // never-enriched sets are worked through at 2 x 80 a day (09:00, 16:00).
      // LEGO stock and stores spend Bright Data's expiring monthly pool first.
      case '0 9 * * *':
        await run('brickset-enrich', () => runBricksetEnrich(env, { limit: 80 }));
        // Free key/reachability probes so Admin > Overview has same-day evidence
        // for on-demand services and a replaced key clears itself.
        await run('health-probes', () => runHealthProbes(env));
        break;
      case '0 10 * * *': await run('lego-stock-refresh', () => runLegoStockRefresh(env, { limit: 200 })); break;
      // Part-out (E1): trickle the shared part_prices cache from BrickLink's NEW
      // price guide, most-shared parts first. Budget-gated (reserveQuota shares
      // the BrickLink cap; never starves valuations). limit 150 → ~150 parts/day.
      case '0 12 * * *': await run('part-price-backfill', () => runPartPriceBackfill(env, { limit: 150 })); break;
      // Part-out (E1): recompute sum-of-parts value from the part_prices cache an
      // hour after the price trickle. Pure D1 (no quota); rolling 7-day refresh.
      case '0 13 * * *':
        // BricksVault value model: retrain from BrickLink-priced sets and store
        // each set's estimate (pure D1, one statement). It runs FIRST: from
        // 2026-11-04 to 11-11 part-out-compute's invocation was killed every
        // day before it finished, so the model (and bundles) behind it never
        // ran and every estimate froze at the Nov 3 fit, missing the new-
        // release retail floor and the Nov 8 model changes.
        await run('train-value-model', () => runTrainValueModel(env), QUICK);
        // Bundles (multi-packs, complete minifigure series, sealed boxes):
        // the sum of the sets inside, from Rebrickable's inventory files.
        await run('bundle-values', () => runBundleValues(env), QUICK);
        // Push the new estimates into owned/wishlisted sets' shown value today,
        // not after the ~6-day recompute-blends rotation.
        await run('reblend-after-model', () => runReblendAfterModel(env), QUICK);
        // Part-out (sum of parts): display-only, so it goes last.
        await run('part-out-compute', () => runPartOutCompute(env, { limit: 120 }), QUICK);
        break;
      // Upcoming/coming-soon release feed (G2b): one LEGO.com listing scrape/day.
      case '0 14 * * *': await run('pricecharting-enrich', () => runPriceChartingEnrich(env, { limit: 100, concurrency: 5 })); break;
      // Attribution debt: sets whose only PriceCharting identity is a synthetic
      // `legacy:` mapping can contribute to the blend but cannot show the direct
      // product link the licence is conditioned on. They are the low-value tail of
      // the refresh queue, so they get their own value-ordered pass. 250 catalog
      // calls/day (100 refresh + 150 backfill) stays inside the 500/day api_quota
      // cap. Needs its own slot: the pricing cron-contract test asserts the literal
      // `case '0 14 * * *': await run('pricecharting-enrich'` form.
      case '45 14 * * *': await run('pricecharting-link-backfill', () => runPriceChartingEnrich(env, { limit: 150, concurrency: 5, linkBackfill: true })); break;
      case '0 15 * * *':
        await run('upcoming-refresh', () => runUpcomingRefresh(env));
        await run('promotions-refresh', () => runPromotionsRefresh(env));
        // Exa LEGO news scan, after the LEGO.com listing so its rows win.
        await run('exa-news-scan', () => runExaNewsScan(env));
        break;
      case '0 16 * * *':
        await run('minifig-verify', () => runMinifigVerify(env));
        await run('brickset-enrich', () => runBricksetEnrich(env, { limit: 80 }));
        break;
      // Amazon Creators API offer refresh — KV-only (24h TTL, Associates terms),
      // owned/wishlisted + catalog head. No-ops until AMAZON_CREATORS_ENABLED=1
      // with eligible credentials (>= 10 qualifying sales / 30 days).
      // Walmart/Target prices run right after, before the 08:00 wishlist alerts
      // read the refreshed live offers.
      case '30 7 * * *':
        await run('amazon-offers', () => runAmazonOffers(env, { limit: 60 }));
        await run('store-offers', () => runStoreOffers(env, { limit: 40 }));
        break;
      case '30 16 * * *': await run('amazon-offers', () => runAmazonOffers(env, { limit: 60 })); break;
      // Set photos Rebrickable doesn't have (new 2026 sets, promos): probe,
      // then Brickset / LEGO.com fallbacks. Own slot so its HEAD probes and
      // scrapes don't share the :15 image-prewarm invocation's subrequests.
      // Smart search index shares this slot: ~20 AI + 20 Vectorize calls a run.
      case '20 * * * *':
        await run('set-image-backfill', () => runSetImageBackfill(env, { probeLimit: 150, resolveLimit: 40, scrapeLimit: 12 }));
        await run('embed-sets', () => runEmbedSets(env), { timeoutMs: 4 * 60_000 });
        break;
      case '25 * * * *':
        await run('training-photos', () => runTrainingPhotos(env), { maxAgeMinutes: 61, timeoutMs: 4 * 60_000 }); break;
      case '*/10 * * * *':
        await run('siglip-backfill', () => runSiglipBackfill(env), { maxAgeMinutes: 11, timeoutMs: 4 * 60_000 });
        break;
      case '0 22 * * *':
        // Exa: expected retirement dates for active sets that have none. Kept
        // small (1 hit in 60 tries, 2026-11-09); the news scan gets the credits.
        await run('exa-retirement-lookups', () => runExaRetirementLookups(env, { limit: 3 }));
        await run('community-comps', () => runCommunityComps(env));
        // Second LEGO.com stock pass, Bright Data first: uses the monthly
        // Bright Data allowance that otherwise expires (2026-10-27).
        await run('lego-stock-refresh', () => runLegoStockRefresh(env, { limit: 150 }));
        break;
      case '0 4 * * *': {
        await run('db-hygiene', () => runDbHygiene(env));
        await run('daily-catalog-maintenance', () => runDailyCatalogMaintenance(env));
        // Promote PriceCharting mappings proven by cross-source price agreement
        // and refresh their sold-comp signals (set-based SQL, subrequest-lean).
        // Full-width run: the hourly drain handles the backlog, this one also
        // refreshes signals for already-verified mappings whose prices moved.
        await run('pricecharting-verify', () => runPriceChartingVerify(env, { limit: 2500 }));
        // Daily since 2027-01-01 (was Sundays only): Rebrickable refreshes its
        // files daily, and with its API refused to Workers these files are the
        // only way a new set reaches search and "add set". Delta-only writes.
        await run('weekly-import-sets', () => importSets(env.DB, env));
        await run('weekly-import-figs', () => importFigs(env.DB, env));
        break;
      }
      // PriceCharting LEGO price-guide CSV (Legendary tier; one ~2 MB download
      // for the whole catalog). Gates itself on token + source config;
      // auto-verifies unique-UPC matches and refreshes verified signals.
      //
      // DAILY, not weekly. It used to sit behind the Sunday gate above, so 13,145
      // catalog rows refreshed once every seven days from a job that takes ~38s
      // and spends no metered quota at all. Six more downloads a week is the
      // cheapest freshness available anywhere in this system.
      case '30 4 * * *':
        await run('pricecharting-bulk-fetch', () => runPriceChartingBulkFetch(env));
        break;
      // Brick Owl whole-catalogue prices: 2 API calls, then D1 set-based writes.
      case '30 20 * * *': await run('brickowl-prices', () => runBrickOwlPrices(env), { timeoutMs: 10 * 60_000 }); break;
      // Set parts + minifigure lists from Rebrickable's download files (its API
      // refuses Workers). Seven HEAD requests when nothing changed; a capped,
      // resumable pass when a file did (jobs/import-inventories.ts).
      case '55 * * * *': await run('rebrickable-inventories', () => runImportInventories(env), { timeoutMs: 12 * 60_000 }); break;
    }
    // Every job in the slot had its turn; now surface the first failure.
    runner.throwIfFailed();
  },
};
