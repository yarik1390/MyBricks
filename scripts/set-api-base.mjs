#!/usr/bin/env node
// Point the web app (and the Android bundle built from public/) at an API base.
//
//   node scripts/set-api-base.mjs <public-api-url> [<workers.dev-url>]
//
// Rewrites window.WORKER_BASE in public/env.js, the API host in the CSP
// connect-src of public/_headers and public/index.html, and the API preconnect
// in index.html. When a second URL is given (the workers.dev address), the CSP
// allows both, so a page that still has the old address keeps working.
//
// Why: the Worker's workers.dev address carries the account owner's surname.
// Once the Worker has the Custom Domain api.bricksvault.app, the deploy and the
// Android build switch to it automatically (see resolve step in the workflows).
import { readFileSync, writeFileSync } from 'node:fs';

const [publicUrl, workerUrl = ''] = process.argv.slice(2);
const urlOk = (u) => /^https:\/\/[a-z0-9.-]+$/.test(u);
if (!urlOk(publicUrl) || (workerUrl && !urlOk(workerUrl))) {
  console.error('usage: set-api-base.mjs <https://host> [<https://host>]');
  process.exit(2);
}
const hosts = workerUrl && workerUrl !== publicUrl ? `${publicUrl} ${workerUrl}` : publicUrl;

// Whatever API host(s) the checked-in files name right after "connect-src 'self' blob:".
const apiHostsRe = /(connect-src 'self' blob:)((?: https:\/\/(?:[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev|api\.bricksvault\.app))+)/g;

function rewrite(file, fn) {
  const before = readFileSync(file, 'utf8');
  const after = fn(before);
  writeFileSync(file, after);
  return after;
}

const envJs = rewrite('public/env.js', (s) => {
  const line = `window.WORKER_BASE = ${JSON.stringify(publicUrl)};`;
  return /window\.WORKER_BASE\s*=\s*[^;\n]*;/.test(s)
    ? s.replace(/window\.WORKER_BASE\s*=\s*[^;\n]*;/, line)
    : `${s.replace(/\n*$/, '\n')}${line}\n`;
});
if (!envJs.includes(JSON.stringify(publicUrl))) throw new Error('env.js not updated');

for (const file of ['public/_headers', 'public/index.html']) {
  const out = rewrite(file, (s) => {
    let next = s.replace(apiHostsRe, `$1 ${hosts}`);
    if (file.endsWith('.html')) {
      next = next.replace(
        /(<link rel="preconnect" href=")https:\/\/(?:[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev|api\.bricksvault\.app)(")/,
        `$1${publicUrl}$2`,
      );
    }
    return next;
  });
  if (!out.includes(`connect-src 'self' blob: ${hosts}`)) {
    throw new Error(`${file}: CSP connect-src does not name ${hosts}`);
  }
}
console.log(`API base ${publicUrl}; CSP allows ${hosts}`);
