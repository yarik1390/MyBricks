/**
 * Read-only D1 report, run by .github/workflows/pricing-check.yml (mode=sql).
 *
 * Runs the SELECT statements in the file named by REPORT_SQL (blocks separated
 * by a line "-- name: <label>") against production D1 and writes the results
 * as JSON to REPORT_OUT. Anything that is not a single SELECT/WITH statement is
 * refused, so the job can never write.
 *
 * This repo is public and so are its Actions logs: nothing from the results is
 * printed. The workflow encrypts REPORT_OUT to the public key given as a
 * dispatch input and uploads only the ciphertext, so the numbers can be read
 * by whoever holds the matching private key and by nobody else.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID!;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN!;
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database`;

async function d1(dbId: string, sql: string): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API}/${dbId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params: [] }),
    });
    const body = await res.json() as { success: boolean; result?: Array<{ results: unknown[] }>; errors?: unknown };
    if (res.ok && body.success) return body.result![0].results;
    if (attempt >= 4) return { error: `${res.status} ${JSON.stringify(body.errors).slice(0, 300)}` };
    await new Promise(r => setTimeout(r, attempt * 4000));
  }
}

export function parseBlocks(text: string): Array<{ name: string; sql: string }> {
  const out: Array<{ name: string; sql: string }> = [];
  let cur: { name: string; lines: string[] } | null = null;
  for (const line of text.split('\n')) {
    const m = /^--\s*name:\s*(.+)$/.exec(line);
    if (m) { if (cur) out.push({ name: cur.name, sql: cur.lines.join('\n').trim() }); cur = { name: m[1].trim(), lines: [] }; continue; }
    if (cur) cur.lines.push(line);
  }
  if (cur) out.push({ name: cur.name, sql: cur.lines.join('\n').trim() });
  return out.filter(b => b.sql);
}

export function isReadOnly(sql: string): boolean {
  const body = sql.replace(/--[^\n]*/g, '').trim().replace(/;\s*$/, '');
  if (body.includes(';')) return false;
  if (!/^(select|with)\b/i.test(body)) return false;
  return !/\b(insert|update|delete|replace|drop|alter|create|attach|pragma|vacuum|reindex)\b/i.test(body);
}

async function main() {
  const dbs = await (await fetch(`${API}?name=brickvault`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { result: Array<{ uuid: string }> };
  const dbId = dbs.result[0].uuid;
  const blocks = parseBlocks(readFileSync(process.env.REPORT_SQL!, 'utf8'));
  const report: Record<string, unknown> = { generated_at: new Date().toISOString() };
  for (const b of blocks) {
    report[b.name] = isReadOnly(b.sql) ? await d1(dbId, b.sql) : { error: 'refused: not a single read-only SELECT' };
    console.log(`query ${b.name}: done`);
  }
  writeFileSync(process.env.REPORT_OUT!, JSON.stringify(report));
}

if (process.env.REPORT_SQL) main().catch(e => { console.error('report failed'); process.exitCode = 1; void e; });
