/**
 * One BrickLink API request to see whether the Store API works again after
 * the 2026-11-26 block. Run by .github/workflows/pricing-check.yml (mode
 * bricklink). Asks for catalog item SET 75192-1 (no price data) and prints
 * only the HTTP status and BrickLink's meta block. Exactly one request, no
 * retries; this repo is public, so nothing else from the response is printed.
 */
import { oauthHeader } from '../src/lib/bricklink';

const { BRICKLINK_CONSUMER_KEY: ck, BRICKLINK_CONSUMER_SECRET: cs, BRICKLINK_TOKEN: tk, BRICKLINK_TOKEN_SECRET: ts } = process.env;
if (!ck || !cs || !tk || !ts) {
  console.log('BrickLink secrets are missing in GitHub; nothing was sent.');
  process.exit(1);
}
const url = 'https://api.bricklink.com/api/store/v1/items/SET/75192-1';
const auth = await oauthHeader('GET', url, {}, ck, cs, tk, ts);
const res = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' } });
let meta: unknown = null;
try { meta = ((await res.json()) as { meta?: unknown }).meta ?? null; } catch { /* not JSON */ }
console.log(`HTTP ${res.status}`);
console.log(`BrickLink meta: ${JSON.stringify(meta)}`);
