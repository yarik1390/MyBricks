import test from 'node:test';
import assert from 'node:assert/strict';

const memory = new Map();
globalThis.localStorage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, String(value)), removeItem: key => memory.delete(key) };
globalThis.location = { hash: '', href: 'https://app.test/', origin: 'https://app.test' };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
globalThis.window = { IMAGE_BASE: '', addEventListener() {}, dispatchEvent() {}, location: globalThis.location };
const { api, migrateGuestVault, saveSession, backfillGuestVault, guestCollectionCSVBlob } = await import('../api.js');
const { state } = await import('../state.js');
const session = sub => ({ access_token: `x.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.x` });
const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const { holdingValue } = await import('../lib/pure-core.js');
const { vaultTotals } = await import('../lib/vault-insights.js');
const key = 'bv_guest_collection';
const set = { set_num: '75192-1', current_value: 667, market_value: 764, used_value: 650,
  bl_new_value: 725, bl_new_qty: 6,
  valuation: { read_enabled: true, new: { fair_value: 764 }, used: { fair_value: 601, basis: [{ value: 599 }] } } };
const originalFetch = globalThis.fetch;
test.afterEach(() => {
  saveSession(null);
  state.portfolio = null;
  memory.clear();
  globalThis.fetch = originalFetch;
});

test('one quote across guest storage, condition edits, history, totals and CSV', async () => {
  globalThis.fetch = async () => json({ set });
  const { item } = await api('/api/collection', { method: 'POST', body: {
    set_num: set.set_num, purchase_price: 787, quantity: 2, purchased_at: '2021-01-01',
  } });
  assert.equal(item.valuation.used.basis, undefined);
  for (const [condition, unit] of [['sealed', 764], ['new', 725], ['used_good', 601], ['used_acceptable', 601]]) {
    await api('/api/collection/' + item.id, { method: 'PATCH', body: { condition } });
    const result = await api('/api/collection');
    assert.equal(holdingValue(set, condition), unit);
    assert.equal(holdingValue(result.items[0]), unit);
    assert.equal(result.total_value, unit * 2);
    assert.equal(result.total_paid, 1574);
    assert.equal(vaultTotals(result.items, holdingValue).paperGain, (unit - 787) * 2);
    assert.equal(JSON.parse(memory.get('bv_guest_history')).at(-1).total_value, unit * 2);
    assert.equal(Number((await guestCollectionCSVBlob().text()).split('\n')[1].split(',')[10]), unit);
    assert.ok(result.items[0].annualized_roi < 0);
  }
  assert.equal(holdingValue({ ...item, value_withheld: true }), 0);
  assert.equal(holdingValue({ ...item, holding_market_value: 0 }), 0);
  assert.equal(holdingValue({ ...item, holding_market_value: 720 }, 'used_good'), 601);
});

test('legacy guest repair preserves concurrent edits, retries offline and never restores deleted rows', async () => {
  const legacy = { set_num: set.set_num, market_value: 764, condition: 'used_good', quantity: 1 };
  memory.set(key, JSON.stringify([legacy, { ...legacy, set_num: '2-1' }]));
  globalThis.fetch = async () => { throw new Error('offline'); };
  await backfillGuestVault();
  assert.equal(JSON.parse(memory.get(key)).length, 2);
  globalThis.fetch = async () => {
    const [row] = JSON.parse(memory.get(key));
    memory.set(key, JSON.stringify([{ ...row, notes: 'edited', quantity: 3 }]));
    return json({ set });
  };
  await backfillGuestVault();
  const result = await api('/api/collection');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].notes, 'edited');
  assert.equal(result.total_value, 1803);
});

test('migration chunks large collections, preserving USD costs, condition, quantity and gifts', async () => {
  const collection = Array.from({ length: 501 }, (_, i) => ({
    set_num: i + '-1', condition: 'used_good', quantity: 2, purchase_price: i === 0 ? 0 : 14.56,
  }));
  memory.set(key, JSON.stringify(collection));
  saveSession(session('A'));
  const batches = [];
  globalThis.fetch = async (_, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(payload.overwrite, false);
    batches.push(payload.rows);
    return json({ imported: payload.rows.length, errors: [], skipped: 0 });
  };
  const result = await migrateGuestVault({ collection });
  assert.deepEqual(result.errors, []);
  assert.equal(result.migrated, 501);
  assert.deepEqual(batches.map(rows => rows.length), [500, 1]);
  assert.deepEqual(batches.flat(), collection);
  assert.equal(memory.has(key), false);
});

test('a partial import or a duplicate does not clear local guest holdings', async () => {
  const collection = [{ set_num: '1-1', notes: 'keep me' }, { set_num: '2-1' }];
  memory.set(key, JSON.stringify(collection));
  saveSession(session('A'));
  for (const errors of [[], [{ reason: 'set not in catalog' }]]) {
    globalThis.fetch = async () => json({ imported: 1, skipped: 1, errors });
    const result = await migrateGuestVault({ collection });
    assert.equal(result.migrated, 1);
    assert.ok(result.errors.length);
    assert.deepEqual(JSON.parse(memory.get(key)), collection);
  }
});

test('guest shop follows detail lookup and survives sign-in', async () => {
  memory.set('bv_guest_prefs', JSON.stringify({ retail_market: 'DE' }));
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    requests.push([String(url), opts.body]);
    return json({ set });
  };
  await api('/api/sets/75192-1');
  assert.ok(requests[0][0].endsWith('/api/sets/75192-1?market=DE'));
  saveSession(session('A'));
  await migrateGuestVault();
  assert.equal(JSON.parse(requests.at(-1)[1]).retail_market, 'DE');
});

test('retry only sends unconfirmed rows, with original guest data intact until success', async () => {
  const collection = [{ set_num: '1-1' }, { set_num: '2-1' }];
  memory.set(key, JSON.stringify(collection));
  saveSession(session('A'));
  globalThis.fetch = async () => json({ accepted: [1], imported: 1, skipped: 1 });
  const result = await migrateGuestVault({ collection });
  assert.deepEqual(result.remaining.collection, [collection[0]]);
  assert.deepEqual(JSON.parse(memory.get(key)), collection);
  globalThis.fetch = async (_, init) => {
    assert.deepEqual(JSON.parse(init.body).rows, [collection[0]]);
    return json({ accepted: [0], imported: 1, skipped: 0 });
  };
  assert.deepEqual((await migrateGuestVault(result.remaining)).errors, []);
  assert.equal(memory.has(key), false);
});

test('guest refresh rotates through old quotes and skips recently checked sets', async () => {
  const rows = Array.from({ length: 41 }, (_, i) => ({ ...set, set_num: (i+1) + '-1', condition: 'used_good' }));
  memory.set(key, JSON.stringify(rows));
  let calls = 0;
  globalThis.fetch = async url => {
    calls++;
    return json({ set: { ...set, set_num: String(url).split('/').pop() } });
  };
  await backfillGuestVault();
  assert.equal(calls, 40);
  await backfillGuestVault();
  await backfillGuestVault();
  assert.equal(calls, 41);
});
