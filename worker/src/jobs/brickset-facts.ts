import type { Env } from '../types';
import { fetchTracked } from '../lib/http';
import { spendQuotaFailClosed } from '../lib/api-quota';

/**
 * Year, theme, subtheme and piece count for every set, from Brickset's API,
 * into brickset_facts. The value model (jobs/train-value-model.ts) trains on
 * these instead of the Rebrickable catalog fields in lego_sets: Rebrickable's
 * Terms (5.4) and AI Policy forbid using any of its content to train or
 * fine-tune a model "of any kind".
 *
 * Brickset stops serving an unfiltered getSets query after ~13 pages (see
 * backfill-upc.ts), so this pages year by year instead: one getSets call per
 * (year, page) at PAGE_SIZE sets, about 110 calls for the whole catalog. Each
 * run spends at most `maxCalls` of the shared Brickset budget (api_quota,
 * fail closed) and resumes from app_settings.bs_facts_cursor; after the last
 * year it starts over, so the table refreshes every few days.
 */

export const PAGE_SIZE = 500;
export const FIRST_YEAR = 1949;
const CURSOR_KEY = 'bs_facts_cursor';
const PASS_KEY = 'bs_facts_pass_at';

interface Cursor { year: number; page: number }

export interface BricksetFact { set_num: string; year: number | null; theme: string | null; subtheme: string | null; pieces: number | null }

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v: unknown, lo: number, hi: number): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : null;
};

/** One getSets `set` to a fact row (Brickset numbers sets "75192" + variant 1). */
export function parseFact(s: Record<string, unknown>): BricksetFact | null {
  const num = str(s.number);
  if (!num) return null;
  const variant = int(s.numberVariant, 1, 99) ?? 1;
  return {
    set_num: `${num}-${variant}`,
    year: int(s.year, FIRST_YEAR, 2100),
    theme: str(s.theme),
    subtheme: str(s.subtheme),
    pieces: int(s.pieces, 1, 50_000),
  };
}

async function readCursor(env: Env): Promise<Cursor> {
  const row = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?').bind(CURSOR_KEY).first<{ value: string }>();
  try {
    const c = JSON.parse(row?.value || '') as Cursor;
    if (c.year >= FIRST_YEAR && c.page >= 1) return c;
  } catch { /* fresh start */ }
  return { year: FIRST_YEAR, page: 1 };
}

const saveSetting = (env: Env, key: string, value: string) => env.DB.prepare(
  `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
).bind(key, value);

async function fetchYearPage(env: Env, year: number, page: number): Promise<Record<string, unknown>[] | null> {
  const params = new URLSearchParams({
    apiKey: env.BRICKSET_API_KEY!,
    userHash: '',
    params: JSON.stringify({ year: String(year), pageSize: String(PAGE_SIZE), pageNumber: String(page) }),
  });
  const resp = await fetchTracked(env, 'brickset', `https://brickset.com/api/v3.asmx/getSets?${params}`, {
    headers: { Accept: 'application/json' },
  }, { timeoutMs: 20000 });
  if (!resp.ok) throw new Error(`Brickset getSets HTTP ${resp.status}`);
  const data = await resp.json() as { status?: string; message?: string; sets?: Record<string, unknown>[] };
  if (String(data.status ?? '').trim().toLowerCase() !== 'success') {
    throw new Error(`Brickset getSets: ${data.message || data.status || 'no status'}`.slice(0, 200));
  }
  return data.sets ?? [];
}

export async function runBricksetFacts(
  env: Env,
  opts: { maxCalls?: number; budgetMs?: number; now?: () => number } = {},
): Promise<{ calls: number; sets: number; year: number; page: number; passComplete?: boolean; skipped?: string }> {
  const now = opts.now ?? Date.now;
  if (!env.BRICKSET_API_KEY) return { calls: 0, sets: 0, year: 0, page: 0, skipped: 'BRICKSET_API_KEY not set' };
  const maxCalls = Math.max(1, Math.min(opts.maxCalls ?? 30, 80));
  const deadline = now() + (opts.budgetMs ?? 6 * 60_000);
  const lastYear = new Date(now()).getUTCFullYear() + 1;

  let { year, page } = await readCursor(env);
  if (year > lastYear) { year = FIRST_YEAR; page = 1; }
  let calls = 0;
  let sets = 0;
  let passComplete = false;

  while (calls < maxCalls && now() < deadline) {
    if (!(await spendQuotaFailClosed(env, 'brickset'))) break;
    calls++;
    const rows = await fetchYearPage(env, year, page);
    const facts = (rows ?? []).map(parseFact).filter((f): f is BricksetFact => !!f);
    // 6 params per row: 16 rows per statement stays under D1's 100.
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < facts.length; i += 16) {
      const part = facts.slice(i, i + 16);
      stmts.push(env.DB.prepare(
        `INSERT INTO brickset_facts (set_num, year, theme, subtheme, pieces, fetched_at)
         VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}
         ON CONFLICT(set_num) DO UPDATE SET year = excluded.year, theme = excluded.theme,
           subtheme = excluded.subtheme, pieces = excluded.pieces, fetched_at = excluded.fetched_at`,
      ).bind(...part.flatMap((f) => [f.set_num, f.year, f.theme, f.subtheme, f.pieces, new Date(now()).toISOString()])));
    }
    sets += facts.length;
    // A full page means there may be more of this year; anything less ends it.
    if ((rows?.length ?? 0) >= PAGE_SIZE) page++;
    else { year++; page = 1; }
    if (year > lastYear) {
      year = FIRST_YEAR; page = 1; passComplete = true;
      stmts.push(saveSetting(env, PASS_KEY, new Date(now()).toISOString()));
    }
    stmts.push(saveSetting(env, CURSOR_KEY, JSON.stringify({ year, page })));
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    if (passComplete) break; // one pass per run at most
  }
  return { calls, sets, year, page, ...(passComplete ? { passComplete } : {}) };
}
