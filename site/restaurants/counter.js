// Counter dashboard: signed-in manager/agent/admin sees guest orders,
// confirms UPI payments, collects pay-at-counter bills, and sets the
// restaurant UPI ID + ordering on/off.
(function () {
  const app = document.getElementById('app');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let filter='all', sb = null, venues = [], venueId = new URLSearchParams(location.search).get('venue_id') || '', timer = null;

  // Session may live under the app key or Supabase's legacy default key
  // (Google sign-in on /restaurants/ or /). Read both, restore into the
  // client, and only then ask getSession — otherwise a signed-in manager
  // was told to sign in again here.
  function storedSession() {
    for (const k of ['qr-field-ops-auth', legacyKey]) {
      try {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const v = JSON.parse(raw);
        const sess = v?.access_token ? v : v?.currentSession;
        if (sess?.access_token && sess?.refresh_token) return sess;
      } catch {}
    }
    return null;
  }
  let legacyKey = '';
  async function token() {
    let { data } = await sb.auth.getSession();
    if (data.session?.access_token) return data.session.access_token;
    const stored = storedSession();
    if (stored) {
      const { data: restored } = await sb.auth.setSession({
        access_token: stored.access_token, refresh_token: stored.refresh_token,
      });
      if (restored.session?.access_token) return restored.session.access_token;
      // Expired access token but refresh may still work via stored session.
      if (stored.expires_at && stored.expires_at * 1000 > Date.now()) return stored.access_token;
    }
    return null;
  }
  async function api(body) {
    const accessToken = await token();
    if (!accessToken) throw new Error('SIGN_IN_REQUIRED');
    const r = await fetch('/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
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
      const signIn = e.message === 'SIGN_IN_REQUIRED';
      app.innerHTML = `<div class="card"><p class="err">${signIn ? 'Please sign in to see counter orders.' : esc(e.message)}</p>
        ${signIn ? '<p><button id="google">Continue with Google</button></p>' : ''}
        <p><a href="/restaurants/">Open restaurant sign-in →</a></p></div>`;
      const g = document.getElementById('google');
      if (g) g.onclick = () => sb.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: location.origin + '/restaurants/counter.html' },
      });
    }
  }

  let settingsDirty=false;
  function render(d) {
    const v = d.venue;
    const prevUpi=document.getElementById('upi')?.value, prevName=document.getElementById('upiname')?.value, prevEnabled=document.getElementById('enabled')?.checked;
    const pending = d.orders.filter(o => o.payment_status === 'pending' || o.payment_status === 'claimed_paid');
    const pendingTotal = pending.reduce((s, o) => s + Number(o.total), 0);
    const todayPaid = d.orders.filter(o=>o.payment_status==='paid' && new Date(o.created_at).toDateString()===new Date().toDateString());
    const shown = d.orders.filter(o=>filter==='all'?true:filter==='kitchen'?['new','accepted','preparing'].includes(o.order_status):filter==='pending'?['pending','claimed_paid','pay_at_counter'].includes(o.payment_status):o.order_status==='served');
    app.innerHTML = `
    <div class="card"><div class="row">
      <select id="venue">${venues.map(x => `<option value="${esc(x.id)}" ${x.id === venueId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <button class="light" id="refresh">Refresh ↻</button>
      <span class="pill ${pending.length ? 'pending' : 'paid'}">${pending.length} pending · ${money(pendingTotal, 'INR')}</span><span class="pill paid">Today paid ${todayPaid.length} · ${money(todayPaid.reduce((s,o)=>s+Number(o.total),0),'INR')}</span>
    </div></div>
    <div class="card"><h2>Ordering settings</h2>
      <label><input type="checkbox" id="enabled" ${(settingsDirty && prevEnabled!==undefined ? prevEnabled : v.ordering_enabled) ? 'checked' : ''}> Ordering ON for guests (cart + checkout on menu)</label>
      <label>Restaurant UPI ID (money goes directly here)</label>
      <input id="upi" style="width:100%;box-sizing:border-box" value="${esc(settingsDirty && prevUpi!==undefined ? prevUpi : v.upi_id)}" placeholder="restaurant@okhdfcbank">
      <label>UPI display name</label>
      <input id="upiname" style="width:100%;box-sizing:border-box" value="${esc(settingsDirty && prevName!==undefined ? prevName : v.upi_name)}" placeholder="${esc(v.name)}">
      <p class="muted">Guest scans the table QR, adds dishes, then pays this UPI ID with the exact bill amount — or chooses pay at counter.</p>
      <div class="row"><button id="save">Save settings</button><span id="save-note" class="muted"></span></div>
    </div>
    <div class="card"><h2>Orders — counter & kitchen</h2><div class="row">${[['all','All orders'],['kitchen','🍳 Kitchen (new/preparing)'],['pending','💰 Payment pending'],['served','✓ Served']].map(([f,l])=>`<button class="${filter===f?'':'light'}" data-filter="${f}">${l}</button>`).join('')}</div>
      ${shown.length ? shown.map(o => `
      <div class="order">
        <div class="row"><b class="token">Token ${esc(o.code)}</b><span class="total">${money(o.total, o.currency)}</span>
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
    ['upi','upiname','enabled'].forEach(id=>document.getElementById(id).addEventListener('input',()=>settingsDirty=true));
    app.querySelectorAll('[data-filter]').forEach(b=>b.onclick=()=>{filter=b.dataset.filter;render(d);});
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
        note.textContent = 'Saved ✓'; settingsDirty=false; venues = []; load();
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
    legacyKey = 'sb-' + new URL(c.supabaseUrl).hostname.split('.')[0] + '-auth-token';
    if (!localStorage.getItem('qr-field-ops-auth') && localStorage.getItem(legacyKey)) {
      localStorage.setItem('qr-field-ops-auth', localStorage.getItem(legacyKey));
    }
    sb = window.supabase.createClient(c.supabaseUrl, c.supabasePublishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit', storage: window.localStorage, storageKey: 'qr-field-ops-auth' },
    });
    sb.auth.onAuthStateChange((event) => { if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') load(); });
    load();
    timer = setInterval(() => { if (!document.hidden && !settingsDirty && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName||'')) load(); }, 10000);
  }).catch(() => { app.innerHTML = '<div class="card err">Connection unavailable.</div>'; });
})();
