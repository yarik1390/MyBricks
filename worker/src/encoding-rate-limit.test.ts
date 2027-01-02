import { describe, expect, it } from 'vitest';
import { base64UrlDecode, base64UrlEncode, timingSafeEqual } from './lib/encoding';
import { windowStart } from './lib/rate-limit';

describe('base64url', () => {
  it('round-trips every padding length without + / or =', () => {
    for (let n = 0; n < 8; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => 250 - i * 37);
      const enc = base64UrlEncode(bytes);
      expect(enc).not.toMatch(/[+/=]/);
      expect([...base64UrlDecode(enc)]).toEqual([...bytes]);
    }
  });
});

describe('timingSafeEqual', () => {
  it('compares full strings', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('windowStart', () => {
  it('floors to the UTC day or hour', () => {
    const now = new Date('2027-01-02T09:42:31.500Z');
    expect(windowStart('day', now)).toBe('2027-01-02T00:00:00.000Z');
    expect(windowStart('hour', now)).toBe('2027-01-02T09:00:00.000Z');
  });
});
