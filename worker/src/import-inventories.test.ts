/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { applyTestTables } from './test-schema';

// Serve gzipped Rebrickable download files (no network). HEAD answers carry a
// Last-Modified that a test can bump to simulate a new daily file.
const H = vi.hoisted(() => {
  const files: Record<string, string> = {
    colors: 'id,name,rgb,is_trans,num_parts,num_sets,y1,y2\n0,Black,05131D,False,1,1,1957,2027\n4,Red,C91A09,False,1,1,1957,2027',
    parts: 'part_num,name,part_cat_id,part_material\n3001,"Brick 2 x 4",11,Plastic\n3023,Plate 1 x 2,14,Plastic\n973c01,Torso,60,Plastic',
    minifigs: 'fig_num,name,num_parts,img_url\nfig-000001,Pilot,4,https://cdn.rebrickable.com/media/sets/fig-000001/1.jpg',
    sets: 'set_num,name,year,theme_id,num_parts,img_url\n10001-1,Alpha,2019,1,3,x\n10002-1,Beta,2021,1,2,x\n99999-1,Not ours,2020,1,1,x',
    // 10001-1 has two versions: only version 2 (inventory 11) counts.
    inventories: 'id,version,set_num\n10,1,10001-1\n11,2,10001-1\n12,1,10002-1\n13,1,99999-1\n14,1,fig-000001',
    inventory_minifigs: 'inventory_id,fig_num,quantity\n11,fig-000001,2\n12,fig-000001,1\n13,fig-000001,1',
    inventory_parts: [
      'inventory_id,part_num,color_id,quantity,is_spare,img_url',
      '10,3001,4,9,False,https://cdn.rebrickable.com/media/parts/old.jpg',
      '11,3001,4,2,False,https://cdn.rebrickable.com/media/parts/photos/4/3001-4.jpg',
      '11,3023,0,1,False,',
      '11,3023,0,1,True,',
      '12,3023,0,2,False,https://cdn.rebrickable.com/media/parts/photos/0/3023-0.jpg',
      '13,3001,0,1,False,',
      '14,973c01,4,1,False,',
    ].join('\n'),
  };
  const state = { modified: 'Thu, 31 Dec 2026 07:12:07 GMT' };
  const gz = async (s: string) => {
    const cs = new CompressionStream('gzip');
    const w = cs.writable.getWriter(); w.write(new TextEncoder().encode(s)); w.close();
    return new Uint8Array(await new Response(cs.readable).arrayBuffer());
  };
  const serve = async (url: string, init?: RequestInit) => {
    const name = String(url).split('/').pop()!.replace('.csv.gz', '');
    if (!(name in files)) return new Response('missing', { status: 404 });
    if (init?.method === 'HEAD') return new Response(null, { status: 200, headers: { 'last-modified': state.modified } });
    return new Response(await gz(files[name]), { status: 200 });
  };
  return { files, state, serve };
});
vi.mock('./lib/http', () => ({
  fetchTracked: vi.fn(async (_env: unknown, _svc: string, url: string, init?: RequestInit) => H.serve(url, init)),
  fetchWithRetry: vi.fn(async (url: string, init?: RequestInit) => H.serve(url, init)),
}));
import { runImportInventories, readInventoryParts, hashString, hashNumber, compactImg } from './jobs/import-inventories';

const db = (env as any).DB as D1Database;
const testEnv = env as any;

describe('import-inventories', () => {
  beforeEach(async () => {
    for (const t of ['rb_set_inventories', 'rb_parts', 'rb_colors', 'rb_part_images', 'set_parts', 'set_minifigs', 'minifigs', 'lego_sets', 'app_settings']) {
      await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
    }
    await applyTestTables(db, ['lego_sets', 'minifigs', 'set_minifigs', 'set_parts', 'app_settings',
      'rb_set_inventories', 'rb_parts', 'rb_colors', 'rb_part_images']);
    await db.prepare(`INSERT INTO lego_sets (set_num, name, year, minifigs) VALUES ('10001-1','Alpha',2019,0), ('10002-1','Beta',2021,0)`).run();
    await db.prepare(`INSERT INTO minifigs (fig_num, name) VALUES ('fig-000001','Pilot')`).run();
    H.state.modified = 'Thu, 31 Dec 2026 07:12:07 GMT';
  });

  it('stores the newest inventory of catalog sets with names, colors and photos', async () => {
    const r = await runImportInventories(testEnv);
    expect(r).toMatchObject({ sets_seen: 2, sets_written: 2, remaining: 0, complete: true });

    const inv = await readInventoryParts(db, '10001');
    expect(inv?.set_num).toBe('10001-1');
    const parts = inv!.parts;
    // Version 2 only (qty 2, not version 1's 9); spare kept as its own row, last.
    expect(parts.map((p) => [p.part_num, p.color_id, p.quantity, p.is_spare])).toEqual([
      ['3001', 4, 2, 0], ['3023', 0, 1, 0], ['3023', 0, 1, 1],
    ]);
    expect(parts[0]).toMatchObject({ part_name: 'Brick 2 x 4', color_name: 'Red',
      part_img_url: 'https://cdn.rebrickable.com/media/parts/photos/4/3001-4.jpg' });
    // A photo seen in another set fills the (part, color) for every set.
    expect(parts[1].part_img_url).toBe('https://cdn.rebrickable.com/media/parts/photos/0/3023-0.jpg');

    // Sets outside the catalog are not stored.
    expect(await readInventoryParts(db, '99999-1')).toBeNull();

    const figs = await db.prepare(`SELECT set_num, fig_num, quantity, fig_name, fig_img_url FROM set_minifigs ORDER BY set_num`).all<any>();
    expect(figs.results).toEqual([
      { set_num: '10001-1', fig_num: 'fig-000001', quantity: 2, fig_name: 'Pilot', fig_img_url: 'https://cdn.rebrickable.com/media/sets/fig-000001/1.jpg' },
      { set_num: '10002-1', fig_num: 'fig-000001', quantity: 1, fig_name: 'Pilot', fig_img_url: 'https://cdn.rebrickable.com/media/sets/fig-000001/1.jpg' },
    ]);
    const alpha = await db.prepare(`SELECT minifigs FROM lego_sets WHERE set_num='10001-1'`).first<any>();
    expect(alpha.minifigs).toBe(2);

    // Figure metadata: parts from minifigs.csv, sets counted across all sets
    // (catalog or not), first year from the earliest of them.
    const fig = await db.prepare(`SELECT year, num_parts, appears_in_sets FROM minifigs WHERE fig_num='fig-000001'`).first<any>();
    expect(fig).toEqual({ year: 2019, num_parts: 4, appears_in_sets: 3 });
  });

  it('skips when no file changed, and rewrites nothing when data is the same', async () => {
    await runImportInventories(testEnv);
    const again = await runImportInventories(testEnv);
    expect(again.skipped).toBe('unchanged');

    H.state.modified = 'Fri, 01 Jan 2027 07:12:07 GMT';
    const newer = await runImportInventories(testEnv);
    expect(newer.skipped).toBeUndefined();
    expect(newer).toMatchObject({ sets_seen: 2, sets_written: 0, complete: true });
  });

  it('caps writes per run and resumes without saving the version early', async () => {
    const first = await runImportInventories(testEnv, { setCap: 1 });
    expect(first).toMatchObject({ sets_written: 1, remaining: 1, complete: false });
    const saved = await db.prepare(`SELECT value FROM app_settings WHERE key='rb_inventories_version'`).first();
    expect(saved).toBeNull();

    const second = await runImportInventories(testEnv, { setCap: 1 });
    expect(second).toMatchObject({ sets_written: 1, remaining: 0, complete: true });
    const n = await db.prepare('SELECT COUNT(*) AS n FROM rb_set_inventories').first<any>();
    expect(n.n).toBe(2);
  });

  it('stops cleanly when out of time and continues next run', async () => {
    let t = 0;
    // Each clock read advances 1s; a 0.5s budget is spent before the first write.
    const first = await runImportInventories(testEnv, { budgetMs: 500, now: () => (t += 1000) });
    expect(first.complete).toBe(false);
    expect(first.stopped_early).toBe(true);
    const saved = await db.prepare(`SELECT value FROM app_settings WHERE key='rb_inventories_version'`).first();
    expect(saved).toBeNull();
    const second = await runImportInventories(testEnv);
    expect(second).toMatchObject({ complete: true });
    const n = await db.prepare('SELECT COUNT(*) AS n FROM rb_set_inventories').first<any>();
    expect(n.n).toBe(2);
  });

  it('rebuilds an existing set_parts cache from the new inventory', async () => {
    await db.prepare(`INSERT INTO set_parts (set_num, part_num, color_id, quantity) VALUES ('10001-1','old',0,5)`).run();
    await runImportInventories(testEnv);
    const rows = await db.prepare(`SELECT part_num, color_id, quantity, part_name, color_name FROM set_parts WHERE set_num='10001-1' ORDER BY part_num`).all<any>();
    expect(rows.results.map((r: any) => r.part_num)).toEqual(['3001', '3023']);
    expect(rows.results[0]).toMatchObject({ quantity: 2, part_name: 'Brick 2 x 4', color_name: 'Red' });
    // A set nobody opened gets no per-part rows.
    const beta = await db.prepare(`SELECT COUNT(*) AS n FROM set_parts WHERE set_num='10002-1'`).first<any>();
    expect(beta.n).toBe(0);
  });

  it('helpers: stable hash, compact photo paths', () => {
    expect(hashString('abc')).toBe(hashString('abc'));
    expect(hashString('abc')).not.toBe(hashString('abd'));
    expect(compactImg('https://cdn.rebrickable.com/media/parts/photos/1/x.jpg')).toBe('photos/1/x.jpg');
    expect(compactImg('https://elsewhere/x.jpg')).toBe('https://elsewhere/x.jpg');
    expect(compactImg('None')).toBeNull();
    expect(hashNumber('a')).toBe(hashNumber('a'));
    expect(typeof hashNumber('a')).toBe('number');
  });
});
