CREATE TABLE IF NOT EXISTS lego_themes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id INTEGER
);

CREATE TABLE IF NOT EXISTS lego_sets (
  set_num TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  year INTEGER,
  theme TEXT,
  pieces INTEGER,
  minifigs INTEGER DEFAULT 0,
  image_url TEXT,
  retail_price REAL,
  current_value REAL,
  forecast_2y REAL,
  forecast_5y REAL,
  retired INTEGER DEFAULT 0,
  valuation_method TEXT DEFAULT 'formula_bulk',
  upc TEXT,
  cached_at DATETIME,
  source TEXT,
  valuation_expires_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  ebay_value REAL,
  ebay_cached_at TEXT,
  ebay_new_value REAL,
  ebay_used_value REAL,
  ebay_new_qty INTEGER,
  ebay_used_qty INTEGER,
  ebay_new_cached_at TEXT,
  ebay_used_cached_at TEXT,
  ebay_new_last_sold TEXT,
  ebay_used_last_sold TEXT,
  used_value REAL,
  bl_new_value REAL,
  bl_new_qty INTEGER,
  bl_used_qty INTEGER,
  bl_cached_at TEXT,
  be_cached_at TEXT,
  ebay_ask_value REAL,
  ebay_ask_qty INTEGER,
  ebay_ask_cached_at TEXT,
  retirement_risk_score INTEGER,
  retirement_risk_updated_at TEXT,
  subtheme TEXT,
  age_min INTEGER,
  age_max INTEGER,
  brickset_rating REAL,
  brickset_review_count INTEGER,
  retired_year INTEGER,
  be_growth_12m REAL,
  be_value_new REAL,
  be_value_used REAL,
  be_forecast_2y REAL,
  be_forecast_5y REAL,
  be_retail REAL,
  bl_new_min REAL,
  bl_new_max REAL,
  bl_used_min REAL,
  bl_used_max REAL,
  lego_in_stock INTEGER,
  lego_retiring_soon INTEGER DEFAULT 0,
  lego_retiring_since TEXT,
  lego_checked_at TEXT,
  lego_availability TEXT,
  bo_new_value REAL,
  bo_used_value REAL,
  bo_new_qty INTEGER,
  bo_used_qty INTEGER,
  bo_cached_at TEXT,
  brickinsights_rating INTEGER,
  brickinsights_review_count INTEGER,
  brickinsights_url TEXT,
  brickinsights_cached_at TEXT,
  blended_value REAL,
  blended_confidence TEXT,
  blended_low REAL,
  blended_high REAL,
  brickset_msrp REAL,
  launch_date TEXT,
  exit_date TEXT,
  brickset_enriched_at TEXT,
  theme_group TEXT,
  category TEXT,
  brickset_tags TEXT,
  brickset_dimensions TEXT,
  packaging_type TEXT,
  instructions_count INTEGER,
  additional_image_count INTEGER,
  brickset_description TEXT,
  brickset_set_id INTEGER,
  brickset_image_urls TEXT,
  brickset_images_cached_at TEXT,
  pc_new_value REAL,
  pc_complete_value REAL,
  pc_id TEXT,
  pc_cached_at TEXT,
  part_out_value REAL,
  part_out_coverage REAL,
  part_out_cached_at TEXT,
  deal_signal TEXT,
  deal_discount_pct REAL,
  deal_strong INTEGER,
  deal_cached_at TEXT,
  img_prewarmed_at TEXT
);

-- Extended market fields, kept in a side table because lego_sets is at D1's
-- 100-column-per-table ceiling. One row per set; LEFT JOIN into lego_sets reads.
--   pc_loose_value   PriceCharting loose (used/incomplete) value (USD)
--   pc_sales_volume  PriceCharting yearly units sold (liquidity signal)
--   pa_*             pricesAPI.io live retail/offers layer (deal/stock/alerts)
CREATE TABLE IF NOT EXISTS set_market_ext (
  set_num TEXT PRIMARY KEY REFERENCES lego_sets(set_num),
  pc_loose_value REAL,
  pc_sales_volume INTEGER,
  pa_retail_value REAL,
  pa_lowest_offer REAL,
  pa_in_stock INTEGER,
  pa_best_merchant TEXT,
  pa_offer_count INTEGER,
  pa_market TEXT,
  pa_cached_at TEXT,
  stockx_ask REAL,
  stockx_cached_at TEXT,
  stockx_attempted_at TEXT,
  stockx_attempt_status TEXT,
  be_attempted_at TEXT,
  be_attempt_status TEXT,
  brickset_attempted_at TEXT,
  brickset_attempt_status TEXT,
  lego_attempted_at TEXT,
  lego_attempt_status TEXT,
  -- eBay-sold LAST-ATTEMPT stamp (any outcome). Separate from lego_sets.ebay_new_cached_at
  -- (which is success-only and feeds the blend's freshness): the scrape job orders/
  -- filters candidates by this so a miss drops out of the queue for a cooldown
  -- instead of perpetually re-sorting to the front (the neg-cache-wall stall).
  ebay_sold_attempted_at TEXT,
  -- Independent miss/retry marker for used-condition eBay sold comps. Keeping it
  -- separate prevents a new-condition result from starving the used backfill.
  ebay_used_attempted_at TEXT,
  pc_attempted_at TEXT,
  -- BrickLink no-data backoff stamp (sold guide <5 lots): the valuation job skips
  -- this set's BrickLink calls for 90 days so the ~5,000/day budget isn't wasted
  -- re-querying sets that will never have data. Cleared when a BL price returns.
  bl_nodata_at TEXT,
  -- BrickLink fallbacks for sets with <5 sold lots (discovery lane): the 1-4 lot
  -- sold average and the median current NEW listing price. Our own blend input;
  -- never displayed as BrickLink (bl_cached_at, the 24h display clock, stays unset).
  bl_thin_value REAL,
  bl_thin_qty INTEGER,
  bl_ask_value REAL,
  bl_ask_qty INTEGER,
  bl_fallback_cached_at TEXT,
  -- BricksVault value model (jobs/train-value-model.ts): our own estimate for
  -- sets with no market sales, retrained daily from BrickLink-priced sets.
  model_value REAL,
  model_cached_at TEXT,
  -- Brickset UK/DE/CA launch price in USD-equivalent, kept only when Brickset
  -- has no US price (jobs/backfill-upc.ts). Retail anchor for the value model.
  bs_retail_alt REAL,
  -- Bundle value (jobs/bundle-values.ts): sum of the sets a multi-pack, complete
  -- minifigure series or sealed box contains, from Rebrickable's inventory
  -- files. While set, it is the model_value and the value model leaves it alone.
  bundle_value REAL,
  bundle_cached_at TEXT,
  -- No-sales set whose estimate swung >2.5x overnight: its value is withheld
  -- ("No market price") until a real sale appears. See detectValueMovers.
  value_unstable_at TEXT
);
-- The withheld-values list (lib/value-withheld.ts) is reloaded by every isolate
-- every 5 minutes: ~3,000 runs a day, and without this index each one scanned
-- the whole table (29k rows, 54% of all D1 rows read on 2027-01-01). The
-- partial index holds only the few flagged sets.
CREATE INDEX IF NOT EXISTS idx_sme_value_unstable ON set_market_ext(set_num) WHERE value_unstable_at IS NOT NULL;

-- Pricing Engine v3 keeps identity, normalized observations and condition-aware
-- valuation outside lego_sets (which is already at D1's 100-column ceiling).
CREATE TABLE IF NOT EXISTS pricing_source_map (
  source TEXT NOT NULL,
  source_item_id TEXT NOT NULL,
  set_num TEXT REFERENCES lego_sets(set_num),
  source_title TEXT,
  upc TEXT,
  variant_key TEXT,
  match_method TEXT,
  match_confidence REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'quarantined' CHECK(status IN ('verified','quarantined','rejected','manual')),
  verified_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (source, source_item_id)
);
CREATE INDEX IF NOT EXISTS idx_pricing_source_map_set ON pricing_source_map(set_num, source, status);
CREATE INDEX IF NOT EXISTS idx_pricing_source_map_review ON pricing_source_map(status, source, updated_at);
CREATE INDEX IF NOT EXISTS idx_pricing_source_map_upc ON pricing_source_map(source, upc);

CREATE TABLE IF NOT EXISTS pricing_signals (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  source TEXT NOT NULL,
  source_item_id TEXT,
  provider_family TEXT NOT NULL,
  condition TEXT NOT NULL CHECK(condition IN ('new_sealed','used_complete','loose')),
  signal_type TEXT NOT NULL CHECK(signal_type IN ('sold','modeled','asking','estimate')),
  currency TEXT NOT NULL DEFAULT 'USD',
  value REAL NOT NULL,
  low REAL,
  high REAL,
  sample_count INTEGER,
  sales_volume INTEGER,
  source_observed_at TEXT,
  checked_at TEXT NOT NULL,
  match_status TEXT NOT NULL DEFAULT 'quarantined',
  flags_json TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (set_num, source, condition)
);
CREATE INDEX IF NOT EXISTS idx_pricing_signals_refresh ON pricing_signals(condition, checked_at);
CREATE INDEX IF NOT EXISTS idx_pricing_signals_family ON pricing_signals(set_num, condition, provider_family);
-- Brick Owl re-blend lane walks one source in set order (jobs/brickowl-reblend.ts).
CREATE INDEX IF NOT EXISTS idx_pricing_signals_source ON pricing_signals(source, set_num);

CREATE TABLE IF NOT EXISTS set_valuation_state (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  condition TEXT NOT NULL CHECK(condition IN ('new_sealed','used_complete','loose')),
  completeness TEXT NOT NULL DEFAULT 'unknown' CHECK(completeness IN ('sealed','complete','incomplete','unknown')),
  evidence_quality TEXT NOT NULL DEFAULT 'insufficient' CHECK(evidence_quality IN ('sufficient','thin','insufficient')),
  fair_value REAL,
  low REAL,
  high REAL,
  liquidation_value REAL,
  confidence TEXT NOT NULL DEFAULT 'estimated',
  confidence_score INTEGER NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 0,
  independent_family_count INTEGER NOT NULL DEFAULT 0,
  basis_json TEXT NOT NULL DEFAULT '[]',
  flags_json TEXT NOT NULL DEFAULT '[]',
  forecast_json TEXT,
  as_of TEXT,
  evidence_at TEXT,
  model_version TEXT NOT NULL DEFAULT 'v3-shadow',
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (set_num, condition)
);
CREATE INDEX IF NOT EXISTS idx_valuation_state_confidence ON set_valuation_state(condition, confidence, as_of);

CREATE TABLE IF NOT EXISTS set_valuation_history_v2 (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  condition TEXT NOT NULL CHECK(condition IN ('new_sealed','used_complete','loose')),
  snapshot_date TEXT NOT NULL,
  fair_value REAL,
  low REAL,
  high REAL,
  confidence TEXT,
  model_version TEXT,
  PRIMARY KEY (set_num, condition, snapshot_date)
);
CREATE INDEX IF NOT EXISTS idx_valuation_history_v2_date ON set_valuation_history_v2(snapshot_date);

CREATE TABLE IF NOT EXISTS retail_price_current (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  market TEXT NOT NULL,
  currency TEXT NOT NULL,
  item_price REAL,
  delivered_price REAL,
  merchant TEXT,
  stock TEXT,
  offer_count INTEGER,
  msrp REAL,
  lowest_90d REAL,
  all_time_low REAL,
  checked_at TEXT NOT NULL,
  source TEXT,
  PRIMARY KEY (set_num, market)
);
CREATE INDEX IF NOT EXISTS idx_retail_current_refresh ON retail_price_current(market, checked_at);

CREATE TABLE IF NOT EXISTS retail_price_history (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  market TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  delivered_price REAL,
  merchant TEXT,
  stock TEXT,
  source TEXT,
  PRIMARY KEY (set_num, market, observed_at)
);
CREATE INDEX IF NOT EXISTS idx_retail_history_lookup ON retail_price_history(set_num, market, observed_at);

CREATE TABLE IF NOT EXISTS pricing_anomalies (
  anomaly_key TEXT PRIMARY KEY,
  set_num TEXT REFERENCES lego_sets(set_num),
  condition TEXT,
  source TEXT,
  anomaly_type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  detail_json TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved','ignored')),
  first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pricing_anomalies_open ON pricing_anomalies(status, severity, last_seen_at);

-- Bounded immutable audit trail for public eBay sold-listing metadata. The jobs
-- retain at most 12 compact rows per set/run and prune observations after 180 days;
-- no raw HTML/page payload or private buyer/seller data is stored.
CREATE TABLE IF NOT EXISTS ebay_sold_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  engine TEXT NOT NULL CHECK(engine IN ('firecrawl','apify')),
  observed_at TEXT NOT NULL,
  condition TEXT NOT NULL CHECK(condition IN ('new_sealed','used_complete','unknown')),
  source_url TEXT,
  item_id TEXT,
  title TEXT,
  price_usd REAL,
  sold_date TEXT,
  reference_value REAL,
  reference_provenance TEXT NOT NULL,
  reference_freshness TEXT NOT NULL CHECK(reference_freshness IN ('fresh','stale','missing')),
  decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected','review_needed','no_data','error')),
  rejection_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_ebay_sold_observations_set ON ebay_sold_observations(set_num, observed_at);
CREATE INDEX IF NOT EXISTS idx_ebay_sold_observations_retention ON ebay_sold_observations(observed_at);

CREATE TABLE IF NOT EXISTS amazon_product_map (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  market TEXT NOT NULL,
  asin TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'quarantined',
  match_method TEXT,
  match_confidence REAL NOT NULL DEFAULT 0,
  checked_at TEXT,
  PRIMARY KEY (set_num, market),
  UNIQUE (market, asin)
);

-- One compact row per job/day. New pricing jobs add D1 meta.rows_written here;
-- the watchdog uses it to pause non-critical work before the paid-plan ceiling.
CREATE TABLE IF NOT EXISTS pricing_write_ledger (
  day TEXT NOT NULL,
  job TEXT NOT NULL,
  rows_written INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (day, job)
);

CREATE TABLE IF NOT EXISTS user_collection (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  quantity INTEGER DEFAULT 1,
  condition TEXT DEFAULT 'new' CHECK(condition IN ('new','used_good','used_acceptable','sealed')),
  purchase_price REAL,
  notes TEXT,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  purchased_at DATE,
  deleted_at DATETIME,
  last_modified DATETIME DEFAULT CURRENT_TIMESTAMP,
  storage_location TEXT,
  acquisition_source TEXT,
  is_complete INTEGER DEFAULT 1,
  missing_pieces INTEGER DEFAULT 0,
  spike_alerted_at TEXT,
  custom_image_url TEXT,
  sold_price REAL,
  sold_at DATE,
  -- Fees paid on the sale (marketplace + payment + shipping), so the realized
  -- gain is net of costs; sold_price stays the gross price the comps use.
  sold_fees REAL,
  -- The value the collector wants to sell at. The daily wishlist-alerts job
  -- inserts a wishlist_alerts row (alert_type 'sell_target') once per upward
  -- crossing; sell_target_alerted_at latches that crossing (re-armed when the
  -- value falls back below the target or the target changes).
  sell_target REAL,
  sell_target_alerted_at TEXT,
  -- Offered for swaps (routes/swaps.ts).
  for_trade INTEGER DEFAULT 0,
  UNIQUE(user_id, set_num)
);

-- One row per physical copy, for collectors who track copies separately
-- (different condition, price paid, date or shelf). Optional: a holding has
-- no copy rows until the collector opens "Your copies", which materializes
-- one row per unit from the holding. Once copies exist, user_collection keeps
-- the aggregate (quantity = active copies, purchase_price = average paid,
-- condition = most common) so every existing reader keeps working.
CREATE TABLE IF NOT EXISTS holding_copies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  condition TEXT NOT NULL DEFAULT 'sealed' CHECK(condition IN ('new','used_good','used_acceptable','sealed')),
  purchase_price REAL,
  purchased_at DATE,
  storage_location TEXT,
  acquisition_source TEXT,
  notes TEXT,
  box_grade TEXT,
  box_notes TEXT,
  sold_price REAL,
  sold_at DATE,
  sold_fees REAL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_holding_copies_user_set ON holding_copies(user_id, set_num);

-- Every sale ever recorded: whole-holding sales (POST /api/collection/sell) and
-- single-copy sales. user_collection's sold_* columns are overwritten when a
-- sold set is added again, so this ledger is the durable record the tax report
-- and the public value check read. cost_basis is the total paid for the units
-- sold; value_at_sale is our displayed per-unit value on the sale day.
CREATE TABLE IF NOT EXISTS realized_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  condition TEXT,
  cost_basis REAL,
  purchased_at DATE,
  sold_price REAL NOT NULL,
  sold_fees REAL,
  sold_at DATE NOT NULL,
  value_at_sale REAL,
  source TEXT NOT NULL DEFAULT 'holding',
  source_ref TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  deleted_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_realized_sales_user ON realized_sales(user_id, sold_at);
CREATE INDEX IF NOT EXISTS idx_realized_sales_date ON realized_sales(sold_at);

-- Weekly price-accuracy report (lib/price-accuracy.ts): our value ~30 days ago
-- vs sold prices recorded since, by kind of set. One row per run, a year kept.
CREATE TABLE IF NOT EXISTS price_accuracy_reports (
  report_date TEXT PRIMARY KEY,
  overall_n INTEGER NOT NULL DEFAULT 0,
  typical_miss_pct REAL,
  bias_pct REAL,
  within_band_pct REAL,
  flag_count INTEGER NOT NULL DEFAULT 0,
  report_json TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Live prices at big US stores (jobs/store-offers.ts). price NULL = checked,
-- not listed. The cheapest fresh in-stock row is mirrored into set_market_ext.pa_*.
CREATE TABLE IF NOT EXISTS store_offers (
  set_num TEXT NOT NULL,
  store TEXT NOT NULL,
  price REAL,
  in_stock INTEGER NOT NULL DEFAULT 0,
  url TEXT,
  title TEXT,
  checked_at DATETIME NOT NULL,
  PRIMARY KEY (set_num, store)
);
CREATE INDEX IF NOT EXISTS idx_store_offers_checked ON store_offers(checked_at);

-- LEGO.com's own price in a non-US market (lib/lego-local-price.ts), read on
-- demand from lego.com/<locale>/product/<num>. price NULL with availability
-- 'not_sold' = no page there; 'unknown' = page unreadable (US price is shown).
CREATE TABLE IF NOT EXISTS lego_local_prices (
  set_num TEXT NOT NULL,
  market TEXT NOT NULL,
  currency TEXT NOT NULL,
  price REAL,
  in_stock INTEGER,
  availability TEXT,
  checked_at DATETIME NOT NULL,
  PRIMARY KEY (set_num, market)
);

-- LEGO promotions calendar (jobs/promotions-refresh.ts + admin edits).
CREATE TABLE IF NOT EXISTS promotions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'other' CHECK(kind IN ('gwp','double_points','sale','other')),
  title TEXT NOT NULL,
  details TEXT,
  starts_on DATE,
  ends_on DATE,
  min_spend REAL,
  gift_set_num TEXT,
  url TEXT,
  market TEXT NOT NULL DEFAULT 'US',
  currency TEXT,
  source TEXT NOT NULL DEFAULT 'lego.com',
  hidden INTEGER NOT NULL DEFAULT 0,
  last_seen_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_promotions_dates ON promotions(hidden, ends_on);

-- Family vault (routes/family.ts): members of one household see a combined
-- vault. A member belongs to at most one household.
CREATE TABLE IF NOT EXISTS households (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS household_members (
  household_id INTEGER NOT NULL,
  user_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','member')),
  joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (household_id, user_id)
);

-- Swap requests between collectors who opted in (routes/swaps.ts). give/get
-- are JSON arrays of set numbers from the sender's point of view.
CREATE TABLE IF NOT EXISTS swap_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  give_sets TEXT NOT NULL,
  get_sets TEXT NOT NULL,
  message TEXT,
  reply TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined','cancelled')),
  from_hidden INTEGER DEFAULT 0,
  to_hidden INTEGER DEFAULT 0,
  from_done INTEGER DEFAULT 0,
  to_done INTEGER DEFAULT 0,
  from_read_id INTEGER DEFAULT 0,
  to_read_id INTEGER DEFAULT 0,
  last_message_at DATETIME,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_swap_requests_to ON swap_requests(to_user, status);
CREATE INDEX IF NOT EXISTS idx_swap_requests_from ON swap_requests(from_user, status);

-- In-app chat on a swap request, so collectors never have to post an email or
-- phone number (routes/swaps.ts). Dropped when both sides delete the request.
CREATE TABLE IF NOT EXISTS swap_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  swap_id INTEGER NOT NULL,
  from_user TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_swap_messages_swap ON swap_messages(swap_id, id);
-- Collectors a member hid from their matches ('hide') or blocked both ways ('block').
CREATE TABLE IF NOT EXISTS swap_blocks (
  user_id TEXT NOT NULL,
  other_user TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'hide' CHECK(kind IN ('hide','block')),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, other_user)
);
CREATE INDEX IF NOT EXISTS idx_swap_blocks_other ON swap_blocks(other_user, kind);

-- Owner-private named lists of canonical set identities. Client-generated IDs
-- are owner-scoped, so the same UUID may safely exist in separate accounts.
CREATE TABLE IF NOT EXISTS user_subcollections (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
  set_nums TEXT NOT NULL CHECK(json_valid(set_nums) AND json_type(set_nums)='array'),
  revision INTEGER NOT NULL CHECK(revision >= 1 AND revision <= 9007199254740991),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS idx_user_subcollections_updated ON user_subcollections(user_id, updated_at DESC, id);

-- First-party community comps: anonymized aggregates of what collectors
-- actually paid/sold for, per set + condition bucket. Written nightly by the
-- community-comps job (k>=5 distinct contributors, outlier-trimmed). Read-side
-- integration into the blend comes later (v3 dual-write discipline).
-- Daily client telemetry counters (D1 mirror of the Analytics Engine events
-- that back operational SLOs — AE can't be queried from the Worker). Detail is
-- LOW-CARDINALITY by contract: scan modes only; client_error collapses to ''.
CREATE TABLE IF NOT EXISTS client_metrics_daily (
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event, detail)
);

-- Minifig identity verification queue: Rebrickable->BrickLink name matches
-- that resolveBlId could NOT disambiguate (multiple same-name candidates) are
-- parked here and settled by price-agreement (minifig-verify job) instead of
-- being silently dropped — the same identity discipline sets get from
-- pricing_source_map.
CREATE TABLE IF NOT EXISTS minifig_bl_candidates (
  fig_num TEXT NOT NULL REFERENCES minifigs(fig_num),
  bl_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','rejected')),
  evidence_json TEXT,
  first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
  checked_at TEXT,
  decided_at TEXT,
  PRIMARY KEY (fig_num, bl_id)
);
CREATE INDEX IF NOT EXISTS idx_minifig_bl_candidates_status ON minifig_bl_candidates(status, checked_at);

CREATE TABLE IF NOT EXISTS community_comps (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  condition TEXT NOT NULL CHECK(condition IN ('new_sealed','used_complete')),
  median REAL NOT NULL,
  p25 REAL,
  p75 REAL,
  sample_count INTEGER NOT NULL,
  contributor_count INTEGER NOT NULL,
  window_days INTEGER NOT NULL DEFAULT 365,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (set_num, condition)
);

-- Daily price game guesses (signed-in players only). ANALYTICS ONLY — a crowd
-- price prior that never touches the valuation blend. Rate-limited writes.
CREATE TABLE IF NOT EXISTS price_guesses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  set_num TEXT NOT NULL,
  guessed_value REAL NOT NULL,
  actual_value REAL NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_guesses_day_set ON price_guesses(day, set_num);

-- Set stories: per-user memories attached to a set — notes and photos on a
-- timeline ("built it with my son", the eBay find photo). Keyed by set_num
-- (not collection_id) so memories survive selling and re-adding a set;
-- collection_id is informational. Photos live in R2 under stories/.
CREATE TABLE IF NOT EXISTS collection_stories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  collection_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'note' CHECK(kind IN ('note','photo')),
  body TEXT,
  r2_key TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_stories_user_set ON collection_stories(user_id, set_num);

CREATE TABLE IF NOT EXISTS minifigs (
  fig_num TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  series TEXT,
  rarity TEXT DEFAULT 'common' CHECK(rarity IN ('common','uncommon','rare','legendary')),
  current_value REAL,
  image_url TEXT,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  source TEXT,
  cached_at TEXT,
  year INTEGER,
  num_parts INTEGER,
  appears_in_sets INTEGER,
  ebay_value REAL,
  ebay_qty INTEGER,
  ebay_cached_at TEXT,
  attempted_at TEXT,
  bl_id TEXT,
  img_prewarmed_at TEXT
);

-- Default minifig browse sort (rarity tier, then name) — same expression-index
-- reasoning as idx_sets_browse_value: the CASE on rarity is not indexable as a
-- plain column, so listing figs scanned all ~17k rows into a temp b-tree to
-- return 30. Measured 34,136 rows read / ~29ms before, 30 rows / ~0.5ms after.
-- Keep in sync with the rarity_desc ORDER BY in routes/minifigs.ts.
CREATE INDEX IF NOT EXISTS idx_minifigs_browse_rarity ON minifigs(
  (CASE rarity WHEN 'legendary' THEN 4 WHEN 'rare' THEN 3 WHEN 'uncommon' THEN 2 ELSE 1 END) DESC,
  name ASC
);
-- The minifig value sort, which falls back to a per-rarity nominal price when a
-- fig has no market value. Same expression-index reasoning; 34,136 rows -> 30.
CREATE INDEX IF NOT EXISTS idx_minifigs_browse_value ON minifigs(
  COALESCE(current_value, CASE rarity
    WHEN 'common' THEN 3.50 WHEN 'uncommon' THEN 7.50
    WHEN 'rare' THEN 18.00 WHEN 'legendary' THEN 50.00 ELSE 3.50 END) DESC,
  name ASC
);

CREATE TABLE IF NOT EXISTS user_minifigs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  fig_num TEXT NOT NULL REFERENCES minifigs(fig_num),
  quantity INTEGER DEFAULT 1,
  condition TEXT NOT NULL DEFAULT 'unknown' CHECK(condition IN ('unknown','new','used_good','used_acceptable')),
  purchase_price REAL CHECK(purchase_price IS NULL OR (purchase_price >= 0 AND purchase_price <= 1.7976931348623157e308)),
  purchased_at DATE,
  notes TEXT CHECK(notes IS NULL OR length(notes) <= 2000),
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, fig_num)
);

CREATE TABLE IF NOT EXISTS import_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type TEXT,
  status TEXT DEFAULT 'running',
  started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME,
  progress_current INTEGER DEFAULT 0,
  progress_total INTEGER,
  progress_label TEXT,
  themes_loaded INTEGER,
  sets_loaded INTEGER,
  sets_skipped INTEGER,
  figs_loaded INTEGER,
  error TEXT
);

-- BYOK-first AI trial (lib/ai-access.ts): when each account's free trial of
-- the shared AI keys started. Set on the first AI request.
CREATE TABLE IF NOT EXISTS ai_trials (
  user_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  -- Push reminders (jobs/ai-trial-reminders.ts): sent once each.
  ending_notified_at TEXT,
  ended_notified_at TEXT
);

CREATE TABLE IF NOT EXISTS rate_limits (
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  window_start DATETIME NOT NULL,
  hit_count INTEGER DEFAULT 0,
  PRIMARY KEY (user_id, endpoint, window_start)
);

-- Idempotency ledger for quota/provider-consuming scans. A logical scan is
-- charged once and its terminal response can be replayed safely.
CREATE TABLE IF NOT EXISTS scan_requests (
  user_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  response_json TEXT,
  quota_state TEXT NOT NULL DEFAULT 'none',
  quota_units INTEGER NOT NULL DEFAULT 0,
  quota_buckets_json TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_scan_requests_updated ON scan_requests(updated_at);

CREATE TABLE IF NOT EXISTS scan_quota_reservations (
  user_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  window_start TEXT NOT NULL,
  units INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, request_key, endpoint, window_start)
);
CREATE INDEX IF NOT EXISTS idx_scan_quota_reservation_state
  ON scan_quota_reservations(state, updated_at);

-- Append-only security/operations trail for privileged mutations.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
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
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_time ON admin_audit_log(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_actor ON admin_audit_log(actor_user_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS admin_operation_claims (
  operation_key TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  result_json TEXT,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (actor_user_id, action, operation_key)
);

CREATE TABLE IF NOT EXISTS user_prefs (
  user_id TEXT PRIMARY KEY,
  handle TEXT,
  display_name TEXT,
  currency TEXT DEFAULT 'USD',
  retail_market TEXT DEFAULT 'FR',
  notify_price_drops INTEGER DEFAULT 1,
  notify_weekly_digest INTEGER DEFAULT 0,
  -- Per-category alert switches (Notifications screen). NULL inherits
  -- notify_price_drops, the original master switch, so existing users keep
  -- exactly what they had until they change a category.
  notify_sell_targets INTEGER,
  notify_big_moves INTEGER,
  notify_retiring INTEGER,
  notify_back_in_stock INTEGER,
  -- Quiet hours: no push between quiet_start and quiet_end (local hours in
  -- the user's IANA timezone); alerts still land in the app and email.
  quiet_hours INTEGER DEFAULT 0,
  quiet_start INTEGER DEFAULT 22,
  quiet_end INTEGER DEFAULT 8,
  timezone TEXT,
  is_public INTEGER NOT NULL DEFAULT 0,
  expose_public_value INTEGER DEFAULT 1,
  google_refresh_token TEXT,
  google_spreadsheet_id TEXT,
  email TEXT,
  discord_webhook_url TEXT,
  brickset_user_hash TEXT,
  rebrickable_user_token TEXT,
  -- Listed in swap matching (routes/swaps.ts).
  open_to_swaps INTEGER DEFAULT 0,
  swaps_adult_at TEXT,
  -- Set by the one-click unsubscribe in alert emails: no alert/digest emails.
  email_off_at TEXT,
  -- Opt-in: this user's purchase/sale prices may feed the anonymous k>=5
  -- community medians (jobs/community-comps.ts). Off unless they turn it on.
  contribute_community_comps INTEGER DEFAULT 0,
  training_photos INTEGER DEFAULT 0,
  is_supporter INTEGER DEFAULT 0,
  supporter_since TEXT,
  stripe_customer_id TEXT,
  kids_pin_hash TEXT,
  kids_xp INTEGER NOT NULL DEFAULT 0,
  kids_level INTEGER NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS kids_badges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  badge_slug TEXT NOT NULL,
  awarded_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, badge_slug)
);
CREATE INDEX IF NOT EXISTS idx_kids_badges_user ON kids_badges(user_id);

-- Kids Mode play layer (routes/kids.ts): per-set "I built it!" / favourite
-- marks and the once-a-day game. built_xp latches so XP is given once per set.
CREATE TABLE IF NOT EXISTS kids_set_marks (
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  built INTEGER NOT NULL DEFAULT 0,
  favorite INTEGER NOT NULL DEFAULT 0,
  built_xp INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, set_num)
);
CREATE TABLE IF NOT EXISTS kids_game_plays (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  set_a TEXT NOT NULL,
  set_b TEXT NOT NULL,
  pick TEXT NOT NULL,
  correct INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS portfolio_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  snapshot_date DATE NOT NULL,
  snapshot_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  total_value REAL DEFAULT 0,
  total_paid REAL DEFAULT 0,
  set_count INTEGER DEFAULT 0,
  UNIQUE(user_id, snapshot_date)
);

CREATE TABLE IF NOT EXISTS user_wishlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  target_price REAL,
  notes TEXT,
  added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  alerted_at DATETIME,
  acknowledged_at DATETIME,
  -- Per-set price-alert switches (price alert sheet).
  notify_target INTEGER NOT NULL DEFAULT 1,
  notify_retiring INTEGER NOT NULL DEFAULT 1,
  notify_stock INTEGER NOT NULL DEFAULT 1,
  UNIQUE(user_id, set_num)
);

CREATE TABLE IF NOT EXISTS wishlist_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  set_name TEXT,
  target_price REAL,
  current_value REAL,
  triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  read_at DATETIME,
  alert_type TEXT NOT NULL DEFAULT 'drop'
);

CREATE TABLE IF NOT EXISTS set_value_history (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  snapshot_date DATE NOT NULL,
  current_value REAL,
  ebay_value REAL,
  bl_value REAL,
  PRIMARY KEY (set_num, snapshot_date)
);

-- Per-minifig value snapshots powering the minifig trend chart (mirrors
-- set_value_history). Daily granularity, bounded retention pruned by the job.
CREATE TABLE IF NOT EXISTS minifig_value_history (
  fig_num TEXT NOT NULL REFERENCES minifigs(fig_num),
  snapshot_date DATE NOT NULL,
  current_value REAL,
  ebay_value REAL,
  PRIMARY KEY (fig_num, snapshot_date)
);

CREATE TABLE IF NOT EXISTS set_minifigs (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  fig_num TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  fig_name TEXT,
  fig_img_url TEXT,
  PRIMARY KEY (set_num, fig_num)
);

CREATE TABLE IF NOT EXISTS set_parts (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  part_num TEXT NOT NULL,
  color_id INTEGER NOT NULL DEFAULT 0,
  color_name TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  is_spare INTEGER NOT NULL DEFAULT 0,
  part_name TEXT,
  part_img_url TEXT,
  PRIMARY KEY (set_num, part_num, color_id)
);

-- Rebrickable download files (jobs/import-inventories.ts): each catalog set's
-- newest inventory as a compact JSON array [part_num, color_id, qty, is_spare],
-- plus part names, colors and one photo per (part, color). Replaces the
-- per-set API calls that Rebrickable's firewall refuses from Workers.
CREATE TABLE IF NOT EXISTS rb_set_inventories (
  set_num TEXT PRIMARY KEY,
  parts TEXT NOT NULL,
  figs TEXT,
  hash TEXT NOT NULL,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS rb_parts (
  part_num TEXT PRIMARY KEY,
  name TEXT
);
CREATE TABLE IF NOT EXISTS rb_colors (
  id INTEGER PRIMARY KEY,
  name TEXT,
  rgb TEXT,
  is_trans INTEGER
);
-- Year, theme, subtheme and piece count per set from Brickset's API
-- (jobs/brickset-facts.ts). The value model trains on these, never on
-- Rebrickable's catalog: Rebrickable's Terms 5.4 and AI Policy forbid using
-- its content to train any model.
CREATE TABLE IF NOT EXISTS brickset_facts (
  set_num TEXT PRIMARY KEY,
  year INTEGER,
  theme TEXT,
  subtheme TEXT,
  pieces INTEGER,
  fetched_at TEXT
);
CREATE TABLE IF NOT EXISTS rb_part_images (
  part_num TEXT NOT NULL,
  color_id INTEGER NOT NULL,
  img TEXT,
  PRIMARY KEY (part_num, color_id)
);

-- Shared per-part price cache (E1 part-out): keyed (part_num, color_id), filled
-- by a budget-gated trickle and reused across every set containing the part.
CREATE TABLE IF NOT EXISTS part_prices (
  part_num TEXT NOT NULL,
  color_id INTEGER NOT NULL DEFAULT 0,
  price_new REAL,
  qty_new INTEGER,
  price_used REAL,
  qty_used INTEGER,
  cached_at TEXT,
  PRIMARY KEY (part_num, color_id)
);

-- Upcoming / coming-soon LEGO sets (G2b release feed), scraped from LEGO.com.
CREATE TABLE IF NOT EXISTS upcoming_sets (
  set_num TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_usd REAL,
  availability TEXT,
  first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
  scraped_at TEXT
);

-- LEGO news reports found by the Exa news scan (jobs/exa-news.ts): one row per
-- set, kind ('retiring' | 'upcoming') and article. Retiring reports feed the
-- retirement risk score (2+ sites = strong signal, expected_date = exit date
-- when Brickset has none); 'upcoming' reports from 2+ sites (or lego.com) add
-- not-yet-released sets to Coming soon.
CREATE TABLE IF NOT EXISTS set_news (
  set_num TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  domain TEXT NOT NULL,
  title TEXT,
  name TEXT,
  published_at TEXT,
  expected_date TEXT,
  price_usd REAL,
  seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (set_num, kind, url)
);
CREATE INDEX IF NOT EXISTS idx_set_news_kind ON set_news(kind, set_num);

-- Per-set Exa retirement-date lookups (jobs/exa-news.ts), so a set is asked
-- about once per 60 days.
CREATE TABLE IF NOT EXISTS exa_lookups (
  set_num TEXT PRIMARY KEY,
  attempted_at TEXT,
  status TEXT
);

CREATE TABLE IF NOT EXISTS user_missing_parts (
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  part_num TEXT NOT NULL,
  color_id INTEGER NOT NULL DEFAULT 0,
  missing_qty INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, set_num, part_num, color_id)
);

CREATE INDEX IF NOT EXISTS idx_set_minifigs_set ON set_minifigs(set_num);
CREATE INDEX IF NOT EXISTS idx_set_minifigs_fig ON set_minifigs(fig_num);
CREATE INDEX IF NOT EXISTS idx_set_parts_set ON set_parts(set_num);
CREATE INDEX IF NOT EXISTS idx_part_prices_cached ON part_prices(cached_at);
CREATE INDEX IF NOT EXISTS idx_user_missing_user ON user_missing_parts(user_id, set_num);

-- Alternate builds (MOCs buildable from a set's parts), cached from Rebrickable
-- GET /api/v3/lego/sets/{set}/alternates/. Catalog-level (shared across users);
-- powers the "What Can I Build?" feature. set_alts_fetched records which sets
-- have been queried so "no alternates" is distinct from "not fetched yet".
CREATE TABLE IF NOT EXISTS set_alt_builds (
  set_num TEXT NOT NULL,
  moc_num TEXT NOT NULL,
  name TEXT,
  num_parts INTEGER,
  year INTEGER,
  designer TEXT,
  moc_img_url TEXT,
  moc_url TEXT,
  cached_at TEXT,
  PRIMARY KEY (set_num, moc_num)
);
CREATE INDEX IF NOT EXISTS idx_set_alt_builds_set ON set_alt_builds(set_num);

CREATE TABLE IF NOT EXISTS set_alts_fetched (
  set_num TEXT PRIMARY KEY,
  fetched_at TEXT,
  alt_count INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_build_cache (
  user_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  payload TEXT NOT NULL,
  computed_at INTEGER NOT NULL
);


CREATE TABLE IF NOT EXISTS user_showcase (
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, set_num),
  FOREIGN KEY (set_num) REFERENCES lego_sets(set_num)
);

CREATE TABLE IF NOT EXISTS oauth_sessions (
  code TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS integration_health (
  service TEXT PRIMARY KEY,
  last_ok_at TEXT,
  last_fail_at TEXT,
  last_error TEXT,
  ok_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  blocked_until TEXT
);

CREATE INDEX IF NOT EXISTS idx_svh_set ON set_value_history(set_num, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_uc_user ON user_collection(user_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_wl_user ON user_wishlist(user_id);
-- "Is anyone holding / wanting this set?" probes. Eight catalog jobs ask it per
-- candidate row (EXISTS ... WHERE uc.set_num = ls.set_num); with only the
-- user_id indexes each probe scanned the whole table. part-out-compute's
-- candidate query read 91 million rows (15.5 s) per run on 2026-11-12.
CREATE INDEX IF NOT EXISTS idx_uc_set ON user_collection(set_num, deleted_at);
CREATE INDEX IF NOT EXISTS idx_wl_set ON user_wishlist(set_num);
CREATE INDEX IF NOT EXISTS idx_ps_user ON portfolio_snapshots(user_id);
CREATE INDEX IF NOT EXISTS idx_rl_user ON rate_limits(user_id, endpoint);
CREATE INDEX IF NOT EXISTS idx_sets_theme ON lego_sets(theme);
CREATE INDEX IF NOT EXISTS idx_sets_retired ON lego_sets(retired);
CREATE INDEX IF NOT EXISTS idx_sets_upc ON lego_sets(upc);
-- Catalog filter/sort indexes (Phase-2 filters + ranges were full-scanning ~27k rows).
CREATE INDEX IF NOT EXISTS idx_sets_theme_group ON lego_sets(theme_group);
CREATE INDEX IF NOT EXISTS idx_sets_category ON lego_sets(category);
CREATE INDEX IF NOT EXISTS idx_sets_year ON lego_sets(year);
CREATE INDEX IF NOT EXISTS idx_sets_pieces ON lego_sets(pieces);
CREATE INDEX IF NOT EXISTS idx_sets_current_value ON lego_sets(current_value);
CREATE INDEX IF NOT EXISTS idx_sets_blended_value ON lego_sets(blended_value);
-- Default catalog browse sort (SORTS.value_desc in routes/sets-sql.ts). The two
-- plain indexes above CANNOT serve it: the ORDER BY is a CASE plus a
-- COALESCE(NULLIF(...)), and SQLite will not use a column index for an
-- expression. So the catalog's first screen scanned all ~27k rows and sorted
-- them in a temp b-tree to return 24 — measured at 55,320 rows read (the scan,
-- doubled by the set_market_ext join) and ~51ms, on every page load.
--
-- An EXPRESSION index matching the ORDER BY exactly turns that into an ordered
-- walk: measured 24 rows read and ~0.9ms, identical results. Keep this in sync
-- with SORTS.value_desc — if that expression changes and this does not, the
-- index silently stops matching and the full scan comes back.
CREATE INDEX IF NOT EXISTS idx_sets_browse_value ON lego_sets(
  (CASE WHEN valuation_method IN ('formula_bulk','local') THEN 1 ELSE 0 END),
  COALESCE(NULLIF(blended_value, 0), current_value) DESC,
  set_num
);
-- The remaining catalog sorts, same reasoning: every one of them was a full scan
-- plus a temp b-tree. Measured 55,320 rows -> 24-49 rows each.
--   az/za      -> plain name sort had no index at all
--   year_*     -> the leading (year IS NULL) expression blocked idx_sets_year
--   roi_*      -> a division expression, not a column
CREATE INDEX IF NOT EXISTS idx_sets_name ON lego_sets(name);
-- year_* now leads with the thin-row key (SORTS.year_desc in routes/sets-sql.ts:
-- merch, promos and piece-less rows last). Keep this expression identical to
-- THIN_ROW_LAST there or Newest, the catalog default, falls back to a full scan.
CREATE INDEX IF NOT EXISTS idx_sets_newest ON lego_sets(
  (CASE WHEN COALESCE(theme, '') IN ('Gear', 'Books', 'Promotional') OR COALESCE(pieces, 0) < 1 THEN 1 ELSE 0 END),
  (year IS NULL), year DESC, set_num
);
DROP INDEX IF EXISTS idx_sets_year_sort;
CREATE INDEX IF NOT EXISTS idx_sets_roi ON lego_sets((current_value / NULLIF(retail_price, 0)) DESC, set_num);
-- sort=trending drives from the snapshot side (see routes/sets.ts): this makes
-- "the snapshot for date X" a range scan instead of 27k per-row probes.
CREATE INDEX IF NOT EXISTS idx_svh_date_set ON set_value_history(snapshot_date, set_num);
CREATE INDEX IF NOT EXISTS idx_showcase_user ON user_showcase(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_prefs_handle ON user_prefs(handle) WHERE handle IS NOT NULL;

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, endpoint)
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS native_push_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  token TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'android',
  -- 1 when the installed app draws its own notifications (action buttons);
  -- older builds rely on FCM's system-drawn notification instead.
  supports_actions INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, token)
);
CREATE INDEX IF NOT EXISTS idx_native_push_user ON native_push_tokens(user_id);

-- FTS5 search — STANDALONE (not external-content), and IDEMPOTENT. schema.sql
-- runs on every deploy, so this must NOT drop + rebuild the index (that wrote
-- ~425k rows per deploy). The IF NOT EXISTS + backfill-when-empty form makes a
-- re-run a no-op once the index exists; the triggers keep it current. Standalone
-- (no content='lego_sets') so it can't raise SQLITE_CORRUPT_VTAB when it diverges
-- from lego_sets under heavy writes — the cause of the FTS rebuild loop.
CREATE VIRTUAL TABLE IF NOT EXISTS lego_sets_fts USING fts5(
  set_num,
  name,
  theme,
  subtheme,
  theme_group,
  brickset_tags
);

CREATE TRIGGER IF NOT EXISTS lego_sets_ai AFTER INSERT ON lego_sets BEGIN
  INSERT INTO lego_sets_fts(rowid, set_num, name, theme, subtheme, theme_group, brickset_tags)
  VALUES (new.rowid, new.set_num, new.name, new.theme, new.subtheme, new.theme_group, new.brickset_tags);
END;

CREATE TRIGGER IF NOT EXISTS lego_sets_ad AFTER DELETE ON lego_sets BEGIN
  DELETE FROM lego_sets_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS lego_sets_au AFTER UPDATE OF set_num, name, theme, subtheme, theme_group, brickset_tags ON lego_sets BEGIN
  DELETE FROM lego_sets_fts WHERE rowid = old.rowid;
  INSERT INTO lego_sets_fts(rowid, set_num, name, theme, subtheme, theme_group, brickset_tags)
  VALUES(new.rowid, new.set_num, new.name, new.theme, new.subtheme, new.theme_group, new.brickset_tags);
END;

-- One-time backfill: only runs while the index is empty (fresh DB). On an already
-- populated index this inserts nothing, so re-running schema.sql writes no rows.
INSERT INTO lego_sets_fts(rowid, set_num, name, theme, subtheme, theme_group, brickset_tags)
SELECT rowid, set_num, name, theme, subtheme, theme_group, brickset_tags FROM lego_sets
WHERE NOT EXISTS (SELECT 1 FROM lego_sets_fts);

-- Per-source daily external-API budget ledger (Pricing Engine v2.1 Phase 1c).
-- One row per (service, UTC day); `used` is incremented by spend/reserve
-- helpers in src/lib/api-quota.ts before external calls are made.
CREATE TABLE IF NOT EXISTS api_quota (
  service TEXT NOT NULL,
  day TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (service, day)
);

-- Per-key monthly budget ledger for the pricesAPI.io rotating-key pool. Keys are
-- stored only as SHA-256 hashes. period_month (YYYY-MM) buckets the monthly
-- budget; a key is "drained" when used >= cap or exhausted_at is set in the
-- current month. See worker/src/lib/pricesapi-keys.ts.
CREATE TABLE IF NOT EXISTS pricesapi_keys (
  key_hash TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL DEFAULT 1000,
  period_month TEXT,
  exhausted_at TEXT,
  last_used_at TEXT,
  updated_at TEXT
);

-- Per-token monthly request safety cap for Bright Data Web Unlocker. The
-- provider may bill usage differently; this is a conservative one-request/one-
-- unit local ledger. Secrets are never stored: key_hash is SHA-256, and usage /
-- exhaustion resets by UTC month.
CREATE TABLE IF NOT EXISTS brightdata_keys (
  key_hash TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL DEFAULT 4900,
  period_month TEXT,
  exhausted_at TEXT,
  last_used_at TEXT,
  updated_at TEXT
);

-- Per-key monthly credit safety cap for the ScrapingAnt rotation pool. Raw API
-- keys are never persisted: key_hash is SHA-256. Counters and exhaustion reset
-- when a key is first reserved in a new UTC month.
CREATE TABLE IF NOT EXISTS scrapingant_keys (
  key_hash TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL DEFAULT 9800,
  period_month TEXT,
  exhausted_at TEXT,
  last_used_at TEXT,
  updated_at TEXT
);

-- Firecrawl key pool. NOT monthly: the balances are one-time credit allotments,
-- so `used` accumulates forever and a key is retired once Firecrawl answers 402.
CREATE TABLE IF NOT EXISTS firecrawl_keys (
  key_hash TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL DEFAULT 0,
  exhausted_at TEXT,
  last_used_at TEXT,
  updated_at TEXT
);


-- Generic key/value settings store (JSON values). Backs the admin source-tuning
-- console (key 'source_config'); read fail-open with code defaults so a bad or
-- missing row never breaks pricing. See worker/src/lib/source-config.ts.
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);

-- Partner licensing revenue meter. PriceCharting's free-use permission carries a
-- $1,000/month commercial-agreement trigger, so store purchase events (RevenueCat
-- webhook) so the threshold can be detected rather than discovered late.
-- event_id is the RevenueCat event id when present, otherwise a deterministic
-- composite, so a redelivered webhook cannot double-count revenue.
CREATE TABLE IF NOT EXISTS partner_revenue_events (
  event_id TEXT PRIMARY KEY,
  user_id TEXT,
  event_type TEXT NOT NULL,
  product_id TEXT,
  amount REAL,
  currency TEXT,
  event_at TEXT,
  recorded_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_partner_revenue_month ON partner_revenue_events(event_at);

-- Background-process run history. Every cron (via the run() wrapper in index.ts)
-- records a row: running -> ok|failed, with a short result summary. Powers the
-- admin "Activity" live view. Pruned to the last few rows per process name.
-- See worker/src/lib/cron-runs.ts.
CREATE TABLE IF NOT EXISTS cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  status TEXT DEFAULT 'running',
  summary TEXT,
  error TEXT,
  duration_ms INTEGER,
  progress_done INTEGER,
  progress_total INTEGER,
  progress_step TEXT,
  heartbeat_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_name ON cron_runs(name, id);

-- ============================================================
-- User contributions (admin-reviewed). Three purpose-built tables
-- sharing one moderation lifecycle: status pending|approved|rejected,
-- reviewer_id/review_note/reviewed_at set on moderation, deleted_at for
-- soft-deletes (withdrawals). See worker/src/routes/contributions.ts.
-- ============================================================

-- Per-set star ratings + optional written reviews (one live row per user/set).
CREATE TABLE IF NOT EXISTS set_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  rating INTEGER NOT NULL,
  title TEXT,
  body TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  review_note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME,
  deleted_at DATETIME
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_set_reviews_user_set ON set_reviews(user_id, set_num) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_set_reviews_set_status ON set_reviews(set_num, status);

-- Shared set-photo gallery; bytes live in PHOTO_BUCKET (R2) under r2_key.
CREATE TABLE IF NOT EXISTS set_photos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  caption TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  review_note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME,
  deleted_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_set_photos_set_status ON set_photos(set_num, status);

-- Catalog data fixes / reports: kind in barcode|price|image|partlist|metadata;
-- payload is JSON specific to the kind. Only barcode auto-applies on approve.
CREATE TABLE IF NOT EXISTS set_contributions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  set_num TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  reviewer_id TEXT,
  review_note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  reviewed_at DATETIME,
  deleted_at DATETIME
);
CREATE INDEX IF NOT EXISTS idx_set_contributions_status ON set_contributions(status, created_at);
CREATE INDEX IF NOT EXISTS idx_set_contributions_user ON set_contributions(user_id);

-- Every barcode a set is sold under. lego_sets.upc holds only ONE code (and is
-- at D1's 100-column cap), so a set's US UPC used to crowd out its EU/UK EAN
-- and European boxes never scanned. Rows come from Brickset (both codes per
-- set), live lookups of unknown codes, and community "Teach us this barcode"
-- submissions that were approved or confirmed by two people. set_num='' is a
-- short-lived "looked it up, nobody knows it" marker so misses don't hammer
-- the remote sources.
CREATE TABLE IF NOT EXISTS set_barcodes (
  code TEXT PRIMARY KEY,
  set_num TEXT NOT NULL,
  kind TEXT,
  source TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_set_barcodes_set ON set_barcodes(set_num);

-- Translated set descriptions. Descriptions are CATALOG DATA, not UI copy: a
-- unique ~1,400-character paragraph per set, 9,681 sets, 13.3M characters. Bulk
-- pre-translation into eight languages would be ~106M characters of model
-- output for text most sets never have read. So they are translated ON VIEW and
-- cached here forever (a description changes only if Brickset rewrites it).
CREATE TABLE IF NOT EXISTS set_description_i18n (
  set_num TEXT NOT NULL REFERENCES lego_sets(set_num),
  lang TEXT NOT NULL,
  description TEXT NOT NULL,
  source_hash TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (set_num, lang)
);

-- In-app feedback from testers and users (Profile > Send feedback). Read by
-- the owner in Admin; status open|done.
CREATE TABLE IF NOT EXISTS app_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  email TEXT,
  message TEXT NOT NULL,
  screen TEXT,
  app_version TEXT,
  platform TEXT,
  user_agent TEXT,
  locale TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_app_feedback_created ON app_feedback(created_at);
CREATE INDEX IF NOT EXISTS idx_app_feedback_user ON app_feedback(user_id, created_at);

-- Set photo fallbacks (jobs/set-image-backfill.ts). Rebrickable lists an image
-- URL for every set, even when the file 404s (new sets, promos). rb_status is
-- the last probe of that URL; fallback_url/source is the Brickset or LEGO.com
-- photo written into lego_sets.image_url (side table: lego_sets is at D1's
-- 100-column cap).
CREATE TABLE IF NOT EXISTS set_image_checks (
  set_num TEXT PRIMARY KEY,
  rb_url TEXT,
  rb_status INTEGER,
  checked_at TEXT,
  fallback_url TEXT,
  fallback_source TEXT,
  fallback_checked_at TEXT,
  attempts INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_set_image_checks_missing ON set_image_checks (rb_status, fallback_url);

-- Smart search progress: which catalog sets are in the Vectorize index
-- (SETS_INDEX) and the hash of the text they were embedded from, so only
-- changed sets are re-embedded (jobs/embed-sets.ts).
CREATE TABLE IF NOT EXISTS set_embeddings (
  set_num TEXT PRIMARY KEY,
  source_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- SigLIP catalog image vectors (SIGLIP_INDEX) for the photo-scan second
-- opinion: which sets are done; ok=0 means the image failed, retried after
-- 30 days (jobs/siglip-backfill.ts).
CREATE TABLE IF NOT EXISTS siglip_embeddings (
  set_num TEXT PRIMARY KEY,
  ok INTEGER NOT NULL DEFAULT 1,
  embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Extra official views of a set (LEGO.com gallery, Brickset extra photos) as
-- additional SIGLIP_INDEX vectors with id "<set_num>#<hash>", so a scan of the
-- box back or the built model can match too (jobs/siglip-backfill.ts). ok=0
-- means the image failed, retried after 30 days.
CREATE TABLE IF NOT EXISTS siglip_view_embeddings (
  url TEXT PRIMARY KEY,
  set_num TEXT NOT NULL,
  vec_id TEXT NOT NULL,
  source TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_siglip_view_set ON siglip_view_embeddings(set_num, ok);

-- Real-photo training set for the scan model (scripts/siglip-finetune):
-- LEGO.com gallery photos (lego-stock-refresh), Creative Commons photos from
-- Openverse (jobs/training-photos.ts, with licence + attribution). Brickset
-- extra photos live in lego_sets.brickset_image_urls.
CREATE TABLE IF NOT EXISTS training_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  set_num TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL,
  license TEXT,
  creator TEXT,
  landing_url TEXT,
  added_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_training_images_set ON training_images(set_num);
-- Which sets each photo source has been searched for (jobs/training-photos.ts).
CREATE TABLE IF NOT EXISTS training_photo_queries (
  set_num TEXT NOT NULL,
  source TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  queried_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (set_num, source)
);
-- Opt-in (user_prefs.training_photos): photo scans kept in R2 under
-- training/scans/<user>/ to train the scan model; confirmed_set_num is the set
-- the member then added. Unconfirmed photos are deleted after 30 days, all of a
-- member's photos when they switch it off or delete the account.
CREATE TABLE IF NOT EXISTS training_scan_photos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  predicted_set_num TEXT,
  confirmed_set_num TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_training_scan_photos_user ON training_scan_photos(user_id);

-- Thumbs up/down on AI assistant answers (POST /api/advisor/feedback). The
-- rating and engine are always kept; question/answer/lookups only when the
-- user opted to share rated chats for training BricksVault's own assistant
-- (share_for_training = 1). Deleted with the account.
CREATE TABLE IF NOT EXISTS advisor_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  rating INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  share_for_training INTEGER NOT NULL DEFAULT 0,
  question TEXT,
  answer TEXT,
  lookups TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_advisor_feedback_user ON advisor_feedback(user_id, created_at);
