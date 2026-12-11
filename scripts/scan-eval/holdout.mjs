import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const baseline = JSON.parse(readFileSync(new URL('./test-photos.json', import.meta.url), 'utf8'));
export const MIN_HOLDOUT = 500;

// Different Flickr sizes and CDN query strings can refer to the same photo.
function identity(raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Expected a public HTTPS photo URL');
  const id = url.hostname.endsWith('.staticflickr.com') && url.pathname.match(/\/(\d+)_/);
  return id ? 'flickr-' + id[1] : url.origin + url.pathname;
}

export function validateHoldout(rows) {
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array of labeled photos');
  const seen = new Set(baseline.map(p => identity(p.url)));
  const hashes = new Set();
  const counts = { built: 0, box: 0, partial: 0 };
  const sets = new Set();
  for (const [i, p] of rows.entries()) {
    if (!/^\d+(?:-\d+)?$/.test(String(p?.set || '')) || !Object.hasOwn(counts, p.kind))
      throw new Error('Invalid set or kind at row ' + (i + 1));
    const key = identity(p.url);
    const hash = String(p.sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Missing or invalid SHA-256 at row ' + (i + 1));
    if (seen.has(key) || hashes.has(hash)) throw new Error('Repeated or baseline photo at row ' + (i + 1));
    seen.add(key);
    hashes.add(hash);
    sets.add(String(p.set).replace(/-1$/, ''));
    counts[p.kind]++;
  }
  if (rows.length < MIN_HOLDOUT) throw new Error(`Need ${MIN_HOLDOUT} independent photos, received ${rows.length}`);
  return { photos: rows.length, sets: sets.size, ...counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(validateHoldout(JSON.parse(readFileSync(process.argv[2], 'utf8'))));
}
