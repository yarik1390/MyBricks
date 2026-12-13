import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireMember } from '../auth';
import { RETAIL_MARKETS } from '../lib/edge-cache';
import type { Env, Variables } from '../types';

type App = { Bindings: Env; Variables: Variables };
export const receiptRoute = new Hono<App>();
// Mounted inside admin.ts after requireAdmin and auditAdminMutation.
export const receiptReviewRoute = new Hono<App>();
const consent = 'receipt-v1';
const eligible = `s.deleted_at IS NULL AND s.sold_price > 0 AND s.quantity > 0
  AND s.condition IN ('sealed','used_good') AND s.source IN ('holding','copy')
  AND s.sold_at BETWEEN date('now','-364 days') AND date('now')
  AND date(s.sold_at,'+0 days') = s.sold_at`;
const active = `r.expires_at > datetime('now') AND s.deleted_at IS NULL AND s.user_id=r.user_id`;

for (const router of [receiptRoute, receiptReviewRoute]) {
  router.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
}
receiptRoute.use('*', requireMember);

// Accept only bounded canvas JPEGs. Drop metadata (including EXIF thumbnails,
// profiles and comments) before hashing or storing. Reject trailing payloads.
export function receiptJpeg(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 350000 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(input)) return null;
  let bytes: string;
  try { bytes = atob(input); } catch { return null; }
  if (bytes.length > 256 * 1024 || !bytes.startsWith('\xff\xd8')) return null;
  const u16 = (p: number) => bytes.charCodeAt(p) * 256 + bytes.charCodeAt(p + 1);
  let p = 2, frame = false, scan = false, quant = false, huffman = false;
  const parts = [bytes.slice(0,2)];
  while (p < bytes.length) {
    const start = p;
    if (bytes.charCodeAt(p++) !== 255) return null;
    const mark = bytes.charCodeAt(p++);
    if (mark === 0xd9) {
      return scan && p === bytes.length ? btoa(parts.join('') + '\xff\xd9') : null;
    }
    const size = u16(p);
    if (!Number.isInteger(size) || size < 2 || p + size > bytes.length) return null;
    if (mark === 0xc0 || mark === 0xc2) {
      const w = u16(p+5), h = u16(p+3);
      if (frame || size < 11 || !w || !h || w > 1800 || h > 1800) return null;
      frame = true;
    } else if (mark === 0xdb) quant = true;
    else if (mark === 0xc4) huffman = true;
    else if (mark === 0xda) {
      if (!frame || !quant || !huffman || size < 8) return null;
      scan = true;
    } else if ((mark >= 0xe0 && mark <= 0xef) || mark === 0xfe) {
      p += size;
      continue;
    } else if (mark !== 0xdd) return null;
    p += size;
    if (mark === 0xda) {
      const first = p;
      while (p < bytes.length) {
        if (bytes.charCodeAt(p) !== 255) { p++; continue; }
        const next = bytes.charCodeAt(p+1);
        if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) break;
        p += 2;
      }
      if (p === first) return null;
    }
    parts.push(bytes.slice(start,p));
  }
  return null;
}

// Minimal picker independent of Pro tax reports. All active contributions
// remain reachable for withdrawal even after a sale ages out of intake.
receiptRoute.get('/', async c => {
  const { results } = await c.env.DB.prepare(`
    SELECT s.id AS sale_id, s.set_num, s.sold_at, s.quantity, s.condition, s.sale_market,
           r.id, r.status, r.expires_at
      FROM realized_sales s LEFT JOIN sale_receipts r ON r.sale_id=s.id AND r.user_id=s.user_id
       AND r.expires_at > datetime('now')
     WHERE s.user_id=? AND s.deleted_at IS NULL AND (r.id IS NOT NULL OR (${eligible}))
     ORDER BY r.id IS NULL, s.sold_at DESC, s.id DESC
  `).bind(c.get('userId')).all();
  return c.json({ sales: results });
});

receiptRoute.post('/:saleId', bodyLimit({ maxSize: 352000, onError: c => c.json({ error: 'Receipt too large' }, 413) }), async c => {
  const owner = c.get('userId');
  const saleId = Number(c.req.param('saleId'));
  const b = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!Number.isSafeInteger(saleId) || saleId <= 0 || !b || b.consent !== consent || b.settled !== true ||
      b.redacted !== true || (b.grade !== 'sealed' && b.grade !== 'used_complete') ||
      typeof b.market !== 'string' || !RETAIL_MARKETS.includes(b.market) ||
      typeof b.venue !== 'string' || !['direct','shop','bricklink','ebay_market'].includes(b.venue) ||
      typeof b.currency !== 'string' || !['USD','EUR','GBP','CAD','AUD'].includes(b.currency) ||
      typeof b.subtotal_cents !== 'number' || !Number.isSafeInteger(b.subtotal_cents) ||
      b.subtotal_cents <= 0 || b.subtotal_cents > 9999999999) {
    return c.json({ error: 'Check the sale details and consent' }, 400);
  }
  const image = receiptJpeg(b.image);
  if (!image) return c.json({ error: 'Invalid receipt image' }, 400);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(image));
  const hash = Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2,'0')).join('');
  const db = c.env.DB;
  const id = crypto.randomUUID();
  // One atomic check and write. Never accept an owner, sale price, set,
  // transaction date, grade change, or verification result from the upload.
  const [,insert] = await db.batch([
    db.prepare("DELETE FROM sale_receipts WHERE user_id=? AND expires_at <= datetime('now')").bind(owner),
    db.prepare(`
      INSERT INTO sale_receipts (id,sale_id,user_id,market,venue,currency,subtotal_cents,image_hash,image,consent_version,expires_at)
      SELECT ?1,s.id,s.user_id,?2,?3,?4,?5,?6,?7,?8,datetime('now','+30 days')
        FROM realized_sales s WHERE s.id=?9 AND s.user_id=?10 AND ${eligible}
         AND (s.sale_market IS NULL OR s.sale_market=?2)
         AND (?4!='USD' OR round(s.sold_price*100)=?5)
         AND s.condition=?11
         AND (SELECT count(*) FROM sale_receipts WHERE user_id=?10 AND status='pending') < 10
      ON CONFLICT DO NOTHING
    `).bind(id,b.market,b.venue,b.currency,b.subtotal_cents,hash,image,consent,saleId,owner,
      b.grade === 'sealed' ? 'sealed' : 'used_good'),
  ]);
  if (!insert.meta.changes) return c.json({ error: 'Check sale details, duplicate receipt or pending limit' }, 409);
  return c.json({ id, status: 'pending' }, 201);
});

receiptRoute.delete('/:id', async c => {
  const result = await c.env.DB.prepare('DELETE FROM sale_receipts WHERE id=? AND user_id=?')
    .bind(c.req.param('id'), c.get('userId')).run();
  if (!result.meta.changes) return c.json({ error: 'Not found' }, 404);
  return c.json({ withdrawn: true });
});

const columns = `r.id,s.set_num,s.sold_at,s.quantity,s.condition,r.market,r.venue,r.currency,
  r.subtotal_cents,r.created_at,r.expires_at,r.status,r.reviewed_at`;
const source = 'FROM sale_receipts r JOIN realized_sales s ON s.id=r.sale_id';

receiptReviewRoute.get('/', async c => {
  const status = c.req.query('status') || 'pending';
  const page = Number(c.req.query('page') || 0);
  if (!['pending','verified'].includes(status) || !Number.isSafeInteger(page) || page < 0 || page > 10000) {
    return c.json({ error: 'Invalid filter' }, 400);
  }
  const db = c.env.DB;
  const [counts, rows] = await db.batch([
    db.prepare(`SELECT r.status,count(*) AS n ${source} WHERE ${active} AND r.user_id<>? GROUP BY r.status`).bind(c.get('userId')),
    db.prepare(`SELECT ${columns} ${source} WHERE ${active} AND r.user_id<>? AND r.status=? ORDER BY r.created_at,r.id LIMIT 21 OFFSET ?`)
      .bind(c.get('userId'), status, page*20),
  ]);
  return c.json({ counts: Object.fromEntries((counts.results as { status: string; n: number }[]).map(r => [r.status,r.n])),
    rows: rows.results.slice(0,20), more: rows.results.length > 20 });
});

receiptReviewRoute.get('/:id', async c => {
  const row = await c.env.DB.prepare(`SELECT ${columns},r.image ${source}
    WHERE r.id=? AND ${active} AND r.status='pending' AND r.user_id<>?`)
    .bind(c.req.param('id'),c.get('userId')).first();
  if (!row) return c.json({ error: 'Not available for review' }, 404);
  return c.json(row);
});

receiptReviewRoute.post('/:id', async c => {
  const b = await c.req.json<{ decision?: string; confirmed?: boolean }>().catch(() => null);
  if (!b || (b.decision !== 'verified' && b.decision !== 'rejected') ||
      (b.decision === 'verified' && b.confirmed !== true)) return c.json({ error: 'Review required' }, 400);
  const result = await c.env.DB.prepare(`
    UPDATE sale_receipts SET image=NULL,status=?1,reviewed_at=datetime('now'),
      expires_at=datetime('now',CASE WHEN ?1='verified' THEN '+365 days' ELSE '+7 days' END)
     WHERE id=?2 AND user_id<>?3 AND status='pending' AND expires_at>datetime('now')
       AND EXISTS (SELECT 1 FROM realized_sales s WHERE s.id=sale_receipts.sale_id
         AND s.user_id=sale_receipts.user_id AND s.deleted_at IS NULL)
  `).bind(b.decision,c.req.param('id'),c.get('userId')).run();
  if (!result.meta.changes) return c.json({ error: 'Review no longer available' }, 409);
  return c.json({ status: b.decision });
});
