import { RETAIL_MARKETS } from './edge-cache';

// The realized-sales ledger (table realized_sales): one row per recorded sale,
// whether the collector sold a whole holding or a single tracked copy.
//
// user_collection's sold_* columns describe only the latest state of a holding
// and are cleared when the set is added again, so they can't serve a tax year
// or an accuracy check. Every sale path writes here as well.

export interface SaleInput {
  userId: string;
  setNum: string;
  quantity: number;
  condition?: string | null;
  /** Total paid for the units sold (null when the collector never entered it). */
  costBasis: number | null;
  purchasedAt?: string | null;
  soldPrice: number;
  soldFees?: number | null;
  soldAt: string;
  saleMarket?: string | null;
  source: 'holding' | 'copy';
  sourceRef?: string | null;
}

// A daily snapshot has no intraday ordering. Only compare against a quote
// which predates the transaction. Opened boxes and parts have no exact series.
// Insert before closing the holding/copy in the same D1 batch. The active-row
// guard prevents two concurrent submissions from creating two observations.
export function saleStatement(db: D1Database, sale: SaleInput, id: number): D1PreparedStatement {
  const bucket = sale.condition === 'sealed' ? 'new_sealed'
    : sale.condition === 'used_good' ? 'used_complete' : null;
  const active = sale.source === 'copy'
    ? 'holding_copies WHERE sold_at IS NULL AND' : 'user_collection WHERE';
  return db.prepare(`
    INSERT INTO realized_sales (user_id, set_num, quantity, condition, cost_basis, purchased_at,
      sold_price, sold_fees, sold_at, value_at_sale, value_snapshot_date, sale_market, source, source_ref)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, h.fair_value, h.snapshot_date, ?10, ?11, ?12
    FROM (SELECT 1) LEFT JOIN (
      SELECT fair_value, snapshot_date FROM set_valuation_history_v2
      WHERE set_num = ?2 AND condition = ?13 AND fair_value > 0
        AND snapshot_date >= DATE(?9, '-14 days') AND snapshot_date < ?9
      ORDER BY snapshot_date DESC LIMIT 1
    ) h ON 1
    WHERE EXISTS (SELECT 1 FROM ${active} id = ?14 AND user_id = ?1 AND set_num = ?2 AND deleted_at IS NULL)
  `).bind(
    sale.userId, sale.setNum, sale.quantity, sale.condition ?? null,
    sale.costBasis, sale.purchasedAt ?? null, sale.soldPrice, sale.soldFees ?? null, sale.soldAt,
    sale.saleMarket ?? null, sale.source, sale.sourceRef ?? null, bucket, id,
  );
}

export function validSaleDate(date: unknown): date is string {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date &&
    date <= new Date().toISOString().slice(0, 10);
}

/** Validate a sale body shared by the holding and copy sale endpoints. */
export function parseSaleBody(body: { sold_price?: unknown; sold_at?: unknown; sold_fees?: unknown; sale_market?: unknown }):
  { ok: true; soldPrice: number; soldAt: string; soldFees: number | null; saleMarket: string | null } | { ok: false; error: string } {
  const soldPrice = body.sold_price;
  if (typeof soldPrice !== 'number' || !Number.isFinite(soldPrice) || soldPrice <= 0) {
    return { ok: false, error: 'sold_price must be a number > 0' };
  }
  const soldAt = body.sold_at ?? new Date().toISOString().slice(0, 10);
  if (!validSaleDate(soldAt)) {
    return { ok: false, error: 'sold_at must be a valid YYYY-MM-DD date through today' };
  }
  const saleMarket = body.sale_market ?? null;
  if (saleMarket !== null && (typeof saleMarket !== 'string' || !RETAIL_MARKETS.includes(saleMarket))) {
    return { ok: false, error: 'Unsupported sale_market' };
  }
  const soldFees = body.sold_fees ?? null;
  if (soldFees !== null && (typeof soldFees !== 'number' || !Number.isFinite(soldFees) || soldFees < 0 || soldFees >= soldPrice)) {
    return { ok: false, error: 'sold_fees must be a number >= 0 and below the sold price' };
  }
  return { ok: true, soldPrice, soldAt, saleMarket, soldFees: soldFees as number | null };
}

/**
 * A `sales` CTE over every sale a user recorded: the ledger, plus sold
 * holdings from before the ledger existed (or written by older clients) that
 * have no ledger row for the same set and date. Bind the user id twice.
 * Columns: id, set_num, quantity, cost_basis, sold_price, sold_fees, sold_at,
 * purchased_at, condition, value_at_sale, origin ('ledger' | 'legacy').
 */
export const SALES_CTE = `sales AS (
  SELECT r.id AS id, r.set_num, r.quantity, r.cost_basis, r.sold_price, r.sold_fees, r.sold_at,
         r.purchased_at, r.condition, r.value_at_sale, 'ledger' AS origin
    FROM realized_sales r
   WHERE r.user_id = ? AND r.deleted_at IS NULL
  UNION ALL
  SELECT -uc.id AS id, uc.set_num, COALESCE(uc.quantity, 1) AS quantity,
         CASE WHEN uc.purchase_price IS NOT NULL THEN uc.purchase_price * COALESCE(uc.quantity, 1) END AS cost_basis,
         uc.sold_price, uc.sold_fees, uc.sold_at, uc.purchased_at, uc.condition, NULL AS value_at_sale, 'legacy' AS origin
    FROM user_collection uc
   WHERE uc.user_id = ? AND uc.sold_at IS NOT NULL AND uc.sold_price IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM realized_sales r2
        WHERE r2.user_id = uc.user_id AND r2.set_num = uc.set_num AND r2.sold_at = uc.sold_at
     )
)`;

/**
 * Copy a sold holding's sale into the ledger before the holding is reused (the
 * set added back), unless the ledger already has it. Sales recorded through the
 * app are already there; this catches ones written straight onto the row.
 */
export async function preserveLegacySale(db: D1Database, userId: string, setNum: string): Promise<void> {
  await db.prepare(
    `INSERT INTO realized_sales (user_id, set_num, quantity, condition, cost_basis, purchased_at, sold_price, sold_fees, sold_at, source)
     SELECT uc.user_id, uc.set_num, COALESCE(uc.quantity, 1), uc.condition,
            CASE WHEN uc.purchase_price IS NOT NULL THEN uc.purchase_price * COALESCE(uc.quantity, 1) END,
            uc.purchased_at, uc.sold_price, uc.sold_fees, uc.sold_at, 'holding'
       FROM user_collection uc
      WHERE uc.user_id = ? AND uc.set_num = ? AND uc.deleted_at IS NOT NULL
        AND uc.sold_at IS NOT NULL AND uc.sold_price IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM realized_sales r WHERE r.user_id = uc.user_id AND r.set_num = uc.set_num AND r.sold_at = uc.sold_at)`,
  ).bind(userId, setNum).run();
}
