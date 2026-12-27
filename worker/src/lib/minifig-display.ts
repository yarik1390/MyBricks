import { BRICKLINK_DISPLAY_MAX_AGE_HOURS } from './market-sources';

// What a client may see of a minifigure's market price. BrickLink's API terms
// allow its guide figures to be shown for 24 hours only (see bricklinkDisplayable
// in market-sources.ts, which has applied this to sets). A minifigure's stored
// value IS that guide figure, so past the window it only backs our own estimate:
// rounded, marked as an estimate, and without the source's name or counts.

/** A rounded "about this much" figure. */
export function roundedEstimate(value: number): number {
  const step = value < 5 ? 0.5 : value < 20 ? 1 : value < 100 ? 5 : value < 500 ? 10 : 50;
  return Math.max(0.5, Math.round(value / step) * step);
}

export function minifigPriceFresh(cachedAt: unknown, now = Date.now()): boolean {
  const s = String(cachedAt ?? '');
  const t = Date.parse(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
  return Number.isFinite(t) && now - t <= BRICKLINK_DISPLAY_MAX_AGE_HOURS * 3600 * 1000;
}

export function displayMinifig<T extends Record<string, unknown>>(row: T, now = Date.now()): T & { value_is_estimate?: boolean } {
  const value = Number(row.current_value);
  if (!(value > 0) || minifigPriceFresh(row.cached_at, now)) return row;
  return {
    ...row,
    current_value: roundedEstimate(value),
    value_is_estimate: true,
    ...('source' in row ? { source: null } : {}),
    ...('ebay_value' in row ? { ebay_value: null } : {}),
    ...('ebay_qty' in row ? { ebay_qty: null } : {}),
  };
}
