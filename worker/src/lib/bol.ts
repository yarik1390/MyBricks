// bol.com (Netherlands + Belgium) store price for Compare stores, from bol's
// Marketing Catalog API (affiliate programme). Off until the owner is approved
// and the keys exist: BOL_ENABLED = "1" in wrangler.toml [vars] plus the
// Worker secrets BOL_CLIENT_ID / BOL_CLIENT_SECRET (Account > Open API in the
// bol affiliate portal).
//
// bol's terms shape this file:
// - Only shoppers in NL/BE see it (Affiliate terms 3.16), so it runs only for
//   the NL and BE shop countries.
// - Shown prices must always match bol.com (3.6 / API terms 3.7), and the offer
//   endpoint answers `cache-control: no-cache`: the price is read live when the
//   set page asks and is never stored in D1. The /api/stores response for
//   NL/BE is edge-cached for a few minutes only (routes/stores.ts).
// - bol refuses "stock alert" sites (2.6 g), so bol stays out of wishlist
//   price alerts and cron jobs. It belongs in Compare stores only, and never
//   feeds the market value.
// - Affiliate links: BOL_LINK_TEMPLATE ([vars], public) is the deep-link format
//   the portal shows, with {url} for the bol page (URL-encoded). Empty = the
//   plain bol.com link, untagged.
//
// API: OAuth2 client credentials at login.bol.com (token valid ~5 min), then
// GET https://api.bol.com/marketing/catalog/v1/products/{ean}/offers/best
// ?country-code=NL|BE with Accept-Language. 10 requests/second per endpoint.
// Any failure returns null, so Compare stores simply has no bol row.

import type { Env } from '../types';
import { validTemplate } from './affiliate-links';

export type BolCountry = 'NL' | 'BE';

export interface BolOffer {
  price: number;
  strikethrough: number | null;
  preorder: boolean;
  url: string;
}

const TOKEN_URL = 'https://login.bol.com/token?grant_type=client_credentials';
const API_BASE = 'https://api.bol.com/marketing/catalog/v1';
const TIMEOUT_MS = 4000;

export function bolEnabled(env: Partial<Env>): boolean {
  return env.BOL_ENABLED === '1' && !!String(env.BOL_CLIENT_ID || '').trim() && !!String(env.BOL_CLIENT_SECRET || '').trim();
}

/** The bol country for a shop country, or null outside NL/BE. */
export function bolCountry(market: string | null | undefined): BolCountry | null {
  const m = String(market || '').trim().toUpperCase();
  return m === 'NL' || m === 'BE' ? m : null;
}

/** EAN-13 candidates for a set: 13-digit codes as they are, 12-digit UPCs with a leading 0. */
export function eanCandidates(codes: Array<string | null | undefined>, max = 3): string[] {
  const out: string[] = [];
  for (const raw of codes) {
    const digits = String(raw || '').replace(/\D/g, '');
    const ean = digits.length === 13 ? digits : digits.length === 12 ? `0${digits}` : '';
    if (ean && !out.includes(ean)) out.push(ean);
    if (out.length >= max) break;
  }
  return out;
}

/** A bol.com product link, tagged when a deep-link template is set up. */
export function bolLink(productUrl: string, template: string | undefined | null): { url: string; tagged: boolean } {
  let u: URL;
  try { u = new URL(productUrl); } catch { return { url: 'https://www.bol.com/', tagged: false }; }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || !(host === 'bol.com' || host.endsWith('.bol.com'))) return { url: 'https://www.bol.com/', tagged: false };
  const plain = u.toString();
  const t = String(template || '').trim();
  if (!validTemplate(t)) return { url: plain, tagged: false };
  return { url: t.replace('{url}', encodeURIComponent(plain)), tagged: true };
}

let token: { value: string; expires: number; key: string } | null = null;

/** Test hook. */
export function resetBolToken(): void { token = null; }

async function bolToken(env: Env, fetcher: typeof fetch): Promise<string | null> {
  const id = String(env.BOL_CLIENT_ID || '').trim();
  const secret = String(env.BOL_CLIENT_SECRET || '').trim();
  const key = `${id}:${secret}`;
  if (token && token.key === key && token.expires > Date.now()) return token.value;
  const res = await fetcher(TOKEN_URL, {
    method: 'POST',
    headers: { Authorization: `Basic ${btoa(key)}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = await res.json<{ access_token?: string; expires_in?: number }>().catch(() => null);
  if (!body?.access_token) return null;
  // Renew 30s early so a call never goes out with a token about to lapse.
  const life = Math.max(30, Number(body.expires_in) || 299) - 30;
  token = { value: body.access_token, expires: Date.now() + life * 1000, key };
  return token.value;
}

/** bol's best NEW offer for one EAN in one country, or null (not sold there, error, off). */
export async function bolBestOffer(env: Env, ean: string, country: BolCountry, fetcher: typeof fetch = fetch): Promise<BolOffer | null> {
  if (!bolEnabled(env) || !/^\d{13}$/.test(ean)) return null;
  try {
    const bearer = await bolToken(env, fetcher);
    if (!bearer) return null;
    const res = await fetcher(`${API_BASE}/products/${ean}/offers/best?country-code=${country}`, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json', 'Accept-Language': country === 'BE' ? 'nl-BE' : 'nl' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 401) token = null;
    if (!res.ok) return null;
    const o = await res.json<{ price?: number; strikethroughPrice?: number; isPreOrder?: boolean; condition?: string; url?: string }>().catch(() => null);
    const price = Number(o?.price);
    if (!o || !(price > 0) || (o.condition && o.condition !== 'NEW')) return null;
    const strike = Number(o.strikethroughPrice);
    return {
      price: Math.round(price * 100) / 100,
      strikethrough: strike > price ? Math.round(strike * 100) / 100 : null,
      preorder: o.isPreOrder === true,
      url: String(o.url || ''),
    };
  } catch {
    return null;
  }
}

/** The set's EANs: lego_sets.upc plus every code in set_barcodes. */
export async function setEans(env: Env, setNum: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT upc AS code FROM lego_sets WHERE set_num = ?1 AND upc IS NOT NULL AND upc <> ''
     UNION SELECT code FROM set_barcodes WHERE set_num = ?1`,
  ).bind(setNum).all<{ code: string }>().catch(() => ({ results: [] as { code: string }[] }));
  return eanCandidates((results || []).map((r) => r.code));
}

export interface BolStoreRow {
  store: 'bol';
  label: string;
  price: number;
  currency: 'EUR';
  in_stock: boolean | null;
  url: string;
  checked_at: string;
  sponsored?: boolean;
}

/** Compare-stores row for bol.com, or null. Tries the set's EANs in turn. */
export async function bolStoreRow(env: Env, setNum: string, market: string | null | undefined, fetcher: typeof fetch = fetch): Promise<BolStoreRow | null> {
  const country = bolCountry(market);
  if (!country || !bolEnabled(env)) return null;
  for (const ean of await setEans(env, setNum)) {
    const offer = await bolBestOffer(env, ean, country, fetcher);
    if (!offer) continue;
    const link = bolLink(offer.url || `https://www.bol.com/${country.toLowerCase()}/nl/s/?searchtext=${ean}`, env.BOL_LINK_TEMPLATE);
    return {
      store: 'bol', label: 'bol', price: offer.price, currency: 'EUR',
      // A pre-order is not on the shelf yet: no stock note either way.
      in_stock: offer.preorder ? null : true,
      url: link.url, checked_at: new Date().toISOString(),
      ...(link.tagged ? { sponsored: true } : {}),
    };
  }
  return null;
}
