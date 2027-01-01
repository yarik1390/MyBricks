import type { Env } from '../types';
import { firecrawlScrape, FirecrawlRateLimitedError } from '../lib/firecrawl';
import { firecrawlEnabled } from '../lib/pricing-flags';
import { sourceEnabled } from '../lib/source-config';
import { quotaRemaining, spendQuotaFailClosed } from '../lib/api-quota';
import { isPlaceholderDescription } from '../lib/describe-i18n';
import { fetchBricksetDetails, lastBricksetApiError, lastBricksetApiNoSuchSet, type BricksetDetails } from '../lib/brickset';
import { brightDataUnlock } from '../lib/brightdata';
import { brightDataEnabled } from '../lib/brightdata-keys';
import { parseBricksetHtml, type BricksetScrape } from '../lib/brightdata-parsers';
import { fetchWithRetry } from '../lib/http';
import { backupScrape, backupScrapersAvailable } from '../lib/backup-scrapers';
import { reportProgress } from '../lib/job-progress';
import { realRetailSql } from '../lib/valuation';

// Plausibility gates for scraped Brickset values — the LLM extraction can
// occasionally grab the wrong number (e.g. a piece count as the price, or a free
// gift-with-purchase $0 MSRP), so each numeric/date field is range-checked before
// it's written. Out-of-range values are dropped so they can't corrupt downstream
// valuations (brickset_msrp can feed retail_price, a plausibility corroborator).
const inRange = (v: unknown, min: number, max: number): number | null =>
  (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const intInRange = (v: unknown, min: number, max: number): number | null => {
  const n = inRange(v, min, max);
  return n == null ? null : Math.round(n);
};
const plausibleDate = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const y = Number(s.slice(0, 4));
  return y >= 1949 && y <= 2035 ? s : null;
};

/**
 * A set that isn't out yet has no reviews, no rating, can't have launched more
 * than a year before its catalog year and can't have retired already. Those
 * fields are dropped for it whatever the lane says (an LLM extraction once
 * stored "4.5 stars, 150 reviews, launched 2017" on 2027 Super Mario sets).
 */
export function scrubUnreleased(d: BricksetScrape, year: number | null, now = new Date()): BricksetScrape {
  const thisYear = now.getUTCFullYear();
  if (!year || year <= thisYear) return d;
  const out = { ...d };
  out.rating = null;
  out.review_count = null;
  const launch = plausibleDate(out.launch_date);
  if (launch && Number(launch.slice(0, 4)) < year - 1) out.launch_date = null;
  const exit = plausibleDate(out.exit_date);
  if (exit && exit <= now.toISOString().slice(0, 10)) out.exit_date = null;
  return out;
}

// Brickset's own API as a lane. Its daily allowance is small (90 calls) and is
// shared with the on-demand photo gallery, so a run takes at most
// API_LANE_PER_RUN and always leaves API_LANE_RESERVE for users. It exists
// because every page-scrape lane can be down at once: from 2026-11-09 to 11-12
// brickset.com answered direct fetches with 403, Firecrawl had no credits and
// Bright Data got 520, so the job failed 79 of 80 sets, six runs in a row,
// while the API answered normally.
// The daily bulk sweep (jobs/backfill-upc.ts) reads 250 sets per call, so this
// one-set-per-call lane only covers what the sweep misses.
const API_LANE_PER_RUN = 15;
const API_LANE_RESERVE = 20;

export function detailsToScrape(d: BricksetDetails): BricksetScrape {
  let tags: string[] | null = null;
  try {
    const parsed = d.tags ? JSON.parse(d.tags) : null;
    if (Array.isArray(parsed)) tags = parsed.map(String);
  } catch { /* malformed tags are dropped */ }
  return {
    msrp_usd: d.msrp,
    launch_date: d.launchDate ? d.launchDate.slice(0, 10) : null,
    exit_date: d.exitDate ? d.exitDate.slice(0, 10) : null,
    theme_group: d.themeGroup,
    category: d.category,
    subtheme: d.subtheme,
    age_min: d.ageMin,
    age_max: d.ageMax,
    packaging_type: d.packagingType,
    instructions_count: d.instructionsCount,
    additional_image_count: d.additionalImageCount,
    description: d.description,
    tags,
    rating: d.rating,
    review_count: d.reviewCount,
    brickset_set_id: d.setId,
    dimensions: d.dimensions,
  };
}

const BRICKSET_NOT_FOUND = /^\s*Sorry, we don't have a set with that number/i;
/**
 * Backfill Brickset enrichment data for sets whose brickset_enriched_at is
 * NULL or stale (>90 days). Reads brickset.com/sets/{setNum} pages through
 * the cheapest lane that works (direct, Decodo, ZenRows, a capped share of
 * the Brickset API, Firecrawl, Bright Data; see the loop), populating the 19
 * brickset_* columns. When brickset.com refuses us (401/403/429) that is their
 * answer: the rest of the run uses only their API, never a proxy.
 *
 * Prioritises: un-enriched sets first, then modern sets (year DESC), then
 * owned/wishlisted sets ahead of the general catalog.
 */
export const BRICKSET_TIME_BUDGET_MS = 8 * 60_000;

export async function runBricksetEnrich(env: Env, options: { limit?: number; budgetMs?: number } = {}) {
  const deadline = Date.now() + (options.budgetMs ?? BRICKSET_TIME_BUDGET_MS);
  const hasBrightData = (await sourceEnabled(env, 'brightdata')) && brightDataEnabled(env);
  const hasBackup = await backupScrapersAvailable(env);
  // The Firecrawl lane is skipped (not the job) once the day's credits are spent.
  const hasFirecrawl = (await sourceEnabled(env, 'firecrawl')) && firecrawlEnabled(env)
    && (await quotaRemaining(env, 'firecrawl')) >= 5;

  let apiLaneLeft = env.BRICKSET_API_KEY
    ? Math.max(0, Math.min(API_LANE_PER_RUN, (await quotaRemaining(env, 'brickset')) - API_LANE_RESERVE))
    : 0;

  // A lane that fails twice in a row is skipped for the rest of the run. Each
  // failing lane costs up to 20s per set, so with brickset.com timing out on
  // every lane a run read 5 sets in its 8 minutes and deferred the other 75
  // (2026-12-29 to 12-31), and the Brickset API lane was reached too late.
  const LANE_STRIKES = 2;
  const strikes = { direct: 0, backup: 0, api: 0, brightdata: 0 };
  const laneUp = (lane: keyof typeof strikes) => strikes[lane] < LANE_STRIKES;
  const laneResult = (lane: keyof typeof strikes, ok: boolean) => { strikes[lane] = ok ? 0 : strikes[lane] + 1; };

  let apiLaneWorked = false;
  let apiLaneTried = false;
  let pagesRefused = false;
  const requestedLimit = Number(options.limit);
  const effLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(Math.floor(requestedLimit), 200)
    : 50;

  const { results } = await env.DB.prepare(`
    SELECT ls.set_num, ls.year, ls.brickset_enriched_at
    FROM lego_sets ls LEFT JOIN set_market_ext ext ON ext.set_num=ls.set_num
    -- A recent set with no piece count yet (Rebrickable lists new sets with 0
    -- parts until they are inventoried) is read again weekly, not every 90
    -- days: the value model prices it from its pieces (21065 Sagrada Família,
    -- 12,060 pieces, was valued below retail with 0, 2026-11-06).
    WHERE (ls.brickset_enriched_at IS NULL OR ls.brickset_enriched_at < datetime('now', '-90 days')
           OR (COALESCE(ls.pieces, 0) = 0 AND ls.year >= CAST(strftime('%Y', 'now') AS INTEGER) - 1
               AND ls.brickset_enriched_at < datetime('now', '-7 days')))
      AND (ext.brickset_attempted_at IS NULL OR ext.brickset_attempted_at < datetime('now',
        CASE WHEN ext.brickset_attempt_status = 'error' THEN '-1 hour'
             WHEN COALESCE(ls.pieces, 0) = 0 AND ls.year >= CAST(strftime('%Y', 'now') AS INTEGER) - 1 THEN '-7 days'
             ELSE '-90 days' END))
      AND ls.year >= 2000
    ORDER BY
      (ext.brickset_attempted_at IS NOT NULL), ext.brickset_attempted_at,
      CASE WHEN ls.brickset_enriched_at IS NULL THEN 0 ELSE 1 END,
      CASE WHEN EXISTS (
        SELECT 1 FROM user_collection uc WHERE uc.set_num = ls.set_num AND uc.deleted_at IS NULL
      ) OR EXISTS (
        SELECT 1 FROM user_wishlist uw WHERE uw.set_num = ls.set_num
      ) THEN 0 ELSE 1 END,
      COALESCE(ls.year, 0) DESC
    LIMIT ?
  `).bind(effLimit).all<{ set_num: string; year: number | null; brickset_enriched_at: string | null }>();

  if (!results.length) return { processed: 0, updated: 0, limit: effLimit };

  let processed = 0;
  let updated = 0;
  let failed = 0;
  let no_data = 0;
  let deferred = 0;
  const stmts: D1PreparedStatement[] = [];
  const attempt = (setNum: string, status: string) => stmts.push(env.DB.prepare(
    `INSERT INTO set_market_ext (set_num, brickset_attempted_at, brickset_attempt_status)
     VALUES (?1, datetime('now'), ?2) ON CONFLICT(set_num) DO UPDATE SET
     brickset_attempted_at=excluded.brickset_attempted_at, brickset_attempt_status=excluded.brickset_attempt_status`,
  ).bind(setNum, status));

  for (const { set_num, year } of results) {
    reportProgress(processed, results.length, `Reading ${set_num}`);
    processed++;
    const url = `https://brickset.com/sets/${set_num}`;

    // Lane order (2026-10-27, by cost): a direct fetch (free) → Decodo →
    // ZenRows (free plans, monthly) → Firecrawl json extract (5 credits from a
    // balance that does not renew) → Bright Data last (brickset.com answers its
    // unlocker with HTTP 520). The raw-HTML lanes share one parser.
    let data: BricksetScrape | null = null;
    let rateLimited = false;
    if (Date.now() > deadline) { deferred++; continue; }

    // Every lane is down for this run (refused, failing twice in a row, or the
    // API share used): the rest wait for the next run instead of each failing.
    const pagesDown = pagesRefused || (!laneUp('direct') && (!hasBackup || !laneUp('backup'))
      && !hasFirecrawl && (!hasBrightData || !laneUp('brightdata')));
    const apiDown = apiLaneLeft <= 0 || !laneUp('api');
    if (pagesDown && apiDown && failed > 0) {
      deferred++;
      continue;
    }

    const direct = pagesRefused ? 'refused' : laneUp('direct') ? await fetchBricksetDirect(url) : null;
    if (direct === 'refused') pagesRefused = true;
    else if (laneUp('direct')) laneResult('direct', direct !== null);
    if (direct === 'missing') { no_data++; attempt(set_num, 'no_data'); continue; }
    data = direct === 'refused' ? null : direct;
    if (!data && hasBackup && !pagesRefused && laneUp('backup')) {
      const html = await backupScrape(url, env, { timeoutMs: 20_000 });
      if (html) data = parseBricksetHtml(html);
      laneResult('backup', !!data);
    }
    if (!data && apiLaneLeft > 0 && laneUp('api')) {
      if (await spendQuotaFailClosed(env, 'brickset')) {
        apiLaneLeft--;
        apiLaneTried = true;
        const details = await fetchBricksetDetails(set_num, env).catch(() => null);
        laneResult('api', !!details || lastBricksetApiNoSuchSet);
        if (details) { data = detailsToScrape(details); apiLaneWorked = true; }
        // Brickset's API answered and has no such set (promo/HQ numbers): that
        // is verified no-data, not a provider failure.
        else if (lastBricksetApiNoSuchSet) { apiLaneWorked = true; no_data++; attempt(set_num, 'no_data'); continue; }
      } else {
        apiLaneLeft = 0;
      }
    }
    if (!data && hasFirecrawl && !pagesRefused) {
      // Raw HTML through the shared parser, never an LLM "json" extraction:
      // on pages with nothing to extract (unreleased sets, gear) the model
      // invented ratings, review counts, launch dates and descriptions
      // (67012 The Joker Wall Art: "4.5 stars, 105 reviews, launched 2022").
      const page = await firecrawlScrape<{ rawHtml?: string }>(
        { url, formats: ['rawHtml'], timeoutMs: 20_000, throwOnRateLimit: true },
        env,
      ).catch((e) => {
        if (e instanceof FirecrawlRateLimitedError) { rateLimited = true; return null; }
        throw e;
      });
      const html = page?.data?.rawHtml;
      if (html) data = parseBricksetHtml(html);
    }
    if (!data && hasBrightData && !pagesRefused && laneUp('brightdata')) {
      const html = await brightDataUnlock(url, env, { timeoutMs: 20_000 });
      if (html) data = parseBricksetHtml(html);
      laneResult('brightdata', !!data);
    }
    if (data) rateLimited = false;

    if (!data && rateLimited) {
      // Firecrawl was only busy. Leave the attempt clock untouched so the set
      // is retried first next run; this is not a provider failure.
      deferred++;
      continue;
    }

    if (!data && (apiLaneWorked || (pagesRefused && !apiLaneTried)) && apiLaneLeft <= 0) {
      // The page lanes are down and the API lane has used its share (for this
      // run or the day): the set simply waits for the next run or the sweep.
      deferred++;
      continue;
    }

    if (!data) {
      // A null result is a provider/network failure, not verified no-data.
      // Leave freshness untouched so the next run can retry after recovery.
      failed++;
      attempt(set_num, 'error');
      continue;
    }

    const d = scrubUnreleased(data, year);
    // Brickset answers an unknown set number with a normal page whose
    // description is its own "not in our database" notice (889 Gear rows
    // carried it as their description). That's verified no-data, not text.
    if (BRICKSET_NOT_FOUND.test(String(d.description || ''))) { no_data++; attempt(set_num, 'no_data'); continue; }

    // Build a sparse SET clause — only write non-null values to preserve any
    // existing data from the Brickset API path.
    const fields: string[] = [`brickset_enriched_at=datetime('now')`];
    const binds: (string | number | null)[] = [];

    const maybe = <T extends string | number | null>(col: string, val: T | undefined | null) => {
      if (val != null && val !== '') { fields.push(`${col}=?`); binds.push(val as string | number); }
    };

    const msrp = inRange(d.msrp_usd, 1, 2000);
    maybe('brickset_msrp', msrp);
    // Also seed the canonical ROI field (retail_price) when it has no real value
    // yet — the cron used to fill brickset_msrp only, leaving retail_price null so
    // ROI/discount math fell back to estimates. An existing real (market-derived)
    // retail is kept; the catalog import's piece-count placeholder is not one.
    if (msrp != null) {
      fields.push(`retail_price=CASE WHEN ${realRetailSql('lego_sets')} THEN retail_price ELSE ? END`);
      binds.push(msrp);
    }
    maybe('launch_date', plausibleDate(d.launch_date));
    maybe('exit_date', plausibleDate(d.exit_date));
    maybe('theme_group', d.theme_group);
    maybe('category', d.category);
    maybe('subtheme', d.subtheme);
    maybe('age_min', intInRange(d.age_min, 0, 99));
    maybe('age_max', intInRange(d.age_max, 0, 99));
    maybe('packaging_type', d.packaging_type);
    maybe('instructions_count', intInRange(d.instructions_count, 0, 100));
    maybe('additional_image_count', intInRange(d.additional_image_count, 0, 2000));
    if (!isPlaceholderDescription(d.description)) maybe('brickset_description', d.description);
    maybe('brickset_rating', inRange(d.rating, 0, 5));
    maybe('brickset_review_count', intInRange(d.review_count, 0, 1_000_000));
    maybe('brickset_set_id', intInRange(d.brickset_set_id, 1, 100_000_000));
    maybe('brickset_dimensions', d.dimensions);
    // Fill a missing piece count only; a Rebrickable count is never replaced.
    const pieces = intInRange(d.pieces, 1, 50_000);
    if (pieces != null) { fields.push('pieces=CASE WHEN COALESCE(pieces, 0) = 0 THEN ? ELSE pieces END'); binds.push(pieces); }
    if (Array.isArray(d.tags) && d.tags.length) {
      // Scraped tags can carry a "|x" metadata suffix ("Harry Potter|n") that
      // must never reach the UI — store the bare label.
      const tags = d.tags.map((t) => String(t).split('|')[0].trim()).filter(Boolean);
      if (tags.length) {
        fields.push('brickset_tags=?');
        binds.push(JSON.stringify(tags));
      }
    }

    if (fields.length === 1) { no_data++; attempt(set_num, 'no_data'); continue; }
    attempt(set_num, 'ok');
    stmts.push(env.DB.prepare(
      `UPDATE lego_sets SET ${fields.join(', ')} WHERE set_num=?`,
    ).bind(...binds, set_num));
    updated++;
  }

  for (let i = 0; i < stmts.length; i += 90) {
    await env.DB.batch(stmts.slice(i, i + 90));
  }
  // No aggregate health write — firecrawlScrape records each scrape attempt
  // (real ok/fail + error message) inside the wrapper; a batch tally here would
  // double-count and clobber the real error with "unknown error".
  // When every set failed, say which lanes were tried so the admin console
  // shows the cause instead of only "failed 80".
  // Firecrawl is retired (PR #245): it is named only while a key is still set
  // and has run dry. Naming it on every run made the admin console read the
  // job as "Brickset is out of credits, top it up" (2026-12-31), which it was
  // not: the Brickset key was valid with calls left.
  const reason = failed && !updated
    ? [pagesRefused ? 'brickset.com refuses page reads' : 'brickset.com pages did not load', hasBackup ? null : 'no backup scraper',
       hasFirecrawl || !firecrawlEnabled(env) ? null : 'Firecrawl lane unavailable',
       hasBrightData ? null : 'Bright Data off', lastBricksetApiError ? `Brickset API: ${lastBricksetApiError}` : null]
      .filter(Boolean).join('; ')
    : undefined;
  // A few sets failing in a run that did update others is retried an hour
  // later (error cooldown), not a broken job: it is reported as `partial`
  // so Admin does not stay red (2027-01-01 09:00: updated 19, one API
  // timeout, marked failed).
  if (updated > 0 && failed > 0) {
    return { processed, updated, partial: failed, failed: 0, no_data, deferred, limit: effLimit };
  }
  return { processed, updated, failed, no_data, deferred, limit: effLimit, ...(reason ? { reason } : {}) };
}

async function fetchBricksetDirect(url: string): Promise<BricksetScrape | 'missing' | 'refused' | null> {
  try {
    const resp = await fetchWithRetry(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Brickvault/1.0; +https://bricksvault.app)',
        Accept: 'text/html',
      },
      redirect: 'follow',
    }, { retries: 0, timeoutMs: 10_000 });
    // Brickset has no page for this set number: verified no-data, so the paid
    // lanes are not asked for it.
    if (resp.status === 404) return 'missing';
    if ([401, 403, 429].includes(resp.status)) return 'refused';
    if (!resp.ok) return null;
    return parseBricksetHtml(await resp.text());
  } catch {
    return null;
  }
}
