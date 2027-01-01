// import-inventories.ts — set parts and minifigure lists from Rebrickable's
// daily CSV downloads (https://rebrickable.com/downloads/), instead of one API
// call per set.
//
// Why (2027-01-01): Rebrickable's firewall refuses every api/v3 call from
// Cloudflare Workers, and its API docs ask apps to take bulk data from the
// download files, which its Terms (5.1) call the preferred method. The files
// on cdn.rebrickable.com still download fine from the Worker.
//
// What it stores (compact, ~45 MB for the whole catalog instead of ~340 MB as
// one set_parts row per part):
//   rb_set_inventories  one row per catalog set: its newest inventory version
//                       as a JSON array of [part_num, color_id, qty, is_spare]
//                       plus a hash, so unchanged sets are never rewritten.
//   rb_parts            part names (parts.csv)
//   rb_colors           color names (colors.csv)
//   rb_part_images      one photo per (part, color), path after the CDN prefix
//   set_minifigs        every catalog set's minifigures (inventory_minifigs.csv)
//   minifigs            num_parts / appears_in_sets / year filled in
//   lego_sets.minifigs  minifigure count, when Rebrickable lists any
//
// It runs hourly but does nothing unless a file changed (one HEAD per file).
// A pass is resumable: writes are capped per run and a set whose hash already
// matches is skipped, so the first fill simply continues in the next run. The
// file versions are saved only after a pass that finished everything.

import type { Env } from '../types';
import { fetchTracked } from '../lib/http';
import { withD1Retry } from '../lib/d1-retry';
import { fetchGzip } from './import-catalog';

const CDN = 'https://cdn.rebrickable.com/media/downloads';
export const PART_IMG_PREFIX = 'https://cdn.rebrickable.com/media/parts/';
const VERSION_KEY = 'rb_inventories_version';
const FILES = ['inventories', 'inventory_parts', 'inventory_minifigs', 'parts', 'colors', 'minifigs', 'sets'] as const;

/** Changed sets written per run. Each set is ~4 statements; 100 statements per
 *  batch keeps one run to ~250 D1 round trips. */
export const DEFAULT_SET_CAP = 3000;
/** Stop writing after this long and let the next run continue. The first
 *  production run (2027-01-01 11:55) died after ~2,800 sets without recording
 *  why; a time budget ends a pass cleanly whatever D1's write speed is. */
export const DEFAULT_BUDGET_MS = 7 * 60_000;

export interface InventoryImportResult {
  skipped?: 'unchanged';
  sets_seen: number;
  sets_written: number;
  remaining: number;
  parts: number;
  images: number;
  colors: number;
  figs_updated: number;
  complete: boolean;
  stopped_early?: boolean;
}

/** 53-bit string hash (cyrb53). Only compares our own blobs run to run. */
export function hashString(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** One CSV line into fields. Slices instead of building each field a
 *  character at a time (import-catalog's parser): those per-character string
 *  pieces took tens of MB for parts.csv and, with the rest, pushed the first
 *  production run past the Worker's 128 MB. */
export function splitCsvLine(line: string): string[] {
  if (line.indexOf('"') === -1) return line.split(',').map((v) => v.trim());
  const out: string[] = [];
  let i = 0;
  const n = line.length;
  while (i <= n) {
    if (line[i] === '"') {
      let val = '';
      let j = i + 1;
      while (j < n) {
        const q = line.indexOf('"', j);
        if (q === -1) { val += line.slice(j); j = n; break; }
        val += line.slice(j, q);
        if (line[q + 1] === '"') { val += '"'; j = q + 2; continue; }
        j = q + 1;
        break;
      }
      const comma = line.indexOf(',', j);
      out.push(val.trim());
      if (comma === -1) break;
      i = comma + 1;
    } else {
      const comma = line.indexOf(',', i);
      if (comma === -1) { out.push(line.slice(i).trim()); break; }
      out.push(line.slice(i, comma).trim());
      i = comma + 1;
    }
  }
  return out;
}

/** Rows of a small CSV file as objects keyed by the header. */
export function parseCsvRows(text: string): Record<string, string | null>[] {
  const lines = text.split('\n');
  const headers = splitCsvLine(lines[0].replace(/\r$/, ''));
  const rows: Record<string, string | null>[] = [];
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k].replace(/\r$/, '');
    if (!line) continue;
    const vals = splitCsvLine(line);
    const row: Record<string, string | null> = {};
    for (let h = 0; h < headers.length; h++) row[headers[h]] = vals[h] ?? null;
    rows.push(row);
  }
  return rows;
}

/** Numeric form of hashString, for compact in-memory key sets. */
export function hashNumber(str: string): number {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Store the part photo as a path after the CDN prefix (halves the table). */
export function compactImg(url: string | null | undefined): string | null {
  if (!url || url === 'None') return null;
  return url.startsWith(PART_IMG_PREFIX) ? url.slice(PART_IMG_PREFIX.length) : url;
}

/** SQL expression turning a stored image path back into a full URL. */
export const imgUrlSql = (col: string) =>
  `CASE WHEN ${col} IS NULL THEN NULL WHEN ${col} LIKE 'http%' THEN ${col} ELSE '${PART_IMG_PREFIX}' || ${col} END`;

/** Lines of a gzipped CSV, streamed, so the 135 MB inventory_parts file never
 *  sits in memory whole. The header line is included. */
export async function* gzipLines(resp: Response): AsyncGenerator<string> {
  if (!resp.body) return;
  const reader = resp.body
    .pipeThrough(new DecompressionStream('gzip'))
    .pipeThrough(new TextDecoderStream())
    .getReader();
  let rest = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = rest + value;
    let start = 0;
    let nl: number;
    while ((nl = text.indexOf('\n', start)) !== -1) {
      const line = text.slice(start, nl).replace(/\r$/, '');
      if (line) yield line;
      start = nl + 1;
    }
    rest = text.slice(start);
  }
  if (rest.trim()) yield rest.replace(/\r$/, '');
}

async function fileVersions(env: Env): Promise<string | null> {
  const out: string[] = [];
  for (const f of FILES) {
    const resp = await fetchTracked(env, 'rebrickable', `${CDN}/${f}.csv.gz`, { method: 'HEAD' }, { retries: 1 });
    if (!resp.ok) return null;
    out.push(`${f}:${resp.headers.get('last-modified') || resp.headers.get('etag') || ''}`);
  }
  return out.join('|');
}

async function readSetting(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM app_settings WHERE key=?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function writeSetting(db: D1Database, key: string, value: string) {
  await db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).bind(key, value).run();
}

async function runInBatches(db: D1Database, stmts: D1PreparedStatement[], size = 100) {
  for (let i = 0; i < stmts.length; i += size) {
    const chunk = stmts.slice(i, i + size);
    await withD1Retry(() => db.batch(chunk));
  }
}

/** Multi-row upsert that writes only rows whose values changed. */
function upsertChanged(
  db: D1Database,
  table: string,
  cols: string[],
  keyCols: string[],
  rows: unknown[][],
): D1PreparedStatement[] {
  const perStmt = Math.max(1, Math.floor(90 / cols.length));
  const valueCols = cols.filter((c) => !keyCols.includes(c));
  const set = valueCols.map((c) => `${c}=excluded.${c}`).join(', ');
  const changed = valueCols.map((c) => `excluded.${c} IS NOT ${table}.${c}`).join(' OR ');
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += perStmt) {
    const slice = rows.slice(i, i + perStmt);
    const ph = slice.map(() => `(${cols.map(() => '?').join(',')})`).join(',');
    stmts.push(db.prepare(
      `INSERT INTO ${table} (${cols.join(',')}) VALUES ${ph}
       ON CONFLICT(${keyCols.join(',')}) DO UPDATE SET ${set} WHERE ${changed}`,
    ).bind(...slice.flat()));
  }
  return stmts;
}

/** Copy a set's stored inventory into set_parts (the per-part cache that
 *  part-out, the build matcher and wanted lists read). */
export function materializeSetPartsStmts(db: D1Database, setNum: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM set_parts WHERE set_num=?').bind(setNum),
    db.prepare(`INSERT OR IGNORE INTO set_parts
        (set_num, part_num, color_id, color_name, quantity, is_spare, part_name, part_img_url)
      SELECT s.set_num, json_extract(j.value,'$[0]'), json_extract(j.value,'$[1]'), c.name,
             json_extract(j.value,'$[2]'), json_extract(j.value,'$[3]'), p.name, ${imgUrlSql('i.img')}
      FROM rb_set_inventories s, json_each(s.parts) j
      LEFT JOIN rb_parts p ON p.part_num = json_extract(j.value,'$[0]')
      LEFT JOIN rb_colors c ON c.id = json_extract(j.value,'$[1]')
      LEFT JOIN rb_part_images i ON i.part_num = json_extract(j.value,'$[0]') AND i.color_id = json_extract(j.value,'$[1]')
      WHERE s.set_num = ? AND EXISTS (SELECT 1 FROM lego_sets ls WHERE ls.set_num = s.set_num)
      ORDER BY json_extract(j.value,'$[3]') ASC`).bind(setNum),
  ];
}

/** The parts list of one set from the stored inventory, in the shape
 *  GET /api/sets/:num/parts returns. null = no inventory stored. */
export async function readInventoryParts(db: D1Database, setNum: string) {
  const inv = await db.prepare('SELECT set_num FROM rb_set_inventories WHERE set_num IN (?, ?) ORDER BY set_num = ? DESC LIMIT 1')
    .bind(setNum, setNum.includes('-') ? setNum : `${setNum}-1`, setNum).first<{ set_num: string }>();
  if (!inv) return null;
  const { results } = await db.prepare(`
    SELECT json_extract(j.value,'$[0]') AS part_num, json_extract(j.value,'$[1]') AS color_id,
           c.name AS color_name, json_extract(j.value,'$[2]') AS quantity,
           json_extract(j.value,'$[3]') AS is_spare, p.name AS part_name, ${imgUrlSql('i.img')} AS part_img_url
    FROM rb_set_inventories s, json_each(s.parts) j
    LEFT JOIN rb_parts p ON p.part_num = json_extract(j.value,'$[0]')
    LEFT JOIN rb_colors c ON c.id = json_extract(j.value,'$[1]')
    LEFT JOIN rb_part_images i ON i.part_num = json_extract(j.value,'$[0]') AND i.color_id = json_extract(j.value,'$[1]')
    WHERE s.set_num = ?
    ORDER BY is_spare ASC, quantity DESC LIMIT 2000`).bind(inv.set_num).all<{
      part_num: string; color_id: number; color_name: string | null; quantity: number;
      is_spare: number; part_name: string | null; part_img_url: string | null;
    }>();
  return { set_num: inv.set_num, parts: results };
}

async function loadSmallFiles(env: Env, db: D1Database) {
  // One file at a time, so only one file's text is held at once.
  const load = async (name: string) => parseCsvRows(await fetchGzip(`${CDN}/${name}.csv.gz`, env));

  const colors = (await load('colors')).filter((c) => c.id != null && c.name);
  await runInBatches(db, upsertChanged(db, 'rb_colors', ['id', 'name', 'rgb', 'is_trans'], ['id'],
    colors.map((c) => [Number(c.id), c.name, c.rgb || null, c.is_trans === 'True' || c.is_trans === 't' ? 1 : 0])));

  let partCount = 0;
  {
    const partRows = (await load('parts')).filter((p) => p.part_num && p.name).map((p) => [p.part_num, p.name]);
    partCount = partRows.length;
    for (let i = 0; i < partRows.length; i += 4500) {
      await runInBatches(db, upsertChanged(db, 'rb_parts', ['part_num', 'name'], ['part_num'], partRows.slice(i, i + 4500)));
    }
  }

  const setYear = new Map<string, number>();
  for (const s of await load('sets')) {
    const y = parseInt(s.year || '', 10);
    if (s.set_num && Number.isFinite(y)) setYear.set(s.set_num, y);
  }
  const figInfo = new Map<string, { name: string; num_parts: number | null; img: string | null }>();
  for (const f of await load('minifigs')) {
    if (!f.fig_num) continue;
    const np = parseInt(f.num_parts || '', 10);
    figInfo.set(f.fig_num, {
      name: f.name || f.fig_num,
      num_parts: Number.isFinite(np) ? np : null,
      img: f.img_url && f.img_url !== 'None' ? f.img_url : null,
    });
  }

  // --- Newest inventory version of every set ---------------------------------
  const latest = new Map<string, { version: number; id: string }>();
  for (const r of await load('inventories')) {
    if (!r.id || !r.set_num || r.set_num.startsWith('fig-')) continue;
    const v = parseInt(r.version || '1', 10) || 1;
    const cur = latest.get(r.set_num);
    if (!cur || v > cur.version) latest.set(r.set_num, { version: v, id: r.id });
  }
  const setByInv = new Map<string, string>();
  for (const [setNum, { id }] of latest) setByInv.set(id, setNum);

  // Minifigs per set inventory, plus per-figure set counts and first year.
  const figsByInv = new Map<string, Array<[string, number]>>();
  const figSets = new Map<string, { sets: Set<string>; year: number | null }>();
  for (const r of await load('inventory_minifigs')) {
    const setNum = r.inventory_id ? setByInv.get(r.inventory_id) : undefined;
    if (!setNum || !r.fig_num) continue;
    const qty = parseInt(r.quantity || '1', 10) || 1;
    const list = figsByInv.get(r.inventory_id!) || [];
    list.push([r.fig_num, qty]);
    figsByInv.set(r.inventory_id!, list);
    const fs = figSets.get(r.fig_num) || { sets: new Set<string>(), year: null };
    fs.sets.add(setNum);
    const y = setYear.get(setNum);
    if (y != null && (fs.year == null || y < fs.year)) fs.year = y;
    figSets.set(r.fig_num, fs);
  }

  // Minifigure metadata: fill year when missing, refresh parts/set counts.
  const figRows: unknown[][] = [];
  for (const [figNum, fs] of figSets) {
    figRows.push([figNum, fs.year, figInfo.get(figNum)?.num_parts ?? null, fs.sets.size]);
  }
  let figsUpdated = 0;
  const FIG_PER = 22; // 4 binds each
  const figStmts: D1PreparedStatement[] = [];
  for (let i = 0; i < figRows.length; i += FIG_PER) {
    const slice = figRows.slice(i, i + FIG_PER);
    figStmts.push(db.prepare(
      `WITH v(fig_num, year, num_parts, sets) AS (VALUES ${slice.map(() => '(?,?,?,?)').join(',')})
       UPDATE minifigs SET year = COALESCE(minifigs.year, v.year),
         num_parts = COALESCE(v.num_parts, minifigs.num_parts), appears_in_sets = v.sets
       FROM v WHERE minifigs.fig_num = v.fig_num AND (
         (minifigs.year IS NULL AND v.year IS NOT NULL)
         OR (v.num_parts IS NOT NULL AND v.num_parts IS NOT minifigs.num_parts)
         OR v.sets IS NOT minifigs.appears_in_sets)`,
    ).bind(...slice.flat()));
  }
  for (let i = 0; i < figStmts.length; i += 100) {
    const chunk = figStmts.slice(i, i + 100);
    const res = await withD1Retry(() => db.batch(chunk));
    for (const r of res) figsUpdated += Number(r.meta?.changes ?? 0);
  }

  return { setByInv, figsByInv, figInfo, parts: partCount, colors: colors.length, figsUpdated };
}

export async function runImportInventories(
  env: Env,
  opts: { force?: boolean; setCap?: number; budgetMs?: number; now?: () => number } = {},
): Promise<InventoryImportResult> {
  const db = env.DB;
  const empty: InventoryImportResult = {
    sets_seen: 0, sets_written: 0, remaining: 0, parts: 0, images: 0, colors: 0, figs_updated: 0, complete: true,
  };
  const version = await fileVersions(env);
  if (!version) throw new Error('Rebrickable download files unavailable');
  if (!opts.force && version === await readSetting(db, VERSION_KEY)) return { ...empty, skipped: 'unchanged' };
  const setCap = opts.setCap ?? DEFAULT_SET_CAP;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS);

  // --- Small files, parsed in a helper so their text can be collected -------
  // before the big stream starts (a Worker has 128 MB).
  const small = await loadSmallFiles(env, db);
  const { setByInv, figsByInv, figInfo } = small;

  // --- Which sets to keep: those in our catalog -----------------------------
  const { results: catalogRows } = await db.prepare('SELECT set_num FROM lego_sets').all<{ set_num: string }>();
  const catalog = new Set(catalogRows.map((r) => r.set_num));
  const { results: hashRows } = await db.prepare('SELECT set_num, hash FROM rb_set_inventories').all<{ set_num: string; hash: string }>();
  const storedHash = new Map(hashRows.map((r) => [r.set_num, r.hash]));
  const { results: cachedRows } = await db.prepare('SELECT DISTINCT set_num FROM set_parts').all<{ set_num: string }>();
  const hasCachedParts = new Set(cachedRows.map((r) => r.set_num));

  // Two phases. Cloudflare ended all three first production runs with
  // "internalError" (2-4.5 s CPU, no exception) while the 135 MB stream stayed
  // open across hundreds of D1 writes. Now the stream is read to the end with
  // no I/O in between, keeping only what the writes need (changed sets up to
  // the cap, one photo per part + color); the writes follow once it is closed.
  let setsSeen = 0;
  let remaining = 0;
  const changed: Array<{ setNum: string; partsJson: string; figsJson: string; hash: string; figs: Array<[string, number]> }> = [];

  const handleSet = (invId: string, entries: Array<[string, number, number, number]>) => {
    const setNum = setByInv.get(invId);
    if (!setNum || !catalog.has(setNum)) return;
    setsSeen++;
    entries.sort((a, b) => (a[3] - b[3]) || (b[2] - a[2]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
    const figs = (figsByInv.get(invId) || []).slice().sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const partsJson = JSON.stringify(entries);
    const figsJson = JSON.stringify(figs);
    const hash = hashString(`${partsJson}|${figsJson}`);
    if (storedHash.get(setNum) === hash) return;
    if (changed.length >= setCap) { remaining++; return; }
    changed.push({ setNum, partsJson, figsJson, hash, figs });
  };

  // --- Phase 1: read inventory_parts (sorted by inventory_id) ----------------
  const imageKeys = new Set<number>();
  const imageRows: unknown[][] = [];
  const partsResp = await fetchTracked(env, 'rebrickable', `${CDN}/inventory_parts.csv.gz`,
    { headers: { 'User-Agent': 'Brickvault-Import/1.0' } });
  if (!partsResp.ok) throw new Error(`HTTP ${partsResp.status} from inventory_parts.csv.gz`);
  let header: string[] | null = null;
  let curInv: string | null = null;
  let cur: Array<[string, number, number, number]> = [];
  const doneInv = new Set<string>();
  let idx = { inv: 0, part: 1, color: 2, qty: 3, spare: 4, img: 5 };
  for await (const line of gzipLines(partsResp)) {
    if (!header) {
      header = line.split(',').map((h) => h.trim());
      idx = {
        inv: header.indexOf('inventory_id'), part: header.indexOf('part_num'), color: header.indexOf('color_id'),
        qty: header.indexOf('quantity'), spare: header.indexOf('is_spare'), img: header.indexOf('img_url'),
      };
      continue;
    }
    // No field in this file holds a comma (ids, numbers, True/False, URLs).
    const f = line.split(',');
    const inv = f[idx.inv];
    if (inv !== curInv) {
      if (curInv !== null) { doneInv.add(curInv); handleSet(curInv, cur); }
      curInv = inv;
      cur = [];
    }
    if (!setByInv.has(inv)) continue;
    const part = f[idx.part];
    const color = parseInt(f[idx.color], 10) || 0;
    const spare = f[idx.spare] === 'True' || f[idx.spare] === 't' ? 1 : 0;
    cur.push([part, color, parseInt(f[idx.qty], 10) || 1, spare]);
    const key = hashNumber(`${part}\u0000${color}`);
    if (idx.img >= 0 && !imageKeys.has(key)) {
      const img = compactImg(f[idx.img]);
      if (img) {
        imageKeys.add(key);
        // (x + ' ').trimEnd() copies the text, so the stored value does not
        // keep the whole decoded chunk it was sliced from alive.
        imageRows.push([(part + ' ').trimEnd(), color, (img + ' ').trimEnd()]);
      }
    }
  }
  if (curInv !== null) { doneInv.add(curInv); handleSet(curInv, cur); }
  // Sets with minifigures but no parts rows (e.g. a figure pack).
  for (const invId of setByInv.keys()) {
    if (!doneInv.has(invId) && figsByInv.has(invId)) handleSet(invId, []);
  }

  // --- Phase 2: writes --------------------------------------------------------
  for (let i = 0; i < imageRows.length; i += 2700) {
    await runInBatches(db, upsertChanged(db, 'rb_part_images', ['part_num', 'color_id', 'img'], ['part_num', 'color_id'], imageRows.slice(i, i + 2700)));
  }

  let setsWritten = 0;
  let stoppedEarly = false;
  const toMaterialize: string[] = [];
  const SETS_PER_FLUSH = 25;
  for (let i = 0; i < changed.length; i += SETS_PER_FLUSH) {
    if (now() > deadline) {
      stoppedEarly = true;
      remaining += changed.length - i;
      break;
    }
    const stmts: D1PreparedStatement[] = [];
    for (const { setNum, partsJson, figsJson, hash, figs } of changed.slice(i, i + SETS_PER_FLUSH)) {
      stmts.push(db.prepare(`INSERT INTO rb_set_inventories (set_num, parts, figs, hash, updated_at)
          VALUES (?, ?, ?, ?, datetime('now'))
          ON CONFLICT(set_num) DO UPDATE SET parts=excluded.parts, figs=excluded.figs, hash=excluded.hash, updated_at=excluded.updated_at`)
        .bind(setNum, partsJson, figsJson, hash));
      stmts.push(db.prepare('DELETE FROM set_minifigs WHERE set_num=?').bind(setNum));
      for (let k = 0; k < figs.length; k += 18) {
        const slice = figs.slice(k, k + 18);
        stmts.push(db.prepare(
          `INSERT OR REPLACE INTO set_minifigs (set_num, fig_num, quantity, fig_name, fig_img_url) VALUES ${slice.map(() => '(?,?,?,?,?)').join(',')}`,
        ).bind(...slice.flatMap(([fig, qty]) => [setNum, fig, qty, figInfo.get(fig)?.name ?? fig, figInfo.get(fig)?.img ?? null])));
      }
      const figCount = figs.reduce((sum, [, q]) => sum + q, 0);
      if (figCount > 0) {
        stmts.push(db.prepare('UPDATE lego_sets SET minifigs=? WHERE set_num=? AND minifigs IS NOT ?').bind(figCount, setNum, figCount));
      }
      if (hasCachedParts.has(setNum)) toMaterialize.push(setNum);
      setsWritten++;
    }
    await runInBatches(db, stmts, 100);
  }

  // Sets whose per-part cache exists get it rebuilt from the new inventory
  // (after names and photos are in place).
  await runInBatches(db, toMaterialize.flatMap((setNum) => materializeSetPartsStmts(db, setNum)));

  const complete = remaining === 0 && !stoppedEarly;
  if (complete) await writeSetting(db, VERSION_KEY, version);
  return {
    sets_seen: setsSeen, sets_written: setsWritten, remaining, parts: small.parts,
    images: imageRows.length, colors: small.colors, figs_updated: small.figsUpdated, complete,
    ...(stoppedEarly ? { stopped_early: true } : {}),
  };
}
