// The used-copy estimate runs on both sides: the Worker stores it, the app falls
// back to it. Two different tables would show two prices for one copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { usedToSealedRatio } from '../../public/js/lib/pure-core.js';

test('the app and the Worker use the same used-to-sealed ratios', () => {
  const src = readFileSync(new URL('../../worker/src/lib/valuation-v3.ts', import.meta.url), 'utf8');
  const table = src.match(/USED_TO_SEALED[^=]*= \[(.*)\];/)[1];
  const rows = [...table.matchAll(/\[(\d+|Infinity), ([\d.]+)\]/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.equal(rows.length, 4);
  let from = 0;
  for (const [maxAge, ratio] of rows) {
    const to = maxAge === Infinity ? from + 40 : maxAge;
    for (const age of [from, to]) assert.equal(usedToSealedRatio(2026 - age, 2026), ratio, `age ${age}`);
    from = maxAge + 1;
  }
  assert.equal(usedToSealedRatio(null), rows[1][1]);
});
