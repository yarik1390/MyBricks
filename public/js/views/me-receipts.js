import { api, getSessionOwnerSnapshot } from '../api.js';
import { escapeHtml as esc } from '../utils.js';
import { btn } from '../ui/kit.js';

const mine = '/api/sale-receipts';
const queue = '/api/admin/sale-receipts';
const request = (url, method = 'GET', body) => api(url, { method, body, offlineQueue: false, retry: false });
const saleLabel = r => esc([r.set_num, r.sold_at, '×' + r.quantity, r.condition === 'sealed' ? 'Sealed' : 'Used complete'].join(' · '));
const venues = { direct: 'Direct', shop: 'Shop', bricklink: 'BrickLink', ebay_market: 'eBay' };
const choose = values => '<option value="">Choose…</option>' + values.map(v => '<option>' + v + '</option>').join('');

// Keep evidence only in the open panel. Invalidate outstanding reads on close,
// account change, page navigation or switching admin tabs.
export function disclosure(panel, label, load) {
  panel.innerHTML = `<details class="bv-proof"><summary>${label}</summary><div></div></details>`;
  const box = panel.firstElementChild, body = box.lastElementChild;
  const owner = getSessionOwnerSnapshot().generation;
  let revision = 0;
  const observer = new MutationObserver(() => {
    if (!box.isConnected || box.closest('[hidden]')) close();
  });
  function close() {
    revision++;
    observer.disconnect();
    window.removeEventListener('bv:owner-changed', close);
    window.removeEventListener('pagehide', close);
    window.removeEventListener('hashchange', close);
    box.open = false;
    body.replaceChildren();
  }
  async function show(render = load) {
    const current = ++revision;
    const valid = () => box.open && box.isConnected && revision === current && getSessionOwnerSnapshot().generation === owner;
    if (!valid()) return;
    body.innerHTML = '<p role="status">Loading…</p>';
    try {
      await render(body, show, valid);
    } catch {
      if (!valid()) return;
      body.innerHTML = '<p role="alert">Could not load this view. Close and reopen to refresh.</p>';
    }
  }
  box.ontoggle = () => {
    if (!box.open || owner !== getSessionOwnerSnapshot().generation) return close();
    window.addEventListener('bv:owner-changed', close);
    window.addEventListener('pagehide', close);
    window.addEventListener('hashchange', close);
    for (let node = box; node; node = node.parentElement) {
      observer.observe(node, { childList: true, attributes: true, attributeFilter: ['hidden'] });
    }
    show();
  };
}

// Only the flattened preview can be submitted. Never send a File, filename,
// original metadata, or unmasked backing pixels to the API or offline outbox.
function wirePreview(form) {
  const { photo, redacted, consent } = form.elements;
  const canvas = form.querySelector('canvas'), undo = form.querySelector('[data-undo]');
  const context = canvas.getContext('2d');
  const message = form.querySelector('[role=alert]');
  let source, start, boxes = [], version = 0;
  const reset = () => { redacted.checked = consent.checked = false; };
  function draw(extra) {
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000';
    for (const [x, y, w, h] of extra ? [...boxes, extra] : boxes) context.fillRect(x, y, w, h);
    undo.disabled = !boxes.length;
  }
  photo.onchange = async () => {
    const current = ++version;
    reset();
    source = start = null;
    boxes = [];
    canvas.hidden = undo.hidden = true;
    canvas.width = 0;
    message.textContent = '';
    const file = photo.files[0];
    if (!file) return;
    if (!['image/jpeg','image/webp','image/png'].includes(file.type) || file.size > 12 * 1024 * 1024) {
      message.textContent = 'Choose a JPEG, PNG or WebP up to 12 MB.';
      return;
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (current !== version || !form.isConnected) return;
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      // Freeze animated images at one frame so masks stay aligned.
      source = document.createElement('canvas');
      source.width = canvas.width;
      source.height = canvas.height;
      source.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      draw();
      canvas.hidden = undo.hidden = false;
    } catch {
      if (current === version) {
        source = null;
        message.textContent = 'Unable to open this image. Choose a different file.';
      }
    } finally { URL.revokeObjectURL(url); }
  };
  function point(e) {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height];
  }
  const rectangle = e => {
    const [x,y] = point(e);
    return [Math.floor(Math.min(x,start[0])), Math.floor(Math.min(y,start[1])),
      Math.ceil(Math.abs(x-start[0])) + 1, Math.ceil(Math.abs(y-start[1])) + 1];
  };
  canvas.onpointerdown = e => {
    if (!e.isPrimary || !source) return;
    canvas.setPointerCapture(e.pointerId);
    reset();
    start = point(e);
  };
  canvas.onpointermove = e => { if (start && e.isPrimary) draw(rectangle(e)); };
  canvas.onpointerup = e => {
    if (!start || !e.isPrimary) return;
    boxes.push(rectangle(e));
    start = null;
    draw();
  };
  canvas.onlostpointercapture = () => { if (start) { start = null; draw(); } };
  undo.onclick = () => { reset(); boxes.pop(); draw(); };
  return () => {
    if (!source || start) return null;
    for (const quality of [0.86, 0.75, 0.62, 0.48]) {
      const encoded = canvas.toDataURL('image/jpeg', quality).split(',')[1];
      if (encoded && encoded.length <= 349524) return encoded;
    }
    return null;
  };
}

function contribution(section, row, show, valid) {
  section.innerHTML = `<form autocomplete="off">
    <label>Sale country<select name="market" required>${choose(['FR','US','GB','DE','CA','AU','NL'])}</select></label>
    <label>Sold through<select name="venue" required><option value="">Choose…</option>
      ${Object.entries(venues).map(([v,name]) => `<option value="${v}">${name}</option>`).join('')}</select></label>
    <label>Receipt currency<select name="currency" required>${choose(['EUR','USD','GBP','CAD','AUD'])}</select></label>
    <label>Item subtotal for all units<input name="subtotal" inputmode="decimal" required pattern="[0-9]{1,8}([.,][0-9]{1,2})?"></label>
    <p>Use the original amount before seller fees. Exclude shipping and tax. Skip bundles and refunded orders.</p>
    <label>Receipt image<input name="photo" type="file" accept="image/jpeg,image/png,image/webp" required></label>
    <p>Choose an already redacted image or drag over private details below. Keep the sale details and proof of payment visible. Only the preview will be sent.</p>
    <canvas hidden aria-label="Private receipt preview"></canvas>
    <button class="bv-btn bv-btn--outline" type="button" data-undo hidden>Undo last cover</button>
    <label><input type="checkbox" name="settled" required>I sold these sets, received payment and can share this proof. The condition matches and used sets include all pieces and minifigures.</label>
    <label><input type="checkbox" name="redacted" required>I hid names, addresses, contact details, payment identifiers, order numbers and barcodes.</label>
    <p>Only an admin reviews the image. Review removes it. Unreviewed submissions expire after 30 days. Verified details expire after one year and rejected details after seven days. Daily cleanup removes expired records.</p>
    <label><input type="checkbox" name="consent" required>I agree to private review and use of this sale for BricksVault pricing research. I can withdraw here at any time.</label>
    <p role="alert"></p>
    ${btn('Send for private review', { type: 'submit', full: true })}
  </form>`;
  const form = section.querySelector('form'), f = form.elements;
  const image = wirePreview(form);
  if (row.sale_market) {
    f.market.value = row.sale_market;
    f.market.disabled = true;
  }
  form.onsubmit = async e => {
    e.preventDefault();
    const submit = form.querySelector('[type=submit]'), error = form.querySelector('[role=alert]');
    if (!valid() || submit.disabled || !form.isConnected || !form.reportValidity()) return;
    if (!navigator.onLine) { error.textContent = 'Reconnect to send. Receipts cannot be queued offline.'; return; }
    const pixels = image();
    if (!pixels) { error.textContent = 'Wait for the preview or choose a smaller image.'; return; }
    const cents = Math.round(Number(f.subtotal.value.replace(',', '.')) * 100);
    if (!cents) { error.textContent = 'Enter a positive subtotal.'; return; }
    const picker = section.parentElement.querySelector('[data-picker]');
    picker.disabled = submit.disabled = true;
    try {
      await request(mine + '/' + row.sale_id, 'POST', {
        image: pixels, market: f.market.value, venue: f.venue.value, currency: f.currency.value,
        subtotal_cents: cents, consent: 'receipt-v1', settled: f.settled.checked, redacted: f.redacted.checked,
        grade: row.condition === 'sealed' ? 'sealed' : 'used_complete',
      });
      if (valid()) show();
    } catch (err) {
      error.textContent = err.status === 409 ? 'Check the sale details, duplicate receipts and the limit of ten pending reviews.' :
        'Could not confirm submission. Reopen this panel to check your status.';
      picker.disabled = submit.disabled = false;
    }
  };
}

export function wireSaleReceipts(panel) {
  disclosure(panel, 'Contribute a receipt (optional)', async (body, show, valid) => {
    const { sales } = await request(mine);
    if (!valid()) return;
    const available = sales.filter(r => !r.id);
    body.innerHTML = `<p>Help us check resale prices. This is separate from community price sharing. Withdrawing leaves your sales ledger intact.</p>
      ${sales.filter(r => r.id).map(r => `<div class="proof-row"><strong>${saleLabel(r)}</strong>
        <span>${esc(r.status)} · ${esc(r.expires_at.slice(0,10))} (expiry)</span>
        <button type="button" class="bv-btn bv-btn--outline" data-withdraw="${esc(r.id)}">Withdraw</button></div>`).join('')}
      <p role="alert"></p>
      ${available.length ? `<label>Choose a recent sale<select data-picker><option value="">Choose…</option>
        ${available.map(r => `<option value="${Number(r.sale_id)}">${saleLabel(r)}</option>`).join('')}</select></label><div data-entry></div>`
        : '<p>No eligible sales. You can contribute sealed or complete used sets sold in the last 365 days.</p>'}`;
    const picker = body.querySelector('[data-picker]'), entry = body.querySelector('[data-entry]');
    if (picker) picker.onchange = () => {
      entry.replaceChildren();
      const sale = available.find(r => String(r.sale_id) === picker.value);
      if (sale) contribution(entry, sale, show, valid);
    };
    for (const button of body.querySelectorAll('[data-withdraw]')) button.onclick = async () => {
      if (!valid()) return;
      button.disabled = true;
      try {
        await request(mine + '/' + button.dataset.withdraw, 'DELETE');
        if (valid()) show();
      } catch {
        button.disabled = false;
        body.querySelector('[role=alert]').textContent = 'Could not confirm withdrawal. Reopen to check.';
      }
    };
  });
}

const details = r => `<strong>${saleLabel(r)}</strong>
  <span>${esc([r.market, venues[r.venue], r.currency + ' ' + (r.subtotal_cents / 100).toFixed(2)].join(' · '))}</span>`;

export function wireReceiptReview(panel) {
  let page = 0, status = 'pending';
  disclosure(panel, 'Private sale receipts', async (body, show, valid) => {
    const { rows, counts, more } = await request(queue + '?status=' + status + '&page=' + page);
    if (!valid()) return;
    body.innerHTML = `<p>For pricing research only. Verified sales can enter the private comparison. Valuations and pilot counts stay unchanged.</p>
      <div class="review-controls">
        <button type="button" class="btn-secondary" data-status="pending" aria-pressed="${status === 'pending'}">Pending (${counts.pending || 0})</button>
        <button type="button" class="btn-secondary" data-status="verified" aria-pressed="${status === 'verified'}">Verified (${counts.verified || 0})</button>
      </div>
      ${rows.map(r => `<div class="proof-row">${details(r)}
        ${status === 'pending' ? `<button type="button" class="btn-secondary" data-inspect="${esc(r.id)}">Review proof</button>` : ''}
      </div>`).join('') || '<p>No receipts on this page.</p>'}
      <div class="review-controls">
        ${page ? '<button type="button" class="btn-secondary" data-back>Previous page</button>' : ''}
        ${more ? '<button type="button" class="btn-secondary" data-more>Next page</button>' : ''}
      </div>`;
    for (const b of body.querySelectorAll('[data-status]')) b.onclick = () => {
      page = 0;
      status = b.dataset.status;
      show();
    };
    body.querySelector('[data-back]')?.addEventListener('click', () => { page--; show(); });
    body.querySelector('[data-more]')?.addEventListener('click', () => { page++; show(); });
    for (const b of body.querySelectorAll('[data-inspect]')) b.onclick = () => show(inspect(b.dataset.inspect));
  });

  function inspect(id) {
    return async (body, show, valid) => {
      const url = queue + '/' + id;
      const r = await request(url);
      if (!valid()) return;
      body.innerHTML = `<button type="button" class="btn-secondary" data-close>Close proof</button>
        <div class="proof-row">${details(r)}</div>
        <img alt="Private receipt for comparison" draggable="false">
        <p>Reject exposed personal data, unclear proof, bundles, duplicates or refunds. Either decision removes the image.</p>
        <label><input type="checkbox" data-confirm>I checked payment completion, set, condition, quantity, date, country, venue, currency and item subtotal against the redacted proof.</label>
        <p role="alert"></p>
        <div class="review-controls">
          <button type="button" class="btn-secondary" data-decision="rejected">Reject</button>
          <button type="button" class="btn-secondary" data-decision="verified" disabled>Verify sale</button>
        </div>`;
      const image = body.querySelector('img'), check = body.querySelector('[data-confirm]');
      const approve = body.querySelector('[data-decision="verified"]');
      const error = body.querySelector('[role=alert]');
      check.disabled = true;
      image.onload = () => { check.disabled = false; };
      image.onerror = () => { error.textContent = 'Image cannot be read. Reject this submission.'; };
      image.src = 'data:image/jpeg;base64,' + r.image;
      check.onchange = () => { approve.disabled = !check.checked; };
      body.querySelector('[data-close]').onclick = () => show();
      for (const b of body.querySelectorAll('[data-decision]')) b.onclick = async () => {
        if (!valid() || b.disabled) return;
        for (const control of body.querySelectorAll('button,input')) control.disabled = true;
        image.remove();
        try {
          await request(url, 'POST', { decision: b.dataset.decision, confirmed: check.checked });
          panel.dispatchEvent(new Event('bv:receipt-reviewed'));
          if (valid()) show();
        } catch {
          if (valid()) body.innerHTML = '<p role="alert">Decision could not be confirmed. Reopen to refresh the queue.</p>';
        }
      };
    };
  }
}
