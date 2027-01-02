// Small byte/string helpers shared by the JWT, Web Push, Play Integrity and
// email-unsubscribe code.

/** RFC 4648 §5 base64url, no padding. */
export function base64UrlEncode(bytes: ArrayBuffer | Uint8Array): string {
  let raw = '';
  for (const b of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes base64url with or without padding. Throws on malformed input. */
export function base64UrlDecode(s: string): Uint8Array<ArrayBuffer> {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

/** Constant-time compare over UTF-8 bytes; only the length is observable. */
export function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

/**
 * FNV-1a-style 32-bit hash for bucketing. The float multiply drifts from true
 * FNV-1a on longer inputs; kept as is because stored buckets depend on it.
 */
export function fnv32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
  return h;
}
