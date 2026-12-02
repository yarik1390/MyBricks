import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Firecrawl was retired on 2026-12-02 (plan cancelled; Bright Data, Decodo,
// ZenRows and the direct Brickset request cover every job). Keep it switched off.
const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('production config keeps every Firecrawl lane off', () => {
  const vars = read('worker/wrangler.toml').split('[vars]')[1]?.split(/^\[/m)[0] ?? '';
  assert.match(vars, /^FIRECRAWL_ENABLED = "0"$/m);
});

test('the deploy no longer uploads Firecrawl keys to the Worker', () => {
  assert.doesNotMatch(read('.github/workflows/deploy-worker.yml'), /FIRECRAWL_API_KEY/);
});

test('job failure advice no longer points at Firecrawl billing', () => {
  const deps = read('worker/src/lib/job-advice.ts').split('\n').filter(l => /^\s*'[a-z-]+': \[/.test(l));
  assert.ok(deps.length > 10, 'recognizes the job dependency map');
  assert.ok(deps.every(l => !l.includes("'firecrawl'")), 'no job lists firecrawl');
});
