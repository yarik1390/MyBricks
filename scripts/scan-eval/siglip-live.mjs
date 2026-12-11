// Live check of the photo-scan recognition steps on production, run by the
// "SigLIP check" workflow. Sends each photo in test-photos.json (resized like
// the app: 1024 px JPEG q85) to the admin-only POST /api/scan/siglip-check and
// scores what the app would answer:
//   Brickognize confident -> its answer; unsure -> SigLIP fusion if margin >=
//   0.20, else the AI steps ("to AI").
// For both SigLIP variants (with extra official views, catalog photo only).
// Needs WORKER_URL, ADMIN_JWT; ImageMagick `convert` if available.
import { createHash } from 'node:crypto';
import { MIN_HOLDOUT, validateHoldout } from './holdout.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const WORKER_URL = process.env.WORKER_URL || 'https://brickvault-api.zhydenko.workers.dev';
const JWT = process.env.ADMIN_JWT;
const LIMIT = Number(process.env.LIMIT || 0);
const GAP_MS = Number(process.env.GAP_MS || 3000);
if (!JWT) throw new Error('ADMIN_JWT missing');

const holdout = process.env.HOLDOUT_FILE;
const photos = JSON.parse(readFileSync(holdout || new URL('./test-photos.json', import.meta.url), 'utf8'));
if (holdout) {
  if (LIMIT > 0) throw new Error('Run the entire holdout without LIMIT');
  console.log(validateHoldout(photos));
}
const list = LIMIT > 0 ? photos.slice(0, LIMIT) : photos;
const bare = (id) => String(id || '').replace(/-\d+$/, '');
const same = (a, b) => !!a && bare(a) === bare(b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync('scan-eval-out', { recursive: true });

let hasConvert = true;
try { execFileSync('convert', ['-version'], { stdio: 'ignore' }); } catch { hasConvert = false; }

const rows = [];
for (const [i, p] of list.entries()) {
  let image;
  try {
    const r = await fetch(p.url, { headers: { 'User-Agent': 'BricksVault scan eval' }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    let buf = Buffer.from(await r.arrayBuffer());
    if (holdout && createHash('sha256').update(buf).digest('hex') !== p.sha256.toLowerCase())
      throw new Error('Photo bytes changed');
    if (hasConvert) {
      writeFileSync('/tmp/in.jpg', buf);
      execFileSync('convert', ['/tmp/in.jpg', '-resize', '1024x1024>', '-quality', '85', '/tmp/out.jpg']);
      buf = readFileSync('/tmp/out.jpg');
    }
    image = `data:image/jpeg;base64,${buf.toString('base64')}`;
  } catch (e) {
    console.log(`${i + 1}/${list.length} ${p.set} download failed: ${e.message}`);
    rows.push({ ...p, error: 'download' });
    continue;
  }
  let res;
  try {
    const r = await fetch(`${WORKER_URL}/api/scan/siglip-check`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${JWT}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ image }),
      signal: AbortSignal.timeout(90_000),
    });
    res = await r.json();
    if (!r.ok) throw new Error(res?.error || `HTTP ${r.status}`);
  } catch (e) {
    console.log(`${i + 1}/${list.length} ${p.set} check failed: ${e.message}`);
    rows.push({ ...p, error: 'check' });
    await sleep(GAP_MS);
    continue;
  }
  const b = res.brickognize;
  const app = (fused) => {
    if (b.kind === 'accepted') return { step: 'brickognize', id: b.top };
    if (fused?.accepted) return { step: 'siglip', id: fused.accepted };
    return { step: 'ai', id: null };
  };
  const row = {
    ...p,
    b_kind: b.kind, b_reason: b.reason, b_top: b.predictions[0]?.id ?? null, b_score: b.predictions[0]?.score ?? null,
    b_in_top5: b.predictions.some((x) => same(x.id, p.set)),
    vector: res.siglip.vector, embed_ms: res.siglip.ms,
    views: res.fused_views, catalog: res.fused_catalog_only,
    app_views: app(res.fused_views), app_catalog: app(res.fused_catalog_only),
  };
  rows.push(row);
  const fmt = (a) => a.step === 'ai' ? 'to AI' : `${a.step}:${a.id} ${same(a.id, p.set) ? 'RIGHT' : 'WRONG'}`;
  console.log(`${i + 1}/${list.length} ${p.set} (${p.kind}) brickognize ${b.kind}/${b.reason ?? ''} top ${row.b_top} ${row.b_score} | embed ${row.embed_ms}ms | views: ${fmt(row.app_views)} (m ${res.fused_views?.margin ?? '-'}) | catalog: ${fmt(row.app_catalog)} (m ${res.fused_catalog_only?.margin ?? '-'})`);
  await sleep(GAP_MS);
}

const ok = rows.filter((r) => !r.error);
const tally = (key, group = ok) => {
  const t = { right: 0, wrong: 0, ai: 0, siglipRight: 0, siglipWrong: 0 };
  for (const r of group) {
    const a = r[key];
    if (a.step === 'ai') t.ai++;
    else if (same(a.id, r.set)) { t.right++; if (a.step === 'siglip') t.siglipRight++; }
    else { t.wrong++; if (a.step === 'siglip') t.siglipWrong++; }
  }
  return t;
};
const unsure = ok.filter((r) => r.b_kind !== 'accepted');
const top1 = (key) => unsure.filter((r) => same(r[key]?.ranked?.[0]?.id, r.set)).length;
const bAccepted = ok.filter((r) => r.b_kind === 'accepted');
const lines = [
  `# SigLIP ${holdout ? 'independent photo check' : 'baseline check'} (${new Date().toISOString().slice(0, 16)}Z)`,
  '',
  `${ok.length} of ${rows.length} photos checked (${rows.length - ok.length} failed to download/check). SigLIP vector for ${ok.filter((r) => r.vector).length}.`,
  `Brickognize confident: ${bAccepted.length} (right ${bAccepted.filter((r) => same(r.b_top, r.set)).length}). Unsure: ${unsure.length} (right set in its top 5: ${unsure.filter((r) => r.b_in_top5).length}).`,
  '',
  '| SigLIP variant | App right | App wrong | To AI | SigLIP answered right / wrong | Fused #1 right on unsure |',
  '|---|---|---|---|---|---|',
  ...[['With extra views (live)', 'app_views', 'views'], ['Catalog photo only (SIGLIP_VIEWS=0)', 'app_catalog', 'catalog']].map(([label, key, f]) => {
    const t = tally(key);
    return `| ${label} | ${t.right} | ${t.wrong} | ${t.ai} | ${t.siglipRight} / ${t.siglipWrong} | ${top1(f)} of ${unsure.length} |`;
  }),
  '',
  '| View | Checked | Right | Wrong | To AI |',
  '|---|---|---|---|---|',
  ...['built', 'box', 'partial'].map(kind => {
    const group = ok.filter(r => r.kind === kind);
    const t = tally('app_views', group);
    return `| ${kind} | ${group.length} | ${t.right} | ${t.wrong} | ${t.ai} |`;
  }),
  '',
  'Wrong SigLIP answers:',
  ...ok.filter((r) => (r.app_views.step === 'siglip' && !same(r.app_views.id, r.set)) || (r.app_catalog.step === 'siglip' && !same(r.app_catalog.id, r.set)))
    .map((r) => `- ${r.set} (${r.kind}) views -> ${r.app_views.id ?? 'AI'}, catalog -> ${r.app_catalog.id ?? 'AI'}; Brickognize top ${r.b_top} ${r.b_score}; ${r.url}`),
];
writeFileSync('scan-eval-out/siglip-live.json', JSON.stringify(rows, null, 1));
writeFileSync('scan-eval-out/siglip-live.md', lines.join('\n') + '\n');
console.log('\n' + lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n', { flag: 'a' });
if (holdout && ok.length < MIN_HOLDOUT) throw new Error('Fewer than 500 photos completed the check');
