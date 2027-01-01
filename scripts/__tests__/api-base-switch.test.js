import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, 'scripts/set-api-base.mjs');

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'api-base-'));
  mkdirSync(join(dir, 'public'));
  for (const f of ['env.js', '_headers', 'index.html']) cpSync(join(root, 'public', f), join(dir, 'public', f));
  return dir;
}
const read = (dir, f) => readFileSync(join(dir, 'public', f), 'utf8');
const workersDev = read(root, 'env.js').match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/)[0];

test('switching to api.bricksvault.app rewrites env.js, both CSPs and the preconnect', () => {
  const dir = sandbox();
  execFileSync('node', [script, 'https://api.bricksvault.app', workersDev], { cwd: dir });
  assert.match(read(dir, 'env.js'), /window\.WORKER_BASE = "https:\/\/api\.bricksvault\.app";/);
  for (const f of ['_headers', 'index.html']) {
    assert.ok(read(dir, f).includes(`connect-src 'self' blob: https://api.bricksvault.app ${workersDev} `), f);
  }
  assert.match(read(dir, 'index.html'), /rel="preconnect" href="https:\/\/api\.bricksvault\.app"/);
  // Running again (or back to workers.dev) is idempotent: no duplicated hosts.
  execFileSync('node', [script, workersDev, workersDev], { cwd: dir });
  assert.ok(read(dir, '_headers').includes(`connect-src 'self' blob: ${workersDev} https://cdn.rebrickable.com`));
  assert.ok(!read(dir, 'index.html').includes('api.bricksvault.app'));
});

test('both deploy paths resolve the API base the same way', () => {
  for (const wf of ['deploy-worker.yml', 'build-android.yml']) {
    const text = readFileSync(join(root, '.github/workflows', wf), 'utf8');
    assert.match(text, /scripts\/resolve-api-base\.sh/, wf);
    assert.match(text, /scripts\/set-api-base\.mjs/, wf);
  }
});
