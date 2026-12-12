#!/usr/bin/env node
// Refresh the bundled public catalog. Never mix generations or re-date a backup.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedIsFresh } from '../public/js/lib/seed-catalog-core.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '../public/data/seed-catalog.json');
const PAGE = 2000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function validateRows(rows, seen) {
  for (const row of rows) {
    if (!row?.set_num || seen.has(row.set_num)) throw Error('missing or duplicate set number');
    if (row.value_withheld && row.market_value != null) throw Error('withheld price exposed');
    seen.add(row.set_num);
  }
}

export async function collectSeed({ api, total = 100000, fetchPage = fetch, now = Date.now(), pause = sleep }) {
  if (!Number.isSafeInteger(total) || total < 50) throw Error('invalid SEED_LIMIT');
  const sets = [], seen = new Set();
  let generation, oldest = Infinity;
  for (let offset = 0; offset < total; offset += PAGE) {
    const limit = Math.min(PAGE, total - offset);
    const url = `${api}/api/catalog/seed?limit=${limit}&offset=${offset}`;
    let page;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetchPage(url, { signal: AbortSignal.timeout(30000), headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' } });
        if (!res.ok) throw Error(`seed endpoint ${res.status} at offset ${offset}`);
        page = await res.json();
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await pause(500 * (2 ** attempt));
      }
    }
    if (!seedIsFresh(page, now) || !Array.isArray(page.sets) || page.offset !== offset ||
        page.count !== page.sets.length || page.count > limit) throw Error('invalid or stale seed page at ' + offset);
    generation ??= page.valuation_generation;
    if (generation !== page.valuation_generation) throw Error('generation changed during refresh');
    oldest = Math.min(oldest, Date.parse(page.generated_at));
    validateRows(page.sets, seen);
    sets.push(...page.sets);
    if (page.count < limit) break;
  }
  if (sets.length < 50) throw Error('seed too small');
  return { model_version: 'v5', valuation_generation: generation, generated_at: new Date(oldest).toISOString(), count: sets.length, sets };
}

export async function refreshSeed({ out = OUT, ...options }) {
  const prior = await readFile(out, 'utf8').then(JSON.parse).catch(() => null);
  const minimum = Math.max(50, Math.floor(Math.min(options.total ?? 100000, prior?.sets?.length || 0) * 0.9));
  const barcodeCount = rows => rows.reduce((n, row) => n + (row.barcodes?.length ? 1 : 0), 0);
  // A page may succeed while its secondary barcode query fails. Compare
  // against the same requested slice, including intentionally capped builds.
  const baselineCodes = barcodeCount((prior?.sets || []).slice(0, options.total ?? 100000));
  let next;
  for (let pass = 0; pass < 2; pass++) {
    try {
      const candidate = await collectSeed(options);
      if (candidate.count < minimum) throw Error('unexpected catalog shrinkage');
      if (barcodeCount(candidate.sets) < baselineCodes * 0.9) throw Error('unexpected loss of barcode coverage');
      next = candidate;
      break;
    } catch (err) {
      console.warn('[seed] refresh failed:', err.message);
    }
  }
  if (!next) {
    if (!seedIsFresh(prior, options.now) || !Array.isArray(prior.sets) ||
        prior.count !== prior.sets.length || prior.count < minimum) throw Error('no fresh complete offline catalog');
    validateRows(prior.sets, new Set());
    console.warn('::warning::Using verified offline backup from ' + prior.generated_at);
    return prior;
  }
  await mkdir(dirname(out), { recursive: true });
  const temp = out + '.' + process.pid + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(next));
    await rename(temp, out);
  } finally { await rm(temp, { force: true }); }
  console.log(`[seed] wrote ${next.count} sets from ${next.generated_at}`);
  return next;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await refreshSeed({ api: process.env.API_BASE || 'https://brickvault-api.zhydenko.workers.dev',
    total: Number(process.env.SEED_LIMIT || 100000) });
}
