// Recompute the small set of connected RevenueCat accounts in event order.
// The financial meter is not the source of subscription truth.
type Input = {
  id: string;
  at: number;
  product: string;
  expires: number | null;
  lineage: string | null;
  txn: string | null;
  kind: 'grant' | 'refund' | 'revoke' | 'transfer';
  users: string[];
  targets?: string[];
};
type Row = {
  seq: number; event_id: string; at_ms: number; product: string; expires: number | null;
  lineage: string | null; txn: string | null;
  subject: string; user_id: string | null; managed: number; role: 'unknown' | 'legacy' | 'grant' | 'refund' | 'revoke' | 'from' | 'to';
};
type Receipt = Pick<Row,'product' | 'lineage' | 'txn'> & { historical?: boolean; expires: number | null };
type Account = { user: string | null; canRevoke: boolean; unknown: boolean; products: Map<string, Receipt>; receipts: Map<string, string> };

// Created once on an empty database. Repeated deliveries perform no DDL.
// Keep personal identifiers out of the replay log. Removing an account severs
// its link, without destroying evidence for a product already transferred.
const schema = [
  `CREATE TABLE IF NOT EXISTS rc_members (
    user_id TEXT PRIMARY KEY, subject TEXT NOT NULL UNIQUE, touched INTEGER NOT NULL, managed INTEGER NOT NULL DEFAULT 0)`,
  'CREATE INDEX IF NOT EXISTS rc_members_touched ON rc_members(touched)',
  `CREATE TABLE IF NOT EXISTS rc_entitlement_state (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
    subject TEXT NOT NULL, role TEXT NOT NULL, product TEXT NOT NULL, expires INTEGER, lineage TEXT, txn TEXT,
    UNIQUE(event_id,subject,role))`,
  'CREATE INDEX IF NOT EXISTS rc_by_subject ON rc_entitlement_state(subject,event_id)',
  'CREATE TABLE IF NOT EXISTS rc_pending (event_id TEXT PRIMARY KEY, subject TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS rc_revision (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)',
  'INSERT OR IGNORE INTO rc_revision VALUES(1,0)',
  `CREATE TRIGGER IF NOT EXISTS rc_unlink_member AFTER DELETE ON user_prefs BEGIN
    DELETE FROM rc_members WHERE user_id=OLD.user_id;
    UPDATE rc_revision SET version=version+1 WHERE id=1;
  END`,
];

const revision = 'SELECT version FROM rc_revision WHERE id=1';
const readGraph = `WITH RECURSIVE linked(subject) AS (
  SELECT subject FROM rc_members WHERE user_id IN (SELECT value FROM json_each(?1))
  UNION
  SELECT other.subject FROM linked l JOIN rc_entitlement_state mine ON mine.subject=l.subject
    JOIN rc_entitlement_state other ON other.event_id=mine.event_id
)
SELECT s.*,m.user_id,m.managed FROM linked JOIN rc_entitlement_state s USING(subject)
  LEFT JOIN rc_members m USING(subject) ORDER BY s.seq LIMIT 2001`;

function ingest(db: D1Database, input: Input, backfill: boolean) {
  const members = [
    ...input.users.map(user => ({ user, role: input.kind === 'transfer' ? 'from' : input.kind })),
    ...(input.targets || []).map(user => ({ user, role: 'to' })),
  ];
  const payload = JSON.stringify(members);
  return [
    // Expire unclaimed references, for example an expiry before first sign-in.
    db.prepare(`DELETE FROM rc_members WHERE user_id IN (
      SELECT user_id FROM rc_members m WHERE touched<unixepoch()-2592000
        AND NOT EXISTS (SELECT 1 FROM user_prefs p WHERE p.user_id=m.user_id) LIMIT 100)`),
    db.prepare(`INSERT INTO rc_members(user_id,subject,touched)
      SELECT value->>'user',lower(hex(randomblob(16))),unixepoch() FROM json_each(?) WHERE true
      ON CONFLICT(user_id) DO UPDATE SET touched=excluded.touched`).bind(payload),
    // Bootstrap previously paid accounts only. Historical subscriptions
    // preserve existing access until their first authoritative event. A
    // charge alone cannot establish entitlement for a transfer recipient.
    ...(backfill ? [db.prepare(`INSERT OR IGNORE INTO rc_entitlement_state(event_id,at_ms,subject,role,product,expires)
      SELECT CASE WHEN instr(p.event_id,p.user_id)>0 THEN lower(hex(randomblob(16))) ELSE p.event_id END,0,m.subject,
        CASE WHEN p.event_type='NON_RENEWING_PURCHASE' THEN 'grant' ELSE 'legacy' END,
        COALESCE(p.product_id,''),NULL
      FROM partner_revenue_events p JOIN rc_members m ON m.user_id=p.user_id
      JOIN user_prefs u ON u.user_id=p.user_id AND u.is_supporter=1
      WHERE p.user_id IN (SELECT value->>'user' FROM json_each(?1)) AND p.event_type IN ('NON_RENEWING_PURCHASE','INITIAL_PURCHASE','RENEWAL')
      AND p.event_id!=?2
      AND NOT EXISTS (SELECT 1 FROM rc_entitlement_state s WHERE s.subject=m.subject OR s.event_id=p.event_id)
      AND NOT EXISTS (SELECT 1 FROM partner_revenue_events r WHERE r.user_id=p.user_id
        AND r.product_id IS p.product_id AND r.rowid>p.rowid
        AND (r.event_type IN ('EXPIRATION','INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE')
          OR (p.event_type='NON_RENEWING_PURCHASE' AND r.event_type='CANCELLATION')))`).bind(payload,input.id)] : []),
    // A pre-existing paid flag with no purchase evidence is not a grant.
    // Leave it unchanged for manual reconciliation. Never transfer it.
    db.prepare(`INSERT INTO rc_entitlement_state(event_id,at_ms,subject,role,product)
      SELECT lower(hex(randomblob(16))),0,m.subject,'unknown',''
      FROM rc_members m JOIN user_prefs u USING(user_id)
      WHERE u.is_supporter=1 AND m.user_id IN (SELECT value->>'user' FROM json_each(?1))
      AND NOT EXISTS (SELECT 1 FROM rc_entitlement_state s WHERE s.subject=m.subject)
      ${backfill ? `AND NOT EXISTS (SELECT 1 FROM partner_revenue_events p WHERE p.user_id=m.user_id
        AND p.event_id!=?2 AND p.event_type IN ('INITIAL_PURCHASE','RENEWAL','NON_RENEWING_PURCHASE'))` : ''}`)
      .bind(payload, ...(backfill ? [input.id] : [])),
    db.prepare(`INSERT OR IGNORE INTO rc_entitlement_state(event_id,at_ms,subject,role,product,expires,lineage,txn)
      SELECT ?1,?2,m.subject,j.value->>'role',?3,?4,?6,?7 FROM json_each(?5) j
      JOIN rc_members m ON m.user_id=j.value->>'user'
      WHERE NOT EXISTS (SELECT 1 FROM rc_entitlement_state WHERE event_id=?1)
      ORDER BY CAST(j.key AS INTEGER)`)
      .bind(input.id, input.at, input.product, input.expires, payload, input.lineage, input.txn),
    db.prepare(`DELETE FROM rc_members WHERE user_id IN (SELECT value->>'user' FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM rc_entitlement_state s WHERE s.subject=rc_members.subject)`).bind(payload),
    db.prepare('UPDATE rc_revision SET version=version+1 WHERE id=1'),
  ];
}

function applyProduct(a: Account, r: Row) {
  const key = JSON.stringify([r.product, r.lineage ?? r.txn]);
  if (r.role === 'refund') {
    // A scheduled subscription refund can shorten this transaction only.
    // Its subsequent EXPIRATION will then match the adjusted period.
    if (!r.txn || r.expires === null) return;
    for (const [k,p] of a.products) {
      if (p.product === r.product && p.txn === r.txn && r.expires < (p.expires ?? Infinity)) {
        a.products.set(k, { ...p, expires: r.expires });
      }
    }
  } else if (r.role === 'revoke') {
    a.canRevoke = true;
    for (const [k,p] of a.products) {
      if (p.product !== r.product) continue;
      if (r.lineage && p.lineage && p.lineage !== r.lineage) continue;
      if (r.txn && p.txn && p.txn !== r.txn) continue;
      if (r.expires !== null && p.expires !== null && r.expires < p.expires) continue;
      a.products.delete(k);
    }
  } else {
    const prior = a.products.get(key);
    if (prior && prior.expires !== null && r.expires !== null && prior.expires > r.expires) return;
    if (r.lineage || r.txn) a.products.delete(JSON.stringify([r.product,null]));
    a.products.set(key, {
      product: r.product, expires: r.expires, historical: r.role === 'legacy',
      lineage: r.lineage, txn: r.txn,
    });
  }
}

function replay(rows: Row[]) {
  const accounts = new Map<string, Account>();
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    if (!accounts.has(row.subject)) accounts.set(row.subject, {
      user: row.user_id, unknown: false, canRevoke: !!row.managed, products: new Map(), receipts: new Map(),
    });
    const group = groups.get(row.event_id) || [];
    group.push(row);
    groups.set(row.event_id, group);
  }
  // With no event clock, old deliveries retain their relative arrival order.
  // For a clock tie, revoke last. Transfers move only evidenced products.
  const rank = (r: Row) => r.role === 'grant' ? 0 : r.role === 'revoke' ? 2 : 1;
  const events = [...groups.values()].sort(([a],[b]) => a.at_ms-b.at_ms ||
    (a.at_ms ? rank(a)-rank(b) : 0) || a.seq-b.seq);
  let asOf = 0;
  for (const group of events) {
    const first = group[0];
    asOf = first.at_ms;
    if (first.role === 'unknown') {
      accounts.get(first.subject)!.unknown = true;
      continue;
    }
    if (first.role === 'grant' || first.role === 'refund' || first.role === 'revoke' || first.role === 'legacy') {
      for (const r of group) applyProduct(accounts.get(r.subject)!, r);
      accounts.get(first.subject)!.receipts.set(first.event_id, JSON.stringify([first.product,first.lineage ?? first.txn]));
      continue;
    }
    const from = group.filter(r => r.role === 'from');
    const to = group.filter(r => r.role === 'to');
    if (!from.length || !to.length) continue;
    // A sender with no evidence and a conflicting later transfer cannot
    // vouch for a group. A proven sender can buy and transfer again.
    if (from.length > 1 && from.some(f => !accounts.get(f.subject)!.products.size &&
      rows.some(r => r.role === 'from' && r.subject === f.subject && r.at_ms > asOf))) continue;
    for (const sender of from) {
      const account = accounts.get(sender.subject)!;
      for (const target of to) {
        const dest = accounts.get(target.subject)!;
        for (const [sku, item] of account.products) {
          if (item.historical || (item.expires !== null && item.expires <= asOf)) continue;
          const previous = dest.products.get(sku);
          if (!previous || (previous.expires ?? Infinity) < (item.expires ?? Infinity)) dest.products.set(sku, item);
        }
      }
      const owner = accounts.get(to[0].subject)!;
      for (const [id, sku] of account.receipts) {
        if (account.products.get(sku)?.historical) continue;
        owner.receipts.set(id, sku);
        account.receipts.delete(id);
      }
      for (const [sku, item] of account.products) {
        if (item.historical) continue;
        account.canRevoke = true;
        account.products.delete(sku);
      }

    }
  }
  const enabled: string[] = [], disabled: string[] = [], expired: string[] = [];
  const ledger: { id: string; subject: string }[] = [];
  asOf = Math.max(asOf,Date.now());
  for (const [subject,a] of accounts) {
    if (!a.user) continue;
    const active = [...a.products.values()].some(p => p.expires === null || p.expires > asOf);
    if (active) enabled.push(a.user);
    else if (!a.unknown && (a.canRevoke || a.products.size)) {
      disabled.push(a.user);
      // An expired first purchase records an inactive customer. A lone
      // revocation or a replay after deletion must not create preferences.
      if (a.products.size) expired.push(a.user);
    }
    for (const id of a.receipts.keys()) ledger.push({ id, subject });
  }
  return { enabled, disabled, expired, ledger };
}

export async function applyDelivery(db: D1Database, input: Input) {
  const ids = JSON.stringify([...input.users, ...(input.targets || [])]);
  const snapshot = () => [db.prepare(revision), db.prepare(readGraph).bind(ids)];
  const write = async () => {
    try { return await db.batch([...ingest(db, input, true), ...snapshot()]); }
    catch (error) {
      if (!/no such table: (?:main\.)?partner_revenue_events/i.test(String(error))) throw error;
      return db.batch([...ingest(db, input, false), ...snapshot()]);
    }
  };
  let results;
  try { results = await write(); }
  catch (error) {
    if (!/no such table: (?:main\.)?rc_/i.test(String(error))) throw error;
    await db.batch(schema.map(sql => db.prepare(sql)));
    results = await write();
  }
  // A concurrent delivery (or account deletion) invalidates an old snapshot.
  // Retry the projection without appending another event.
  for (let attempt = 0; attempt < 4; attempt++) {
    const version = (results[results.length-2].results[0] as { version: number }).version;
    const rows = results[results.length-1].results as unknown as Row[];
    if (rows.length > 2000) throw new Error('RevenueCat history needs reconciliation');
    const { enabled, disabled, expired, ledger } = replay(rows);
    const [current] = await db.batch([
      db.prepare(revision),
      db.prepare(`UPDATE rc_members SET managed=1 WHERE user_id IN (SELECT value FROM json_each(?1))
        AND (${revision})=?2`).bind(JSON.stringify(enabled),version),
      db.prepare(`INSERT INTO rc_pending(event_id,subject)
        SELECT value->>'id',value->>'subject' FROM json_each(?1) WHERE (${revision})=?2
        ON CONFLICT(event_id) DO UPDATE SET subject=excluded.subject`).bind(JSON.stringify(ledger),version),
      db.prepare(`INSERT INTO user_prefs(user_id,is_supporter,supporter_since,updated_at)
        SELECT value,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP FROM json_each(?1) WHERE (${revision})=?2
        ON CONFLICT(user_id) DO UPDATE SET is_supporter=1,
          supporter_since=COALESCE(supporter_since,CURRENT_TIMESTAMP),updated_at=CURRENT_TIMESTAMP
        WHERE is_supporter IS NOT 1`).bind(JSON.stringify(enabled),version),
      db.prepare(`INSERT OR IGNORE INTO user_prefs(user_id,is_supporter)
        SELECT value,0 FROM json_each(?1) WHERE (${revision})=?2`).bind(JSON.stringify(expired),version),
      db.prepare(`UPDATE user_prefs SET is_supporter=0,updated_at=CURRENT_TIMESTAMP
        WHERE user_id IN (SELECT value FROM json_each(?1)) AND is_supporter=1 AND (${revision})=?2`)
        .bind(JSON.stringify(disabled),version),
    ]);
    if ((current.results[0] as { version: number }).version !== version) {
      results = await db.batch(snapshot());
      continue;
    }
    // Only the meter can roll back here. A later webhook, even for an
    // unrelated account, retries failed ownership updates in bounded chunks.
    await db.batch([
      db.prepare(`UPDATE partner_revenue_events AS p SET user_id=m.user_id
        FROM (SELECT * FROM rc_pending ORDER BY rowid LIMIT 100) q
        JOIN rc_members m ON m.subject=q.subject
        WHERE p.event_id=q.event_id AND p.user_id IS NOT NULL AND p.user_id!=m.user_id`),
      db.prepare('DELETE FROM rc_pending WHERE rowid IN (SELECT rowid FROM rc_pending ORDER BY rowid LIMIT 100)'),
    ]).catch(() => {});
    return;
  }
  throw new Error('RevenueCat concurrent updates, retry delivery');
}
