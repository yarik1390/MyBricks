// Private, in-memory scenarios only. All amounts are USD until display.
// Prepare the inventory once, then adjust prices without revaluing holdings.
import { isProxyBasis } from './condition-pricing.js';
import { holdingGroups } from './vault-insights.js';

export function resaleInventory(items = []) {
  const rows = [];
  const themes = new Set();
  for (const item of items) {
    if (!item?.set_num || item.deleted_at || item.sold_at || item._pendingCollectionNew) continue;
    const qty = Number(item.quantity ?? 1);
    if (!Number.isSafeInteger(qty) || qty < 1) continue;
    const theme = String(item.theme || '').trim();
    themes.add(theme);
    for (const group of holdingGroups(item)) {
      const row = { id: String(item.set_num), name: String(item.name || item.set_num), theme,
        tracked: item.copy_groups != null, proxy: isProxyBasis(group.basis) };
      const add = (count, cost) => {
        if (!count) return;
        const value = group.unit * count;
        rows.push({ ...row, qty: count, cost, value: Number.isFinite(value) && value > 0 ? value : null });
      };
      add(group.known, group.paid);
      add(group.qty - group.known, null);
    }
  }
  return { rows, themes: [...themes].sort((a,b) => a.localeCompare(b)) };
}

// Theme and estimate filters change the universe. Aggregate duplicate set IDs
// for exposure, but keep costs and eligibility tied to individual rows.
export function resaleScope(rows, { theme = null, includeProxies = true } = {}) {
  const sets = new Map(), missing = new Map();
  let units = 0, skipped = 0, value = 0, proxyValue = 0;
  let matchedUnits = 0, matchedValue = 0, paid = 0;
  function add(map, row) {
    const current = map.get(row.id) || { id: row.id, name: row.name, tracked: row.tracked, value: 0 };
    current.value += row.value;
    map.set(row.id, current);
  }
  for (const row of rows) {
    if (theme !== null && row.theme !== theme) continue;
    if (row.value == null || (!includeProxies && row.proxy)) { skipped += row.qty; continue; }
    units += row.qty;
    value += row.value;
    if (row.proxy) proxyValue += row.value;
    add(sets, row);
    if (row.cost == null) { add(missing, row); continue; }
    matchedUnits += row.qty;
    matchedValue += row.value;
    paid += row.cost;
  }
  const top = map => [...map.values()].sort((a,b) => b.value - a.value || a.id.localeCompare(b.id)).slice(0,3);
  const largest = top(sets).map(set => ({ ...set, share: set.value / value * 100 }));
  return { units, skipped, value, proxyValue, matchedUnits, matchedValue, paid,
    largest, gaps: top(missing), concentration: largest.reduce((sum,set) => sum + set.share, 0) };
}

export function resaleScenario(scope, { change = 0, fee = 0, shipping = 0 } = {}) {
  if (!scope.units || ![change,fee,shipping].every(Number.isFinite) ||
      change < -50 || change > 50 || fee < 0 || fee >= 100 || shipping < 0) return null;
  const factor = 1 + change / 100;
  const gross = scope.value * factor;
  const fees = gross * fee / 100;
  const postage = shipping * scope.units;
  const net = gross - fees - postage;
  const matchedNet = scope.matchedValue * factor * (1 - fee / 100) - shipping * scope.matchedUnits;
  const gain = scope.matchedUnits ? matchedNet - scope.paid : null;
  const breakEven = scope.matchedUnits ? (scope.paid + shipping * scope.matchedUnits) / (1 - fee / 100) : null;
  const roi = scope.paid > 0 ? gain / scope.paid * 100 : null;
  const result = { gross, fees, postage, net, matchedNet, gain, roi, breakEven };
  return Object.values(result).every(v => v == null || Number.isFinite(v)) ? result : null;
}
