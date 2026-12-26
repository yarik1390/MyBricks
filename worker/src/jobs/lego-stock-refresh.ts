import type { Env } from '../types';
import { checkLegoStock, legoStockUpdate, normalizeLegoStockResult } from '../lib/lego-stock';
import { quotaRemaining } from '../lib/api-quota';
import { firecrawlEnabled } from '../lib/pricing-flags';
import { sourceEnabled } from '../lib/source-config';
import { brightDataEnabled } from '../lib/brightdata-keys';
import { decodoAvailable } from '../lib/decodo';
import { zenrowsAvailable } from '../lib/zenrows';
import { FIRECRAWL_MAX_CONCURRENCY } from '../lib/firecrawl';
import { reportProgress } from '../lib/job-progress';

/**
 * Proactively refresh LEGO.com stock + retirement status. Phase-2 lean scope:
 * only ACTIVE (non-retired) sets that are OWNED or WISHLISTED, on a 14-day cycle
 * — the sets users actually track for availability/retirement. The broad catalog
 * is left to the formula retirement-risk model so the ongoing Firecrawl credit
 * footprint stays within budget (~25k/mo). Prioritises: never-checked first,
 * then retiring_soon, then stalest.
 *
 * Writes: lego_in_stock, lego_retiring_soon, lego_availability, lego_checked_at,
 * and (when Firecrawl returns a price) retail_price if the fetched value differs.
 */
// A scheduled Worker is cut off at 15 minutes and a slow LEGO.com page costs up
// to ~50 s (Firecrawl then Bright Data), so 200 sets at concurrency 2 never
// finished: every run from 2026-10-12 died as "stale" and its stock writes,
// held until the end, were lost. Stop starting batches after this budget and
// write each batch as it lands; the attempt stamps rotate the rest to tomorrow.
export const LEGO_STOCK_TIME_BUDGET_MS = 10 * 60_000;

export async function runLegoStockRefresh(env: Env, options: { limit?: number; budgetMs?: number } = {}) {
  const deadline = Date.now() + (options.budgetMs ?? LEGO_STOCK_TIME_BUDGET_MS);
  // Raw page lanes: Bright Data, Decodo, ZenRows, each with its own daily budget.
  const lanes = [
    ...((await sourceEnabled(env, 'brightdata')) && brightDataEnabled(env) ? ['brightdata'] : []),
    ...((await decodoAvailable(env)) ? ['decodo'] : []),
    ...((await zenrowsAvailable(env)) ? ['zenrows'] : []),
  ];
  const hasBrightData = lanes.length > 0;
  const hasFirecrawl = (await sourceEnabled(env, 'firecrawl')) && firecrawlEnabled(env);
  if (!hasBrightData && !hasFirecrawl) {
    return { processed: 0, updated: 0, failed: 0, no_data: 0, partial: 0, limit: 0, skipped: 'Bright Data and Firecrawl disabled or unconfigured' };
  }

  const requestedLimit = Number(options.limit);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(Math.floor(requestedLimit), 200)
    : 100;

  // Size to remaining daily credits WITHOUT reserving — the per-scrape guard in
  // firecrawlScrape is the sole real-credit meter (5cr/json extract). Reserving up
  // front here would double-count against that guard and make the admin Firecrawl
  // credits panel over-report.
  const remaining = await quotaRemaining(env, 'firecrawl');
  if (!hasBrightData && remaining < 5) return { processed: 0, updated: 0, failed: 0, no_data: 0, partial: 0, limit: 0, skipped: 'firecrawl daily ceiling reached' };
  // Going on with every budget spent reads nothing, yet stamps each set as
  // tried and sends it to the back of the queue.
  let pages = Math.floor((hasFirecrawl ? remaining : 0) / 5);
  for (const lane of lanes) pages += await quotaRemaining(env, lane);
  if (pages < 1) return { processed: 0, updated: 0, failed: 0, no_data: 0, partial: 0, limit: 0, skipped: 'page budget for today is used up' };
  const effLimit = Math.min(limit, pages);

  // Owned/wishlisted sets first; when that pool runs dry, keep going catalog-wide
  // over active retail sets. This makes the lane the authoritative retail-price +
  // stock-truth source instead of only a per-user checker.
  //
  // First of all (prio 2): coming-soon sets whose launch day has come, or has no
  // known date but a year that has arrived, every 3 days. Reading their page is
  // how the app learns that they are on sale.
  const { results } = await env.DB.prepare(`
    SELECT candidates.set_num FROM (
      SELECT up.set_num, 2 AS prio
      FROM (SELECT set_num FROM upcoming_sets
            UNION SELECT set_num FROM lego_sets WHERE lego_availability IN ('coming_soon', 'pre_order')) up
      JOIN lego_sets ls0 ON ls0.set_num = up.set_num
      WHERE COALESCE(ls0.retired, 0) = 0
        AND CASE WHEN ls0.launch_date IS NOT NULL THEN date(ls0.launch_date) <= date('now')
                 ELSE COALESCE(ls0.year, 0) <= CAST(strftime('%Y', 'now') AS INTEGER) END
        AND (ls0.lego_checked_at IS NULL OR ls0.lego_checked_at < datetime('now', '-3 days'))
        AND NOT EXISTS (SELECT 1 FROM set_market_ext e WHERE e.set_num = up.set_num
          AND e.lego_attempted_at >= datetime('now', '-3 days'))
      UNION ALL
      SELECT ls.set_num, COALESCE(ls.lego_retiring_soon, 0) AS prio
      FROM lego_sets ls
      WHERE ls.retired = 0
        AND (ls.lego_checked_at IS NULL OR ls.lego_checked_at < datetime('now', '-14 days'))
        AND (
          EXISTS (SELECT 1 FROM user_collection uc WHERE uc.set_num = ls.set_num AND uc.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM user_wishlist uw WHERE uw.set_num = ls.set_num)
        )
      UNION ALL
      SELECT ls2.set_num, 0 AS prio
      FROM lego_sets ls2
      WHERE ls2.retired = 0
        AND (ls2.lego_checked_at IS NULL OR ls2.lego_checked_at < datetime('now', '-30 days'))
        AND ls2.retail_price IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM user_collection uc2 WHERE uc2.set_num = ls2.set_num AND uc2.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM user_wishlist uw2 WHERE uw2.set_num = ls2.set_num)
    ) candidates LEFT JOIN set_market_ext ext ON ext.set_num=candidates.set_num
    WHERE ext.lego_attempted_at IS NULL OR ext.lego_attempted_at < datetime('now',
      CASE ext.lego_attempt_status WHEN 'partial' THEN '-1 day' ELSE '-1 hour' END)
    GROUP BY candidates.set_num
    ORDER BY (MAX(prio) = 2) DESC, (ext.lego_attempted_at IS NOT NULL), ext.lego_attempted_at, MAX(prio) DESC, candidates.set_num
    LIMIT ?
  `).bind(effLimit).all<{ set_num: string }>();

  if (!results.length) return { processed: 0, updated: 0, failed: 0, no_data: 0, partial: 0, limit: effLimit };

  let processed = 0;
  let updated = 0;
  let failed = 0;
  let no_data = 0;
  let partial = 0;
  let stopped_early = false;

  // A catalog-wide limit of 200 cannot run serially within a scheduled Worker
  // invocation. Use the account-wide Firecrawl concurrency ceiling because any
  // Bright Data miss can fall through to Firecrawl.
  for (let i = 0; i < results.length; i += FIRECRAWL_MAX_CONCURRENCY) {
    reportProgress(i, results.length, 'Checking LEGO.com pages');
    if (Date.now() >= deadline) { stopped_early = true; break; }
    const stmts: D1PreparedStatement[] = [];
    const batch = results.slice(i, i + FIRECRAWL_MAX_CONCURRENCY);
    const outs = await Promise.all(batch.map(async ({ set_num }) => {
      try {
        return { set_num, stock: normalizeLegoStockResult(await checkLegoStock(set_num, env)), failed: false };
      } catch {
        return { set_num, stock: null, failed: true };
      }
    }));

    for (const out of outs) {
      processed++;
      const observedStock = out.stock?.in_stock != null || out.stock?.availability != null;
      const status = out.failed ? 'error' : out.stock === null ? 'unknown' : observedStock ? 'ok' : 'partial';
      // Null mixes transport and extraction misses; it is NOT verified absence.
      // A short retry rotates the queue without pretending an observation.
      await env.DB.prepare(`INSERT INTO set_market_ext (set_num,lego_attempted_at,lego_attempt_status)
        VALUES (?1,datetime('now'),?2) ON CONFLICT(set_num) DO UPDATE SET
        lego_attempted_at=excluded.lego_attempted_at,lego_attempt_status=excluded.lego_attempt_status`)
        .bind(out.set_num, status).run();
      if (out.failed) { failed++; continue; }
      const { set_num, stock } = out;
      if (stock === null) { no_data++; continue; }
      // Retirement/price-only observations must not rejuvenate existing stock.
      if (!observedStock || stock.retiring_soon == null) partial++;
      stmts.push(legoStockUpdate(env.DB, set_num, stock));
    }
    if (stmts.length) {
      const writes = await env.DB.batch(stmts);
      updated += writes.reduce((sum, write) => sum + (write.meta.changes ?? 0), 0);
    }
    // Gallery photos for the scan model's training set (best effort, never fails the run).
    const photos = outs.flatMap((o) => (o.stock?.images ?? []).map((url) => [o.set_num, url]));
    for (let j = 0; j < photos.length; j += 50) { // D1: 100 bound params per statement
      const chunk = photos.slice(j, j + 50);
      await env.DB.prepare(`INSERT OR IGNORE INTO training_images (set_num, url, source)
        VALUES ${chunk.map(() => "(?, ?, 'lego.com')").join(', ')}`).bind(...chunk.flat()).run().catch(() => {});
    }
  }

  return { processed, updated, failed, no_data, partial, limit: effLimit, ...(stopped_early ? { stopped_early } : {}) };
}
