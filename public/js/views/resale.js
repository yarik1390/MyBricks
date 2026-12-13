import { capturedMoneyContext, escapeHtml as esc, fmtMoneyIn } from '../utils.js';
import { t, intlLocale } from '../lib/i18n.js';
import { localMoneyToUsd, parseStrictMoneyInput } from '../lib/money-input.js';
import { resaleInventory, resaleScope, resaleScenario } from '../lib/resale.js';
import { icon, sectionTitle } from '../ui/kit.js';

const tr = (key, vars) => esc(t('resale.' + key, vars));
const line = (key, value, cls = '') => `<div class="resale-line ${cls}"><span>${tr(key)}</span><b class="bv-num">${esc(value)}</b></div>`;
const destination = id => '#/set/' + encodeURIComponent(id);

// The calculator owns only this mounted view. Range changes can reattach the
// same element without saving fees, filters or private values to device storage.
export function resalePanel(items, totals) {
  const panel = document.createElement('section');
  panel.className = 'insights-cell resale';
  panel.id = 'resalePanel';
  panel.setAttribute('aria-labelledby', 'resaleTitle');
  const inventory = resaleInventory(items);
  const all = resaleScope(inventory.rows);
  const ctx = capturedMoneyContext();
  const money = n => fmtMoneyIn(n * ctx.rate, ctx.currency);
  const percent = new Intl.NumberFormat(intlLocale(), { style: 'percent', maximumFractionDigits: 1 });
  const pct = n => percent.format(n / 100);
  const partial = totals.matchedUnits !== totals.holdings;

  const overview = all.units ? `<div class="resale-grid">
    <div>
      <div class="resale-line"><strong>${tr('largest')}</strong><b class="bv-num" data-concentration>${pct(all.concentration)}</b></div>
      <div class="resale-track" aria-hidden="true">${all.largest.map(r => `<i style="width:${r.share}%"></i>`).join('')}</div>
      <p class="insights-note">${tr('share')}</p>
      ${all.largest.map(r => `<a class="resale-link" href="${destination(r.id)}">
        <span>${esc(r.name)}</span><b class="bv-num">${pct(r.share)}</b></a>`).join('')}
    </div>
    <div>
      ${line('coverage', all.matchedUnits + ' / ' + all.units)}
      ${all.proxyValue ? line('proxy', pct(all.proxyValue / all.value * 100)) : ''}
      ${all.skipped ? `<p class="insights-note">${tr('skipped',{count:all.skipped})}</p>` : ''}
      ${all.gaps.length ? `<h3>${tr('gaps')}</h3>${all.gaps.map(r => `<a class="resale-link" data-gap href="${destination(r.id)}/${r.tracked ? 'passport' : 'edit'}" aria-label="${tr('edit',{name:r.name})}">
        <span>${esc(r.name)}</span>${icon('chev',{size:18})}</a>`).join('')}` : ''}
    </div>
  </div>` : `<p>${tr('none')}</p>`;

  panel.innerHTML = `${sectionTitle(t('resale.title'), { id: 'resaleTitle' })}
    <div class="bv-card">
      ${overview}
      ${partial ? `<p class="insights-note">${tr('partial')}</p>` : ''}
      <p class="insights-note">${tr('limits')}</p>
      ${all.units ? `<details>
        <summary>${tr('sim')}${icon('chev',{size:20})}</summary>
        ${ctx.fallback ? `<p class="insights-note">${tr('fallback')}</p>` : ''}
        <div class="resale-grid">
          <div class="resale-controls">
            <label>${tr('scope')}<select data-theme-filter>
              <option value="">${tr('all')}</option>
              ${inventory.themes.map((name,i) => `<option value="${i}">${name ? esc(name) : tr('unknown')}</option>`).join('')}
            </select></label>
            ${all.proxyValue ? `<label class="resale-check"><input type="checkbox" data-include checked>${tr('include')}</label>` : ''}
            <label><span class="resale-line">${tr('price')}<b class="bv-num" data-change-label></b></span>
              <input type="range" min="-50" max="50" step="1" value="0" data-change aria-label="${tr('price')}">
            </label>
            <div class="resale-costs">
              <label>${tr('fee')}<input type="text" inputmode="decimal" autocomplete="off" placeholder="0" maxlength="6" data-fee></label>
              <label>${tr('shipping', { currency: ctx.currency })}<input type="text" inputmode="decimal" autocomplete="off" placeholder="0" maxlength="12" data-shipping></label>
            </div>
            <button type="button" class="bv-btn bv-btn--outline" data-reset>${tr('reset')}</button>
          </div>
          <div class="resale-results" role="status" aria-atomic="true"></div>
        </div>
        <p class="insights-note">${tr('note')}</p>
      </details>` : ''}
    </div>`;
  if (!all.units) return panel;
  const control = key => panel.querySelector('[data-' + key + ']');
  const theme = control('theme-filter'), include = control('include'), change = control('change');
  const fee = control('fee'), shipping = control('shipping'), results = panel.querySelector('.resale-results');
  let scope = all;
  function refreshScope() {
    scope = resaleScope(inventory.rows, {
      theme: theme.value === '' ? null : inventory.themes[Number(theme.value)],
      includeProxies: include?.checked ?? true,
    });
    calculate();
  }
  function calculate() {
    const shift = Number(change.value);
    const label = (shift > 0 ? '+' : '') + pct(shift);
    control('change-label').textContent = label;
    change.setAttribute('aria-valuetext', label);
    const rate = parseStrictMoneyInput(fee.value);
    const cost = localMoneyToUsd(shipping.value, ctx);
    const validFee = rate.valid && (rate.value ?? 0) < 100 && !/[.,]\d{3}/.test(fee.value);
    const validCost = cost.valid && !/[.,]\d{3}/.test(shipping.value);
    fee.setAttribute('aria-invalid', String(!validFee));
    shipping.setAttribute('aria-invalid', String(!validCost));
    if (!validFee || !validCost) {
      results.innerHTML = `<p>${tr(!validFee ? 'badFee' : 'badShip')}</p>`;
      return;
    }
    const result = resaleScenario(scope, { change: shift, fee: rate.value ?? 0, shipping: cost.usd ?? 0 });
    if (!result) { results.innerHTML = `<p>${tr('none')}</p>`; return; }
    const tone = result.gain > 0.005 ? 'bv-up' : result.gain < -0.005 ? 'bv-down' : '';
    results.innerHTML = `<h3>${tr('units', { count: scope.units })}</h3>
      ${line('value', money(scope.value))}
      ${line('gross', money(result.gross))}
      ${line('fees', money(result.fees ? -result.fees : 0))}
      ${line('postage', money(result.postage ? -result.postage : 0))}
      ${line('net', money(result.net), 'resale-net')}
      <h3>${tr('matched', { known: scope.matchedUnits, total: scope.units })}</h3>
      ${result.gain == null ? `<p>${tr('needCost')}</p>` : `
        ${scope.matchedUnits !== scope.units ? line('matchedNet', money(result.matchedNet)) : ''}
        ${line('paid', money(scope.paid))}
        ${line('gain', money(result.gain), 'resale-gain ' + tone)}
        ${line('roi', result.roi == null ? '—' : pct(result.roi))}
        ${line('breakEven', money(result.breakEven), 'resale-break')}`}`;
  }
  theme.onchange = refreshScope;
  if (include) include.onchange = refreshScope;
  for (const field of [change, fee, shipping]) field.oninput = calculate;
  control('reset').onclick = () => {
    theme.value = fee.value = shipping.value = '';
    change.value = '0';
    if (include) include.checked = true;
    refreshScope();
  };
  calculate();
  return panel;
}
