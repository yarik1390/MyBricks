export interface AnalyticsEngineDataset {
  writeDataPoint(opts: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
}

export interface Env {
  /** Deployment environment label; tests use `test`. */
  ENVIRONMENT?: string;
  DB: D1Database;
  CACHE_KV?: KVNamespace;
  ANALYTICS?: AnalyticsEngineDataset;
  // Workers Rate Limiting bindings (wrangler.toml [[ratelimits]]): per-IP
  // ceilings for signed-out / signed-in API calls — see lib/ip-rate-limit.ts.
  PUBLIC_RATE_LIMITER?: RateLimit;
  API_RATE_LIMITER?: RateLimit;
  PHOTO_BUCKET?: R2Bucket;
  OPENAI_API_KEY: string;
  REBRICKABLE_API_KEY: string;
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  SUPABASE_JWT_SECRET: string;
  // Supabase service-role key (optional). When set as a Worker secret, account
  // deletion (DELETE /api/me) also removes the Supabase auth identity via the
  // Admin API so the email can't sign back into an empty account. Without it,
  // deletion still purges all D1 data + R2 photos (store-compliant), but the
  // auth stub remains until the key is configured.
  SUPABASE_SERVICE_ROLE_KEY?: string;
  // "1" enables the "Sign in with Apple" button on the login screen. Flip on
  // only AFTER the Apple provider is configured in Supabase (Apple Developer
  // Service ID + key) — required for the iOS App Store build (Guideline 4.8).
  APPLE_SIGNIN_ENABLED?: string;
  // Shared secret set as the Authorization header on the RevenueCat webhook
  // (Dashboard → Integrations → Webhooks). POST /api/revenuecat/webhook flips
  // is_supporter from Play/Apple purchase events. Authoritative entitlement source.
  REVENUECAT_WEBHOOK_AUTH?: string;
  /** "1" = early-access free launch: everyone gets Pro features (lib/early-access.ts). */
  EARLY_ACCESS_PRO?: string;
  // Public collectors needed before the leaderboard ranks anyone (default 5).
  LEADERBOARD_MIN_PUBLIC?: string;
  ADMIN_USER_ID: string;
  /** Canonical https origin for links the Worker generates (emails, push,
   *  exports). Defaults to the original Cloudflare Pages origin; set this to
   *  move new links to a custom domain. The legacy origin keeps working for
   *  CORS either way — see lib/app-url.ts. */
  APP_BASE_URL?: string;
  /** Optional override for this Worker's public origin (email unsubscribe links). */
  API_PUBLIC_URL?: string;
  /** Origin registered as the Google Sheets OAuth redirect (routes/google-sync.ts). Empty = the request's own origin. */
  GOOGLE_OAUTH_REDIRECT_ORIGIN?: string;
  BRICKSET_API_KEY: string;
  /** Brick Owl API key (daily whole-catalogue price import, jobs/brickowl-prices.ts). */
  BRICKOWL_API_KEY?: string;
  /** bol.com Marketing Catalog API (Compare stores, NL/BE; lib/bol.ts). "1" turns it on once the secrets exist. */
  BOL_ENABLED?: string;
  BOL_CLIENT_ID?: string;
  BOL_CLIENT_SECRET?: string;
  /** bol affiliate deep-link template with {url} ([vars], public). Empty = untagged links. */
  BOL_LINK_TEMPLATE?: string;
  /** Set to "0" for an emergency rollback; enabled for ordinary shared scans by default. */
  BRICKOGNIZE_ENABLED?: string;
  EBAY_APP_ID?: string;
  EBAY_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  /** Web OAuth client id used by Supabase's Google provider (wrangler [vars], public). */
  GOOGLE_WEB_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Optional key for at-rest encryption of stored OAuth refresh tokens (lib/token-crypto.ts). Falls back to GOOGLE_CLIENT_SECRET. */
  TOKEN_ENCRYPTION_KEY?: string;
  BRICKLINK_CONSUMER_KEY: string;
  BRICKLINK_CONSUMER_SECRET: string;
  BRICKLINK_TOKEN: string;
  BRICKLINK_TOKEN_SECRET: string;
  BRICKECONOMY_API_KEY?: string;
  // Bright Data Web Unlocker token pool. Tokens are Worker secrets; only hashes
  // and monthly call counts are persisted in D1. One unlock request = one credit.
  BRIGHTDATA_API_TOKEN?: string;
  // Decodo Web Scraping API key (lib/decodo.ts), third raw-HTML lane.
  DECODO_AUTH_TOKEN?: string;
  // Exa search API key (lib/exa.ts): LEGO news scan + retirement-date lookups.
  EXA_API_KEY?: string;
  // ZenRows Universal Scraper API key (lib/zenrows.ts), lane after Decodo.
  ZENROWS_API_KEY?: string;
  BRIGHTDATA_API_TOKENS?: string;
  BRIGHTDATA_ZONE?: string;
  /** Optional lower test/operator cap; production is always clamped to <=4900. */
  BRIGHTDATA_KEY_CAP?: string;
  // Pricing-source kill switch (see lib/pricing-flags.ts).
  BRICKINSIGHTS_ENABLED?: string;
  GEMINI_API_KEY?: string;
  /** Groq free-tier key for scan vision (OpenAI-compatible). */
  GROQ_API_KEY?: string;
  // Openverse API client credentials (jobs/training-photos.ts, CC photo collection).
  OPENVERSE_CLIENT_ID?: string;
  OPENVERSE_CLIENT_SECRET?: string;
  // Cloudflare AI Gateway (optional). When account + gateway id are set, SERVER-key
  // AI calls route through the gateway for caching, analytics, rate/spend limits.
  // Token is only needed if the gateway has authentication enabled.
  AI_GATEWAY_ACCOUNT_ID?: string;
  AI_GATEWAY_ID?: string;
  AI_GATEWAY_TOKEN?: string;
  // OpenRouter API key. When set, LLM workloads can route through OpenRouter
  // (free model first, then cheap paid) via the AI Gateway.
  OPENROUTER_API_KEY?: string;
  // Optional Core01 recognition backend. All four bindings must be present;
  // otherwise calls fail closed as an unavailable optional capability.
  RECOGNITION_API_URL?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  RECOGNITION_ORIGIN_TOKEN?: string;
  // OpenCodex: our own OpenAI-compatible gateway on Core01 over subscription-backed AI.
  // OPENCODEX_API_KEY is a Worker secret. OPENCODEX_VPC (Workers VPC binding to
  // Core01's loopback through a private tunnel) is the production route;
  // OPENCODEX_BASE_URL is an optional HTTPS fallback when the binding is absent.
  OPENCODEX_API_KEY?: string;
  OPENCODEX_BASE_URL?: string;
  OPENCODEX_VPC?: Fetcher;
  // Cloudflare Workers AI binding ([ai] in wrangler.toml). Free scan step.
  AI?: Ai;
  // Vectorize index of catalog set embeddings (smart search, lib/set-embeddings.ts).
  // Stripped by the deploy when the API token cannot create Vectorize indexes.
  SETS_INDEX?: VectorizeIndex;
  /** SigLIP image embeddings of catalog photos (768 dims, cosine): photo-scan second opinion. */
  SIGLIP_INDEX?: VectorizeIndex;
  /** Service binding to the bricksvault-siglip Worker (SigLIP in a Container). */
  SIGLIP?: Fetcher;
  /** '0' turns the SigLIP scan second opinion off. */
  SIGLIP_FUSION?: string;
  // '0' = ignore extra official views (siglip_view_embeddings) in the second opinion.
  SIGLIP_VIEWS?: string;
  // Cloudflare Turnstile (optional bot protection for the shared-key photo scan).
  // SITE key is public (sent to the browser via /api/config); SECRET key is
  // server-only. When SECRET is unset, scan verification is skipped (opt-in).
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  RESEND_API_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  // Firebase Admin service-account JSON used by FCM HTTP v1 for native Android
  // notifications. Keep the complete JSON in a Worker secret; never expose it
  // through /api/config or logs.
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  // Google Play Integrity (lib/play-integrity.ts). Service account with the
  // Play Integrity API enabled, in the Cloud project linked in Play Console.
  // Unset = attestation off (the app skips it). PLAY_INTEGRITY_ENFORCED='1'
  // makes Android scans without a valid attestation take the Turnstile path.
  PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON?: string;
  PLAY_INTEGRITY_ENFORCED?: string;
  // HMAC key for attestation nonces/tokens; falls back to SUPABASE_JWT_SECRET.
  ATTESTATION_SECRET?: string;
  // Firecrawl web-scraping API (lego.com stock, eBay sold comps, Brickset enrichment).
  // On by default once the key is set. Set FIRECRAWL_ENABLED=0 to pause without removing the key.
  FIRECRAWL_API_KEY?: string;
  FIRECRAWL_ENABLED?: string;
  // Member-to-member swaps (routes/swaps.ts). Only "1" turns them on; off since 2026-12-28.
  SWAPS_ENABLED?: string;
  // Per-day Firecrawl CREDIT ceiling override (credits, not scrapes). Raise for
  // the one-time bootstrap; defaults to the api-quota cap otherwise.
  FIRECRAWL_DAILY_CREDITS?: string;
  // Comma-separated list of additional Firecrawl API keys for key rotation.
  // When set, each scrape call picks a random key from FIRECRAWL_API_KEY +
  // FIRECRAWL_API_KEYS; effectively multiplies the daily credit ceiling by the
  // number of keys. FIRECRAWL_DAILY_CREDITS must be set to the TOTAL across all
  // keys (e.g. 10 keys × 30,000 = 300,000) to avoid premature throttling.
  FIRECRAWL_API_KEYS?: string;
  // Per-key REMAINING credit balances, positionally aligned with the key list
  // (FIRECRAWL_API_KEY first, then FIRECRAWL_API_KEYS) — e.g. "19000,650000".
  // Keys are drained in that order, so put the one you want spent first in
  // FIRECRAWL_API_KEY. Counting starts from zero the first time a key is used, so
  // these are "credits left from now", not lifetime plan size. Omitted/zero
  // entries mean "unknown": that key is retired only by Firecrawl's own 402.
  FIRECRAWL_KEY_CREDITS?: string;
  // Discord (or any Discord-compatible) webhook for OPS alerts: dead crons and
  // providers that stopped succeeding. Same secret the d1-cost-watchdog workflow
  // uses. Unset = alerting is a no-op, the daily check still records its findings.
  DISCORD_OPS_WEBHOOK?: string;
  // PriceCharting REST API token (Collector tier, $4.99/month).
  // Enables pc_new_value + pc_complete_value as independent sold-comp sources
  // in the pricing blend. Zero Firecrawl credits — uses PriceCharting's own API.
  PRICECHARTING_TOKEN?: string;
  // Flag: PriceCharting account is on the Legendary tier, unlocking the optional
  // admin bulk CSV-upload path. The per-set /api/product path (loose-price +
  // sales-volume) works on any paid tier regardless of this flag.
  PRICECHARTING_PRO?: string;
  // Second lock protecting the PriceCharting quarantine. Admin source tuning
  // cannot re-enable its jobs until identity review is explicitly approved.
  PRICECHARTING_VERIFIED_ENABLED?: string;
  // Amazon Associates link-only is the default integration. Creators API is
  // separately gated and its product content must remain in KV for <24 hours.
  AMAZON_PARTNER_TAG_FR_WEB?: string;
  AMAZON_PARTNER_TAG_FR_ANDROID?: string;
  AMAZON_WEB_ENABLED?: string;
  AMAZON_ANDROID_ENABLED?: string;
  AMAZON_DEFAULT_MARKET?: string;
  AMAZON_CREATORS_PUBLIC_KEY?: string;
  AMAZON_CREATORS_PRIVATE_KEY?: string;
  AMAZON_CREATORS_ENABLED?: string;
  // Affiliate links for the other stores (lib/affiliate-links.ts).
  EPN_CAMPAIGN_ID?: string;
  AFFILIATE_LINK_TEMPLATES?: string;
  AFFILIATE_WEB_ENABLED?: string;
  AFFILIATE_ANDROID_ENABLED?: string;
  // Shadow rollout percentage for v3 reads (0, 10, 50, 100). The state is
  // always computed; this only controls whether it replaces legacy headlines.
  PRICING_V3_READ_PERCENT?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  // Patreon crowdfunding link (set via wrangler secret put PATREON_URL).
  // When set, the Support card on the Me tab shows a "Support on Patreon" button.
  PATREON_URL?: string;
}

export type Variables = {
  userId: string;
  userEmail?: string;
};
