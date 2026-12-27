import { $, $$, haptic, escapeHtml, fmtMoney, parseMarkdown, toast, advisorEnabled } from '../utils.js';
import { state } from '../state.js';
import { api } from '../api.js';
import { I } from '../icons.js';
import { isLocalAiSupported, createLocalAiSession, getLocalAiAvailability, checkGemma3Downloaded, runLocalTextInference } from '../lib/local-ai.js';
import { displayValueOf, withDisplayValue } from '../lib/pure.js';
import { holdingValue } from '../ui/vault-ui.js';
import { t, tPlural } from '../lib/i18n.js';
import { topbar, iconBtn, icon, btn, emptyState, sheetBody, row } from '../ui/kit.js';
import { showSheet, hideSheet } from './sheet.js';
import { getProviderCredential } from '../lib/provider-credentials.js';
import { runCancellableAdvisorInference } from '../lib/advisor-local-ai.js';

let _activeReader = null;
let _activeStreamController = null;
export function cancelActiveStream() {
  _activeStreamController?.abort();
  _activeStreamController = null;
  if (_activeReader) { _activeReader.cancel().catch(() => {}); _activeReader = null; }
}

// Suggested questions (keys under bvCommunity). The first two sit above the
// input like the design; all four show on an empty conversation.
const ADVISOR_PROMPTS = ['bvCommunity.advPromptRetiring', 'bvCommunity.advPromptBuy', 'bvCommunity.advPromptSell', 'bvCommunity.advPromptTheme'];

const onAdvisor = () => location.hash.split('?')[0] === '#/advisor';

// 2026 redesign: the advisor is a full-screen page (#/advisor). Every old
// entry point (the FAB, "Ask your advisor" links) still calls toggleAdvisor(),
// which now simply navigates there.
export async function toggleAdvisor() {
  const drawer = document.getElementById("advisorDrawer");
  if (drawer?.classList.contains("open")) {
    cancelActiveStream();
    drawer.classList.remove("open");
    document.body.classList.remove("advisor-open");
    document.body.style.overflow = "";
  }
  if (!onAdvisor()) { haptic("medium"); location.hash = "#/advisor"; }
}

function engineLabel() {
  return t(localStorage.getItem('bv_ai_engine') === 'local' ? 'bvCommunity.advSubLocal' : 'bvCommunity.advSubCloud');
}

function readHistory() {
  try { return JSON.parse(localStorage.getItem('bv_chat') || '[]'); } catch { return []; }
}

async function ensurePortfolio() {
  if (state.portfolio) return;
  try {
    state.portfolio = await api("/api/collection");
  } catch {
    state.portfolio = { items: [], total_value: 0, total_paid: 0, count: 0 };
  }
  const [hist, wl] = await Promise.all([
    api("/api/collection/history?days=365").catch(() => null),
    api("/api/wishlist").catch(() => null),
  ]);
  if (hist) state.portfolioHistory = hist.snapshots || [];
  if (wl) { state.wishlist = wl.wishlist || []; state.wishlistAlerts = wl.unread_alerts || []; }
}

function healthCardHTML() {
  const h = portfolioHealth(state.portfolio?.items || []);
  if (!h) return '';
  return `<div class="chat-msg ai bv-adv__health" id="advHealth">
    <span class="bv-adv__score"><span class="bv-adv__scorenum">${h.score}</span><span class="bv-adv__scoretext"><span class="bv-adv__scoretitle">${escapeHtml(t('bvCommunity.advHealth'))}</span><span class="bv-adv__scoresub">${escapeHtml(t('bvCommunity.advOutOf'))}</span></span></span>
    <span>${escapeHtml(h.text)}</span>
  </div>`;
}

function chipsHTML(prompts) {
  return prompts.map(k => `<button type="button" class="bv-chip bv-adv__prompt" data-prompt="${escapeHtml(k)}"><span>${escapeHtml(t(k))}</span></button>`).join('');
}

export async function renderAdvisorPage() {
  const root = $("#root");
  if (!root) return;
  if (!advisorEnabled()) {
    root.innerHTML = `<main class="bv-page bv-advoff">${topbar({ title: t('bvCommunity.advTitle'), back: 'history' })}${emptyState({ icon: 'chat', title: t('bvCommunity.advOffTitle'), body: t('bvCommunity.advOffBody'), actionsHtml: btn(t('bvCommunity.advTurnOn'), { id: 'advTurnOn' }) })}</main>`;
    $('#advTurnOn')?.addEventListener('click', () => { localStorage.setItem('bv_advisor', 'on'); renderAdvisorPage(); });
    return;
  }
  root.innerHTML = `<main class="bv-adv" id="advisorPage"><div class="bv-adv__top">${topbar({ title: t('bvCommunity.advTitle'), sub: engineLabel(), back: 'history' })}</div><div class="bv-adv__scroll" aria-busy="true"><div class="bv-skel" style="height:96px;border-radius:18px;margin:8px 16px"></div></div></main>`;
  await ensurePortfolio();
  if (!onAdvisor()) return;

  const chatHistory = readHistory();
  const savedKey = getProviderCredential('gemini') || getProviderCredential('openai');
  const keyTip = !savedKey && !chatHistory.length && localStorage.getItem('bv_ai_engine') !== 'local'
    ? `<div class="bv-adv__tip chat-gemini-card">${icon('flash', { size: 18 })}<span>${escapeHtml(t('bvCommunity.advKeyTip'))} <a href="#/me/integrations">${escapeHtml(t('bvCommunity.advKeyLink'))}</a></span></div>`
    : '';
  root.innerHTML = `<main class="bv-adv" id="advisorPage">
    <div class="bv-adv__top" id="advisorTopbar">${topbar({ title: t('bvCommunity.advTitle'), sub: engineLabel(), back: 'history', actionsHtml: iconBtn({ icon: 'more', label: t('bvCommunity.advMenu'), id: 'advMenu' }) })}</div>
    <div class="bv-adv__scroll" id="chatHistory" role="log" aria-live="polite" aria-label="${escapeHtml(t('bvCommunity.advConversation'))}">
      ${healthCardHTML()}
      ${keyTip}
      ${chatHistory.length === 0 ? `<div class="bv-adv__starters" id="chatSuggestions"><span class="bv-adv__hint">${escapeHtml(t('bvCommunity.advAsk'))}</span><div class="bv-adv__chips bv-adv__chips--wrap">${chipsHTML(ADVISOR_PROMPTS)}</div></div>`
        : chatHistory.map(m => `<div class="chat-msg ${m.role === "user" ? "user" : "ai"}">${m.role === "ai" ? parseMarkdown(m.content) : escapeHtml(m.content)}</div>`).join("")}
    </div>
    <div class="bv-adv__bar" id="chatInputRow">
      ${chatHistory.length ? `<div class="bv-adv__chips">${chipsHTML(ADVISOR_PROMPTS.slice(0, 2))}</div>` : ''}
      <div class="bv-adv__compose">
        <textarea class="bv-adv__input" id="chatInput" aria-label="${escapeHtml(t('bvCommunity.advInputLabel'))}" placeholder="${escapeHtml(t('bvCommunity.advPlaceholder'))}" rows="1"></textarea>
        <button type="button" class="bv-adv__send" id="chatSend" aria-label="${escapeHtml(t('bvCommunity.advSend'))}">${icon('send', { size: 22 })}</button>
      </div>
      <p class="bv-adv__note">${escapeHtml(t('bvCommunity.advDisclaimer'))}</p>
    </div>
  </main>`;

  $("#advMenu")?.addEventListener("click", openAdvisorMenu);
  $$("[data-prompt]").forEach(chip => {
    chip.addEventListener("click", () => sendAdvisorMessage(t(chip.dataset.prompt)));
  });

  const input = document.getElementById("chatInput");
  const sendBtn = document.getElementById("chatSend");
  const submit = () => {
    const q = input?.value.trim();
    if (q) { input.value = ""; input.style.height = "auto"; sendAdvisorMessage(q); }
  };
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
  });
  input?.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 120) + "px";
  });
  sendBtn?.addEventListener("click", submit);

  const hist = document.getElementById("chatHistory");
  if (hist) hist.scrollTop = hist.scrollHeight;
}

function openAdvisorMenu() {
  haptic("light");
  const has = readHistory().length > 0;
  showSheet(sheetBody({
    title: t('bvCommunity.advTitle'),
    id: 'advisorMenuSheet',
    inner: `<div class="bv-group__box">
      ${row({ icon: 'trend', title: t('bvCommunity.advReport'), sub: t('bvCommunity.advReportSub'), id: 'advReport' })}
      ${row({ icon: 'sparkle', title: t('bvCommunity.advSettings'), sub: engineLabel(), href: '#/me/integrations', id: 'advSettings' })}
      ${row({ icon: 'chat', title: t('bvCommunity.advShareSetting'), sub: t(readShareChoice() === '1' ? 'bvCommunity.advShareOn' : 'bvCommunity.advShareOff'), id: 'advShare', chevron: false })}
      ${has ? row({ icon: 'trash', title: t('bvCommunity.advClear'), id: 'clearChat', danger: true, chevron: false }) : ''}
    </div>`,
  }));
  $('#advShare')?.addEventListener('click', () => {
    const on = readShareChoice() !== '1';
    saveShareChoice(on);
    // Turning sharing off withdraws consent: erase the chats already shared.
    if (!on) api('/api/advisor/feedback/shared', { method: 'DELETE' }).catch(() => {});
    const sub = $('#advShare .bv-row__sub');
    if (sub) sub.textContent = t(on ? 'bvCommunity.advShareOn' : 'bvCommunity.advShareOff');
    toast(t(on ? 'bvCommunity.advShareOn' : 'bvCommunity.advShareOff'));
  });
  $('#advSettings')?.addEventListener('click', () => hideSheet());
  $('#advReport')?.addEventListener('click', () => {
    showSheet(sheetBody({ title: t('bvCommunity.advReport'), id: 'advisorReportSheet', inner: `<div class="bv-adv__report" id="analystArea">${localAnalystHTML()}</div>` }));
  });
  $('#clearChat')?.addEventListener('click', () => { hideSheet(); clearAdvisorHistory(); });
}

/**
 * Portfolio health (10–100) and a one-line reading, from the same rules the
 * local report uses: theme spread, completeness and return on what was paid.
 */
export function portfolioHealth(items) {
  if (!items?.length) return null;
  let score = 70;
  const themeValues = {};
  const themeCounts = {};
  let totalValue = 0, totalSets = 0, completeCount = 0, totalPaid = 0, maxThemeCount = 0;
  for (const i of items) {
    const th = i.theme || 'Other';
    const qty = i.quantity || 1;
    const value = Number(displayValueOf(i)) || 0;
    themeCounts[th] = (themeCounts[th] || 0) + qty;
    themeValues[th] = (themeValues[th] || 0) + value * qty;
    totalValue += value * qty;
    totalSets += qty;
    totalPaid += (Number(i.purchase_price) || 0) * qty;
    if (i.is_complete !== 0) completeCount += qty;
    if (themeCounts[th] > maxThemeCount) maxThemeCount = themeCounts[th];
  }
  const uniqueThemes = Object.keys(themeCounts).length;
  if (uniqueThemes >= 5) score += 10;
  else if (uniqueThemes === 1) score -= 15;
  const primaryThemeRatio = maxThemeCount / totalSets;
  if (primaryThemeRatio > 0.6) score -= 15;
  else if (primaryThemeRatio < 0.3) score += 5;
  score += Math.round((completeCount / totalSets - 0.8) * 50);
  const roi = totalPaid > 0 ? (totalValue - totalPaid) / totalPaid : null;
  if (roi != null) {
    if (roi > 0.5) score += 15;
    else if (roi > 0.2) score += 8;
    else if (roi < 0) score -= 20;
  }
  const healthScore = Math.max(10, Math.min(100, Math.round(score)));
  const [topTheme, topValue] = Object.entries(themeValues).sort((a, b) => b[1] - a[1])[0] || ['', 0];
  const topPct = totalValue > 0 ? Math.round((topValue / totalValue) * 100) : 0;
  // Keyed off the return on what was paid: strong, underwater or steady.
  const leadKey = roi == null ? '' : (roi - 0.2 > 0 ? 'bvCommunity.advLeadGains' : Math.sign(roi) === -1 ? 'bvCommunity.advLeadDown' : 'bvCommunity.advLeadSteady');
  const lead = leadKey ? t(leadKey) : '';
  const body = topPct > 50 && uniqueThemes > 1
    ? t('bvCommunity.advConcentrated', { pct: topPct, theme: topTheme })
    : uniqueThemes === 1
      ? t('bvCommunity.advOneTheme', { theme: topTheme })
      : healthScore >= 80 ? t('bvCommunity.advHealthy') : t('bvCommunity.advRoom');
  return { score: healthScore, text: [lead, body].filter(Boolean).join(' '), topTheme, topPct, themes: uniqueThemes };
}

function localAnalystHTML() {
  const p = state.portfolio;
  const items = p?.items || [];
  if (!items.length) {
    return `<div style="text-align:center;color:var(--ink-mute);padding:40px 20px;font-size:14px;">
      <div class="u-center" style="margin-bottom:8px;color:var(--ink-mute);">${I.trend({w:24,h:24})}</div>
      Add items to your vault to generate a local portfolio analysis report.
    </div>`;
  }

  let score = 70; 
  
  const themeCounts = {};
  const themeValues = {};
  let maxThemeCount = 0;
  let totalValue = 0;
  let totalSets = 0;
  let completeCount = 0;
  let totalPaid = 0;
  let retiredValue = 0;
  let retiredCount = 0;

  const itemValue = (item) => {
    const base = displayValueOf(item);
    if (!String(item?.condition || '').startsWith('used')) return base;
    return Number(item.ebay_used_value) || Number(item.used_value) || base;
  };

  items.forEach(i => {
    const t = i.theme || 'Other';
    const qty = i.quantity || 1;
    const value = itemValue(i);
    themeCounts[t] = (themeCounts[t] || 0) + qty;
    themeValues[t] = (themeValues[t] || 0) + value * qty;
    totalValue += value * qty;
    totalSets += qty;
    totalPaid += (Number(i.purchase_price) || 0) * qty;
    if (i.is_complete !== 0) completeCount += qty;
    if (i.retired === 1 || i.retired === true) {
      retiredValue += value * qty;
      retiredCount += qty;
    }
    if (themeCounts[t] > maxThemeCount) maxThemeCount = themeCounts[t];
  });

  const uniqueThemes = Object.keys(themeCounts).length;
  if (uniqueThemes >= 5) score += 10;
  else if (uniqueThemes === 1) score -= 15;
  
  const primaryThemeRatio = maxThemeCount / totalSets;
  if (primaryThemeRatio > 0.6) score -= 15;
  else if (primaryThemeRatio < 0.3) score += 5;

  const completeRatio = completeCount / totalSets;
  score += Math.round((completeRatio - 0.8) * 50);

  let overallRoi = 0;
  if (totalPaid > 0) {
    overallRoi = (totalValue - totalPaid) / totalPaid;
    if (overallRoi > 0.5) score += 15;
    else if (overallRoi > 0.2) score += 8;
    else if (overallRoi < 0) score -= 20;
  }

  const healthScore = Math.max(10, Math.min(100, Math.round(score)));
  const healthColor = healthScore >= 80 ? 'var(--up)' : healthScore >= 50 ? 'var(--bv-yellow)' : 'var(--bv-red)';
  let healthStatusText = "Your vault is well-diversified and in excellent condition.";
  if (healthScore < 50) healthStatusText = "High theme concentration or missing parts detected. Consider diversifying.";
  else if (healthScore < 70) healthStatusText = "Decent health, but room to improve on theme diversification or set completeness.";

  const themeSummaries = Object.keys(themeCounts).map(theme => {
    const val = themeValues[theme];
    const pctVal = totalValue > 0 ? (val / totalValue) * 100 : 0;
    const count = themeCounts[theme];
    const pctCount = totalSets > 0 ? (count / totalSets) * 100 : 0;
    return { theme, val, pctVal, count, pctCount };
  }).sort((a, b) => b.val - a.val);

  let diversificationWarning = '';
  const primaryTheme = themeSummaries[0];
  if (primaryTheme && primaryTheme.pctVal > 50) {
    diversificationWarning = `
      <div style="background:rgba(229, 57, 53, 0.08);border-left:4px solid var(--bv-red);padding:10px 14px;font-size:12px;color:var(--ink);border-radius:0 var(--r-2) var(--r-2) 0;margin-bottom:14px;line-height:1.45;">
        <strong class="u-row u-gap-1">${I.alert({w:13,h:13})} Theme Concentration Warning</strong><br>
        Your largest theme (<em>${escapeHtml(primaryTheme.theme)}</em>) accounts for <strong>${primaryTheme.pctVal.toFixed(1)}%</strong> of your total portfolio value. Consider spreading acquisitions across other high-performing themes to reduce risk.
      </div>
    `;
  }

  const retirementAlerts = [];
  items.forEach(i => {
    const score = Number(i.retirement_risk_score) || 0;
    const isRetired = i.retired === 1 || i.retired === true;
    if (score > 70 && !isRetired) {
      retirementAlerts.push({ set_num: i.set_num, name: i.name, score });
    }
  });
  retirementAlerts.sort((a, b) => b.score - a.score);

  const retiredPct = totalValue > 0 ? (retiredValue / totalValue) * 100 : 0;

  const performanceItems = items.map(i => {
    const current = itemValue(i);
    const paid = Number(i.purchase_price) || 0;
    const gain = current - paid;
    const roi = paid > 0 ? (gain / paid) * 100 : 0;
    return { set_num: i.set_num, name: i.name, current, paid, gain, roi };
  }).filter(x => x.paid > 0);

  const topRoi = performanceItems.slice().sort((a, b) => b.roi - a.roi).slice(0, 3);
  const topGain = performanceItems.slice().sort((a, b) => b.gain - a.gain).slice(0, 3);

  return `
    <div style="margin-bottom:14px;display:flex;align-items:center;gap:20px;background:var(--surface-2);border:1px solid var(--line-soft);border-radius:var(--r-2);padding:16px;">
      <div style="position:relative;width:80px;height:80px;display:flex;align-items:center;justify-content:center;flex-shrink:0;">
        <svg width="80" height="80" viewBox="0 0 36 36" style="transform: rotate(-90deg);">
          <circle cx="18" cy="18" r="16" fill="none" stroke="var(--line-soft)" stroke-width="3"></circle>
          <circle cx="18" cy="18" r="16" fill="none" stroke="${healthColor}" stroke-width="3" stroke-dasharray="${healthScore}, 100" stroke-linecap="round"></circle>
        </svg>
        <div style="position:absolute;font-family:var(--mono);font-size:22px;font-weight:700;color:var(--ink);">${healthScore}</div>
      </div>
      <div>
        <div style="font-weight:700;font-size:15px;color:var(--ink);">Portfolio Health Score</div>
        <div style="font-size:12px;color:var(--ink-mute);margin-top:4px;line-height:1.4;">${healthStatusText}</div>
      </div>
    </div>

    ${diversificationWarning}

    <div class="card" style="padding:14px 16px;margin-bottom:14px;">
      <div style="font-family:var(--mono);font-size:10px;letter-spacing:0.1em;text-transform:uppercase;color:var(--ink-mute);margin-bottom:8px;">Theme Diversification</div>
      <div style="display:flex;flex-direction:column;gap:10px;">
        ${themeSummaries.slice(0, 4).map(t => {
          const maxVal = themeSummaries[0]?.val || 1;
          const barPct = (t.val / maxVal * 100).toFixed(1);
          return `
            <div>
              <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px;">
                <span style="font-weight:600;color:var(--ink);">${escapeHtml(t.theme)}</span>
                <span style="color:var(--ink-mute);">${fmtMoney(t.val, { cents: 0 })} (${t.pctVal.toFixed(1)}%)</span>
              </div>
              <div class="theme-bar-track" style="height:6px;background:var(--surface-3);border-radius:3px;overflow:hidden;">
                <div class="theme-bar-fill" style="width:${barPct}%;height:100%;background:var(--bv-yellow);border-radius:3px;"></div>
              </div>
            </div>`;
        }).join('')}
        ${themeSummaries.length > 4 ? `
          <div style="font-size:11px;color:var(--ink-mute);text-align:right;">
            ${tPlural('advisor.moreThemes', themeSummaries.length - 4)}
          </div>` : ''}
      </div>
    </div>

    <div class="card" style="padding:14px 16px;margin-bottom:14px;">
      <div style="font-family:var(--mono);font-size:10px;letter-spacing:0.1em;text-transform:uppercase;color:var(--ink-mute);margin-bottom:8px;">Retirement Risk & Analytics</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font-size:12px;margin-bottom:10px;border-bottom:1px solid var(--line-soft);padding-bottom:10px;">
        <div>
          <span style="color:var(--ink-mute);">Retired Value:</span><br>
          <strong style="color:var(--ink);">${fmtMoney(retiredValue, { cents: 0 })} (${retiredPct.toFixed(1)}%)</strong>
        </div>
        <div>
          <span style="color:var(--ink-mute);">Retired Sets:</span><br>
          <strong style="color:var(--ink);">${tPlural('advisor.retiredSetsOfTotal', totalSets, { retired: retiredCount, total: totalSets })}</strong>
        </div>
      </div>
      
      ${retirementAlerts.length > 0 ? `
        <div style="font-size:12px;color:var(--ink);margin-top:6px;">
          <div class="u-row u-gap-1" style="font-weight:600;color:var(--bv-red);margin-bottom:4px;">${I.alert({w:13,h:13})} Active sets approaching retirement:</div>
          <div style="display:flex;flex-direction:column;gap:4px;">
            ${retirementAlerts.slice(0, 3).map(a => `
              <div style="display:flex;justify-content:space-between;color:var(--ink);background:var(--surface-3);padding:4px 8px;border-radius:4px;">
                <span style="text-overflow:ellipsis;overflow:hidden;white-space:nowrap;max-width:200px;">${a.set_num} ${escapeHtml(a.name)}</span>
                <span style="font-weight:700;color:var(--bv-red);flex-shrink:0;">${a.score}% risk</span>
              </div>
            `).join('')}
          </div>
        </div>
      ` : `
        <div style="font-size:11px;color:var(--ink-mute);text-align:center;">
          No active sets are currently approaching high retirement risk.
        </div>
      `}
    </div>

    <div style="display:grid;grid-template-columns:1fr;gap:14px;margin-bottom:14px;">
      <div class="card" style="padding:14px 16px;">
        <div style="font-family:var(--mono);font-size:10px;letter-spacing:0.1em;text-transform:uppercase;color:var(--ink-mute);margin-bottom:8px;">Top ROI Leaders</div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${topRoi.length > 0 ? topRoi.map((item, idx) => `
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
              <span style="color:var(--ink);text-overflow:ellipsis;overflow:hidden;white-space:nowrap;max-width:200px;">
                ${idx + 1}. <strong style="font-family:var(--mono);">${item.set_num}</strong> ${escapeHtml(item.name)}
              </span>
              <strong style="color:${item.roi >= 0 ? 'var(--up)' : 'var(--down)'};flex-shrink:0;margin-left:8px;">${item.roi > 0 ? '+' : ''}${item.roi.toFixed(1)}%</strong>
            </div>
          `).join('') : '<div style="font-size:11px;color:var(--ink-mute);text-align:center;">No data available</div>'}
        </div>
      </div>

      <div class="card" style="padding:14px 16px;">
        <div style="font-family:var(--mono);font-size:10px;letter-spacing:0.1em;text-transform:uppercase;color:var(--ink-mute);margin-bottom:8px;">Top Dollar Gainers</div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          ${topGain.length > 0 ? topGain.map((item, idx) => `
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
              <span style="color:var(--ink);text-overflow:ellipsis;overflow:hidden;white-space:nowrap;max-width:200px;">
                ${idx + 1}. <strong style="font-family:var(--mono);">${item.set_num}</strong> ${escapeHtml(item.name)}
              </span>
              <strong style="color:${item.gain >= 0 ? 'var(--up)' : 'var(--down)'};flex-shrink:0;margin-left:8px;">${item.gain > 0 ? '+' : ''}${fmtMoney(item.gain, { cents: 0 })}</strong>
            </div>
          `).join('') : '<div style="font-size:11px;color:var(--ink-mute);text-align:center;">No data available</div>'}
        </div>
      </div>
    </div>
  `;
}

async function sendAdvisorMessage(q) {
  document.getElementById("chatSuggestions")?.remove();

  const hist = document.getElementById("chatHistory");
  if (!hist) return;

  appendChatBubble("user", q);
  saveChatMessage("user", q);

  const aiBubble = appendChatBubble("ai", "", true);

  const engine = localStorage.getItem('bv_ai_engine') || 'cloud';
  if (engine === 'local') {
    const nanoAvail = await getLocalAiAvailability();
    const nanoReady = isLocalAiSupported() && nanoAvail !== 'no';

    if (nanoReady) {
      // --- Gemini Nano path ---
      aiBubble.querySelector(".chat-typing")?.remove();
      let session = null;
      try {
        const context = buildLocalAdvisorContext();
        const systemPrompt = `You are a knowledgeable LEGO investment and collection advisor running locally on-device. You have access to the user's real collection data below. Answer questions concisely and specifically — always reference actual set names and numbers from their data. Recommend actionable decisions. Keep responses under 300 words.\n\n${context}`;
        session = await createLocalAiSession(systemPrompt);
        let fullText = "";
        try {
          const stream = session.promptStreaming(q);
          for await (const chunk of stream) {
            // Legacy Prompt API streams cumulative snapshots; current API streams
            // deltas. A cumulative chunk always extends the previous text.
            fullText = chunk.startsWith(fullText) ? chunk : fullText + chunk;
            aiBubble.innerHTML = parseMarkdown(fullText);
            hist.scrollTop = hist.scrollHeight;
          }
        } catch (_streamErr) {
          fullText = await session.prompt(q);
          aiBubble.innerHTML = parseMarkdown(fullText);
        }
        if (fullText) saveChatMessage("ai", fullText);
      } catch (err) {
        aiBubble.classList.add("error");
        aiBubble.innerHTML = `<span>Local AI session failed. ${escapeHtml(err.message || "Ensure Gemini Nano is enabled in Chrome settings.")}</span>
          <button class="btn-secondary chat-retry-btn" style="display:block;margin-top:8px;padding:6px 12px;font-size:12px;width:auto;">Retry</button>`;
        aiBubble.querySelector(".chat-retry-btn")?.addEventListener("click", () => {
          aiBubble.previousElementSibling?.remove();
          aiBubble.remove();
          sendAdvisorMessage(q);
        });
      } finally {
        if (session) { try { session.destroy(); } catch {} }
      }
      hist.scrollTop = hist.scrollHeight;
      return;
    }

    // --- Gemma LlmInference path (Nano unavailable but model downloaded) ---
    const gemmaReady = await checkGemma3Downloaded();
    if (gemmaReady) {
      aiBubble.querySelector(".chat-typing")?.remove();
      try {
        const context = buildLocalAdvisorContext();
        // Keep the prompt compact — Gemma 2B has a limited context window.
        const truncCtx = context.length > 3000 ? context.slice(0, 3000) + "\n[…truncated]" : context;
        const fullPrompt = `You are a LEGO investment advisor. Collection:\n${truncCtx}\n\nQuestion: ${q}\nAnswer (be brief and specific):`;
        let fullText = "";
        const finalText = await runCancellableAdvisorInference({
          prompt: fullPrompt,
          runInference: runLocalTextInference,
          onPartial: partial => {
            fullText = partial;
            aiBubble.innerHTML = parseMarkdown(fullText);
            hist.scrollTop = hist.scrollHeight;
          },
          setActiveController: controller => { _activeStreamController = controller; },
          clearActiveController: controller => {
            if (_activeStreamController === controller) _activeStreamController = null;
          },
        });
        if (finalText == null) return;
        fullText = finalText || fullText;
        aiBubble.innerHTML = parseMarkdown(fullText);
        if (fullText) saveChatMessage("ai", fullText);
      } catch (err) {
        aiBubble.classList.add("error");
        aiBubble.innerHTML = `<span>Local Gemma error: ${escapeHtml(err.message)}</span>
          <button class="btn-secondary chat-retry-btn" style="display:block;margin-top:8px;padding:6px 12px;font-size:12px;width:auto;">Retry</button>`;
        aiBubble.querySelector(".chat-retry-btn")?.addEventListener("click", () => {
          aiBubble.previousElementSibling?.remove();
          aiBubble.remove();
          sendAdvisorMessage(q);
        });
      }
      hist.scrollTop = hist.scrollHeight;
      return;
    }

    // Neither Nano nor Gemma available
    if (!navigator.onLine) {
      aiBubble.querySelector(".chat-typing")?.remove();
      aiBubble.classList.add("error");
      aiBubble.innerHTML = `<span>You're offline and no local AI is available. Download the Gemma model in <strong>Settings → On-Device Offline AI</strong> to use the advisor offline.</span>`;
      hist.scrollTop = hist.scrollHeight;
      return;
    }
    toast("Gemini Nano is not supported and Gemma isn't downloaded. Falling back to Cloud AI.", "info");
  }

  // --- Cloud path ---
  if (!navigator.onLine) {
    aiBubble.querySelector(".chat-typing")?.remove();
    aiBubble.classList.add("error");
    aiBubble.innerHTML = `<span>You're offline. Switch to Local AI in <strong>Settings → On-Device Offline AI</strong> and download the Gemma model for offline use.</span>`;
    hist.scrollTop = hist.scrollHeight;
    return;
  }

  let streamTimeout = null;
  let reader = null;
  let rafId = null;
  let ac = null;
  try {
    ac = new AbortController();
    _activeStreamController = ac;
    streamTimeout = setTimeout(() => ac.abort(), 60000);
    const geminiKey = getProviderCredential('gemini');
    const openaiKey = getProviderCredential('openai');
    const extraHeaders = {};
    if (geminiKey) extraHeaders['X-Gemini-Key'] = geminiKey;
    else if (openaiKey) extraHeaders['X-OpenAI-Key'] = openaiKey;
    // Earlier turns (this device's saved chat, minus the question just added)
    // so follow-ups like "and is it retiring?" work.
    const history = readHistory().slice(0, -1).slice(-6)
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'ai', text: String(m.content || '').slice(0, 1500) }));
    const resp = await api("/api/advisor", {
      method: "POST",
      body: { q, history },
      headers: extraHeaders,
      stream: true,
      signal: ac.signal,
      timeoutMs: 60_000,
    });

    reader = resp.body.getReader();
    _activeReader = reader;
    const dec = new TextDecoder();
    let buf = "";

    aiBubble.querySelector(".chat-typing")?.remove();

    // Smooth "typewriter" reveal, decoupled from network chunk timing. The
    // stream can deliver text in uneven bursts (the AI Gateway buffers, so the
    // whole answer sometimes lands in one chunk at the end). Re-rendering on
    // each chunk made the reply "pop in" all at once; instead we accumulate
    // into `target` and let a rAF loop reveal it at a steady, readable cadence
    // so the answer expands naturally regardless of how the bytes arrive.
    let target = "";        // full text received from the stream so far
    let revealed = 0;       // chars currently shown
    let streamDone = false; // stream finished (success path)
    let settle = null;      // resolves once the reveal has fully caught up

    const renderRevealed = () => {
      aiBubble.innerHTML = parseMarkdown(target.slice(0, revealed));
      hist.scrollTop = hist.scrollHeight;
    };
    const tick = () => {
      const remaining = target.length - revealed;
      if (remaining > 0) {
        // Ease-out within a 3–20 char/frame band: trickle reveals slowly, a
        // big end-of-stream backlog drains faster but still animates (~1–2s)
        // instead of snapping in.
        const step = Math.max(3, Math.min(20, Math.ceil(remaining / 6)));
        revealed += Math.min(remaining, step);
        renderRevealed();
      }
      if (revealed >= target.length && streamDone) {
        rafId = null;
        renderRevealed(); // ensure the final, complete markdown is shown
        if (settle) settle();
        return;
      }
      rafId = requestAnimationFrame(tick);
    };
    const ensureRaf = () => { if (rafId == null) rafId = requestAnimationFrame(tick); };

    let streamError = null;
    let answerMeta = null;
    while (true) {
      const readPromise = reader.read();
      const { done, value } = await Promise.race([
        readPromise,
        new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(new Error('Response timed out')), { once: true })),
      ]);
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      let gotDone = false;
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        try {
          const parsed = JSON.parse(line.slice(6));
          if (parsed.text) {
            target += parsed.text;
            ensureRaf();
          }
          if (parsed.error) streamError = parsed.error;
          if (parsed.meta) answerMeta = parsed.meta;
          if (parsed.done) { gotDone = true; break; }
        } catch {}
      }
      if (gotDone) break;
    }

    // Stream finished — let the reveal run to completion before settling.
    streamDone = true;
    ensureRaf();
    await new Promise((res) => {
      settle = res;
      if (revealed >= target.length) res();
    });

    if (streamError) {
      // Surface the error even if partial text already streamed: keep the
      // partial answer and append an escaped notice (never raw innerHTML).
      const note = `<div class="chat-stream-error" style="margin-top:6px;font-size:12px;opacity:.85;">⚠ ${escapeHtml(streamError)}</div>`;
      aiBubble.innerHTML = (target ? parseMarkdown(target) : "") + note;
      aiBubble.classList.add("error");
    }
    if (target) saveChatMessage("ai", target);
    if (target && !streamError) appendRatingRow(aiBubble, q, target, answerMeta, history);
  } catch (err) {
    if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
    aiBubble.querySelector(".chat-typing")?.remove();
    aiBubble.classList.add("error");
    const errMsg = err.message || "";
    const noKey = !getProviderCredential('gemini') && !getProviderCredential('openai');
    const rateLimited = /rate.?limit|api key|unlimited|quota|too many|429/i.test(errMsg);
    // On a shared-quota rate-limit, a personal free Gemini key removes the cap.
    const keyCta = (noKey && rateLimited) ? `
      <div class="chat-gemini-card" style="margin-top:8px;">
        <div style="font-weight:600; font-size:13px; margin-bottom:4px; display:flex; align-items:center; gap:6px;">
          ${I.flash({ w: 16 })}<span>Hit the free limit?</span>
        </div>
        <div style="font-size:11px; color:var(--ink-mute); line-height:1.45;">
          Get a free key in 30 seconds at <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" style="color:var(--bv-red); font-weight:600; text-decoration:underline;">Google AI Studio</a> and save it in the <strong>Me</strong> tab for unlimited advice.
        </div>
      </div>` : "";
    aiBubble.innerHTML = `<span>Sorry, couldn't reach the advisor. ${escapeHtml(errMsg)}</span>
      <button class="btn-secondary chat-retry-btn" style="display:block;margin-top:8px;padding:6px 12px;font-size:12px;width:auto;">Retry</button>${keyCta}`;
    // Retry re-sends the same question in a fresh bubble pair.
    aiBubble.querySelector(".chat-retry-btn")?.addEventListener("click", () => {
      aiBubble.previousElementSibling?.remove(); // the user bubble (re-added by retry)
      aiBubble.remove();
      sendAdvisorMessage(q);
    });
  } finally {
    clearTimeout(streamTimeout);
    if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
    // Release the response stream on timeout/error paths — a raced abort leaves
    // the reader open otherwise, leaking the connection.
    try { await reader?.cancel(); } catch {}
    if (_activeReader === reader) _activeReader = null;
    if (_activeStreamController === ac) _activeStreamController = null;
  }

  hist.scrollTop = hist.scrollHeight;
}

// Thumbs up/down under a cloud answer. The rating always tells us which
// engine answers well; the question and answer are shared only if the user
// says yes once (remembered on this device, changeable in the advisor menu).
const SHARE_KEY = 'bv_adv_share';
function readShareChoice() {
  try { return localStorage.getItem(SHARE_KEY); } catch { return null; }
}
function saveShareChoice(v) {
  try { localStorage.setItem(SHARE_KEY, v ? '1' : '0'); } catch {}
}

function appendRatingRow(aiBubble, q, answer, meta, history) {
  if (!aiBubble?.parentNode) return;
  const rowEl = document.createElement('div');
  rowEl.className = 'bv-adv__rate';
  rowEl.innerHTML = `<button type="button" class="bv-adv__rate-btn" data-rate="1" aria-label="${escapeHtml(t('bvCommunity.advRateUp'))}">👍</button>`
    + `<button type="button" class="bv-adv__rate-btn" data-rate="-1" aria-label="${escapeHtml(t('bvCommunity.advRateDown'))}">👎</button>`;
  aiBubble.insertAdjacentElement('afterend', rowEl);

  const send = async (rating, share) => {
    rowEl.innerHTML = `<span class="bv-adv__rate-note">${escapeHtml(t('bvCommunity.advRateThanks'))}</span>`;
    try {
      await api('/api/advisor/feedback', {
        method: 'POST',
        body: { rating, share, question: q, answer, provider: meta?.provider, model: meta?.model, history },
      });
    } catch {}
  };

  rowEl.querySelectorAll('[data-rate]').forEach((b) => b.addEventListener('click', () => {
    haptic('light');
    const rating = Number(b.dataset.rate);
    const choice = readShareChoice();
    if (choice === '1' || choice === '0') { send(rating, choice === '1'); return; }
    // First rating on this device: ask once whether to share rated chats.
    rowEl.innerHTML = `<span class="bv-adv__rate-note">${escapeHtml(t('bvCommunity.advShareAsk'))}</span>`
      + `<span class="bv-adv__rate-actions"><button type="button" class="bv-chip" data-share="1">${escapeHtml(t('bvCommunity.advShareYes'))}</button>`
      + `<button type="button" class="bv-chip" data-share="0">${escapeHtml(t('bvCommunity.advShareNo'))}</button></span>`;
    rowEl.querySelectorAll('[data-share]').forEach((s) => s.addEventListener('click', () => {
      const yes = s.dataset.share === '1';
      saveShareChoice(yes);
      send(rating, yes);
    }));
  }));
  const hist = document.getElementById('chatHistory');
  if (hist) hist.scrollTop = hist.scrollHeight;
}

function appendChatBubble(role, content, streaming = false) {
  const hist = document.getElementById("chatHistory");
  if (!hist) return null;
  const el = document.createElement("div");
  el.className = `chat-msg ${role === "user" ? "user" : "ai"}`;
  if (streaming) {
    el.innerHTML = `<span class="chat-typing"><span></span><span></span><span></span></span>`;
  } else {
    el.innerHTML = role === "ai" ? parseMarkdown(content) : escapeHtml(content);
  }
  hist.appendChild(el);
  hist.scrollTop = hist.scrollHeight;
  return el;
}

function saveChatMessage(role, content) {
  try {
    const msgs = JSON.parse(localStorage.getItem('bv_chat') || '[]');
    msgs.push({ role, content });
    localStorage.setItem('bv_chat', JSON.stringify(msgs.slice(-20)));
  } catch {}
}

function clearAdvisorHistory() {
  localStorage.removeItem('bv_chat');
  if (onAdvisor()) renderAdvisorPage();
}



function buildLocalAdvisorContext() {
  const p = state.portfolio;
  // Value each copy the way the vault does, so the advisor quotes the same numbers.
  const items = (p?.items || []).map((i) => ({ ...i, current_value: holdingValue(i) }));
  const wl = (state.wishlist || []).map(withDisplayValue);
  
  const lines = [];
  lines.push(`USER COLLECTION (${p?.count || items.length} sets)`);
  lines.push(`Total value: $${(p?.total_value || 0).toFixed(0)} | Total paid: $${(p?.total_paid || 0).toFixed(0)}`);
  
  if (p?.total_value > 0 && p?.total_paid > 0) {
    const gain = ((p.total_value - p.total_paid) / p.total_paid * 100).toFixed(1);
    lines.push(`Overall ROI: ${Number(gain) >= 0 ? '+' : ''}${gain}%`);
  }
  lines.push('');
  
  // Theme breakdown
  const themes = {};
  for (const i of items) {
    const t = i.theme || 'Other';
    if (!themes[t]) themes[t] = { sets: 0, value: 0, paid: 0 };
    themes[t].sets += (i.quantity || 1);
    themes[t].value += (Number(i.current_value) || 0) * (i.quantity || 1);
    themes[t].paid += (Number(i.purchase_price) || 0) * (i.quantity || 1);
  }
  
  const sortedThemes = Object.entries(themes)
    .map(([theme, data]) => ({ theme, ...data }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);
    
  if (sortedThemes.length > 0) {
    lines.push('THEME BREAKDOWN:');
    for (const t of sortedThemes) {
      const roi = t.paid > 0 ? ` ${((t.value - t.paid) / t.paid * 100).toFixed(0)}% ROI` : '';
      lines.push(`- ${t.theme}: ${t.sets} sets, $${t.value.toFixed(0)} value,${roi}`);
    }
    lines.push('');
  }
  
  lines.push('TOP OWNED SETS:');
  const topSets = items.slice()
    .sort((a, b) => (Number(b.current_value) || 0) - (Number(a.current_value) || 0))
    .slice(0, 25);
    
  for (const s of topSets) {
    const risk = s.retirement_risk_score != null && s.retirement_risk_score >= 70 ? ' [HIGH RETIRE RISK]' : '';
    const ret = s.retired ? ' [RETIRED]' : '';
    const cond = s.condition ? ` | Condition: ${s.condition}` : '';
    const roi = (s.purchase_price && s.current_value) 
      ? ` (${(((s.current_value - s.purchase_price) / s.purchase_price) * 100).toFixed(0)}% ROI)` 
      : '';
    lines.push(
      `- ${s.name} (${s.set_num}) | ${s.theme || 'Unknown'} | Value: $${(Number(s.current_value) || 0).toFixed(0)}${roi} | Paid: $${s.purchase_price ? s.purchase_price.toFixed(0) : 'unknown'} | Qty: ${s.quantity}${cond}${risk}${ret}`
    );
  }
  lines.push('');
  
  if (wl.length > 0) {
    lines.push('WISHLIST:');
    const sortedWl = wl.slice()
      .sort((a, b) => (Number(b.current_value) || 0) - (Number(a.current_value) || 0))
      .slice(0, 15);
    for (const w of sortedWl) {
      const gap = w.target_price ? ` | Target: $${Number(w.target_price).toFixed(0)}` : '';
      lines.push(`- ${w.name} (${w.set_num}) | Value: $${(Number(w.current_value) || 0).toFixed(0)}${gap}`);
    }
    lines.push('');
  }
  
  return lines.join('\n');
}
