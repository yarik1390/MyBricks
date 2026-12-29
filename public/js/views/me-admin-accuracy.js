// Admin > Pricing: weekly price-accuracy report (worker lib/price-accuracy.ts).
// Pure render helpers; me-admin.js fetches /api/admin/pricing/accuracy and folds
// the result into the Pricing Center.
import { escapeHtml } from '../utils.js';

const SEGMENT_TITLES = {
  condition: 'Condition',
  price_band: 'Our value',
  age: 'Set age',
  status: 'Status',
  confidence: 'Our confidence then',
  source: 'Sale source',
  theme: 'Theme (busiest 25)',
};

const pct = (v) => (v == null ? '–' : `${v}%`);
const signed = (v) => (v == null ? '–' : `${v > 0 ? '+' : ''}${v}%`);
const count = (v) => Number(v || 0).toLocaleString();

/** "+12%" reads "we price 12% too high"; tone by size of the miss. */
export function biasTone(bias) {
  if (bias == null) return 'neutral';
  const a = Math.abs(bias);
  return a >= 20 ? 'danger' : a >= 10 ? 'warn' : 'ok';
}

function metric(label, value, detail, tone = 'neutral') {
  return `
    <article class="admin-pricing-metric ${escapeHtml(tone)}">
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(String(value))}</strong>
      <small>${escapeHtml(detail)}</small>
    </article>`;
}

function segmentRow(s) {
  const detail = s.typical_miss_pct == null
    ? `${count(s.n)} sets (too few to judge)`
    : `${signed(s.bias_pct)} · miss ${pct(s.typical_miss_pct)} · close ${pct(s.within_band_pct)} · ${count(s.n)} sets`;
  return `<div class="tone-${escapeHtml(biasTone(s.bias_pct))}"><span>${escapeHtml(s.label)}</span><strong>${escapeHtml(detail)}</strong></div>`;
}

function trendLine(history) {
  const rows = (history || []).filter((r) => r.typical_miss_pct != null);
  if (rows.length < 2) return '';
  return `<p class="admin-pricing-note">Typical miss by week: ${rows
    .map((r) => `${escapeHtml(String(r.report_date).slice(5))} ${escapeHtml(pct(r.typical_miss_pct))}`)
    .join(' · ')}</p>`;
}

/** Fold body for the accuracy report. `data` is the /pricing/accuracy payload. */
export function priceAccuracyHTML(data) {
  const report = data?.report;
  if (!report) {
    return `<div class="admin-empty-state"><strong>No accuracy report yet.</strong>
      <span>The first one is built on Sunday at 05:00 UTC, or run "Price accuracy check" from Jobs.</span></div>`;
  }
  const o = report.overall || {};
  const prev = report.previous?.overall || null;
  const delta = prev && prev.typical_miss_pct != null && o.typical_miss_pct != null
    ? Math.round((o.typical_miss_pct - prev.typical_miss_pct) * 10) / 10 : null;
  const flags = report.flags || [];
  const cs = report.collector_sales || {};
  const misses = report.biggest_misses || [];
  const segments = Object.entries(report.segments || {});
  return `
    <p class="admin-pricing-note">${escapeHtml(report.method || '')}</p>
    <div class="admin-pricing-state-list">
      <div><span>Report date</span><strong>${escapeHtml(report.report_date)}</strong></div>
      <div><span>Our values from</span><strong>${escapeHtml(report.snapshot_on_or_before || '')}</strong></div>
    </div>
    <div class="admin-pricing-metrics">
      ${metric('Typical miss', pct(o.typical_miss_pct),
        delta == null ? `${count(o.n)} sets checked` : `${delta > 0 ? '+' : ''}${delta} points vs last week · ${count(o.n)} sets`,
        o.typical_miss_pct == null ? 'neutral' : o.typical_miss_pct >= 25 ? 'danger' : o.typical_miss_pct >= 15 ? 'warn' : 'ok')}
      ${metric('Direction', signed(o.bias_pct), 'Plus = we price too high, minus = too low', biasTone(o.bias_pct))}
      ${metric('Close to the sale', pct(o.within_band_pct), 'Within -20% / +25% of the later sold price', 'neutral')}
      ${metric('Sale inside our range', pct(o.in_range_pct), `${count(o.n_with_range)} sets had a low-high range`, 'neutral')}
      ${metric('Collector sales', cs.n ? pct(cs.typical_miss_pct) : '–',
        cs.n ? `${count(cs.n)} real sales in the app, direction ${signed(cs.bias_pct)}` : 'No sales recorded in the app yet', 'neutral')}
    </div>
    ${trendLine(data.history)}
    <div class="admin-pricing-subsection">
      <div class="admin-pricing-subhead"><div><h3>Flags (${count(flags.length)})</h3><p>Kinds of sets we keep getting wrong, or that got worse in a week.</p></div></div>
      ${flags.length
        ? `<div class="admin-pricing-state-list">${flags.map((f) => `<div class="tone-warn"><span>${escapeHtml(f.segment)}</span><strong>${escapeHtml(f.detail)}</strong></div>`).join('')}</div>`
        : '<div class="admin-empty-state"><strong>Nothing flagged this week.</strong></div>'}
    </div>
    ${segments.map(([key, segs]) => `
      <details class="adm-fold">
        <summary><span><strong>${escapeHtml(SEGMENT_TITLES[key] || key)}</strong><small>Direction · typical miss · share close to the sale</small></span></summary>
        <div class="admin-pricing-state-list">${(segs || []).map(segmentRow).join('')}</div>
      </details>`).join('')}
    ${misses.length ? `
      <details class="adm-fold">
        <summary><span><strong>Biggest misses</strong><small>Sets whose value a month ago was furthest from 3+ later sales</small></span></summary>
        <div class="admin-pricing-state-list">${misses.map((m) => `
          <div><span>${escapeHtml(m.set_num)} ${escapeHtml(m.name || '')}</span>
          <strong>ours $${escapeHtml(String(m.our_value))} vs sold $${escapeHtml(String(m.sold))} (${escapeHtml(signed(m.miss_pct))}, ${escapeHtml(String(m.sales ?? '?'))} sales, ${escapeHtml(m.source)})</strong></div>`).join('')}
        </div>
      </details>` : ''}
    <p class="admin-pricing-note">${(report.limitations || []).map(escapeHtml).join(' ')}</p>`;
}
