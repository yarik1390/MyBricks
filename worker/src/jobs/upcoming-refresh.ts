import type { Env } from '../types';
import { fetchUpcomingSets, upcomingScrapersAvailable } from '../lib/upcoming';
import { healPlaceholderRetail } from '../lib/retail-placeholder';

/**
 * Refresh the upcoming/coming-soon feed (G2b). One Firecrawl (or Bright Data) scrape of the
 * LEGO.com coming-soon listing per run (cheap; the page is small and changes
 * slowly). Listing scrapes can be partial: absence is never release evidence.
 */
export async function runUpcomingRefresh(env: Env) {
  let removed = await pruneReleasedUpcoming(env);
  const cleared = await clearRetiringOnUpcoming(env);
  if (!(await upcomingScrapersAvailable(env))) return { upserted: 0, removed, cleared, skipped: 'Firecrawl and Bright Data disabled' };

  const items = await fetchUpcomingSets(env);
  // Empty or partial scrapes never establish that omitted products released.
  if (!items.length) return { upserted: 0, removed, cleared, skipped: 'no items scraped' };

  const stamp = new Date().toISOString();
  const stmts = items.map((it) => env.DB.prepare(`
    INSERT INTO upcoming_sets (set_num, name, price_usd, availability, scraped_at)
    VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT(set_num) DO UPDATE SET name=?2, price_usd=?3, availability=?4, scraped_at=?5
  `).bind(it.set_num, it.name, it.price_usd, it.availability, stamp));
  for (let i = 0; i < stmts.length; i += 90) await env.DB.batch(stmts.slice(i, i + 90));

  removed += await pruneReleasedUpcoming(env);
  // LEGO.com's announced price replaces the catalog's $11-style placeholder
  // right away, before the next alert run reads it.
  const retailHealed = await healPlaceholderRetail(env);
  return { upserted: items.length, removed, cleared: cleared + await clearRetiringOnUpcoming(env), retailHealed };
}

// Fresh stock must be a valid observation, not an invalid/future timestamp.
const RELEASED = `(retired = 1 OR (
  datetime(lego_checked_at) >= datetime('now', '-7 days')
  AND datetime(lego_checked_at) <= datetime('now')
  AND lego_availability IN ('in_stock', 'back_order', 'sold_out', 'retiring')
))`;

// Brickset's US launch date has come, and LEGO.com has not said "coming soon"
// since. Without this a set stays "coming soon" until its page is read again.
const LAUNCHED = `(date(launch_date) <= date('now')
  AND NOT (COALESCE(lego_availability, '') IN ('coming_soon', 'pre_order')
    AND COALESCE(date(lego_checked_at) > date(launch_date) AND datetime(lego_checked_at) >= datetime('now', '-14 days'), 0))
  AND NOT EXISTS (SELECT 1 FROM upcoming_sets seen WHERE seen.set_num = lego_sets.set_num
    AND date(seen.scraped_at) > date(lego_sets.launch_date) AND datetime(seen.scraped_at) >= datetime('now', '-14 days')))`;

async function pruneReleasedUpcoming(env: Env): Promise<number> {
  const res = await env.DB.prepare(
    `DELETE FROM upcoming_sets WHERE set_num IN (SELECT set_num FROM lego_sets WHERE ${RELEASED} OR ${LAUNCHED})`,
  ).run();
  let removed = res.meta.changes ?? 0;
  // Sets known only from news reports: out once the reported day and the set's
  // year have come (the mirror of promoteUpcoming in exa-news.ts).
  removed += await env.DB.prepare(
    `DELETE FROM upcoming_sets WHERE scraped_at IS NULL AND set_num IN (
       SELECT ls.set_num FROM lego_sets ls
       WHERE ls.year <= CAST(strftime('%Y', 'now') AS INTEGER)
         AND COALESCE(ls.lego_availability, '') NOT IN ('coming_soon', 'pre_order')
         AND (SELECT MAX(date(n.expected_date)) FROM set_news n WHERE n.set_num = ls.set_num AND n.kind = 'upcoming') <= date('now'))`,
  ).run().then((r) => r.meta.changes ?? 0).catch(() => 0);
  // The old "coming soon" stock reading no longer applies; the next page read
  // fills in the real one.
  await env.DB.prepare(
    `UPDATE lego_sets SET lego_availability = NULL, lego_in_stock = NULL
     WHERE lego_availability IN ('coming_soon', 'pre_order') AND ${LAUNCHED}`,
  ).run();
  return removed;
}

/**
 * A set LEGO lists as coming soon isn't retiring. Clear the flag a stock scrape
 * stored anyway (its parsers can match "Retiring soon" in LEGO.com's site
 * navigation) and the risk score cached from it, which the app also reads as
 * "retiring" at 70+. Runs even when the scrape is off or fails, so bad flags heal.
 */
export async function clearRetiringOnUpcoming(env: Env): Promise<number> {
  try {
    const res = await env.DB.prepare(
      `UPDATE lego_sets SET lego_retiring_soon = 0, retirement_risk_score = 0
       WHERE NOT COALESCE(${RELEASED}, 0)
         AND (lego_retiring_soon = 1 OR COALESCE(retirement_risk_score, 0) > 0)
         AND (set_num IN (SELECT set_num FROM upcoming_sets)
              OR COALESCE(lego_availability, '') IN ('coming_soon', 'pre_order'))`,
    ).run();
    return (res.meta.changes as number | undefined) ?? 0;
  } catch {
    return 0; // upcoming_sets may not exist yet on a fresh DB
  }
}
