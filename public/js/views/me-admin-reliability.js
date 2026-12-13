import { wireCalibration } from './me-calibration.js';
import { wireReceiptReview } from './me-receipts.js';
import { t } from '../lib/i18n.js';
import { api } from '../api.js';
import { escapeHtml as esc } from '../utils.js';

const reasons = {
  jump: 'Price doubled', drop: 'Price halved', inversion: 'Used above sealed',
  thin: '$500+ with thin or unknown volume', disagreement: 'Sources differ by 50% or more',
};
const labels = {
  volume: 'Volume', freshness: 'Freshness', agreement: 'Agreement',
  identity: 'Identity', condition: 'Condition', region: 'Market',
};
const perPage = 20;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const percent = (n, d) => d ? Math.round(1000 * n / d) / 10 + '%' : '—';
const tile = (value, label, detail) => `<div class="adm-tile"><strong>${esc(String(value))}</strong><span>${esc(label)}</span><small>${esc(detail)}</small></div>`;

function accuracyHTML(data) {
  if (!data) return 'Sale accuracy unavailable. Run the scan again to retry.';
  if (!data.ready) return 'Waiting for 20 dated sealed sales from at least five contributors.';
  return `<strong>${esc(t('admin.reviewError', { pct: Number(data.median_abs_error_pct) }))}</strong>
    <p>${esc(t('admin.reviewAccuracy', { hit: Number(data.within_10_pct), bias: Number(data.median_bias_pct), sales: Number(data.sales) }))}</p>`;
}

function summaryHTML(quotes, sets, accuracy) {
  let sealed = 0, stale = 0, alerts = 0, prior = 0, strong = 0, local = 0;
  const families = new Map();
  for (const q of quotes) {
    if (q.condition === 'new_sealed') sealed++;
    if (q.stale) stale++;
    if (q.flags.length) alerts++;
    if (q.previous) prior++;
    if (q.score >= 70) strong++;
    if (q.factors.region) local++;
    for (const s of q.sources) {
      const row = families.get(s.family) || { seen: 0, ready: 0, compared: 0, conflict: 0 };
      row.seen++;
      if (s.fresh && s.verified && s.exact) {
        row.ready++;
        if (q.spread != null) row.compared++;
        if (q.flags.includes('disagreement')) row.conflict++;
      }
      families.set(s.family, row);
    }
  }
  return `<div class="adm-tiles adm-tiles-2">
    ${tile(percent(sealed, sets), 'Sealed coverage', sealed + ' of ' + sets + ' sets')}
    ${tile(percent(quotes.length - sealed, sets), 'Used coverage', (quotes.length - sealed) + ' of ' + sets + ' sets')}
    ${tile(alerts, 'Flagged quotes', prior + ' with prior snapshots')}
    ${tile(stale, 'Stale or undated', '30-day maximum age')}
    ${tile(strong, 'Strong support', 'Score of 70 or more')}
    ${tile(local, 'Regional support', '5+ sellers · sealed only')}
  </div>
  <div class="adm-h"><h3>Pre-sale accuracy</h3><span>All markets · 365 days</span></div>
  <div class="adm-card">${accuracyHTML(accuracy)}
    <p class="adm-note">Latest 20,000 eligible opt-in sealed sales, compared with valuations recorded 1–14 days earlier. This measures the existing valuation engine.</p>
  </div>
  <div class="adm-h"><h3>Sold evidence</h3><span>By source family</span></div>
  <div class="adm-card adm-list">${[...families].map(([name, row]) => `<div class="adm-item"><div>
    <strong>${esc(name)}</strong> · ${percent(row.ready, row.seen)} usable
    <div class="adm-muted">${esc(t('admin.reviewSource', { usable: row.ready, seen: row.seen, conflicts: row.conflict, pairs: row.compared }))}</div>
  </div></div>`).join('') || 'No sold evidence in the scanned quotes.'}</div>`;
}

function quoteHTML(q) {
  const title = q.flags.map(f => reasons[f]).join(' · ') || (q.stale ? 'Stale or undated' : 'No alerts');
  const volume = q.volume ? q.volume + (q.proxy ? ' reported annual units across grades' : ' opted-in sealed sales') : 'Volume unknown';
  return `<details class="adm-fold">
    <summary><span><strong>${esc(q.set_num)} · ${esc(q.name)}</strong>
      <small>${q.condition === 'new_sealed' ? 'Sealed' : 'Used'} · ${usd.format(q.price)} · Score ${Number(q.score)}/100</small>
      <small>${esc(title)}</small></span></summary>
    <div class="adm-muted">
      <p>${esc(volume)} · ${q.age == null ? 'Date unknown' : Number(q.age) + ' days since update'}${q.stale ? ' · Check freshness' : ''}</p>
      ${q.previous ? `<p>Previous ${usd.format(q.previous)} · ${esc(q.previous_date)}</p>` : ''}
      ${q.sealed ? `<p>Sealed ${usd.format(q.sealed)}</p>` : ''}
      ${q.sources.map(s => `<p>${esc(s.family)} · ${usd.format(s.value)} · ${s.verified ? 'verified' : 'identity uncertain'} · ${s.exact ? 'grade matched' : 'grade uncertain'} · ${s.fresh ? 'fresh' : 'stale or undated'}</p>`).join('') || '<p>No sold source</p>'}
      <p>${Object.entries(labels).map(([k, label]) => label + ' +' + Number(q.factors[k])).join(' · ')}</p>
      ${Object.values(q.factors).reduce((a,b) => a+b, 0) > q.score ? '<p>Score capped for limited or conflicting evidence.</p>' : ''}
      <a class="btn-secondary" href="#/set/${encodeURIComponent(q.set_num)}">Open set</a>
    </div>
  </details>`;
}

export function wireReliability(panel) {
  panel.innerHTML = `<div class="adm-h"><h3>Pricing confidence 2.0</h3><span>Read-only catalog scan</span></div>
    <div class="adm-card">
      <p class="adm-note">Review stored valuations across the catalog. Scores measure support for each quote. The scan leaves prices unchanged.</p>
      <div class="review-controls">
        <label>Market <select data-market>${['US','FR','GB','DE','CA','AU','NL'].map(m => `<option>${m}</option>`).join('')}</select></label>
        <button type="button" class="btn-secondary" data-scan>Scan catalog</button>
      </div>
      <p role="status" class="adm-note" data-progress></p>
    </div>
    <div data-receipt-review></div>
    <div data-calibration></div>
    <div data-summary></div>
    <div data-queue hidden>
      <div class="adm-h"><h3>Review quotes</h3><span data-count></span></div>
      <div class="review-controls">
        <select aria-label="Review filter" data-filter>
          <option value="flagged">All alerts</option>
          ${Object.entries(reasons).map(([key, text]) => `<option value="${key}">${esc(text)}</option>`).join('')}
          <option value="stale">Stale or undated</option><option value="all">All quotes</option>
        </select>
        <input type="search" data-search aria-label="Find a set" placeholder="Set number or name">
      </div>
      <div data-rows></div>
      <div class="review-controls"><button type="button" class="btn-secondary" data-prev>Previous</button>
        <button type="button" class="btn-secondary" data-next>Next</button></div>
    </div>`;
  const el = key => panel.querySelector('[data-' + key + ']');
  wireReceiptReview(el('receipt-review'));
  wireCalibration(el('calibration'));
  el('receipt-review').addEventListener('bv:receipt-reviewed', () => {
    el('calibration').querySelector('details').open = false;
  });
  const scan = el('scan'), market = el('market'), status = el('progress');
  let quotes = [], page = 0, controller;
  function showPage() {
    const filter = el('filter').value;
    const search = el('search').value.toLowerCase().trim();
    const rows = quotes.filter(q => (filter === 'all' || (filter === 'flagged' && q.flags.length) ||
      (filter === 'stale' && q.stale) || q.flags.includes(filter)) &&
      (!search || (q.set_num + ' ' + q.name).toLowerCase().includes(search)));
    const start = page * perPage;
    el('count').textContent = rows.length ? `${start + 1}–${Math.min(start + perPage, rows.length)} of ${rows.length}` : '0 results';
    el('rows').innerHTML = rows.slice(start, start + perPage).map(quoteHTML).join('') || '<p>No matching quotes.</p>';
    el('prev').disabled = page === 0;
    el('next').disabled = start + perPage >= rows.length;
  }
  el('prev').onclick = () => { page--; showPage(); };
  el('next').onclick = () => { page++; showPage(); };
  el('filter').onchange = el('search').oninput = () => { page = 0; showPage(); };
  market.onchange = () => {
    el('summary').replaceChildren();
    el('queue').hidden = true;
    quotes = [];
    status.textContent = 'Scan to review this market.';
  };
  scan.onclick = async () => {
    if (controller) { controller.abort(); return; }
    controller = new AbortController();
    const { signal } = controller;
    market.disabled = true;
    scan.textContent = 'Cancel';
    el('summary').replaceChildren();
    el('queue').hidden = true;
    status.textContent = 'Scanning catalog…';
    quotes = [];
    let sets = 0, after = '';
    try {
      const accuracy = api('/api/sales/value-check', { signal }).catch(() => null);
      do {
        const params = new URLSearchParams({ market: market.value, after });
        const data = await api('/api/admin/pricing/reliability?' + params, { signal });
        if (!panel.isConnected || signal.aborted) throw new Error('Stopped');
        if (!Array.isArray(data?.quotes) || !Number.isInteger(data.sets) ||
            (data.next !== null && (typeof data.next !== 'string' || data.next <= after))) throw new Error('Invalid page');
        sets += data.sets;
        quotes.push(...data.quotes);
        after = data.next;
        status.textContent = t('admin.reviewProgress', { sets });
      } while (after);
      const measured = await accuracy;
      if (signal.aborted) throw new Error('Stopped');
      quotes.sort((a, b) => b.flags.length - a.flags.length || b.price - a.price);
      status.textContent = t('admin.reviewComplete', { sets, quotes: quotes.length, market: market.value });
      el('summary').innerHTML = summaryHTML(quotes, sets, measured);
      page = 0;
      showPage();
      el('queue').hidden = !quotes.length;
    } catch {
      quotes = [];
      el('summary').replaceChildren();
      status.textContent = signal.aborted ? 'Scan cancelled.' : 'Scan incomplete. Run the scan again to retry.';
      controller.abort();
    } finally {
      controller = null;
      market.disabled = false;
      scan.textContent = 'Scan catalog';
    }
  };
}
