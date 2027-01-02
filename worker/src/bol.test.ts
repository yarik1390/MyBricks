import { describe, it, expect, beforeEach } from 'vitest';
import { bolBestOffer, bolCountry, bolEnabled, bolLink, bolStoreRow, eanCandidates, resetBolToken } from './lib/bol';
import type { Env } from './types';

const ON = { BOL_ENABLED: '1', BOL_CLIENT_ID: 'id', BOL_CLIENT_SECRET: 'secret' };

// A fake bol: token endpoint plus offers for the EANs in `offers`.
function fakeBol(offers: Record<string, unknown>, calls: string[] = []) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://login.bol.com/token')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 299 }), { status: 200 });
    }
    const m = url.match(/products\/(\d{13})\/offers\/best/);
    const body = m ? offers[m[1]] : undefined;
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{}', { status: 404 });
  }) as typeof fetch;
}

function envWith(codes: string[], extra: Record<string, string> = {}): Env {
  const db = {
    prepare: () => ({ bind: () => ({ all: async () => ({ results: codes.map((code) => ({ code })) }) }) }),
  };
  return { ...ON, ...extra, DB: db } as unknown as Env;
}

beforeEach(() => resetBolToken());

describe('bol.com store prices', () => {
  it('stays off without the switch or both keys', () => {
    expect(bolEnabled({})).toBe(false);
    expect(bolEnabled({ BOL_ENABLED: '1', BOL_CLIENT_ID: 'id' })).toBe(false);
    expect(bolEnabled({ BOL_ENABLED: '0', BOL_CLIENT_ID: 'id', BOL_CLIENT_SECRET: 's' })).toBe(false);
    expect(bolEnabled(ON)).toBe(true);
  });

  it('runs only for NL and BE shoppers', () => {
    expect(bolCountry('nl')).toBe('NL');
    expect(bolCountry('BE')).toBe('BE');
    expect(bolCountry('FR')).toBeNull();
    expect(bolCountry(null)).toBeNull();
  });

  it('turns UPCs and EANs into EAN-13 candidates', () => {
    expect(eanCandidates(['673419340397', '5702017153674', '5702017153674', 'abc', null])).toEqual(['0673419340397', '5702017153674']);
  });

  it('tags only bol.com links, and only with a valid template', () => {
    expect(bolLink('https://www.bol.com/nl/nl/p/x/123/', '')).toEqual({ url: 'https://www.bol.com/nl/nl/p/x/123/', tagged: false });
    expect(bolLink('https://www.bol.com/nl/nl/p/x/123/', 'https://partner.bol.com/click/click?s=1&url={url}')).toEqual({
      url: 'https://partner.bol.com/click/click?s=1&url=https%3A%2F%2Fwww.bol.com%2Fnl%2Fnl%2Fp%2Fx%2F123%2F', tagged: true,
    });
    expect(bolLink('https://evil.example/x', 'https://partner.bol.com/?url={url}').url).toBe('https://www.bol.com/');
  });

  it('reads the best new offer and skips what bol does not sell', async () => {
    const env = envWith([]);
    const fetcher = fakeBol({ '5702017153674': { price: 89.99, strikethroughPrice: 99.99, condition: 'NEW', url: 'https://www.bol.com/nl/nl/p/a/1/' } });
    expect(await bolBestOffer(env, '5702017153674', 'NL', fetcher)).toEqual({ price: 89.99, strikethrough: 99.99, preorder: false, url: 'https://www.bol.com/nl/nl/p/a/1/' });
    expect(await bolBestOffer(env, '0000000000000', 'NL', fetcher)).toBeNull();
    expect(await bolBestOffer({ ...env, BOL_ENABLED: '0' } as Env, '5702017153674', 'NL', fetcher)).toBeNull();
  });

  it('builds a euro Compare-stores row from the first EAN bol sells, reusing the token', async () => {
    const calls: string[] = [];
    const env = envWith(['673419340397', '5702017153674'], { BOL_LINK_TEMPLATE: 'https://partner.bol.com/click/click?s=9&url={url}' });
    const fetcher = fakeBol({ '5702017153674': { price: 49.5, isPreOrder: true, url: 'https://www.bol.com/be/nl/p/b/2/' } }, calls);
    const row = await bolStoreRow(env, '75192-1', 'BE', fetcher);
    expect(row).toMatchObject({ store: 'bol', label: 'bol', price: 49.5, currency: 'EUR', in_stock: null, sponsored: true });
    expect(row?.url.startsWith('https://partner.bol.com/click/click?s=9&url=')).toBe(true);
    expect(calls.filter((u) => new URL(u).hostname === 'login.bol.com')).toHaveLength(1);
    expect(await bolStoreRow(env, '75192-1', 'FR', fetcher)).toBeNull();
  });
});
