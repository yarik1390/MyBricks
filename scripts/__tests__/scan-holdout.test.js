import test from 'node:test';
import assert from 'node:assert/strict';
import { validateHoldout } from '../scan-eval/holdout.mjs';

const fixture = Array.from({ length: 500 }, (_, i) => ({
  set: (10000 + i) + '-1', kind: i === 0 ? 'partial' : i === 1 ? 'box' : 'built',
  url: 'https://example.test/' + i + '.jpg', sha256: i.toString(16).padStart(64, '0'),
}));

test('scan holdout reports distinct photos, sets and view types', () => {
  assert.deepEqual(validateHoldout(fixture), { photos: 500, sets: 500, built: 498, box: 1, partial: 1 });
  assert.throws(() => validateHoldout(fixture.slice(1)), /Need 500/);
});

test('rejects duplicate bytes, URL aliases and other sizes of benchmark photos', () => {
  for (const change of [
    { url: fixture[1].url + '?resize=400' }, { sha256: fixture[1].sha256 },
    { url: 'https://live.staticflickr.com/65535/49509478902_1e1c3397a7_s.jpg' },
  ]) assert.throws(() => validateHoldout([{ ...fixture[0], ...change }, ...fixture.slice(1)]), /Repeated/);
});
