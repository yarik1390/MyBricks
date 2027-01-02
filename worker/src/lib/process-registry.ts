// Human-readable catalogue of every background process, so the admin "Activity"
// view can explain what each does and when it runs — even before its first run.
// Keys match the names passed to run('…') in index.ts scheduled(). Keep in sync
// when adding/removing a cron.

export type ProcessGroup =
  | 'Pricing' | 'Valuation' | 'Enrichment' | 'Snapshots & Alerts' | 'Catalog' | 'Maintenance';

export interface ProcessInfo {
  label: string;
  description: string;
  schedule: string;
  group: ProcessGroup;
}

export const GROUP_ORDER: ProcessGroup[] = [
  'Pricing', 'Valuation', 'Enrichment', 'Snapshots & Alerts', 'Catalog', 'Maintenance',
];

export const PROCESS_REGISTRY: Record<string, ProcessInfo> = {
  // --- Pricing ---
  'pricecharting-enrich': { label: 'PriceCharting (per-set)', description: 'Per-set PriceCharting lookup — sealed, complete, loose (used) values and sales-volume (liquidity).', schedule: 'Daily 14:00 UTC', group: 'Pricing' },
  'pricecharting-link-backfill': { label: 'PriceCharting link backfill', description: 'Resolves the real PriceCharting product id for sets whose mapping is a synthetic legacy: placeholder, so attribution can render the direct product link its permission requires.', schedule: 'Daily 14:45 UTC', group: 'Pricing' },
  'pricecharting-bulk': { label: 'PriceCharting (bulk CSV)', description: 'Downloads the whole LEGO price guide (~13k sets) in one CSV and updates values + liquidity. Manual upload path; the scheduled cron records as “PriceCharting (bulk fetch)”.', schedule: 'Manual', group: 'Pricing' },
  'pricecharting-bulk-fetch': { label: 'PriceCharting (bulk fetch)', description: 'Daily bulk download of the PriceCharting LEGO guide (~2 MB CSV) refreshing ~13k catalog rows — no metered quota.', schedule: 'Daily 04:30 UTC', group: 'Pricing' },
  'brickowl-prices': { label: 'Brick Owl (bulk prices)', description: 'Daily download of Brick Owl\'s set list and whole-catalogue price history (2 calls). Stores the 6-month new and used averages as sale signals at reduced weight (2-year as modeled when none); used feeds used-complete values.', schedule: 'Daily 20:30 UTC', group: 'Pricing' },
  'brickowl-reblend': { label: 'Brick Owl (refresh shown values)', description: 'Recomputes the shown value of sets whose Brick Owl price is new or changed, 800 at a time, so the change reaches every set page within hours.', schedule: 'Hourly (:05, :35)', group: 'Pricing' },
  'pricecharting-verify': { label: 'PriceCharting verify', description: 'Settles price-agreement promotions for quarantined source matches (unique UPC or cross-source agreement) and refreshes their signals.', schedule: 'Daily 04:00 UTC', group: 'Pricing' },
  'pricecharting-triage': { label: 'PriceCharting match triage', description: 'Settles quarantined PriceCharting matches: re-points a product to the set its title names, rejects provable mismatches, and leaves only ambiguous ones for review.', schedule: 'Hourly (:15) + after the bulk import', group: 'Pricing' },
  'pricecharting-verify-drain': { label: 'PriceCharting verify (drain)', description: 'Hourly drain of the pending price-agreement verification queue (no new signal writes).', schedule: 'Hourly (:15)', group: 'Pricing' },
  'community-comps': { label: 'Community comps', description: 'Nightly anonymized purchase/sale aggregates (k≥5 contributors) into community_comps AND verified pricing_signals, so the community family joins the blend once data exists.', schedule: 'Daily 22:00 UTC', group: 'Pricing' },
  'health-probes': { label: 'Service health probes', description: 'Free key and reachability checks for Gemini, OpenAI, OpenRouter, OpenCodex, Native Push and email, Keeps Admin > Overview evidence fresh for services that are only used on demand.', schedule: 'Daily 09:00 UTC', group: 'Maintenance' },
  'price-accuracy': { label: 'Price accuracy check', description: 'Weekly: compares the value we showed about 30 days ago with sold prices recorded since, by kind of set (theme, age, price, condition, source), and flags kinds of sets we consistently over- or under-price.', schedule: 'Weekly Sun 05:00 UTC', group: 'Pricing' },
  'pricing-movers': { label: 'Anomaly detection', description: 'After the value snapshot, flags day-over-day moves beyond ±40% and auto-resolves day_move/value_divergence anomalies that no longer hold.', schedule: 'Daily 03:00 UTC', group: 'Pricing' },
  'ebay-sold-purge': { label: 'Old eBay sold prices removal', description: 'One-time: deletes the eBay sold prices collected before August 2026 and re-blends each set without them, a page an hour. Idle once finished. eBay asking prices from the official API are kept.', schedule: 'Hourly (:00)', group: 'Pricing' },
  'pricing-v3-shadow': { label: 'v3 blend recompute', description: 'Recomputes persisted v3 blends in bounded slices so stored portfolio sums stay aligned with the live read path.', schedule: 'Daily 02:00 UTC', group: 'Pricing' },
  'valuate-bl-refresh': { label: 'BrickLink freshness refresh', description: 'Re-queries sets whose BrickLink value has aged past the blend\'s 14-day freshness window, eBay-corroborated ones first. BrickLink age — not data availability — is what caps high-confidence valuations.', schedule: 'Hourly (:45)', group: 'Pricing' },
  'valuate-bl-discovery': { label: 'BrickLink discovery', description: 'Asks BrickLink once for each set with no sale value, sets showing no price first, then most valuable.', schedule: 'Hourly (:45)', group: 'Pricing' },
  'store-offers': { label: 'Store prices', description: 'Checks Walmart and Target prices for current sets people own or wishlist (Bright Data, then Decodo/ZenRows), and clears live offers older than 4 days so they stop driving deals and alerts.', schedule: 'Daily 07:30 UTC', group: 'Pricing' },

  // --- Valuation ---
  'valuate-owned-deep': { label: 'Value owned & wishlist', description: 'Refreshes blended market values for your owned and wishlisted sets first.', schedule: 'Hourly', group: 'Valuation' },
  'valuate-sets': { label: 'Value catalog', description: 'Converts catalog sets from formula estimates to real market prices as quota allows.', schedule: 'Hourly', group: 'Valuation' },
  'valuate-ebay-ask': { label: 'eBay ask refresh', description: 'Refreshes eBay current-listing (ask) prices used by the deal signal.', schedule: 'Hourly', group: 'Valuation' },
  'valuate-topvalue': { label: 'Value top sets', description: 'Keeps the highest-value sets fresh with priority re-valuation.', schedule: 'Hourly', group: 'Valuation' },
  'valuate-formula-head': { label: 'Seed new sets', description: 'Gives new/unpriced sets a formula estimate until market data arrives.', schedule: 'Hourly (:15)', group: 'Valuation' },
  'valuate-minifigs': { label: 'Value minifigures', description: 'Prices owned, Collectible-Minifigures and popular figs from BrickLink.', schedule: 'Daily 01:00 & 05:00 UTC', group: 'Valuation' },
  'minifig-verify': { label: 'Minifig identity verify', description: 'Settles ambiguous Rebrickable→BrickLink name matches by price agreement (minifig_bl_candidates queue).', schedule: 'Daily 16:00 UTC', group: 'Valuation' },

  // --- Enrichment ---
  'brickset-enrich': { label: 'Brickset metadata', description: 'Adds Brickset details — MSRP, launch/exit dates, ratings, barcodes.', schedule: 'Daily 09:00 UTC', group: 'Enrichment' },
  'brickinsights-ratings': { label: 'Review ratings', description: 'Fetches aggregated community review scores (BrickInsights).', schedule: 'Daily 06:00 UTC', group: 'Enrichment' },
  'lego-stock-refresh': { label: 'LEGO.com stock & retail price', description: 'Scrapes LEGO.com availability, retiring-soon status and current retail price — the authoritative retail/stock-truth lane. Owned/wishlisted sets first, then the active catalog.', schedule: 'Daily 10:00 UTC', group: 'Enrichment' },
  'part-price-backfill': { label: 'Part prices', description: 'Caches individual part prices used to compute part-out values.', schedule: 'Daily 12:00 UTC', group: 'Enrichment' },
  'train-value-model': { label: 'Value model', description: 'Retrains the BricksVault value model on BrickLink-priced sets and stores each set’s estimate (the fallback when no market source prices a set).', schedule: 'Daily 13:00 UTC', group: 'Pricing' },
  'bundle-values': { label: 'Bundle values', description: 'Prices multi-packs, complete minifigure series and sealed boxes as the sum of the sets inside (Rebrickable inventory files), and random boxes as their series’ average figure.', schedule: 'Daily 13:00 UTC', group: 'Pricing' },
  'reblend-after-model': { label: 'Refresh shown values', description: 'Right after the model retrains, refreshes the shown value of owned and wishlisted sets whose estimate changed, so they update the same day.', schedule: 'Daily 13:00 UTC', group: 'Pricing' },
  'part-out-compute': { label: 'Part-out value', description: 'Computes each set’s sum-of-parts (part-out) floor value.', schedule: 'Daily 13:00 UTC', group: 'Enrichment' },

  // --- Snapshots & Alerts ---
  'promotions-refresh': { label: 'Promotions calendar', description: 'Reads LEGO.com offers pages for gifts with purchase, double Insiders points and sales.', schedule: 'Daily 15:00 UTC', group: 'Snapshots & Alerts' },
  'snapshot-portfolios': { label: 'Portfolio snapshots', description: 'Records a daily snapshot of every user’s total portfolio value.', schedule: 'Daily 02:00 UTC', group: 'Snapshots & Alerts' },
  'snapshot-set-values': { label: 'Set value history', description: 'Records daily per-set value history that powers the trend charts.', schedule: 'Daily 03:00 UTC', group: 'Snapshots & Alerts' },
  'wishlist-alerts': { label: 'Alerts', description: 'Sends price-drop, value-spike, retiring-soon, buy-window and pre-order alerts.', schedule: 'Daily 08:00 UTC', group: 'Snapshots & Alerts' },

  // --- Catalog ---
  'weekly-import-sets': { label: 'Import sets', description: 'Daily Rebrickable catalog import for LEGO sets (download file; only new or changed sets are written).', schedule: 'Daily 04:00 UTC', group: 'Catalog' },
  'weekly-import-figs': { label: 'Import minifigs', description: 'Daily Rebrickable catalog import for minifigures (download file).', schedule: 'Daily 04:00 UTC', group: 'Catalog' },
  'brickset-facts': { label: 'Brickset set facts', description: 'Year, theme, subtheme and piece count of every set from Brickset’s API, year by year (two runs a day, up to 30 calls each within the shared Brickset budget; a full pass takes about a week). The value model learns from these, never from Rebrickable data, whose terms forbid training models on it.', schedule: 'Daily 01:00 & 05:30 UTC', group: 'Catalog' },
  'rebrickable-inventories': { label: 'Parts and minifig lists', description: 'Each set’s parts and minifigures from Rebrickable’s download files (their API refuses our server). Does nothing until a file changes; a big first fill continues over several runs.', schedule: 'Hourly :55 UTC', group: 'Catalog' },
  'upcoming-refresh': { label: 'Upcoming sets', description: 'Scrapes upcoming / coming-soon LEGO sets for the release feed.', schedule: 'Daily 15:00 UTC', group: 'Catalog' },

  // --- Maintenance ---
  'db-hygiene': { label: 'Database hygiene', description: 'Cleans up stale rows, expired sessions and orphaned data.', schedule: 'Daily 04:00 UTC', group: 'Maintenance' },
  'daily-catalog-maintenance': { label: 'Catalog maintenance', description: 'Daily catalog upkeep and consistency pass.', schedule: 'Daily 04:00 UTC', group: 'Maintenance' },
  'embed-sets': { label: 'Smart search index', description: 'Embeds catalog sets (name, theme, year, size, description) with Workers AI bge-m3 into the Vectorize index behind smart search; then re-checks month-old entries and re-embeds only changed ones.', schedule: 'Hourly (:20)', group: 'Catalog' },
  'training-photos': { label: 'Scan training photos', description: 'Collects real photos of sets for training the photo scanner: Brickset extra photos with the spare Brickset budget (23:00 UTC). Creative Commons photos from Openverse come from the "Openverse photos" GitHub workflow every 3 hours; LEGO.com gallery photos come from the stock refresh.', schedule: 'Hourly at :25', group: 'Catalog' },
  'siglip-backfill': { label: 'Scan photo index', description: 'Embeds catalog set photos with SigLIP (bricksvault-siglip container) into the Vectorize index that gives unsure Brickognize photo scans a second opinion, then extra official views (LEGO.com gallery, Brickset extra photos, up to 8 per set). Idle once everything is done.', schedule: 'Hourly (every 10 min)', group: 'Catalog' },
  'model-refresh': { label: 'AI model catalog refresh', description: 'Refreshes the cached free-model pool (OpenRouter) used by LLM routing.', schedule: 'Daily 04:00 UTC', group: 'Maintenance' },
  'amazon-offers': { label: 'Amazon offers', description: 'Amazon Creators API live offers (KV-only, 24h TTL per Associates terms). Two slots keep the freshness window gapless.', schedule: 'Daily 07:30 & 16:30 UTC', group: 'Maintenance' },
  'weekly-digest': { label: 'Weekly digest', description: 'Opt-in weekly vault digest email (portfolio movement, alerts recap).', schedule: 'Weekly Sun 08:00 UTC', group: 'Maintenance' },
  'collection-backups': { label: 'Collection backups', description: 'Weekly per-user collection snapshots to R2 with self-serve restore in Settings.', schedule: 'Weekly Sun 05:00 UTC', group: 'Maintenance' },
};

export function processInfo(name: string): ProcessInfo {
  return PROCESS_REGISTRY[name] ?? {
    label: name,
    description: 'Background process.',
    schedule: '',
    group: 'Maintenance',
  };
}

// ---------------------------------------------------------------------------
// Schedule health. The admin console used to colour a process by its LAST run
// only, so a job whose cron slot stopped firing (the value model, Nov 3–12)
// stayed green for days. These helpers compare the last start with the
// interval the schedule promises, so a silent stop shows up as "missed".
// ---------------------------------------------------------------------------

export type ProcessHealth = 'ok' | 'failing' | 'missed' | 'running' | 'idle';

export interface RunLike {
  status: string;
  started_at: string | null;
  finished_at?: string | null;
}

/** Hours between scheduled runs, read from the human schedule string; null = not scheduled. */
export function expectedEveryHours(schedule: string | null | undefined): number | null {
  const s = String(schedule || '').trim().toLowerCase();
  if (!s || s.startsWith('manual')) return null;
  if (s.startsWith('hourly')) return 1;
  if (s.startsWith('weekly')) return 24 * 7;
  if (s.startsWith('daily')) return 24;
  return null;
}

/** SQLite `datetime('now')` text (UTC, no zone) or ISO → epoch ms; NaN when unparseable. */
export function parseRunTime(ts: string | null | undefined): number {
  if (!ts) return NaN;
  const t = String(ts);
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(' ', 'T')}Z`);
}

export interface ProcessAssessment {
  health: ProcessHealth;
  every_hours: number | null;
  /** Scheduled runs that should have started since the last one (missed only). */
  missed_runs: number;
  /** Newest-first count of consecutive failed runs. */
  consecutive_failures: number;
}

/**
 * Judge a process from its newest-first run history and schedule.
 * Missed wins over failing: a job that stopped firing is the bigger problem,
 * and its last (possibly failed) result is stale anyway. A grace of half an
 * interval plus one hour absorbs slow slots and cron jitter.
 */
export function assessProcess(schedule: string, runs: RunLike[], now = Date.now()): ProcessAssessment {
  const every = expectedEveryHours(schedule);
  const latest = runs[0];
  let consecutive = 0;
  for (const r of runs) { if (r.status === 'failed') consecutive++; else break; }
  const base = { every_hours: every, missed_runs: 0, consecutive_failures: consecutive };
  if (!latest) return { ...base, health: 'idle' };
  if (latest.status === 'running') return { ...base, health: 'running' };
  const started = parseRunTime(latest.started_at);
  if (every && Number.isFinite(started)) {
    const hourMs = 3600_000;
    const age = now - started;
    if (age > every * hourMs * 1.5 + hourMs) {
      return { ...base, health: 'missed', missed_runs: Math.max(1, Math.floor(age / (every * hourMs))) };
    }
  }
  if (latest.status === 'failed') return { ...base, health: 'failing' };
  return { ...base, health: 'ok' };
}

/** Median duration of the recent successful runs (ms); null with no ok run. */
export function typicalDurationMs(runs: Array<{ status: string; duration_ms?: number | null }>): number | null {
  const ds = runs
    .filter((r) => r.status === 'ok' && Number(r.duration_ms) > 0)
    .map((r) => Number(r.duration_ms))
    .sort((a, b) => a - b);
  if (!ds.length) return null;
  const mid = Math.floor(ds.length / 2);
  return ds.length % 2 ? ds[mid] : Math.round((ds[mid - 1] + ds[mid]) / 2);
}
