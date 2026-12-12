// Shared by Worker reads and local guest holdings. No network or user state.
// See docs/pricing-followup-2026-12-12.md for sample selection and limits.
export const USED_REFERENCE_RATIO = 0.59;
const cents = n => Math.round(n * 100) / 100;

export function conditionQuote(condition, sealed, used, newSales = 0) {
  if (condition === 'new') {
    if (newSales > 0) return { value: sealed > 0 ? Math.min(newSales, sealed) : newSales, basis: 'opened_cap' };
    // Without an opened-box sale, interpolate only between actual distinct
    // anchors. The midpoint is a convention, never a verified sale.
    if (used > 0 && sealed > used)
      return { value: cents((used + sealed) / 2), basis: 'opened_midpoint' };
    return { value: sealed, basis: 'sealed_reference' };
  }
  if (String(condition).startsWith('used')) {
    if (used > 0) return { value: used, basis: condition === 'used_acceptable' ? 'parts_reference' : 'used' };
    return { value: cents(sealed * USED_REFERENCE_RATIO), basis: 'used_estimate' };
  }
  return { value: sealed, basis: 'sealed' };
}

export function isProxyBasis(basis) {
  return ['sealed_reference', 'opened_midpoint', 'parts_reference', 'used_estimate'].includes(basis);
}

// One-family public quotes. Set a minimum width, preserving wider anomaly
// bands and any missing range. Never apply this to two-source observations.
export function calibratedRange(state) {
  const price = state.fair_value;
  if (state.independent_family_count !== 1 || !(price > 0) || !(state.low > 0 && state.high >= state.low)
      || !['medium', 'low'].includes(state.confidence)
      || !['new_sealed', 'used_complete'].includes(state.condition)) return state;
  const width = state.condition === 'used_complete' ? 0.40 : state.confidence === 'medium' ? 0.30 : 0.35;
  return { ...state, low: Math.min(state.low, cents(price * (1 - width))),
    high: Math.max(state.high, cents(price * (1 + width))) };
}
