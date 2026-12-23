// Counter dashboard: signed-in manager/agent/admin sees guest orders,
// confirms UPI payments, collects pay-at-counter bills, and sets the
// restaurant UPI ID + ordering on/off.
(function () {
  const app = document.getElementById('app');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let sb = null, venues = [], venueId = new URLSearchParams(location.search).get('venue_id') || '', timer = null;

  async function api(body) {
    const { data } = await sb.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error('Please sign in first at /restaurants/ then open this counter page again.');
    const r = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Request failed');
    return d;
  }
  const money = (n, cur) => (cur === 'INR' ? '₹' : cur + ' ') + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const when = t => new Date(t).toLocaleString('en-IN', { hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' });

  async function load() {
    try {
      if (!venues.length) {
        venues = (await api({ action: 'my-venues' })).venues;
        if (!venues.length) { app.innerHTML = '<div class="card">No restaurant is linked to this login.</div>'; return; }
        if (!venues.some(v => v.id === venueId)) venueId = venues[0].id;
      }
      const d = await api({ action: 'orders', venue_id: venueId });
      render(d);
    } catch (e) {
      app.innerHTML = `<div class="card"><p class="err">${esc(e.message)}</p>
        <p><a href="/restaurants/">Open restaurant sign-in →</a></p></div>`;
    }
  }

  function render(d) {
    const v = d.venue;
    const pending = d.orders.filter(o => o.payment_status === 'pending' || o.payment_status === 'claimed_paid');
    const pendingTotal = pending.reduce((s, o) => s + Number(o.total), 0);
    app.innerHTML = `
    <div class="card"><div class="row">
      <select id="venue">${venues.map(x => `<option value="${esc(x.id)}" ${x.id === venueId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <button class="light" id="refresh">Refresh ↻</button>
      <span class="pill ${pending.length ? 'pending' : 'paid'}">${pending.length} payment${pending.length === 1 ? '' : 's'} pending · ${money(pendingTotal, 'INR')}</span>
    </div></div>
    <div class="card"><h2>Ordering settings</h2>
      <label><input type="checkbox" id="enabled" ${v.ordering_enabled ? 'checked' : ''}> Ordering ON for guests (cart + checkout on menu)</label>
      <label>Restaurant UPI ID (money goes directly here)</label>
      <input id="upi" style="width:100%;box-sizing:border-box" value="${esc(v.upi_id)}" placeholder="restaurant@okhdfcbank">
      <label>UPI display name</label>
      <input id="upiname" style="width:100%;box-sizing:border-box" value="${esc(v.upi_name)}" placeholder="${esc(v.name)}">
      <p class="muted">Guest scans the table QR, adds dishes, then pays this UPI ID with the exact bill amount — or chooses pay at counter.</p>
      <div class="row"><button id="save">Save settings</button><span id="save-note" class="muted"></span></div>
    </div>
    <div class="card"><h2>Orders</h2>
      ${d.orders.length ? d.orders.map(o => `
      <div class="order">
        <div class="row"><b>#${esc(o.code)}</b><span class="total">${money(o.total, o.currency)}</span>
          <span class="pill ${esc(o.payment_status)}">${o.payment_method === 'upi' ? 'UPI' : 'Counter'} · ${esc(o.payment_status.replace('_', ' '))}</span>
          <span class="pill">${esc(o.order_status)}</span>
          <span class="muted">${when(o.created_at)}${o.table_no ? ' · Table ' + esc(o.table_no) : ''}${o.customer_name ? ' · ' + esc(o.customer_name) : ''}${o.customer_phone ? ' · ' + esc(o.customer_phone) : ''}</span></div>
        <div>${o.items.map(i => `${esc(i.name)} × ${i.qty}`).join(' · ')}</div>
        ${o.note ? `<div class="muted">${esc(o.note)}</div>` : ''}
        <div class="row" style="margin-top:8px">
          ${o.payment_status !== 'paid' ? `<button class="green" data-pay="${esc(o.id)}">Mark paid ✓</button>` : ''}
          ${o.order_status === 'new' ? `<button data-status="accepted" data-id="${esc(o.id)}">Accept</button>` : ''}
          ${o.order_status === 'accepted' ? `<button data-status="preparing" data-id="${esc(o.id)}">Preparing</button>` : ''}
          ${['accepted', 'preparing'].includes(o.order_status) ? `<button class="light" data-status="served" data-id="${esc(o.id)}">Served</button>` : ''}
          ${o.order_status !== 'cancelled' && o.order_status !== 'served' ? `<button class="red" data-status="cancelled" data-id="${esc(o.id)}">Cancel</button>` : ''}
        </div>
      </div>`).join('') : '<p class="muted">No orders yet. Turn ordering ON above and share the table QR.</p>'}
    </div>`;
    document.getElementById('venue').onchange = e => { venueId = e.target.value; load(); };
    document.getElementById('refresh').onclick = load;
    document.getElementById('save').onclick = async () => {
      const note = document.getElementById('save-note');
      try {
        const enabled = document.getElementById('enabled').checked;
        const upi = document.getElementById('upi').value.trim();
        await api({
          action: 'save-settings', venue_id: venueId, ordering_enabled: enabled,
          upi_id: upi, upi_name: document.getElementById('upiname').value,
          allow_counter_only: enabled && !upi ? confirm('No UPI ID: guests can only pay at counter. Continue?') : false,
        });
        note.textContent = 'Saved ✓'; venues = []; load();
      } catch (e) { note.textContent = e.message; note.className = 'err'; }
    };
    app.querySelectorAll('[data-pay]').forEach(b => b.onclick = async () => {
      await api({ action: 'update-order', venue_id: venueId, order_id: b.dataset.pay, payment_status: 'paid' }); load();
    });
    app.querySelectorAll('[data-status]').forEach(b => b.onclick = async () => {
      await api({ action: 'update-order', venue_id: venueId, order_id: b.dataset.id, order_status: b.dataset.status }); load();
    });
  }

  fetch('/.netlify/functions/public-config').then(r => r.json()).then(c => {
    sb = window.supabase.createClient(c.supabaseUrl, c.supabasePublishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, storage: window.localStorage, storageKey: 'qr-field-ops-auth' },
    });
    load();
    timer = setInterval(() => { if (!document.hidden) load(); }, 10000);
  }).catch(() => { app.innerHTML = '<div class="card err">Connection unavailable.</div>'; });
})();
