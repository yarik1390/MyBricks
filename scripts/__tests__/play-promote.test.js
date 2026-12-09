import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pickLatestVersionCode, buildProductionRelease } from '../play-promote.mjs';

test('picks the newest internal versionCode', () => {
  assert.equal(pickLatestVersionCode({ releases: [{ versionCodes: ['100300'] }, { versionCodes: ['100325', '99'] }] }), 100325);
  assert.equal(pickLatestVersionCode({ releases: [] }), null);
  assert.equal(pickLatestVersionCode(undefined), null);
});

test('draft mode never publishes', () => {
  const r = buildProductionRelease({ mode: 'draft', versionCode: 100325, versionName: '1.0.668', userFraction: '1' });
  assert.equal(r.status, 'draft');
  assert.deepEqual(r.versionCodes, ['100325']);
  assert.equal(r.userFraction, undefined);
});

test('rollout mode: staged vs full, rejects bad fractions', () => {
  assert.equal(buildProductionRelease({ mode: 'rollout', versionCode: 1, userFraction: '1' }).status, 'completed');
  const staged = buildProductionRelease({ mode: 'rollout', versionCode: 1, userFraction: '0.2' });
  assert.equal(staged.status, 'inProgress');
  assert.equal(staged.userFraction, 0.2);
  assert.throws(() => buildProductionRelease({ mode: 'rollout', versionCode: 1, userFraction: '0' }));
  assert.throws(() => buildProductionRelease({ mode: 'rollout', versionCode: 1, userFraction: 'x' }));
});

test('workflow is manual-only and defaults to read-only status', () => {
  const y = readFileSync(new URL('../../.github/workflows/play-promote.yml', import.meta.url), 'utf8');
  assert.match(y, /on:\n\s+workflow_dispatch:/);
  assert.doesNotMatch(y, /\n\s+push:/);
  assert.match(y, /default: status/);
});
