import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectSeed, refreshSeed } from '../gen-seed-catalog.mjs';

const now = Date.parse('2026-12-12T12:00Z');
const config = { api: 'https://test.invalid', now, pause: async () => {} };
const page = (offset, n) => ({ model_version: 'v5', generated_at: '2026-12-12T09:00Z',
  valuation_generation: 'dec12', offset, count: n,
  sets: Array.from({ length: n }, (_, i) => ({ set_num: (offset + i) + '-1' })) });

test('retries a late 500 without losing previous pages or changing source time', async () => {
  const calls = [];
  const snapshot = await collectSeed({ ...config, fetchPage: async url => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    calls.push(offset);
    if (calls.length === 2) return new Response('', { status: 500 });
    return Response.json(page(offset, offset ? 1 : 2000));
  } });
  assert.deepEqual(calls, [0, 2000, 2000]);
  assert.equal(snapshot.count, 2001);
  assert.equal(Date.parse(snapshot.generated_at), Date.parse(page(0, 0).generated_at));
});

test('reject mixed generations, repeated sets, exposed withheld prices and invalid offsets', async () => {
  for (const change of [{ valuation_generation: 'other' }, { sets: [{ set_num: '1-1' }] },
    { sets: [{ set_num: 'A', value_withheld: true, market_value: 10 }] }, { offset: 45 }]) {
    const fetchPage = async url => Response.json(url.endsWith('offset=0') ? page(0, 2000) : { ...page(2000, 1), ...change });
    await assert.rejects(collectSeed({ ...config, fetchPage }), /generation|duplicate|withheld|invalid/);
  }
});

test('a failed refresh can only use a recent compatible backup, never a partial replacement', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seed-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, 'seed.json');
  const good = page(0, 120);
  good.sets[0].barcodes = ["12345678"];
  const options = { ...config, out, fetchPage: async () => Response.json(page(0, 50)) };
  await writeFile(out, JSON.stringify(good));
  assert.deepEqual(await refreshSeed(options), good);
  assert.deepEqual(await refreshSeed({ ...options, fetchPage: async () => Response.json(page(0, 120)) }), good);
  for (const change of [{ generated_at: '2026-07-15' }, { model_version: 'v4' }]) {
    const saved = JSON.stringify({ ...good, ...change });
    await writeFile(out, saved);
    await assert.rejects(refreshSeed(options), /no fresh/);
    assert.equal(await readFile(out, 'utf8'), saved);
  }
});
