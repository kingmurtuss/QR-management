// YAM Table guest ordering + call for service: cart on the scanned menu, checkout with
// Pay online (restaurant UPI QR, exact amount) or Pay at counter.
// Prices shown here are display-only; the server recomputes the total.
(function () {
  const params = new URLSearchParams(location.search);
  const slug = params.get('venue');
  if (!slug || slug === 'demo') return;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let venue = null;
  const cart = new Map(); // id -> qty

  const style = document.createElement('style');
  style.textContent = `
  .yam-cart-btn{position:fixed;right:16px;bottom:16px;z-index:60;background:#111;color:#fff;border:0;border-radius:999px;padding:14px 20px;font:600 15px system-ui;box-shadow:0 8px 28px rgba(0,0,0,.35);cursor:pointer}
  .yam-add{margin-top:8px;background:#111;color:#fff;border:0;border-radius:999px;padding:8px 16px;font:600 13px system-ui;cursor:pointer}
  .yam-add:disabled{opacity:.45}
  .yam-sheet{position:fixed;inset:0;z-index:70;background:rgba(0,0,0,.55);display:flex;align-items:flex-end;justify-content:center}
  .yam-card{background:#fff!important;color:#111!important;color-scheme:light;width:min(560px,100%);max-height:92vh;overflow:auto;border-radius:20px 20px 0 0;padding:20px;font:15px/1.45 system-ui}
  .yam-card h2{margin:0 0 4px;font-size:22px;color:#111!important}.yam-card p,.yam-card b,.yam-card span{color:inherit}.yam-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid #eee}
  .yam-qty{display:flex;align-items:center;gap:10px}.yam-qty button{width:36px;height:36px;border-radius:50%;border:1.5px solid #888;background:#fff!important;color:#111!important;font-size:20px;font-weight:700;line-height:1;cursor:pointer;padding:0}
  .yam-card label{display:block;margin:12px 0 4px;font-weight:700;color:#222!important;font-size:14px}.yam-card input[type=text],.yam-card input[type=tel]{width:100%;box-sizing:border-box;padding:12px;border:1.5px solid #999;border-radius:10px;font-size:16px;background:#fff!important;color:#111!important}.yam-card input::placeholder{color:#666!important;opacity:1}
  .yam-pay{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px}.yam-pay label{border:2px solid #bbb;border-radius:14px;padding:14px;margin:0;cursor:pointer;font-weight:700;color:#111!important;background:#fff!important}
  .yam-pay input[type=radio]{width:20px;height:20px;min-width:20px;accent-color:#111;margin:0 8px 0 0;vertical-align:-4px;appearance:auto}.yam-pay label:has(input:checked){border-color:#111;background:#f6f6f6}
  .yam-cta{width:100%;margin-top:16px;background:#111;color:#fff;border:0;border-radius:14px;padding:16px;font:700 16px system-ui;cursor:pointer}
  .yam-cta:disabled{opacity:.5}.yam-ghost{width:100%;margin-top:10px;background:none;border:0;padding:10px;font:600 15px system-ui;cursor:pointer;color:#111!important}
  .yam-qr{display:flex;justify-content:center;margin:16px 0}.yam-qr img,.yam-qr canvas{border:8px solid #fff;box-shadow:0 2px 16px rgba(0,0,0,.18)}
  .yam-err{color:#b00020;font-weight:600}.yam-muted{color:#444!important}.yam-total{font-size:19px;font-weight:800}
  .yam-token{background:#111;color:#fff;border-radius:16px;padding:16px;text-align:center;margin:14px 0}.yam-token small{display:block;letter-spacing:.18em;text-transform:uppercase;opacity:.75;font-weight:700}.yam-token b{display:block;font-size:34px;letter-spacing:.12em;line-height:1.15}.yam-token-btn{position:fixed;left:16px;bottom:76px;z-index:60;background:#157347;color:#fff;border:0;border-radius:999px;padding:14px 18px;font:700 15px system-ui;box-shadow:0 8px 28px rgba(0,0,0,.35);cursor:pointer}
  .yam-service-btn{position:fixed;left:16px;bottom:16px;z-index:60;background:#111;color:#fff;border:0;border-radius:999px;padding:14px 20px;font:600 15px system-ui;box-shadow:0 8px 28px rgba(0,0,0,.35);cursor:pointer}
  .yam-svc-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
  .yam-svc-btn{background:#f6f6f6;color:#111!important;border:2px solid #bbb;border-radius:14px;padding:18px 10px;font:700 16px system-ui;cursor:pointer}
  .yam-svc-btn:disabled{opacity:.5}`;
  document.head.appendChild(style);

  const money = n => ((venue?.currency || 'INR') === 'INR' ? '₹' : venue.currency + ' ') + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const itemById = id => venue.menu.find(i => String(i.id) === String(id));
  const cartCount = () => [...cart.values()].reduce((a, b) => a + b, 0);
  const cartTotal = () => [...cart.entries()].reduce((sum, [id, q]) => sum + Number(itemById(id)?.price || 0) * q, 0);

  const tokenKey = 'yam-last-order-' + slug;
  const tableKey = 'yam-table-' + slug;
  // Per-table QR/NFC cards link with ?table=<n>; remember it on this phone
  // so checkout and service calls come prefilled next time.
  const savedTable = () => {
    const fromUrl = (params.get('table') || '').trim().slice(0, 30);
    if (fromUrl) return fromUrl;
    try { return (localStorage.getItem(tableKey) || '').slice(0, 30); } catch { return ''; }
  };
  const rememberTable = t => { try { if (t) localStorage.setItem(tableKey, t); } catch {} };
  const tokenBox = d => `<div class="yam-token"><small>Your token · counter pe ye dikhao</small><b>${esc(d.order.code)}</b></div>`;
  function saveOrder(d){ try{ localStorage.setItem(tokenKey, JSON.stringify(d)); }catch{} renderTokenBtn(); }
  function savedOrder(){ try{ return JSON.parse(localStorage.getItem(tokenKey)||'null'); }catch{ return null; } }
  let tokenBtn=null;
  function renderTokenBtn(){
    const d=savedOrder(); if(!d?.order?.code) return;
    if(!tokenBtn){ tokenBtn=document.createElement('button'); tokenBtn.className='yam-token-btn'; document.body.appendChild(tokenBtn); }
    tokenBtn.textContent='Token ' + d.order.code;
    tokenBtn.onclick=()=>{ const x=savedOrder(); if(x) (x.order.payment_method==='upi' && x.upi_link ? showUpi(x) : showCounter(x)); };
  }
  let cartBtn = null;
  function renderCartBtn() {
    if (!cartBtn) {
      cartBtn = document.createElement('button');
      cartBtn.className = 'yam-cart-btn';
      cartBtn.onclick = openCheckout;
      document.body.appendChild(cartBtn);
    }
    const n = cartCount();
    cartBtn.style.display = n ? '' : 'none';
    cartBtn.textContent = `View cart · ${n} item${n > 1 ? 's' : ''} · ${money(cartTotal())}`;
  }

  // Add an "Add +" button to each rendered dish (matched by dish name).
  function decorate() {
    document.querySelectorAll('.menu-item').forEach(el => {
      if (el.querySelector('.yam-add')) return;
      const name = el.querySelector('h3')?.textContent?.trim();
      const item = venue.menu.find(i => i.name === name);
      if (!item) return;
      const btn = document.createElement('button');
      btn.className = 'yam-add';
      btn.textContent = item.available === false ? 'Sold out' : 'Add +';
      btn.disabled = item.available === false;
      btn.onclick = () => { cart.set(String(item.id), (cart.get(String(item.id)) || 0) + 1); renderCartBtn(); btn.textContent = `Added ✓ (${cart.get(String(item.id))})`; };
      (el.querySelector('.menu-item-copy') || el).appendChild(btn);
    });
  }

  function sheet(html) {
    closeSheet();
    const wrap = document.createElement('div');
    wrap.className = 'yam-sheet'; wrap.id = 'yam-sheet';
    wrap.innerHTML = `<div class="yam-card" role="dialog" aria-modal="true">${html}</div>`;
    wrap.addEventListener('click', e => { if (e.target === wrap) closeSheet(); });
    document.body.appendChild(wrap);
    return wrap.querySelector('.yam-card');
  }
  function closeSheet() { document.getElementById('yam-sheet')?.remove(); }

  function openCheckout() {
    if (!cartCount()) return;
    const rows = [...cart.entries()].map(([id, q]) => {
      const i = itemById(id);
      return `<div class="yam-row"><div><b>${esc(i.name)}</b><br><span class="yam-muted">${money(i.price)} each</span></div>
        <div class="yam-qty"><button data-dec="${esc(id)}" aria-label="Remove one">−</button><b>${q}</b><button data-inc="${esc(id)}" aria-label="Add one">+</button></div>
        <b>${money(i.price * q)}</b></div>`;
    }).join('');
    const card = sheet(`
      <h2>Your order</h2><p class="yam-muted">${esc(venue.name)} · pay online by UPI or at the counter</p>
      ${rows}
      <div class="yam-row"><span>Total</span><span class="yam-total">${money(cartTotal())}</span></div>
      <label>Table number</label><input type="text" id="yam-table" maxlength="30" placeholder="e.g. 5" value="${esc(savedTable())}">
      <label>Your name</label><input type="text" id="yam-name" maxlength="100" placeholder="Name for the counter">
      <label>Phone (optional)</label><input type="tel" id="yam-phone" maxlength="20" placeholder="10-digit mobile">
      <label>How will you pay?</label>
      <div class="yam-pay">
        ${venue.upi_available ? `<label><input type="radio" name="yam-pay" value="upi" checked>Pay online<br><span class="yam-muted">UPI QR · exact amount</span></label>` : ''}
        <label><input type="radio" name="yam-pay" value="counter" ${venue.upi_available ? '' : 'checked'}>Pay at counter<br><span class="yam-muted">Payment pending at counter</span></label>
      </div>
      <p class="yam-err" id="yam-err"></p>
      <button class="yam-cta" id="yam-place">Place order · ${money(cartTotal())}</button>
      <button class="yam-ghost" id="yam-close">Continue browsing</button>`);
    card.querySelector('#yam-close').onclick = closeSheet;
    card.querySelectorAll('[data-inc]').forEach(b => b.onclick = () => { cart.set(b.dataset.inc, cart.get(b.dataset.inc) + 1); renderCartBtn(); openCheckout(); });
    card.querySelectorAll('[data-dec]').forEach(b => b.onclick = () => {
      const q = cart.get(b.dataset.dec) - 1;
      if (q <= 0) cart.delete(b.dataset.dec); else cart.set(b.dataset.dec, q);
      renderCartBtn(); if (cartCount()) openCheckout(); else closeSheet();
    });
    card.querySelector('#yam-place').onclick = () => placeOrder(card);
  }

  async function placeOrder(card) {
    const btn = card.querySelector('#yam-place');
    const err = card.querySelector('#yam-err');
    const tableNo = card.querySelector('#yam-table').value.trim();
    const custName = card.querySelector('#yam-name').value.trim();
    const phone = card.querySelector('#yam-phone').value.trim();
    if (!tableNo && !custName) { err.textContent = 'Table number ya apna naam likho, taaki counter aapko pehchan sake.'; card.querySelector('#yam-table').focus(); return; }
    if (phone && !/^[+0-9][0-9 -]{9,14}$/.test(phone)) { err.textContent = 'Phone number sahi likho ya khaali chhodo.'; card.querySelector('#yam-phone').focus(); return; }
    btn.disabled = true; btn.textContent = 'Placing order…'; err.textContent = '';
    try {
      const r = await fetch('/api/orders', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'place', slug,
          items: [...cart.entries()].map(([id, qty]) => ({ id, qty })),
          table_no: card.querySelector('#yam-table').value,
          customer_name: card.querySelector('#yam-name').value,
          customer_phone: card.querySelector('#yam-phone').value,
          payment_method: card.querySelector('input[name=yam-pay]:checked').value,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Could not place order');
      // Order is placed server-side from here: never surface a UI/render
      // error as "order failed" (guest would re-order and duplicate).
      const total = cartTotal();
      cart.clear(); renderCartBtn();
      const order = d.order || {};
      const safe = { ...d, order: { ...order,
        code: order.code || String(order.id || '').slice(0, 8).toUpperCase() || '—',
        total: Number(order.total ?? total),
        payment_method: order.payment_method || 'counter' } };
      saveOrder(safe);
      rememberTable(tableNo);
      try {
        if (safe.order.payment_method === 'upi' && d.upi_link) showUpi(safe);
        else showCounter(safe);
      } catch { showCounter(safe); }
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false; btn.textContent = `Place order · ${money(cartTotal())}`;
    }
  }

  function showUpi(d) {
    const card = sheet(`
      <h2>Pay ${money(d.order.total)} by UPI</h2>
      ${tokenBox(d)}<p class="yam-muted">Scan with GPay / PhonePe / Paytm, or tap the button on this phone. Amount is already filled.</p>
      <div class="yam-qr" id="yam-qr"></div>
      <p style="text-align:center" class="yam-muted">Paying to ${esc(d.upi_id)}</p>
      <a class="yam-cta" style="display:block;text-align:center;text-decoration:none;box-sizing:border-box" href="${esc(d.upi_link)}">Open UPI app · Pay ${money(d.order.total)}</a>
      <button class="yam-cta" id="yam-paid" style="background:#157347">I have paid ✓</button>
      <p class="yam-muted" id="yam-note">After payment, tap “I have paid”. The counter will confirm and start your order.</p>
      <button class="yam-ghost" id="yam-close">Close</button>`);
    if (window.QRCode) new window.QRCode(card.querySelector('#yam-qr'), { text: d.upi_link, width: 240, height: 240, correctLevel: window.QRCode.CorrectLevel.M });
    card.querySelector('#yam-close').onclick = closeSheet;
    card.querySelector('#yam-paid').onclick = async e => {
      e.target.disabled = true;
      try {
        const r = await fetch('/api/orders', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'claim-paid', order_id: d.order.id, guest_token: d.guest_token }),
        });
        if (!r.ok) throw new Error((await r.json()).error || 'Try again');
        card.querySelector('#yam-note').innerHTML = '<b>Thank you!</b> Payment sent for counter confirmation. Please show token <b>' + esc(d.order.code) + '</b> if staff ask.';
        e.target.textContent = 'Payment submitted ✓';
      } catch (err) { e.target.disabled = false; card.querySelector('#yam-note').textContent = err.message; }
    };
  }

  function showCounter(d) {
    const card = sheet(`
      <h2>Order placed ✓</h2>
      ${tokenBox(d)}<p>Total <b>${money(d.order.total)}</b></p>
      <p class="yam-muted">Payment is <b>pending at the counter</b>. Please pay ${money(d.order.total)} at the counter and show this token.</p>
      <button class="yam-cta" id="yam-close">Done</button>`);
    card.querySelector('#yam-close').onclick = closeSheet;
  }

  const SERVICE_LABELS = { waiter: '🔔 Call Waiter', bill: '🧾 Request Bill', water: '💧 Water', clean: '🧹 Clean Table', menu: '📖 Printed Menu' };
  let serviceBtn = null;
  function renderServiceBtn() {
    if (!venue?.service_enabled || serviceBtn) return;
    serviceBtn = document.createElement('button');
    serviceBtn.className = 'yam-service-btn';
    serviceBtn.textContent = '🛎 Call for service';
    serviceBtn.onclick = openService;
    document.body.appendChild(serviceBtn);
  }

  function openService() {
    const card = sheet(`
      <h2>Call for service</h2><p class="yam-muted">${esc(venue.name)} · staff ko bina awaaz diye bulao</p>
      <label>Table number</label><input type="text" id="yam-svc-table" maxlength="30" placeholder="e.g. 5" value="${esc(savedTable())}">
      <label>Note (optional)</label><input type="text" id="yam-svc-note" maxlength="200" placeholder="Optional note (e.g. extra plates)">
      <div class="yam-svc-grid">
        ${Object.entries(SERVICE_LABELS).map(([type, label]) => `<button class="yam-svc-btn" data-service="${type}">${label}</button>`).join('')}
      </div>
      <p class="yam-err" id="yam-svc-err"></p>
      <button class="yam-ghost" id="yam-close">Close</button>`);
    card.querySelector('#yam-close').onclick = closeSheet;
    card.querySelectorAll('[data-service]').forEach(btn => btn.onclick = () => sendService(card, btn.dataset.service));
  }

  async function sendService(card, type) {
    const err = card.querySelector('#yam-svc-err');
    const tableNo = card.querySelector('#yam-svc-table').value.trim();
    if (!tableNo) {
      err.textContent = 'Table number likho, taaki staff aapki table pehchan sake.';
      card.querySelector('#yam-svc-table').focus();
      return;
    }
    const buttons = card.querySelectorAll('[data-service]');
    buttons.forEach(b => b.disabled = true);
    err.textContent = '';
    try {
      const r = await fetch('/api/orders', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'service-request', slug, request_type: type,
          table_no: tableNo, note: card.querySelector('#yam-svc-note').value,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Could not send request. Please try again.');
      rememberTable(tableNo);
      const done = sheet(`
        <h2>Request sent! ✓</h2>
        <p>Staff has been alerted.</p>
        <p class="yam-muted">Table ${esc(d.request?.table_no || tableNo)} · ${esc(SERVICE_LABELS[d.request?.request_type || type] || type)}</p>
        <button class="yam-cta" id="yam-close">Done</button>`);
      done.querySelector('#yam-close').onclick = closeSheet;
    } catch (e) {
      err.textContent = e.message;
      buttons.forEach(b => b.disabled = false);
    }
  }

  renderTokenBtn();
  fetch('/api/orders', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'menu', slug }),
  }).then(r => r.json()).then(d => {
    if (!d.venue) return; // unpublished/unavailable: menu stays as before
    venue = d.venue;
    if (venue.service_enabled) renderServiceBtn();
    if (!venue.ordering_enabled) return; // ordering off: no cart/Add buttons
    decorate(); renderCartBtn();
    new MutationObserver(() => decorate()).observe(document.getElementById('app'), { childList: true, subtree: true });
  }).catch(() => { /* ordering unavailable: guest menu unaffected */ });
})();
