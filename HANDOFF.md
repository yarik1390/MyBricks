# HANDOFF: live state and who is working on what

Shared between Claude Code and the Hermes agent so either can pick up where
the other left off. Read it at the start of every session; update it whenever
you start, pause or finish work. Rules for agents: `.hermes.md` (Hermes),
`CLAUDE.md` (Claude), full reference: `AGENTS.md`.

This is a public repository: no secrets, emails, account details or personal
notes in this file.

## How to use this file

1. **Before changing anything:** `git pull` on `main`, read "In flight" and the
   open PRs. If a row claims the files or area you need, do not edit them. Pick
   other work, or leave a note under "Notes between agents" and ask the owner.
2. **Claim your work:** add a row to "In flight" (agent, branch, area/files,
   started, status). Commit that row as the first commit on your branch so it
   shows up in your PR. If a quick claim on `main` is needed to warn the other
   agent early, keep it to that one line.
3. **While working:** keep the status cell current (`working`, `waiting on
   owner`, `CI red: <why>`, `paused: <where to resume>`).
4. **When you stop before finishing:** set status to `paused` and write under
   "Notes between agents" what is done, what is left, and the exact next step,
   so the other agent can continue the same branch.
5. **When merged and verified** (deploy, Android build, e2e-smoke, live
   `sw.js` VERSION): delete your row, add one line to "Recently shipped", and
   update "Live state".
6. A row older than 3 days with no matching open PR or branch activity is
   stale; the other agent may take the work over after noting it here.
7. Keep this file short. History lives in git and in `AGENTS.md` §11.

## Live state (update after each merge)

- Live web version: **v683** (`https://bricksvault.app/sw.js`), Android
  versionName follows it (1.0.683). Last merge: #297.
- Price accuracy (#275): weekly `price-accuracy` report Sun 05:00 UTC in
  Admin > Pricing, table `price_accuracy_reports`, flags to ops Discord.
- Price age (#274): v3 states carry `evidence_at` (set_valuation_state column);
  ranges widen 2.5 pts/side per month past the first, cap 20; set page shows
  "Price data from …" under the range.
- Brick Owl prices are ON (licensed 2026-12-28 while Swaps stays off): daily
  `brickowl-prices` job 20:30 UTC, `BRICKOWL_API_KEY` Worker secret, source
  tuning switch `brickowl`. First run 2026-12-28 OK. Since #279 the 6-month
  average is a `sold` signal at 0.6x weight with no sample count (never 'high'
  on its own). `brickowl-reblend` (:05 and :35 hourly, 800 a run) recomputes
  sets whose Brick Owl row changed since its last pass (watermark in
  app_settings `brickowl_reblend_*`); its first pass covers all ~7.7k sets.
- Swaps are OFF (2026-12-28, Brick Owl API condition): `SWAPS_ENABLED = "0"` in
  `worker/wrangler.toml` refuses every `/api/swaps` call (404 `swaps_off`), and
  `public/js/lib/swaps-feature.js` hides the screen. Swap data is kept. Do not
  turn swaps back on without the owner (it ends Brick Owl API use).
- Android: production access on Google Play was granted 2026-11-09; a production
  DRAFT of 1.0.668 (versionCode 100325) was staged 2026-12-09 via the manual
  "Play production release" workflow (#255); rollout waits on the owner.
  CI uploads new builds to the internal testing track only.
- Early access: Pro is unlocked for everyone (`EARLY_ACCESS_PRO = "1"` in
  `worker/wrangler.toml`); gold cosmetics stay for real buyers only.
- AI: 14-day trial, then free models (Workers AI, Groq) for every feature; BYOK
  removes limits.
- Pricing: BrickEconomy data is not used in the value model and not shown.
- Cron jobs run isolated with deadlines plus an hourly catch-up; the Admin
  console shows missed jobs and live progress.

## In flight

| Agent | Branch | Area / files | Started | Status |
|-------|--------|--------------|---------|--------|
| Claude | claude/project-thread-dg6c4f | Code-quality cleanup: worker shared helpers (encoding, google-oauth, rate-limit, app-settings, userHasProAccess), dead exports; frontend part waits for the Play rollout | 2027-01-02 | working |
| Claude | claude/project-thread-6aq6v3 | bol.com prices in Compare stores (NL/BE): worker/src/lib/bol.ts, routes/stores.ts, store-prices.js sponsored links. Off (BOL_ENABLED=0) until the owner's affiliate keys exist; merge waits for the Play rollout (touches public/) | 2027-01-02 | waiting on owner |
| Codex | codex/pricing-audit-20261212 (#259, draft) | Pricing audit | 2026-12-12 | on hold for the owner. #257 already shipped the portfolio-consistency work. Rebase on v670 before continuing: valuation-v3, market-sources and holding-basis changed. |

Old draft PRs #1, #2 (scanner OCR/CLIP experiments) and #31 (public
`/healthz`) are parked; nobody is working on them. Ask the owner before
reviving or closing them.

## Waiting on the owner

- Go-ahead for the first Play production release and rollout.
- Pro test purchase retry; a Lifetime Pro product in Play/RevenueCat if wanted.

## Recently shipped (newest first, keep about 10)

- #307 (worker only, live v683): D1 read replication ON (deploy keeps it `auto`; repo var `D1_READ_REPLICATION=disabled` is the kill switch) + per-request D1 sessions (`lib/d1-session.ts`: shared/anonymous GETs from replicas, user data + writes from primary, `X-D1-Bookmark` response header). Next, after the Play rollout: `public/js/api.js` echoes `X-D1-Bookmark` so every GET can use replicas. Also `idx_sme_value_unstable` (54% of D1 reads) and a siglip-backfill idle gate.
- Rebrickable Terms (2027-01-01, worker only): #300 no MOC images stored/served. Next PR: value model trains only on Brickset year/theme/subtheme/pieces (`brickset_facts`, filled by `brickset-facts` daily 01:00, 30 Brickset calls, year-by-year paging; training skips until 200 rows); server `image-prewarm` removed (no bulk Rebrickable image downloads, `/api/img` caches on view); `siglip-backfill` embeds Brickset copies of Rebrickable photos; SigLIP notebook downloads from Brickset. Rebrickable's Terms 5.4 + AI Policy forbid training any model on its content.
- #297 (v683): Scan is the raised centre button of the bottom bar (opens the barcode camera); no floating button on Vault/Minifigs.
- #290 (2027-01-01, worker only): Rebrickable's firewall refuses api/v3 from Workers, so set parts, set minifigs and minifig details come from the download files. `rebrickable-inventories` (hourly :55, 7 HEADs when unchanged) streams `inventory_parts.csv.gz` into `rb_set_inventories` (JSON per set, hash-compared, 6,000 sets/run, resumable) + `rb_parts`/`rb_colors`/`rb_part_images`; `/api/sets/:num/parts` reads it and copies into `set_parts` on first open. Search/lookup/import no longer call the API; catalog imports run daily. Alternates (MOCs) still need the API. Check with `pricing-check` mode `sql`, file `rebrickable-inventories.sql`.
- #293 (v682): sold families blend by geometric mean (PriceCharting no longer decides alone; backtest 57.5% -> 71.4% within band vs stored BrickLink); no formula/AI estimates on Gear/Books; brickowl-reblend keys v2 full pass; Pricing check modes `blend` and `sql` (encrypted).
- #292 (v681): pre-launch UI polish: admin tab badge, clipped labels at 360px (set bar, Insights, Sales, uk status), dark-mode yellow link buttons, scan tiles, Wrapped shows last year in January.
- #291 (2027-01-01): Rebrickable sync names a firewall block as an outage (503, token kept). Deploy + Android build switch the app to `https://api.bricksvault.app` (env.js, CSP, preconnect) once that Custom Domain answers `/api/config`; until the owner adds it, nothing changes (`scripts/resolve-api-base.sh`, `scripts/set-api-base.mjs`).
- #286 (2026-12-31): Brickset jobs. The barcode sweep wraps to page 1 past the last page Brickset serves (~13 of 250; it sat on page 15 for weeks). `brickset-enrich` drops a lane after 2 failures in a run. The single-set API call has no retries. The reason text no longer names retired Firecrawl, which Admin had read as "Brickset out of credits". Diagnose with `pricing-check` mode `brickset`.
- #281 (v678, 2026-12-31): old scraped eBay sold prices deleted (owner decision). `lib/ebay-sold-purge.ts` runs hourly as `ebay-sold-purge` (500 sets/run, ~11 runs), clears ebay_new_*/ebay_used_*/ebay_value, relabels eBay-priced sets and re-blends; idle once `app_settings.ebay_sold_purged_v1` is set. eBay Browse asks kept.
- #311 (2027-01-02): Brick Owl used 6-month/2-year averages feed `used_complete` (checked: ~0.84x PriceCharting complete, ~1.8x loose); used quarantine floor 0.1x retail; app text waits for the Play rollout.
- #280 (2026-12-30): `brickowl-reblend` lane, hourly :05/:35, re-blends sets with a new or changed Brick Owl price first (first pass = every Brick Owl set, ~5 h); index `idx_pricing_signals_source`; impact mode of "Brick Owl coverage check" reports `shown_with_bo`.
- #279 (v677, 2026-12-30): Brick Owl 6-month average counts as sales (`UNCOUNTED_SALE_SOURCES` in valuation-v3: 0.6x weight, 0 samples, never high, lone = low unless another family agrees within 1.4x); 2-year stays modeled; UI shows it as a guide; check workflow `mode=impact`.
- #275 (v676, 2026-12-29): weekly price-accuracy report (`price-accuracy`, Sun 05:00 UTC, Run now in Jobs): stored value ~30 days ago vs verified sold prices since, split by condition/price/age/status/confidence/source/theme, flags 20%+ bias, week-over-week slips; ops Discord; Admin > Pricing fold; table `price_accuracy_reports`.
- #274 (v675, 2026-12-29): price age. v3 states store `evidence_at` (sale date for sold comps, last re-check for guides/asks/estimates); low/high widen 2.5 pts per side per month past the first (cap 20); set page shows "Price data from …" under the range.
- #272 (v674, 2026-12-28): Brick Owl prices. Daily job stores the 6-month new average (2-year when none) as a modeled `brickowl_history` signal (prices sets without sold data, never moves sold-backed headlines); set page "Includes Brick Owl prices" link, methodology + data page credit. #269/#271: manual "Brick Owl coverage check" workflow (counts only).
- #268 (v673, 2026-12-28): swaps switched off on the server and in the app, data kept; Terms/Privacy say so. e2e serves the switch on to keep the dormant screen covered.
- #263 (v672, 2026-12-27): Price It picks retail sets from four price bands ($20-1,500, no classroom/BrickLink Designer/gear themes, pool ordered by set number); leaderboard returns `warming_up` until `LEADERBOARD_MIN_PUBLIC` (default 5) public collectors; CI actions moved to Node 24 majors, Play upload `tracks`; Android unit tests fetch Maven Central jars from Google's mirror (Maven Central 429s runners).
- #265 (2026-12-27, worker only): value model trains on real retail only (not the piece-count placeholder; placeholder-only sets keep the mixed fit); Gear/Books get no model estimate; a bundle worth under half its retail (game/clog with a bonus figure) gets no contents value; a lone sold family on a set <=3 years old that the model puts 1.6x away is low + source_conflict. BrickLink source still OFF.
- #264 (v671, 2026-12-27): legal recheck. Advisor prompt leaves out values resting on eBay alone (`ebayOnlyValue`), advisor shows an AI/not-financial-advice line, privacy (on-device AI) and terms (AI features) updated, compliance doc re-measured (open owner decisions listed in docs/pricing-partner-compliance.md §2a).
- #260 (2026-12-21, worker only): sales value-check test no longer date-bound (it broke main's worker tests on 2026-12-20); value-model new-release floor also covers announced sets (future launch date or next year), so they are never valued below LEGO retail (37 of 266 were).
- #253 (2026-12-07, worker only): Brickset Firecrawl lane reads raw HTML (no LLM extraction); unreleased sets never get reviews/old launch dates; db-hygiene scrubs invented Brickset fields (1,226 rows cleared and re-queued).
- #251 (2026-12-07, no sw bump): catalog piece-count retail placeholder ($11 on unreleased sets) never shown or kept over real prices; Brickset MSRP > LEGO.com price; prod data healed.
- #249 (v668, 2026-12-03): photo scanner wakes the SigLIP container (`POST /api/scan/warm`); scan_outcome names the step (local-ocr/brickognize/siglip); admin `POST /api/scan/siglip-check` + "SigLIP check" workflow (78 photos: 61 right, 1 wrong, 16 to AI; see scripts/scan-eval/RESULTS.md).
- #247 (v667, 2026-12-03): barcode rescans stay in the in-app scanner (no more switch to Google's after each scan); Shelf Snap hidden behind `SHELF_SCAN_ENABLED` in `public/js/lib/scan-features.js`.
- #245 (2026-12-02, worker only): Firecrawl retired (plan cancelled; keys empty since 2026-11-13). `FIRECRAWL_ENABLED=0` in wrangler.toml switches every lane off, the deploy no longer uploads FIRECRAWL_API_KEY(S), Admin lists it as retired. Bright Data (6 x 4,900/month), Decodo, ZenRows, the direct Brickset request and the Brickset API cover all scraping. Vitest keeps the dormant lane on for coverage.
- #243 (2026-12-01, v666): Advisor looks up live catalog data per question (`lib/advisor-lookups.ts`: named sets, smart-search matches, Retiring soon / deals / Coming soon lists; values via `enrichSetRecord` so withheld/BrickEconomy numbers never reach the model), sends the last 6 chat turns, and takes 👍/👎 ratings (`advisor_feedback`; question/answer text only with the user's "Share rated chats" opt-in, erased when turned off). Rated shared chats are the dataset for a later fine-tune of our own model.
- #241 (2026-12-01, v665): Android barcode scanning runs in our own getUserMedia camera view, decoded by self-hosted ZXing wasm (`lib/barcode-detector.js`, `/vendor/zxing/`), so Barcode/Photo/Shelf tabs stay on screen. Google's ML Kit Activity is only the fallback; the CameraX embedded scanner is opt-in (`localStorage bv_scan_live=1`). Watch `scan_path` `barcode:wv-zxing` vs `wv-*` fallbacks.
- #239 (2026-12-01, v664): Android Scan opens ML Kit's scanner at once when the live scanner can't start (no "How would you like to identify it?" step); backing out returns to the Barcode/Photo/Shelf switcher. Native live start failed on every open Nov 17-30 (`lfail:error`), cause still unknown.
- #231 (2026-11-27): SigLIP scan second opinion also matches extra official views (LEGO.com gallery, Brickset extras, up to 8/set) as vectors `<set>#<hash>` (siglip_view_embeddings); kill switch `SIGLIP_VIEWS=0`. 821 views / 130 sets live after first run.
- 2026-11-26 #224 (worker + new `siglip/` service): photo scans get a SigLIP second opinion when Brickognize is unsure. `bricksvault-siglip` Worker runs SigLIP base in a Cloudflare Container (own `deploy-siglip.yml`), reached only via the `SIGLIP` service binding; catalog image vectors in Vectorize `bricksvault-siglip` (768, cosine), filled by `siglip-backfill` (*/10, progress in `siglip_embeddings`). Fused margin >= 0.20 answers as `brickognize+siglip` (medium). Kill switch: `SIGLIP_FUSION=0`. If the siglip Worker is missing, deploy-worker strips the binding, so re-dispatch Deploy Brickvault after the first siglip deploy.
- 2026-11-26 #221 (worker-only): BrickLink blocked the Store API for passing its daily limit (access needs a manual restore by BrickLink support, the owner emails them). Every BrickLink HTTP attempt, retries included, is now booked before sending in a rolling 24h window (cap 4,000, fail closed). Set pages no longer call BrickLink, max 1 retry, HTTP 400 = no-data. Never add a BrickLink call outside `blFetch` in `lib/bricklink.ts`.
- 2026-11-25 #215 + #216 (worker-only): Workers AI pre-translates all set descriptions until 30 Nov (*/5 cron, Cloudflare startup credits), and smart catalog search (bge-m3 embeddings in Vectorize `bricksvault-sets`, hourly :20 `embed-sets`).
- 2026-11-25 #217 + #218: scan eval with EmbeddingGemma 2 = 63% top-1 / 91% top-5 (67 photos) vs Brickognize 90%, so not integrated; translate runs no longer red for a few refused replies. TODO after 30 Nov: remove the `*/5 * * * *` cron + case.

- #211 (2026-11-20) AI trial countdown pill on Profile, last-3-days snackbar, push at 3 days left and at the end.
- #210 (2026-11-20) AI trial starts on first app open (GET /api/me), so "days left" counts down instead of sticking at 14.
- #209 (2026-11-18) Affiliate tagging for LEGO.com/eBay/Walmart/Target links (off until ids are set in wrangler.toml).
- #207 (2026-11-13) Fixes from the deep-testing report (23 findings).
- #206 (2026-11-13) Set page always opens at the top when opened from a list.
- #205 (2026-11-13) Admin: live job progress and a concrete fix per failing job.
- #204 (2026-11-13) Admin Run now clears a failing-job alert.
- #203 (2026-11-13) AI Gateway probe shows whether the gateway token works.
- #202 (2026-11-13) PriceCharting bulk import fits D1's 100-column result cap.
- #201 (2026-11-13) Cleaner eBay asks, opt-in community prices, smooth
  freshness decay.
- #200 (2026-11-13) Discover chips meet the 44 px tap target.
- #199 (2026-11-12) Scanner accepts clear Brickognize matches from 0.60.
- #197 (2026-11-13) Admin: three false alarms removed.

## Notes between agents

- 2026-12-26 Claude: set pages read LEGO.com and Brickset through the paid page
  lanes only for signed-in visitors. A crawler was using up the whole daily
  budget (Bright Data 900, Decodo 300, ZenRows 150) before the morning jobs ran.
  Don't call a paid lane from an anonymous request.
- 2026-12-26 Claude: Brickset pages are not retried through proxies after
  Brickset refuses them; use the API.
- 2026-12-26 Claude: a scheduled job must `flush()` its `Outbox`
  (`worker/src/lib/outbox.ts`) before returning. Cloudflare cancels unawaited
  sends when `scheduled()` ends.
- 2026-12-26 Claude: minifigure prices go through `lib/minifig-display.ts`
  (BrickLink figures may be shown for 24 hours, then only our rounded estimate).
- 2026-12-26 Claude: after v670 `recompute-blends` needs about 3 days to revisit
  every set, so a changed rule shows up gradually.

_(Leave dated notes here: "2026-11-13 Claude: ..." Remove them once the
other agent has acted on them.)_
