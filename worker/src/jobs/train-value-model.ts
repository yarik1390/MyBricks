import type { Env } from '../types';
import { pricingWritesAllowed } from '../lib/pricing-budget';
import { realRetailSql } from '../lib/valuation';
import { NO_ESTIMATE_THEMES } from '../lib/valuation-v3';

/**
 * BricksVault value model: our own estimate for sets with no market sales.
 *
 * Licensing note: the training target is BrickLink's NEW sold guide, so the
 * model is derived from BrickLink price-guide data. BrickLink's written OK
 * (docs/pricing-partner-compliance.md §1) covers DISPLAY of guide data no more
 * than 24 hours old; it does not explicitly cover training on stored, older
 * guide rows. Treat this as unresolved until BrickLink confirms in writing.
 *
 * Trained daily, entirely in SQL, on every set with a reliable BrickLink NEW
 * sold guide (>=5 lots). In log space, predicted value / retail price is:
 *   base uplift for (years since release, retired)
 *   + theme deviation (per age class) + subtheme deviation + piece-count
 *     deviation + years-since-retirement, price-per-piece and Brickset-rating
 *     deviations (each per age class), each fitted on the previous step's
 *     residuals and shrunk toward 0 when a group has few sets.
 * Where BrickLink has a USED sold guide for the set, the used price times the
 * learned new/used ratio is blended in at 65% (it is the strongest signal we
 * have for old sets).
 *
 * Backtest 2026-10-13 (half held out, within -20%/+25% of BrickLink sold):
 * 0-3 yrs 62% (BrickEconomy 40%), 4-10 yrs 50% (43%), 11+ yrs 37% (49%).
 * The old formula scored 49% / 35% / 20%. See pricing-review/own-value-model-test.md.
 *
 * Backtest 2026-11-08 (train on half the BrickLink-priced sets, score the other
 * half, no used-guide blend, same band): before the three extra deviations and
 * the 40x training band 59% / 43% / 36%, after 63% / 45% / 37%; the 11+ group's
 * average miss went from -17% to -11% (training no longer drops vintage sets
 * that sell at 20-40x their 1980s-90s retail). Only real sales and catalog
 * facts are used: BrickLink sold guides, Brickset MSRP, rating and retirement.
 *
 * The result lands in set_market_ext.model_value and enters the v3 blend as
 * an 'estimate' signal (lib/valuation-v3.ts): it is the headline only when no
 * sold, modeled or multi-source asking evidence exists, replacing the formula.
 */

// Shrinkage: a group's deviation counts as if it had this many extra sets at 0.
const SHRINK_THEME = 4;
const SHRINK_SUBTHEME = 4;
const SHRINK_PIECES = 8;
const SHRINK_RETIRED_YEARS = 8;
const SHRINK_PRICE_PER_PIECE = 8;
const SHRINK_RATING = 8;
// Weight of the used-sales anchor in log space when one exists.
const USED_WEIGHT = 0.65;
// Training rows outside this sold/retail band are treated as bad retail data.
// The upper end is 40x: vintage sets really do sell at 20-40x their old retail,
// and cutting them at 20x made the model undervalue every old set.
const TRAIN_RATIO_MIN = 0.1;
const TRAIN_RATIO_MAX = 40;
// An ESTIMATE never goes above 20x retail, though: the few sets the model puts
// higher are small cheap packs (a 2002 Bionicle mask pack at 40x), and the
// backtest scores the same with this cap (it only stops those runaways).
const ESTIMATE_RATIO_MAX = 20;

// Independent retail anchor, same rule as independentRetailAnchor(): Brickset
// MSRP, else Brickset's UK/DE/CA price (ext.bs_retail_alt, USD-equivalent),
// else retail_price unless it merely echoes the BrickEconomy scrape
// (be_retail), which carries garbage such as a $501,499 sticker sheet.
// The model is trained on this anchor only.
const RETAIL = `COALESCE(NULLIF(ls.brickset_msrp, 0), NULLIF(ext.bs_retail_alt, 0), CASE WHEN ls.retail_price > 0
  AND (ls.be_retail IS NULL OR ls.be_retail <= 0 OR ls.retail_price <> ls.be_retail) THEN ls.retail_price END)`;

// The same anchor without the catalog import's piece-count placeholder
// (pieces x $0.11 x theme, lib/valuation.ts#synthesizedRetail): a price LEGO
// really asked. The model learns "sold / retail" ratios, and 1,310 of 5,270
// training sets (2026-12-27) carried the placeholder, so the ratios mixed real
// retail with piece-count arithmetic. Held-out backtest (train even rowid,
// score odd, within -20%/+25% of BrickLink sold): training on real retail only
// lowers the mean log error on MSRP-anchored sets from 0.190/0.225/0.277 to
// 0.185/0.216/0.264 (0-3 / 4-10 / 11+ yrs; hit 67.0 -> 68.6, 60.2 -> 60.3,
// 54.5 -> 53.8). Sets whose only anchor IS the placeholder score better with
// the mixed fit (log error 0.80-0.88 vs 1.15-1.28), so they keep it.
const REAL_RETAIL = `COALESCE(NULLIF(ls.brickset_msrp, 0), NULLIF(ext.bs_retail_alt, 0), CASE WHEN ls.retail_price > 0
  AND (ls.be_retail IS NULL OR ls.be_retail <= 0 OR ls.retail_price <> ls.be_retail)
  AND ${realRetailSql('ls')} THEN ls.retail_price END)`;

// Merchandise gets no estimate: keyrings, apparel, stationery, video games and
// books are not sets, and a resale ratio learned on sets means nothing for them
// (a $149.99 Crocs clog at $1.50, a $69.99 video game at $9.80). The decision
// from PR #110 (2026-10-21) was "Gear/Books stay no market value"; real sales,
// where a source has any, still price them.
export { NO_ESTIMATE_THEMES } from '../lib/valuation-v3';
const ESTIMATABLE = `COALESCE(ls.theme, '') NOT IN (${NO_ESTIMATE_THEMES.map(t => `'${t}'`).join(', ')})`;

// Sets with no independent retail get no model estimate. Until 2026-11-08 the
// model also estimated from a retail_price that only echoed the BrickEconomy
// scrape (PR #108); that data is unlicensed, so it no longer feeds the model in
// any way (Iaroslav, legal review). be_retail is still read above, but only to
// recognise and REJECT such an echo, never as a value.
// A count of 0-5 pieces is not a real count (bundles, old Duplo/Primo/Quatro,
// education kits); those sets score in the unknown piece bucket.
export const NO_PIECE_COUNT_MAX = 5;

// A set released in the last 6 months and still sold (launch date, else this
// year's sets) is estimated at no less than its retail price: discounts and
// resale below retail come later, and right after launch "worth less than the
// shop asks" misleads (21065 Sagrada Família, launched 2026-11-01, sold out in
// the US, was valued $710 on $799.99; Iaroslav, 2026-11-06). The model only
// heads the blend when there are no sales, so real sales still win.
// Announced sets that are not out yet (future launch date, or next year's
// sets) get the same floor: before release the shop price is the only price
// (2026-12-21: 37 of 266 unreleased sets showed below retail, e.g. 11088
// Princess Belle $24 on $29.99).
export const NEW_RELEASE_MONTHS = 6;
const NEW_RELEASE = `CASE WHEN COALESCE(ls.retired, 0) = 0 AND (
    (ls.launch_date IS NOT NULL AND substr(ls.launch_date, 1, 10) >= date('now', '-${NEW_RELEASE_MONTHS} months'))
    OR (ls.launch_date IS NULL AND ls.year >= CAST(strftime('%Y','now') AS INTEGER))) THEN 1 ELSE 0 END`;
// Shared feature projection. `ac` is the coarse age class the deviations are
// fitted within (0-3, 4-10, 11+ years since release).
// Sets estimated with no real piece count (0-5) score in the unknown piece
// bucket, not the tiny-set buckets learned from key chains and figures that
// sell for many times retail.
// Year, theme, subtheme and pieces: the training rows read them ONLY from
// Brickset (brickset_facts, jobs/brickset-facts.ts), because Rebrickable's
// Terms 5.4 and AI Policy forbid training any model on its content, and
// lego_sets.year/theme/pieces come from Rebrickable's catalog file. Scoring a
// set (target) may fall back to the catalog fields: that applies the fitted
// model, it does not train it.
type FeatureSource = 'train' | 'target';
const col = (src: FeatureSource, c: 'year' | 'theme' | 'subtheme' | 'pieces') =>
  src === 'train' ? (c === 'subtheme' ? 'COALESCE(bf.subtheme, ls.subtheme)' : `bf.${c}`) : `COALESCE(bf.${c}, ls.${c})`;
const features = (retail: string, minPieces = 0, src: FeatureSource = 'target') => {
  const year = col(src, 'year'), theme = col(src, 'theme'), sub = col(src, 'subtheme'), pieces = col(src, 'pieces');
  return `
  ls.set_num,
  MIN(MAX(CAST(strftime('%Y','now') AS INTEGER) - ${year}, 0), 30) AS age,
  CASE WHEN CAST(strftime('%Y','now') AS INTEGER) - ${year} <= 3 THEN 0
       WHEN CAST(strftime('%Y','now') AS INTEGER) - ${year} <= 10 THEN 1 ELSE 2 END AS ac,
  COALESCE(ls.retired, 0) AS ret,
  COALESCE(${theme}, '?') AS th,
  COALESCE(${theme}, '?') || '/' || COALESCE(${sub}, '') AS st,
  CASE WHEN ${pieces} > ${minPieces} THEN MIN(CAST(ln(${pieces}) * 2 AS INTEGER), 18) ELSE -1 END AS pb,
  ${retail} AS rp,
  CASE WHEN ls.bl_used_qty > 0 AND ls.used_value > 0 THEN ls.used_value END AS u,
  -- Years since retirement (0-12), -2 still sold, -1 retired with no year.
  CASE WHEN ls.retired_year > 0 THEN MIN(MAX(CAST(strftime('%Y','now') AS INTEGER) - ls.retired_year, 0), 12)
       WHEN COALESCE(ls.retired, 0) = 0 THEN -2 ELSE -1 END AS yr,
  -- Retail per piece in log steps: licensed/large-element sets vs plain ones.
  -- Like pb, a set estimated with no real piece count scores as unknown.
  CASE WHEN ${pieces} > ${minPieces} THEN MIN(MAX(CAST(ln((${retail}) / ${pieces}) * 3 AS INTEGER), -15), 6) ELSE -99 END AS pp,
  -- Brickset rating in half-star steps (-1 unrated).
  CASE WHEN ls.brickset_rating > 0 THEN CAST(ls.brickset_rating * 2 AS INTEGER) ELSE -1 END AS rt,
  ${NEW_RELEASE} AS nr`;
};

function trainValueModelSql(trainRetail: string, targetWhere: string): string {
  return `
WITH
  train AS (
    SELECT ${features(trainRetail, 0, 'train')}, ls.bl_new_value AS bl
    FROM lego_sets ls LEFT JOIN set_market_ext ext ON ext.set_num = ls.set_num
    JOIN brickset_facts bf ON bf.set_num = ls.set_num
    WHERE ls.bl_new_value > 0 AND ls.bl_new_qty >= 5 AND bf.year > 0
      AND ${trainRetail} > 0
      -- A sale more than 20x or under a tenth of retail almost always means a
      -- wrong retail price (SPIKE motors listed at $0.11 pushed whole themes to
      -- the 20x clamp in the first live run), so keep those out of the fit.
      AND ls.bl_new_value BETWEEN ${trainRetail} * ${TRAIN_RATIO_MIN} AND ${trainRetail} * ${TRAIN_RATIO_MAX}),
  base_ar AS (SELECT age, ret, AVG(ln(bl / rp)) AS m FROM train GROUP BY age, ret),
  base_a AS (SELECT age, AVG(ln(bl / rp)) AS m FROM train GROUP BY age),
  base_all AS (SELECT AVG(ln(bl / rp)) AS m FROM train),
  r1 AS (SELECT t.*, ln(t.bl / t.rp) - b.m AS res FROM train t JOIN base_ar b USING (age, ret)),
  d_th AS (SELECT th, ac, SUM(res) / (COUNT(*) + ${SHRINK_THEME}) AS d FROM r1 GROUP BY th, ac),
  r2 AS (SELECT r1.*, r1.res - COALESCE(d_th.d, 0) AS res2 FROM r1 LEFT JOIN d_th USING (th, ac)),
  d_st AS (SELECT st, SUM(res2) / (COUNT(*) + ${SHRINK_SUBTHEME}) AS d FROM r2 GROUP BY st),
  r3 AS (SELECT r2.*, r2.res2 - COALESCE(d_st.d, 0) AS res3 FROM r2 LEFT JOIN d_st USING (st)),
  d_pb AS (SELECT pb, ac, SUM(res3) / (COUNT(*) + ${SHRINK_PIECES}) AS d FROM r3 GROUP BY pb, ac),
  r4 AS (SELECT r3.*, r3.res3 - COALESCE(d_pb.d, 0) AS res4 FROM r3 LEFT JOIN d_pb USING (pb, ac)),
  d_yr AS (SELECT yr, ac, SUM(res4) / (COUNT(*) + ${SHRINK_RETIRED_YEARS}) AS d FROM r4 GROUP BY yr, ac),
  r5 AS (SELECT r4.*, r4.res4 - COALESCE(d_yr.d, 0) AS res5 FROM r4 LEFT JOIN d_yr USING (yr, ac)),
  d_pp AS (SELECT pp, ac, SUM(res5) / (COUNT(*) + ${SHRINK_PRICE_PER_PIECE}) AS d FROM r5 GROUP BY pp, ac),
  r6 AS (SELECT r5.*, r5.res5 - COALESCE(d_pp.d, 0) AS res6 FROM r5 LEFT JOIN d_pp USING (pp, ac)),
  d_rt AS (SELECT rt, ac, SUM(res6) / (COUNT(*) + ${SHRINK_RATING}) AS d FROM r6 GROUP BY rt, ac),
  used_ratio AS (SELECT ac, AVG(ln(bl / u)) AS m FROM train WHERE u > 0 GROUP BY ac),
  target AS (
    SELECT ${features(RETAIL, NO_PIECE_COUNT_MAX, 'target')}
    FROM lego_sets ls LEFT JOIN set_market_ext ext ON ext.set_num = ls.set_num
    LEFT JOIN brickset_facts bf ON bf.set_num = ls.set_num
    WHERE ls.year > 0 AND ${RETAIL} > 0 AND ${ESTIMATABLE} AND (${targetWhere})),
  scored AS (
    SELECT t.set_num, t.rp, t.nr,
      ln(t.rp) + COALESCE(bar.m, ba.m, (SELECT m FROM base_all))
        + COALESCE(d_th.d, 0) + COALESCE(d_st.d, 0) + COALESCE(d_pb.d, 0)
        + COALESCE(d_yr.d, 0) + COALESCE(d_pp.d, 0) + COALESCE(d_rt.d, 0) AS lr,
      CASE WHEN t.u > 0 AND ur.m IS NOT NULL THEN ln(t.u) + ur.m END AS lu
    FROM target t
    LEFT JOIN base_ar bar ON bar.age = t.age AND bar.ret = t.ret
    LEFT JOIN base_a ba ON ba.age = t.age
    LEFT JOIN d_th ON d_th.th = t.th AND d_th.ac = t.ac
    LEFT JOIN d_st ON d_st.st = t.st
    LEFT JOIN d_pb ON d_pb.pb = t.pb AND d_pb.ac = t.ac
    LEFT JOIN d_yr ON d_yr.yr = t.yr AND d_yr.ac = t.ac
    LEFT JOIN d_pp ON d_pp.pp = t.pp AND d_pp.ac = t.ac
    LEFT JOIN d_rt ON d_rt.rt = t.rt AND d_rt.ac = t.ac
    LEFT JOIN used_ratio ur ON ur.ac = t.ac),
  final AS (
    SELECT set_num,
      -- Clamp to a sane band around retail so one odd group can't run away.
      MIN(MAX(exp(CASE WHEN lu IS NOT NULL THEN ${1 - USED_WEIGHT} * lr + ${USED_WEIGHT} * lu ELSE lr END),
              CASE WHEN nr = 1 THEN rp ELSE rp * 0.2 END), rp * ${ESTIMATE_RATIO_MAX}) AS v
    FROM scored)
INSERT INTO set_market_ext (set_num, model_value, model_cached_at)
SELECT set_num, CASE WHEN v >= 20 THEN ROUND(v, 0) ELSE ROUND(v, 1) END, datetime('now')
FROM final WHERE v > 0
ON CONFLICT(set_num) DO UPDATE SET model_value = excluded.model_value, model_cached_at = excluded.model_cached_at
-- A bundle priced from its contents (jobs/bundle-values.ts) keeps that value.
WHERE set_market_ext.bundle_value IS NULL AND (set_market_ext.model_value IS NOT excluded.model_value
   OR set_market_ext.model_cached_at IS NULL
   OR set_market_ext.model_cached_at < datetime('now', '-7 days'))`;
}

// Sets with a real retail: fitted on real retail only.
export const TRAIN_VALUE_MODEL_SQL = trainValueModelSql(REAL_RETAIL, `${REAL_RETAIL} > 0`);
// Sets whose only anchor is the piece-count placeholder: the mixed fit, as
// before (see REAL_RETAIL). These are shown with a wide range (weak_anchor).
// Fitted on real retail too: the placeholder is computed from Rebrickable's
// piece count, so it may not go into training (it is still applied to score).
export const TRAIN_VALUE_MODEL_PLACEHOLDER_SQL = trainValueModelSql(REAL_RETAIL, `${REAL_RETAIL} IS NULL`);

// Estimates for sets that no longer have an independent retail anchor (in
// practice the ones made from a BrickEconomy-echo retail before 2026-11-08),
// and for merchandise (NO_ESTIMATE_THEMES), are cleared, so no value derived
// from that data stays in the blend.
// Bundle values (jobs/bundle-values.ts) are left alone.
export const CLEAR_UNANCHORED_MODEL_SQL = `
UPDATE set_market_ext SET model_value = NULL, model_cached_at = NULL
WHERE model_value IS NOT NULL AND bundle_value IS NULL
  AND set_num NOT IN (
    SELECT ls.set_num FROM lego_sets ls LEFT JOIN set_market_ext ext ON ext.set_num = ls.set_num
    WHERE ls.year > 0 AND ${RETAIL} > 0 AND ${ESTIMATABLE})`;

export async function runTrainValueModel(env: Env): Promise<{ trained: number; written: number; cleared?: number; skipped?: string }> {
  if (!(await pricingWritesAllowed(env.DB))) {
    return { trained: 0, written: 0, skipped: 'D1 pricing write budget paused non-critical jobs' };
  }
  const count = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM lego_sets ls LEFT JOIN set_market_ext ext ON ext.set_num = ls.set_num
     JOIN brickset_facts bf ON bf.set_num = ls.set_num
     WHERE ls.bl_new_value > 0 AND ls.bl_new_qty >= 5 AND bf.year > 0
       AND ${REAL_RETAIL} > 0
       AND ls.bl_new_value BETWEEN ${REAL_RETAIL} * ${TRAIN_RATIO_MIN} AND ${REAL_RETAIL} * ${TRAIN_RATIO_MAX}`,
  ).first<{ n: number }>();
  const trained = Number(count?.n ?? 0);
  // Too little ground truth would make every group mean noise.
  // Also the state until brickset-facts has filled brickset_facts: the last
  // estimates stay as they are until then.
  if (trained < 200) return { trained, written: 0, skipped: 'fewer than 200 BrickLink-priced sets with Brickset facts to train on' };
  const result = await env.DB.prepare(TRAIN_VALUE_MODEL_SQL).run();
  const placeholder = await env.DB.prepare(TRAIN_VALUE_MODEL_PLACEHOLDER_SQL).run();
  const cleared = await env.DB.prepare(CLEAR_UNANCHORED_MODEL_SQL).run();
  return { trained, written: Number(result.meta?.changes ?? 0) + Number(placeholder.meta?.changes ?? 0), cleared: Number(cleared.meta?.changes ?? 0) };
}
