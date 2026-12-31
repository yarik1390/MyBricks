import type { Env } from '../types';
import { fetchBarcodesPage, BARCODE_PAGE_SIZE, getLastBarcodeFetchDiag, type BricksetEnrichment } from '../lib/brickset';
import { saveBarcodeStatements } from '../lib/barcodes';
import { spendQuotaFailClosed } from '../lib/api-quota';
import { isPlaceholderDescription } from '../lib/describe-i18n';

export interface BackfillResult {
  processed: number;
  filled: number;
  enriched?: number;
  catalogSize: number;
  method: 'bulk' | 'none';
  complete: boolean;
  nextPage?: number;
  error?: string;
  note?: string;
}

export interface BackfillOptions {
  startPage?: number;
  maxPages?: number;
  onProgress?: (progress: { processed: number; filled: number; nextPage?: number; complete: boolean }) => Promise<void>;
}

export function parseNextBackfillPage(error?: string | null): number {
  if (!error || /complete:true/.test(error)) return 1;
  const match = error.match(/next_page:(\d+)/);
  const n = match ? Number(match[1]) : 1;
  return Number.isFinite(n) && n > 0 ? n : 1;
}

// Durable barcode page cursor. The previous resume logic parsed the latest
// import_run error string, but populate-everything overwrites that with a final
// summary (losing next_page) and uses a different prefix — so paging restarted
// at page 1 every run. We persist the next page in a dedicated integration_health
// row instead (ok_count = next page). It's not rendered in the admin panel (that
// only enumerates known integrations) and needs no schema change.
const BARCODE_CURSOR_SERVICE = 'barcode_cursor';

export async function getBarcodeCursor(env: Env): Promise<number> {
  try {
    const row = await env.DB.prepare(
      'SELECT ok_count FROM integration_health WHERE service=?'
    ).bind(BARCODE_CURSOR_SERVICE).first<{ ok_count: number }>();
    const n = Number(row?.ok_count);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

export async function setBarcodeCursor(env: Env, page: number): Promise<void> {
  const p = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  try {
    await env.DB.prepare(
      `INSERT INTO integration_health (service, ok_count, fail_count, last_error, updated_at)
       VALUES (?1, ?2, 0, ?3, datetime('now'))
       ON CONFLICT(service) DO UPDATE SET ok_count=?2, last_error=?3, updated_at=datetime('now')`
    ).bind(BARCODE_CURSOR_SERVICE, p, `next barcode page: ${p}`).run();
  } catch {
    /* cursor is best-effort */
  }
}

export async function nextBackfillPage(env: Env): Promise<number> {
  const cursor = await getBarcodeCursor(env);
  if (cursor > 0) return cursor;
  // Legacy fallback until the durable cursor is initialized by the first pass.
  const row = await env.DB.prepare(
    `SELECT error FROM import_runs
     WHERE error LIKE 'method:bulk%'
     ORDER BY started_at DESC
     LIMIT 1`
  ).first<{ error: string | null }>();
  return parseNextBackfillPage(row?.error);
}

// Persist the barcode backfill outcome ONCE per run (not per page) to a
// dedicated integration_health row the admin coverage panel reads. The row is
// not rendered as an integration (getIntegrationDiagnostics only enumerates
// known services). Best-effort.
export async function recordBarcodeHealth(env: Env, ok: boolean, detail: string): Promise<void> {
  const okFlag = ok ? 1 : 0;
  try {
    await env.DB.prepare(
      `INSERT INTO integration_health (service, last_ok_at, last_fail_at, last_error, ok_count, fail_count, updated_at)
       VALUES ('brickset_barcode', ?1, ?2, ?3, ?4, ?5, datetime('now'))
       ON CONFLICT(service) DO UPDATE SET
         last_error = ?3,
         last_ok_at = CASE WHEN ?6 = 1 THEN datetime('now') ELSE integration_health.last_ok_at END,
         last_fail_at = CASE WHEN ?6 = 1 THEN integration_health.last_fail_at ELSE datetime('now') END,
         ok_count = integration_health.ok_count + ?4,
         fail_count = integration_health.fail_count + ?5,
         updated_at = datetime('now')`,
    ).bind(
      ok ? new Date().toISOString() : null,
      ok ? null : new Date().toISOString(),
      detail.slice(0, 300),
      okFlag,
      ok ? 0 : 1,
      okFlag,
    ).run();
  } catch { /* best-effort */ }
}

export async function runBackfillUpc(env: Env, options: BackfillOptions = {}): Promise<BackfillResult> {
  if (!env.BRICKSET_API_KEY) {
    return {
      processed: 0,
      filled: 0,
      catalogSize: 0,
      method: 'none',
      complete: true,
      error: 'BRICKSET_API_KEY is not configured',
    };
  }

  const catalogRow = await env.DB.prepare('SELECT COUNT(*) as n FROM lego_sets').first<{ n: number }>();
  const catalogSize = catalogRow?.n ?? 0;
  if (catalogSize === 0) {
    return {
      processed: 0,
      filled: 0,
      catalogSize: 0,
      method: 'none',
      complete: true,
      error: 'Catalog is empty - run Import sets first',
    };
  }

  {
    const bulkResult = await tryBulkBackfill(env, options);
    if (bulkResult !== null) {
      // Advance the durable cursor so the next run pages forward (or wraps to 1
      // once the catalog has been fully walked).
      const startPage = Math.max(1, options.startPage || 1);
      await setBarcodeCursor(env, bulkResult.complete ? 1 : (bulkResult.nextPage ?? startPage + 1));
      return { ...bulkResult, catalogSize, method: 'bulk' };
    }
    // A timed-out Brickset page must be retried without advancing the cursor.
    console.warn('[backfill-upc] Brickset bulk returned no data');
    return {
      processed: 0,
      filled: 0,
      catalogSize,
      method: 'bulk',
      complete: false,
      nextPage: Math.max(1, options.startPage || 1),
      note: 'Brickset barcode backfill returned no data; retrying on the next run',
    };
  }

}

/** Drop values that can't be right before they replace stored ones. */
export function sweepFields(e: BricksetEnrichment, year: number | null, now = new Date()): BricksetEnrichment {
  const today = now.toISOString().slice(0, 10);
  const day = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  const unreleased = !!year && year > now.getUTCFullYear();
  const exitDate = day(e.exitDate);
  const reviewed = !unreleased && !!e.rating && e.rating > 0 && e.rating <= 5;
  return {
    ...e,
    // $0 is Brickset's price for gifts with purchase, not a retail price.
    msrp: e.msrp && e.msrp >= 1 && e.msrp <= 2000 ? e.msrp : null,
    launchDate: day(e.launchDate),
    exitDate: unreleased && exitDate && exitDate <= today ? null : exitDate,
    retiredYear: exitDate && exitDate <= today ? Number(exitDate.slice(0, 4)) : null,
    rating: reviewed ? e.rating : null,
    reviewCount: reviewed ? e.reviewCount : null,
    description: isPlaceholderDescription(e.description) ? null : e.description,
  };
}

async function tryBulkBackfill(
  env: Env,
  options: BackfillOptions,
): Promise<{ processed: number; filled: number; enriched: number; complete: boolean; nextPage?: number } | null> {
  let processed = 0;
  let filled = 0;
  let enriched = 0;
  let page = Math.max(1, options.startPage || 1);
  const maxPages = Math.max(1, Math.min(options.maxPages || 4, 10));
  let pagesRead = 0;
  let anyPageSucceeded = false;
  let complete = false;
  let budgetSpent = false;

  while (true) {
    if (!(await spendQuotaFailClosed(env, 'brickset'))) { budgetSpent = true; break; }
    const result = await fetchBarcodesPage(page, env);
    if (!result) break;
    if (!result.sets.length) {
      // Past the last page Brickset serves. Nothing read yet this run: start
      // over at page 1 now instead of spending tomorrow's call on it.
      if (!pagesRead && page > 1) { page = 1; continue; }
      complete = true;
      break;
    }

    anyPageSucceeded = true;
    const stmts: D1PreparedStatement[] = [];
    const enrichStmts: D1PreparedStatement[] = [];
    const barcodeStmts: D1PreparedStatement[] = [];
    for (const { setNum, upc, codes, enrichment } of result.sets) {
      if (!setNum) continue;
      // Keep EVERY code (US UPC and EU/UK EAN) in set_barcodes; lego_sets.upc
      // only holds one, which is why European boxes used to miss. Lookups join
      // lego_sets, so codes for sets we don't list are simply never matched.
      if (codes && (codes.upc || codes.ean)) {
        for (const st of saveBarcodeStatements(env, setNum, [codes.upc, codes.ean], 'brickset')) {
          barcodeStmts.push(st);
        }
      }
      if (upc) {
        stmts.push(
          env.DB.prepare("UPDATE lego_sets SET upc=? WHERE set_num=? AND NULLIF(TRIM(COALESCE(upc, '')), '') IS NULL").bind(upc, setNum),
        );
      }
      // Refresh the rich Brickset fields for EVERY set in the page (not just
      // barcode hits), riding the getSets call we already made. Prices, ratings
      // and the exit date change, so Brickset's current value wins; the rest is
      // gap-fill only (COALESCE). retail_price is gap-filled from official MSRP
      // but never overwritten (avoids shifting formula values catalog-wide).
      // brickset_enriched_at limits it to once every 30 days per set.
      const e = sweepFields(enrichment, Number(result.years?.get(setNum)) || null);
      enrichStmts.push(
        env.DB.prepare(
          `UPDATE lego_sets SET
             brickset_msrp = COALESCE(?, brickset_msrp),
             launch_date = COALESCE(launch_date, ?),
             exit_date = COALESCE(?, exit_date),
             age_min = COALESCE(age_min, ?),
             age_max = COALESCE(age_max, ?),
             brickset_rating = COALESCE(?, brickset_rating),
             brickset_review_count = COALESCE(?, brickset_review_count),
             subtheme = COALESCE(subtheme, ?),
             retired_year = COALESCE(retired_year, ?),
             theme_group = COALESCE(theme_group, ?),
             category = COALESCE(category, ?),
             brickset_tags = COALESCE(brickset_tags, ?),
             brickset_dimensions = COALESCE(brickset_dimensions, ?),
             packaging_type = COALESCE(packaging_type, ?),
             instructions_count = COALESCE(instructions_count, ?),
             additional_image_count = COALESCE(additional_image_count, ?),
             brickset_description = COALESCE(brickset_description, ?),
             brickset_set_id = COALESCE(brickset_set_id, ?),
             retail_price = COALESCE(retail_price, ?),
             brickset_enriched_at = datetime('now')
           WHERE set_num = ? AND (brickset_enriched_at IS NULL OR brickset_enriched_at < datetime('now', '-30 days'))`,
        ).bind(e.msrp, e.launchDate, e.exitDate, e.ageMin, e.ageMax, e.rating, e.reviewCount, e.subtheme, e.retiredYear, e.themeGroup, e.category, e.tags, e.dimensions, e.packagingType, e.instructionsCount, e.additionalImageCount, e.description, e.setId, e.msrp, setNum),
      );
      // No US price: keep the UK/DE/CA price (USD-equivalent) as the value
      // model's retail anchor. Not gated on brickset_enriched_at, so sets
      // enriched before this existed pick it up on the next catalog sweep.
      if (e.msrpAltUsd) {
        enrichStmts.push(
          env.DB.prepare(
            `INSERT INTO set_market_ext (set_num, bs_retail_alt)
             SELECT set_num, ?1 FROM lego_sets WHERE set_num = ?2
             ON CONFLICT(set_num) DO UPDATE SET bs_retail_alt = excluded.bs_retail_alt
             WHERE set_market_ext.bs_retail_alt IS NOT excluded.bs_retail_alt`,
          ).bind(e.msrpAltUsd, setNum),
        );
      }
    }
    for (let i = 0; i < stmts.length; i += 100) {
      const res = await env.DB.batch(stmts.slice(i, i + 100));
      filled += res.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0);
    }
    for (let i = 0; i < barcodeStmts.length; i += 100) {
      // Best-effort: an old DB without set_barcodes must not stop the backfill.
      try { await env.DB.batch(barcodeStmts.slice(i, i + 100)); } catch { break; }
    }
    for (let i = 0; i < enrichStmts.length; i += 100) {
      const res = await env.DB.batch(enrichStmts.slice(i, i + 100));
      enriched += res.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0);
    }

    processed += result.sets.length;
    pagesRead++;
    complete = page * BARCODE_PAGE_SIZE >= result.total;
    const nextPage = complete ? undefined : page + 1;
    if (options.onProgress) {
      await options.onProgress({ processed, filled, nextPage, complete });
    }
    if (complete || pagesRead >= maxPages) break;
    page++;
  }

  const diag = getLastBarcodeFetchDiag();
  if (!anyPageSucceeded && complete) {
    await recordBarcodeHealth(env, true, `end of catalog at page ${page} · next:1`);
    return { processed, filled, enriched, complete: true };
  }
  if (!anyPageSucceeded) {
    // Nothing fetched this run — record why (e.g. an API error) for the panel.
    await recordBarcodeHealth(env, false, `no data at page ${page}: ${budgetSpent ? 'daily Brickset budget already used' : diag.detail}`);
    return null;
  }
  const next = complete ? undefined : page + 1;
  await recordBarcodeHealth(
    env,
    true,
    `pages ${Math.max(1, options.startPage || 1)}-${page} · filled ${filled}/${processed} · enriched ${enriched} · withCode ${diag.withCode}/page · complete:${complete} · next:${complete ? 1 : (next ?? page + 1)}`,
  );
  return { processed, filled, enriched, complete, nextPage: next };
}

