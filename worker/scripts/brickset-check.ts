/**
 * Read-only Brickset diagnosis, run by .github/workflows/pricing-check.yml
 * (mode=brickset). Prints the last runs of the two jobs that depend on
 * Brickset, today's quota use, the stored health row, and Brickset's own
 * answer to checkKey / getKeyUsageStats (neither costs a getSets call).
 * Public repo: no secrets and no prices are printed.
 */
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID!;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN!;
const KEY = process.env.BRICKSET_API_KEY || '';
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database`;

async function d1(dbId: string, sql: string): Promise<Record<string, unknown>[]> {
  const res = await fetch(`${API}/${dbId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql }),
  });
  const body = await res.json() as { success: boolean; result?: Array<{ results: Record<string, unknown>[] }>; errors?: unknown };
  if (!res.ok || !body.success) throw new Error(`D1 ${res.status} ${JSON.stringify(body.errors)}`);
  return body.result![0].results;
}

const scrub = (s: unknown) => String(s ?? '').split(KEY || '\u0000').join('***').slice(0, 600);

async function main() {
  const dbs = await (await fetch(`${API}?name=brickvault`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as { result: Array<{ uuid: string }> };
  const dbId = dbs.result[0].uuid;
  for (const name of ['brickset-enrich', 'catalog-maintenance', 'weekly-import-sets', 'weekly-import-figs', 'bundle-values']) {
    console.log(`\n== ${name} (last 8 runs)`);
    for (const r of await d1(dbId, `SELECT started_at, status, duration_ms, summary, error FROM cron_runs WHERE name='${name}' ORDER BY id DESC LIMIT 8`)) {
      console.log(`${r.started_at} ${r.status} ${r.duration_ms}ms\n  summary: ${scrub(r.summary)}\n  error: ${scrub(r.error)}`);
    }
  }
  console.log('\n== import_runs (last 8)');
  for (const r of await d1(dbId, `SELECT started_at, status, error, progress_label FROM import_runs ORDER BY id DESC LIMIT 8`)) console.log(JSON.stringify(r));
  console.log('\n== api_quota brickset (last 10 days)');
  for (const r of await d1(dbId, `SELECT day, used, cap FROM api_quota WHERE service='brickset' ORDER BY day DESC LIMIT 10`)) console.log(JSON.stringify(r));
  console.log('\n== integration_health');
  for (const r of await d1(dbId, `SELECT * FROM integration_health WHERE service LIKE '%brickset%' OR service LIKE '%rebrickable%' OR service='brickinsights' OR service IN ('firecrawl','brightdata','zenrows','decodo')`)) console.log(scrub(JSON.stringify(r)));
  console.log('\n== source_config');
  for (const r of await d1(dbId, `SELECT key, substr(value,1,600) AS v FROM app_settings WHERE key IN ('source_config','brickset_barcode_cursor')`)) console.log(scrub(JSON.stringify(r)));

  const RB = process.env.REBRICKABLE_API_KEY || '';
  if (RB) {
    for (const u of ['https://rebrickable.com/api/v3/lego/sets/10305-1/', 'https://rebrickable.com/api/v3/lego/sets/10305-1/minifigs/?page_size=100']) {
      const r = await fetch(u, { headers: { Authorization: `key ${RB}`, Accept: 'application/json' } });
      console.log(`Rebrickable ${u.replace('https://rebrickable.com/api/v3', '')}: HTTP ${r.status} ${(await r.text()).split(RB).join('***').slice(0, 200)}`);
    }
  } else console.log('No REBRICKABLE_API_KEY secret');
  if (!KEY) { console.log('\nNo BRICKSET_API_KEY secret'); return; }
  for (const method of ['checkKey', 'getKeyUsageStats']) {
    const r = await fetch(`https://brickset.com/api/v3.asmx/${method}?apiKey=${encodeURIComponent(KEY)}`);
    console.log(`\n== Brickset ${method}: HTTP ${r.status}\n${scrub(await r.text())}`);
  }
  // Three getSets calls (counted by Brickset): does the bulk sweep's query
  // still page? The barcode cursor sat at page 15 with "matches=0".
  for (const n of (process.env.PROBE_PAGES ? ['1', '14', '15'] : [])) {
    const params = new URLSearchParams({ apiKey: KEY, userHash: '', params: JSON.stringify({ updatedSince: '1900-01-01', orderBy: 'YearFromDESC', pageSize: '250', pageNumber: n, extendedData: '1' }) });
    const r = await fetch(`https://brickset.com/api/v3.asmx/getSets?${params}`);
    const j = await r.json().catch(() => ({})) as { status?: string; message?: string; matches?: number; sets?: Array<{ number?: string; year?: number }> };
    console.log(`getSets page ${n}: HTTP ${r.status} status=${j.status} matches=${j.matches} sets=${j.sets?.length ?? 0} first=${j.sets?.[0]?.number}/${j.sets?.[0]?.year} msg=${scrub(j.message)}`);
  }
  const page = await fetch('https://brickset.com/sets/10316-1', { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Brickvault/1.0; +https://bricksvault.app)' } });
  console.log(`\n== brickset.com page from runner: HTTP ${page.status}`);
}
main().catch((e) => { console.error(scrub(e?.message ?? e)); process.exit(1); });
