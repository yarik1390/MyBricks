import type { Env } from '../types';
import { realRetailSql } from './valuation';
import { recomputeBlendedValues } from './market-sources';

// The weekly catalog import seeds lego_sets.retail_price with a piece-count
// placeholder (pieces x $0.11 x theme, 100 pieces when Rebrickable lists 0).
// Every unreleased set therefore carried "$11.00": a coming-soon alert for 67012
// The Joker Wall Art Comic Cover said "Retail $11.00" while LEGO.com asks
// $169.99 (2026-12-07). Real prices replace the placeholder here, in this
// order: Brickset MSRP, then LEGO.com's announced price for an upcoming set.
// Readers also hide any placeholder still left (displayRetail, alert emails).

const UNRELEASED = `(ls.set_num IN (SELECT set_num FROM upcoming_sets)
  OR COALESCE(ls.lego_availability, '') IN ('coming_soon', 'pre_order'))`;

export async function healPlaceholderRetail(env: Env): Promise<{ msrp: number; upcoming: number; values: number }> {
  const out = { msrp: 0, upcoming: 0, values: 0 };
  const changed = new Set<string>();
  const run = async (sql: string): Promise<number> => {
    try {
      const { results } = await env.DB.prepare(sql).all<{ set_num: string }>();
      for (const r of results ?? []) changed.add(r.set_num);
      return results?.length ?? 0;
    } catch (e) {
      console.warn('[retail-placeholder] heal step failed:', (e as Error).message);
      return 0;
    }
  };

  // Brickset MSRP over the placeholder (db-hygiene already handles >2x gaps;
  // the placeholder can sit within 2x, e.g. $11 on a $19.99 set).
  out.msrp = await run(`
    UPDATE lego_sets SET retail_price = brickset_msrp
    WHERE set_num IN (
      SELECT ls.set_num FROM lego_sets ls
      WHERE ls.brickset_msrp > 0 AND ls.retail_price > 0
        AND ls.retail_price IS NOT ls.brickset_msrp
        AND LOWER(COALESCE(ls.subtheme, '')) <> 'magazine gift'
        AND NOT ${realRetailSql('ls')}
      LIMIT 5000)
    RETURNING set_num`);

  // LEGO.com's announced price for an upcoming set with no Brickset MSRP.
  out.upcoming = await run(`
    UPDATE lego_sets SET retail_price = (SELECT u.price_usd FROM upcoming_sets u WHERE u.set_num = lego_sets.set_num)
    WHERE set_num IN (
      SELECT ls.set_num FROM lego_sets ls JOIN upcoming_sets u ON u.set_num = ls.set_num
      WHERE u.price_usd > 0 AND COALESCE(ls.brickset_msrp, 0) <= 0
        AND (COALESCE(ls.retail_price, 0) <= 0 OR NOT ${realRetailSql('ls')})
      LIMIT 2000)
    RETURNING set_num`);

  // An unreleased set has no market yet: its value is its retail price, not the
  // piece-count formula guess ($11 on a $169.99 set).
  out.values = await run(`
    UPDATE lego_sets SET current_value = retail_price
    WHERE set_num IN (
      SELECT ls.set_num FROM lego_sets ls
      WHERE ${UNRELEASED}
        AND COALESCE(ls.retired, 0) = 0
        AND (COALESCE(ls.valuation_method, '') LIKE 'formula%' OR ls.valuation_method = 'local')
        AND ${realRetailSql('ls')}
        AND (ls.current_value IS NULL OR ls.current_value < ls.retail_price * 0.8 OR ls.current_value > ls.retail_price * 1.2)
      LIMIT 2000)
    RETURNING set_num`);

  if (changed.size) await recomputeBlendedValues(env.DB, [...changed]).catch(() => 0);
  return out;
}
