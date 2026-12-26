// Phone photos carry EXIF: GPS position, device and time. Community photos are
// public and the rest is nobody's business either, so uploads are stored without
// it. Pixels, colour profile and the rotation flag are kept.

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Rotation flag (1-8) from an EXIF APP1 payload that starts with "Exif\0\0". */
function exifOrientation(seg: Uint8Array): number {
  const tiff = seg.subarray(6);
  if (tiff.length < 14) return 1;
  const v = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const le = ascii(tiff, 0, 2) === 'II';
  const ifd = v.getUint32(4, le);
  if (ifd + 2 > tiff.length) return 1;
  const n = v.getUint16(ifd, le);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > tiff.length) break;
    if (v.getUint16(e, le) === 0x0112) {
      const o = v.getUint16(e + 8, le);
      return o >= 1 && o <= 8 ? o : 1;
    }
  }
  return 1;
}

/** An APP1 segment that holds the rotation flag and nothing else. */
const orientationSegment = (o: number) => new Uint8Array([
  0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
  0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, // big-endian TIFF, one entry
  0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, o, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
]);

function stripJpeg(b: Uint8Array): Uint8Array | null {
  const keep: Uint8Array[] = [b.subarray(0, 2)];
  let orientation = 1;
  let sawImage = false;
  let at = 2;
  while (at + 2 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) { at++; continue; } // fill byte
    if (marker === 0xd9) break; // end of the picture; whatever follows is dropped
    if (at + 4 > b.length) return null;
    const next = at + 2 + ((b[at + 2] << 8) | b[at + 3]);
    if (next < at + 4 || next > b.length) return null;
    const payload = b.subarray(at + 4, next);
    if (marker === 0xda) {
      // Compressed data follows: 0xff there is always stuffed (00) or a restart marker.
      let end = next;
      while (end + 1 < b.length && !(b[end] === 0xff && b[end + 1] !== 0 && !(b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))) end++;
      if (end + 1 >= b.length) end = b.length;
      keep.push(b.subarray(at, end));
      sawImage = true;
      at = end;
      continue;
    }
    if (marker === 0xe1 && ascii(payload, 0, 4) === 'Exif') orientation = exifOrientation(payload);
    // APP0 (JFIF), the APP2 colour profile and APP14 (Adobe colour) matter for
    // display; every other APPn and comments are metadata.
    const isMeta = (marker >= 0xe1 && marker <= 0xef && marker !== 0xee
      && !(marker === 0xe2 && ascii(payload, 0, 11) === 'ICC_PROFILE')) || marker === 0xfe;
    if (!isMeta) keep.push(b.subarray(at, next));
    at = next;
  }
  if (!sawImage) return null;
  if (orientation !== 1) keep.splice(1, 0, orientationSegment(orientation));
  keep.push(new Uint8Array([0xff, 0xd9]));
  return concat(keep);
}

const PNG_META = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
function stripPng(b: Uint8Array): Uint8Array | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const keep: Uint8Array[] = [b.subarray(0, 8)];
  let at = 8;
  while (at + 12 <= b.length) {
    const end = at + 12 + v.getUint32(at);
    const type = ascii(b, at + 4, 4);
    if (end > b.length) return null;
    if (!PNG_META.has(type)) keep.push(b.subarray(at, end));
    at = end;
    if (type === 'IEND') return concat(keep);
  }
  return null;
}

function stripWebp(b: Uint8Array): Uint8Array | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const keep: Uint8Array[] = [];
  let at = 12;
  while (at + 8 <= b.length) {
    const type = ascii(b, at, 4);
    const size = v.getUint32(at + 4, true);
    const end = at + 8 + size + (size & 1);
    if (at + 8 + size > b.length) return null;
    if (type !== 'EXIF' && type !== 'XMP ') {
      const chunk = b.slice(at, Math.min(end, b.length));
      if (type === 'VP8X') chunk[8] &= ~0x0c; // the EXIF and XMP flags
      keep.push(chunk);
    }
    at = end;
  }
  if (!keep.length) return null;
  const body = concat(keep);
  const head = b.slice(0, 12);
  new DataView(head.buffer).setUint32(4, body.length + 4, true);
  return concat([head, body]);
}

/**
 * The same picture without its metadata, or null when the bytes are not a
 * readable JPEG, PNG or WebP (whatever the upload claimed to be).
 */
export function stripImageMetadata(input: ArrayBuffer | Uint8Array): Uint8Array | null {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (b.length < 16) return null;
  if (b[0] === 0xff && b[1] === 0xd8) return stripJpeg(b);
  if (b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') return stripPng(b);
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return stripWebp(b);
  return null;
}
