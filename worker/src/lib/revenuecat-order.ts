// The financial ledger is best effort, omits sandbox events and records purchase
// time. Use the RevenueCat event clock for access, never HTTP arrival time.
type Delivery = {
  event_timestamp_ms?: number;
  product_id?: string;
  id?: string;
};

function clock(event: Delivery) {
  const ms = event.event_timestamp_ms;
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

// A revocation may precede the very first grant. Keep its watermark without
// creating preferences. Remove markers with the existing account deletion.
function init(db: D1Database) {
  return [
    db.prepare(`CREATE TABLE IF NOT EXISTS rc_entitlement_state (
      user_id TEXT NOT NULL, stream TEXT NOT NULL, event_ms INTEGER NOT NULL,
      event_id TEXT, active INTEGER NOT NULL, applied TEXT NOT NULL,
      PRIMARY KEY(user_id, stream)
    )`),
    db.prepare(`CREATE TRIGGER IF NOT EXISTS rc_clear_account AFTER DELETE ON user_prefs
      BEGIN DELETE FROM rc_entitlement_state WHERE user_id=OLD.user_id; END`),
  ];
}

// Each batch has a new receipt. A duplicate webhook cannot repeat side effects,
// including the grant, even when it carries the latest accepted event id.
function reconcile(db: D1Database, user: string, receipt: string, grant: boolean, preserve = false) {
  const accepted = 'EXISTS (SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND applied=?2)';
  if (grant) return db.prepare(`INSERT INTO user_prefs(user_id,is_supporter,supporter_since,updated_at)
      SELECT ?1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP WHERE ${accepted}
      ON CONFLICT(user_id) DO UPDATE SET is_supporter=1,
        supporter_since=COALESCE(supporter_since,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP`)
    .bind(user, receipt);
  // Never grant on an expiry, even if a lifetime receipt is still on file.
  return db.prepare(`UPDATE user_prefs SET is_supporter=0, updated_at=CURRENT_TIMESTAMP
    WHERE user_id=?1 AND ${accepted} AND NOT ?3 AND NOT EXISTS (
      SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND stream!='*' AND active=1
    )`).bind(user, receipt, Number(preserve));
}

export function orderedChanges(db: D1Database, event: Delivery, users: string[], active: boolean, lifetime: boolean) {
  const at = clock(event);
  if (!at) return null;
  // Product is present across stores even when original_transaction_id is not.
  const stream = 'sku:' + (event.product_id || '');
  const batch = init(db);
  const receipt = crypto.randomUUID();
  for (const user of users) {
    batch.push(db.prepare(`INSERT INTO rc_entitlement_state (user_id,stream,event_ms,event_id,active,applied)
      SELECT ?1,?2,?3,?4,?5,?6 WHERE NOT EXISTS (SELECT 1 FROM rc_entitlement_state
        WHERE user_id=?1 AND stream='*' AND event_ms>=?3)
      ON CONFLICT(user_id,stream) DO UPDATE SET event_ms=excluded.event_ms,
        event_id=excluded.event_id,active=excluded.active,applied=excluded.applied
      WHERE (excluded.event_id IS NULL OR excluded.event_id IS NOT event_id)
        AND (excluded.event_ms>event_ms OR (excluded.event_ms=event_ms AND excluded.active<active))`)
      .bind(user, stream, at, event.id || null, Number(active), receipt));
    batch.push(reconcile(db, user, receipt, active, lifetime));
  }
  return batch;
}

export function orderedTransfer(db: D1Database, event: Delivery, from: string[], to: string[]) {
  const at = clock(event);
  if (!at) return null;
  const batch = init(db);
  const receipt = crypto.randomUUID();
  const senders = JSON.stringify(from);
  const group = JSON.stringify([...from, ...to]);
  // One decision for the entire transfer. Both sides reject deliveries from
  // before the move. Retain the recipient's other paid products.
  const fence = batch.length;
  batch.push(db.prepare(`INSERT INTO rc_entitlement_state(user_id,stream,event_ms,event_id,active,applied)
    SELECT DISTINCT value,'*',?2,?3,0,?4 FROM json_each(?1) WHERE NOT EXISTS (
      SELECT 1 FROM rc_entitlement_state WHERE user_id IN (SELECT value FROM json_each(?1))
        AND stream='*' AND event_ms>=?2)
    ON CONFLICT(user_id,stream) DO UPDATE SET event_ms=excluded.event_ms,
      event_id=excluded.event_id,applied=excluded.applied`).bind(group, at, event.id || null, receipt));
  for (const user of to) {
    batch.push(db.prepare(`INSERT INTO rc_entitlement_state (user_id,stream,event_ms,event_id,active,applied)
      SELECT DISTINCT ?1,stream,?2,?3,1,?4 FROM rc_entitlement_state
      WHERE user_id IN (SELECT value FROM json_each(?5)) AND stream!='*' AND active=1 AND event_ms<=?2
        AND EXISTS (SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND stream='*' AND applied=?4)
      ON CONFLICT(user_id,stream) DO UPDATE SET event_ms=excluded.event_ms,
        event_id=excluded.event_id,active=1,applied=excluded.applied WHERE event_ms<excluded.event_ms`)
      .bind(user, at, event.id || null, receipt, senders));
    // Legacy and anonymous transfers may have no source product on file.
    // Preserve the original grant unless a later event has already superseded it.
    batch.push(db.prepare(`INSERT INTO user_prefs(user_id,is_supporter,supporter_since,updated_at)
      SELECT ?1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP WHERE EXISTS (
        SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND stream='*' AND applied=?2
      ) AND (EXISTS (SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND active=1)
        OR NOT EXISTS (SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND event_ms>?3))
      ON CONFLICT(user_id) DO UPDATE SET is_supporter=1,
        supporter_since=COALESCE(supporter_since,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP`)
      .bind(user, receipt, at));
  }
  for (const user of from) {
    batch.push(db.prepare(`UPDATE rc_entitlement_state SET active=0, event_ms=?2
      WHERE user_id=?1 AND stream!='*' AND event_ms<=?2 AND EXISTS (
        SELECT 1 FROM rc_entitlement_state WHERE user_id=?1 AND stream='*' AND applied=?3
      )`).bind(user, at, receipt));
    batch.push(reconcile(db, user, receipt, false));
  }
  return { batch, fence };
}
