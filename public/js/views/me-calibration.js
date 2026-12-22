import { api } from '../api.js';
import { escapeHtml as esc } from '../utils.js';
import { disclosure } from './me-receipts.js';

const reasons = {
  sample: 'Need 200 matched sales with enough distinct sellers and set families.',
  prospective: 'The comparison still includes dates before the experiment began.',
  fx: 'Some receipts lack a usable historical exchange rate.',
  coverage: 'Match at least 80% of verified sales and find an older quote for half the matches.',
  breadth: 'Both conditions and each matched market need enough evidence.',
  concentration: 'One seller or set family accounts for more than 20% of matches.',
  repeat: 'Both periods need at least 50 matches and repeatable gains.',
  gain: 'Overall improvement falls short of the target.',
  regression: 'A supported group got worse or developed a new bias.',
};
const pct = n => Number(n).toFixed(1) + '%';
const number = (value, label) => `<div class="adm-tile"><strong>${Number(value)}</strong><span>${label}</span></div>`;
const flag = f => f === 'high' ? 'Usually high' : f === 'low' ? 'Usually low' : 'No flag';

function comparison(group, label) {
  const { baseline, shadow, sales } = group;
  const line = (name, field) => `<tr><th scope="row">${name}</th><td>${pct(baseline[field])}</td><td>${pct(shadow[field])}</td></tr>`;
  return `<table class="cal-pair">
    <caption>${esc(label)} <span>· ${Number(sales)} sales</span></caption>
    <thead><tr><th scope="col">Metric</th><th scope="col">Original</th><th scope="col">Shadow</th></tr></thead>
    <tbody>
      ${line('Median error', 'median')}
      ${line('90th percentile', 'p90')}
      ${line('Within 10%', 'within10')}
      ${line('Signed bias', 'bias')}
      <tr><th scope="row">Bias signal</th><td>${flag(baseline.flag)}</td><td>${flag(shadow.flag)}</td></tr>
    </tbody>
  </table>`;
}

function reportHTML(data) {
  if (data.overflow) return '<p role="alert">Too many receipts for one analysis. No partial scores or pricing changes.</p>';
  const { verified, matched, anchored, excluded, overall, blockers } = data;
  const ready = data.decision === 'independent_review' && blockers.length === 0;
  return `<div class="cal-verdict">
      <strong>${ready ? 'Ready for independent review' : 'Hold current prices'}</strong>
      <span>${esc(data.start)} – ${esc(data.end)} UTC</span>
    </div>
    <p class="adm-note">Private research only. No prices change and no sales enter the independent pilot.</p>
    <div class="adm-tiles">
      ${number(verified, 'Verified')}${number(matched, 'Matched')}${number(anchored, 'Older quote')}
    </div>
    ${verified ? `<details class="cal-notes">
      <summary><span>Excluded sales</span> · ${verified - matched}</summary>
      <ul><li><span>Missing or stale quote</span> · ${Number(excluded.quote)}</li>
      <li><span>Missing currency rate</span> · ${Number(excluded.fx)}</li><li><span>Invalid details</span> · ${Number(excluded.invalid)}</li></ul>
    </details>` : '<p>No eligible verified receipts in these 70 complete days. Today’s sales enter tomorrow.</p>'}
    ${excluded.fx ? '<p role="status">Currency history is incomplete. Sales without a dated rate are excluded.</p>' : ''}
    ${overall ? `${comparison(overall, 'All matched sales')}
      <p class="adm-note">Lower absolute errors are better. Positive bias means the quote was high. A higher share within 10% is better.</p>
      <label>Break down results by
        <select data-slice>
          <option value="period">Period</option><option value="condition">Condition</option>
          <option value="market">Market</option><option value="theme">Theme</option>
          <option value="band">Original price in USD</option>
        </select>
      </label>
      <div data-breakdown aria-live="polite"></div>`
      : '<p>Scores need 20 matches, five sellers and five set families. Sparse groups stay hidden.</p>'}
    ${blockers.length ? `<details class="cal-notes" ${overall ? 'open' : ''}><summary>Why the experiment is on hold</summary>
      <ul>${blockers.map(code => `<li>${esc(reasons[code] || 'More evidence required.')}</li>`).join('')}</ul></details>` : ''}
    <details class="cal-notes"><summary>How the comparison works</summary>
      <p>The original is the same set and grade quoted 1–14 days before sale. The shadow price moves a quarter of the way toward a quote 7–28 days older, capped at 10%. Without that older quote it stays unchanged.</p>
      <p>Each receipt counts once. We compare the item subtotal per unit in USD using historical ECB reference rates for other currencies. Sales use the latest available rate on or before the sale, up to seven days earlier.</p>
      <p>A bias signal needs at least 10% median signed error with two thirds of quotes on the same side. Groups need 20 sales, five sellers and five set families.</p>
      <p>To merit independent review, median absolute error must fall by two percentage points or more, the 90th percentile must improve and the share within 10% must hold or rise, overall and in both periods.</p>
    </details>`;
}

export function wireCalibration(panel) {
  disclosure(panel, 'Receipt accuracy and shadow prices', async (body, show, valid) => {
    const data = await api('/api/admin/pricing/receipt-calibration', { retry: false });
    if (!valid()) return;
    body.innerHTML = reportHTML(data) + '<button type="button" class="btn-secondary" data-refresh>Refresh comparison</button>';
    body.querySelector('[data-refresh]').onclick = () => show();
    const slice = body.querySelector('[data-slice]');
    if (!slice) return;
    slice.onchange = () => {
      const group = data.groups[slice.value];
      body.querySelector('[data-breakdown]').innerHTML = `
        ${slice.value === 'period' ? `<p class="adm-note">Recent period begins <time>${esc(data.split)}</time></p>` : ''}
        ${group.visible.map(r => comparison(r, r.label)).join('')}
        ${group.suppressed ? '<p class="adm-note">Groups with limited evidence are hidden.</p>' : ''}`;
    };
    slice.onchange();
  });
}
