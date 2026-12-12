/**
 * POST /api/bricklink/import-csv
 *
 * Accepts a BrickLink order CSV export and imports the SET rows. Two modes:
 *
 * - `purchases` (default): "My Orders" — sets the collector BOUGHT. Each set
 *   becomes a collection entry with purchase_price / purchased_at.
 * - `sales`: "Orders Received" — sets the collector SOLD from their store.
 *   Each set is recorded as a sale (sold_price / sold_at), exactly like the
 *   set page's "Mark as sold" sheet: an active holding leaves the vault, and a
 *   sale with no holding is kept as a sold-only record. The N/U label alone
 *   does not qualify a sale for condition-specific comparisons.
 *
 * BrickLink CSV format (header-matched, column order is not assumed):
 *
 * Order ID,Date,Seller,Qty,Item Type,Item No,Item Name,Color,Condition,Price,...
 *
 * Price is the unit price. It is converted to USD from, in order: a Currency
 * column, a currency code in the price cell ("EUR 12.50"), or the `currency`
 * the client sends (the collector's app currency). Stored values stay in USD.
 */

import { Hono } from 'hono';
import { validSaleDate } from '../lib/realized-sales';
import { requireMember } from '../auth';
import { scheduleBuildCacheRecompute } from '../lib/build-matcher';
import type { Env, Variables } from '../types';

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.use('*', requireMember);

type ImportMode = 'purchases' | 'sales';

interface ParsedRow {
  setNum: string;
  qty: number;
  condition: string;
  unitPriceUsd: number | null;
  date: string | null;
}

// POST /api/bricklink/import-csv — parse a BrickLink order CSV and import sets
app.post('/import-csv', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json<{ csv?: string; mode?: string; currency?: string }>()
    .catch(() => ({} as { csv?: string; mode?: string; currency?: string }));
  const csvText = body.csv;
  if (!csvText || typeof csvText !== 'string') return c.json({ error: 'csv field required' }, 400);
  if (csvText.length > 2_000_000) return c.json({ error: 'CSV too large (max 2 MB)' }, 413);
  const mode: ImportMode = body.mode === 'sales' ? 'sales' : 'purchases';
  const defaultCurrency = normalizeCurrency(body.currency) ?? 'USD';

  const lines = csvText.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) return c.json({ error: 'CSV must have a header and at least one row' }, 400);

  // Parse CSV header to find column indices
  const header = parseCSVLine(lines[0]).map(h => h.toLowerCase().trim());
  const col = (name: string) => {
    const idx = header.findIndex(h => h.includes(name));
    return idx >= 0 ? idx : null;
  };

  const itemTypeIdx = col('item type') ?? col('type');
  const itemNoIdx = col('item no') ?? col('item number') ?? col('number');
  const priceIdx = col('unit price') ?? col('price');
  const dateIdx = col('date');
  const qtyIdx = col('qty') ?? col('quantity');
  const conditionIdx = col('condition') ?? col('new/used') ?? col('used');
  const currencyIdx = col('currency');

  if (itemNoIdx === null) {
    return c.json({ error: 'CSV missing "Item No" column — export from BrickLink Orders page' }, 400);
  }

  const rates = await loadUsdRates(c.env);

  let added = 0;
  let sold = 0;
  let skipped = 0;
  const errors: string[] = [];

  // First pass: parse every SET row into a record (no DB calls in the loop).
  const parsed: ParsedRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = parseCSVLine(lines[i]);
    if (!cells.length) continue;

    // Filter to SET type only if Item Type column exists
    if (itemTypeIdx !== null) {
      const type = (cells[itemTypeIdx] || '').toUpperCase().trim();
      if (type && type !== 'SET' && type !== 'S') { skipped++; continue; }
    }

    const rawNum = (cells[itemNoIdx] || '').trim();
    if (!rawNum) continue;

    // BrickLink set numbers: "75192" → "75192-1", "75192-1" → "75192-1"
    const setNum = rawNum.includes('-') ? rawNum : `${rawNum}-1`;

    let unitPriceUsd: number | null = null;
    if (priceIdx !== null) {
      const cell = cells[priceIdx] || '';
      const amount = parseMoney(cell);
      if (amount !== null) {
        const currency = (currencyIdx !== null ? normalizeCurrency(cells[currencyIdx]) : null)
          ?? currencyInCell(cell) ?? defaultCurrency;
        unitPriceUsd = toUsd(amount, currency, rates);
        if (unitPriceUsd === null) {
          // A purchase still lands in the vault without its price; a sale is
          // nothing without one.
          errors.push(`${setNum}: no exchange rate for ${currency}`);
          if (mode === 'sales') { skipped++; continue; }
        }
      }
    }

    const date = dateIdx === null ? null : orderDate((cells[dateIdx] || '').trim());
    const qty = qtyIdx === null ? 1 : Number(cells[qtyIdx]?.trim());
    if (!Number.isSafeInteger(qty) || qty < 1) { skipped++; errors.push(`${setNum}: invalid quantity`); continue; }

    const condRaw = conditionIdx !== null ? (cells[conditionIdx] || '').toLowerCase().trim() : '';
    const condition = condRaw === 'u' || condRaw === 'used' ? 'used_good' : 'new';

    parsed.push({ setNum, qty, condition, unitPriceUsd, date });
  }

  // Batch the catalog-existence check: one IN(...) query per 100 distinct sets
  // instead of a SELECT per row (the old N+1).
  const uniqueNums = [...new Set(parsed.map(p => p.setNum))];
  const known = new Set<string>();
  for (let i = 0; i < uniqueNums.length; i += 100) {
    const chunk = uniqueNums.slice(i, i + 100);
    const ph = chunk.map(() => '?').join(',');
    const { results } = await c.env.DB.prepare(
      `SELECT set_num FROM lego_sets WHERE set_num IN (${ph})`
    ).bind(...chunk).all<{ set_num: string }>();
    for (const r of results) known.add(r.set_num);
  }

  // Group by set so a batch boundary can never separate a vault change
  // from its ledger lines or the closing of tracked copies.
  const groups: { setNum: string; changesVault: boolean; statements: D1PreparedStatement[] }[] = [];
  let vaultChanged = false;
  if (mode === 'purchases') {
    for (const row of parsed) {
      if (!known.has(row.setNum)) { skipped++; errors.push(`${row.setNum}: not in catalog`); continue; }
      groups.push({ setNum: row.setNum, changesVault: true, statements: [c.env.DB.prepare(`
        INSERT INTO user_collection (user_id, set_num, quantity, condition, purchase_price, purchased_at,
          acquisition_source, last_modified, added_at)
        VALUES (?, ?, ?, ?, ?, ?, 'bricklink', datetime('now'), datetime('now'))
        ON CONFLICT (user_id, set_num) DO NOTHING
      `).bind(userId, row.setNum, row.qty, row.condition, round2(row.unitPriceUsd), row.date)] });
    }
  } else {
    type SaleLine = { qty: number; date: string; condition: string; price: number };
    const sales = new Map<string, { qty: number; totalUsd: number; date: string; condition: string; lines: SaleLine[] }>();
    for (const row of parsed) {
      if (!known.has(row.setNum)) { skipped++; errors.push(`${row.setNum}: not in catalog`); continue; }
      if (row.unitPriceUsd === null || row.unitPriceUsd <= 0) { skipped++; errors.push(`${row.setNum}: no price`); continue; }
      if (!validSaleDate(row.date)) { skipped++; errors.push(`${row.setNum}: missing, invalid or future order date`); continue; }
      // The vault needs one summary per set. The ledger keeps each sale line.
      const prev = sales.get(row.setNum);
      const total = round2(row.unitPriceUsd * row.qty);
      if (!total || !Number.isFinite(total)) { skipped++; errors.push(`${row.setNum}: invalid total`); continue; }
      const line = { qty: row.qty, price: total, date: row.date, condition: row.condition };
      if (prev) {
        prev.lines.push(line);
        prev.qty += row.qty;
        prev.totalUsd += total;
        if (row.date > prev.date) prev.date = row.date;
      } else {
        sales.set(row.setNum, { qty: row.qty, totalUsd: total, date: row.date, condition: row.condition, lines: [line] });
      }
    }

    type ExistingRow = { quantity: number | null; deleted_at: string | null; sold_price: number | null; purchase_price: number | null; purchased_at: string | null };
    const existing = new Map<string, ExistingRow>();
    const saleNums = [...sales.keys()];
    for (let i = 0; i < saleNums.length; i += 90) {
      const chunk = saleNums.slice(i, i + 90);
      const ph = chunk.map(() => '?').join(',');
      const { results } = await c.env.DB.prepare(
        `SELECT set_num, quantity, deleted_at, sold_price, purchase_price, purchased_at FROM user_collection WHERE user_id = ? AND set_num IN (${ph})`
      ).bind(userId, ...chunk).all<ExistingRow & { set_num: string }>();
      for (const r of results) existing.set(r.set_num, r);
    }

    // BrickLink's N/U labels don't confirm factory seals or completeness.
    // Leave the market and historical reference unknown. One insert per set
    // preserves dates and quantities without a query for every CSV line.
    const ledger = (setNum: string, lines: SaleLine[], row?: ExistingRow) =>
      c.env.DB.prepare(`
        INSERT INTO realized_sales (user_id, set_num, quantity, condition, cost_basis, purchased_at, sold_price, sold_at, source, source_ref)
        SELECT ?, ?, value->>'qty', value->>'condition', round(? * (value->>'qty'), 2), ?,
               value->>'price', value->>'date', 'holding', 'bricklink'
          FROM json_each(?) WHERE changes() = 1
      `).bind(userId, setNum, row?.purchase_price ?? null, row?.purchased_at ?? null, JSON.stringify(lines));
    for (const [setNum, sale] of sales) {
      // changes() reads the previous statement in this D1 transaction.
      // An overlapping import that loses the holding write must do nothing.
      const writes: D1PreparedStatement[] = [];
      const row = existing.get(setNum);
      if (!row) {
        // Sold without ever being logged: keep a sold-only record so the sale
        // shows in realized gains.
        writes.push(c.env.DB.prepare(`
          INSERT INTO user_collection (user_id, set_num, quantity, condition, sold_price, sold_at,
            acquisition_source, deleted_at, last_modified, added_at)
          VALUES (?, ?, ?, ?, ?, ?, 'bricklink', datetime('now'), datetime('now'), datetime('now'))
          ON CONFLICT (user_id, set_num) DO NOTHING
        `).bind(userId, setNum, sale.qty, sale.condition, round2(sale.totalUsd), sale.date));
        writes.push(ledger(setNum, sale.lines));
      } else if (row.deleted_at === null) {
        const held = Math.max(1, Number(row.quantity) || 1);
        if (sale.qty !== held) {
          skipped++;
          errors.push(`${setNum}: sold ${sale.qty} copies but held ${held} — check the order quantities`);
          continue;
        }
        // The holding leaves the vault at the order price for every copy held.
        writes.push(c.env.DB.prepare(`
          UPDATE user_collection
          SET sold_price=?, sold_at=?, deleted_at=datetime('now'), last_modified=datetime('now')
          WHERE user_id=? AND set_num=? AND deleted_at IS NULL AND quantity=?
        `).bind(round2(sale.totalUsd), sale.date, userId, setNum, held));
        writes.push(ledger(setNum, sale.lines, row));
        writes.push(c.env.DB.prepare(
          `UPDATE holding_copies SET sold_at = ?, updated_at = datetime('now') WHERE user_id = ? AND set_num = ? AND deleted_at IS NULL AND sold_at IS NULL AND changes() > 0`,
        ).bind(sale.date, userId, setNum));
      } else if (row.sold_price === null) {
        // Removed earlier without a price: attach the sale to that record.
        writes.push(c.env.DB.prepare(`
          UPDATE user_collection
          SET sold_price=?, sold_at=?, quantity=?, last_modified=datetime('now')
          WHERE user_id=? AND set_num=? AND deleted_at IS NOT NULL AND sold_price IS NULL
        `).bind(round2(sale.totalUsd), sale.date, sale.qty, userId, setNum));
        writes.push(ledger(setNum, sale.lines, row));
      } else {
        skipped++;
        errors.push(`${setNum}: sale already recorded`);
        continue;
      }
      groups.push({ setNum, changesVault: row?.deleted_at === null, statements: writes });
    }
  }

  for (let i = 0; i < groups.length;) {
    const start = i;
    const batch: D1PreparedStatement[] = [];
    while (i < groups.length && batch.length + groups[i].statements.length <= 100) {
      batch.push(...groups[i++].statements);
    }
    const results = await c.env.DB.batch(batch);
    let offset = 0;
    for (const { setNum, changesVault, statements } of groups.slice(start, i)) {
      if (!results[offset].meta.changes) {
        skipped++;
        errors.push(`${setNum}: holding already exists or changed during import`);
      } else if (mode === 'sales') {
        sold++;
        if (changesVault) vaultChanged = true;
      } else {
        added++;
        vaultChanged = true;
      }
      offset += statements.length;
    }
  }
  if (vaultChanged) scheduleBuildCacheRecompute(c.env, userId, c.executionCtx);

  return c.json({ ok: true, mode, added, sold, skipped, errors: errors.slice(0, 20) });
});

const round2 = (n: number | null): number | null => (n === null ? null : Math.round(n * 100) / 100);

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

// Parse the supported calendar formats without rolling Feb 30 into March.
function orderDate(raw: string): string | null {
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  const named = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/i.exec(raw);
  let iso = raw;
  if (numeric || named) {
    const [, month, day, year] = (numeric ?? named)!;
    const m = named ? MONTHS.findIndex(name => name === month.toLowerCase() || name.slice(0, 3) === month.toLowerCase()) + 1 : Number(month);
    iso = `${year}-${String(m).padStart(2, '0')}-${day.padStart(2, '0')}`;
  }
  return validSaleDate(iso) ? iso : null;
}

function normalizeCurrency(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

// "EUR 12.50", "12.50 GBP", "US $12.50" → the ISO code, when one is present.
function currencyInCell(cell: string): string | null {
  const m = cell.toUpperCase().match(/\b([A-Z]{3})\b/);
  if (m) return m[1];
  if (/US\s*\$/i.test(cell)) return 'USD';
  return null;
}

// Accepts "12.50", "$1,234.56", "EUR 1.234,56" and "12,50".
export function parseMoney(cell: string): number | null {
  // Refunds and accounting negatives must never become positive sales.
  if (/[-−()]/.test(cell)) return null;
  let s = cell.replace(/[^0-9.,]/g, '');
  if (!s) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) {
    // Comma is the decimal separator when it has 1–2 digits after it.
    s = /,\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else {
    s = s.replace(/,/g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Rates are units of each currency per 1 USD (the /api/rates feed, cached in
// KV). USD needs no lookup; any other currency without a rate returns null.
function toUsd(amount: number, currency: string, rates: Record<string, number> | null): number | null {
  if (currency === 'USD') return amount;
  const rate = Number(rates?.[currency]);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return amount / rate;
}

async function loadUsdRates(env: Env): Promise<Record<string, number> | null> {
  const kv = env.CACHE_KV;
  if (!kv) return null;
  try {
    return (await kv.get<Record<string, number>>('fx:usd', 'json'))
      ?? (await kv.get<Record<string, number>>('fx:usd:last_good', 'json'));
  } catch {
    return null;
  }
}

function parseCSVLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; }
      else { inQuotes = !inQuotes; }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

export { app as bricklinkImportRoute };
