import { createHash, randomBytes } from 'node:crypto';

// YAM Table ordering: guest cart -> order -> pay by restaurant UPI QR
// (amount-specific upi:// intent) or pay at counter (payment pending on
// the counter dashboard). Prices are ALWAYS recomputed here from the
// venue menu; the client only sends item ids + quantities. UPI payment is
// confirmed by counter staff (guest taps "I have paid" -> claimed_paid),
// because a plain UPI QR has no automatic verification callback.
// No service_role secret: publishable (anon) key + SECURITY DEFINER RPCs
// (20261223180000_qr_rpc_no_service_role.sql) re-price and insert orders;
// counter RPCs check auth.uid() from the forwarded user JWT.

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});
const text = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const hash = v => createHash('sha256').update(v).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const UPI_ID_RE = /^[a-zA-Z0-9.\-_]{2,64}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/;
export const SERVICE_TYPES = ['waiter', 'bill', 'water', 'clean', 'menu'];

// Call-for-service validation; messages match the SQL RPC
// (20261224193000_service_requests.sql), which re-validates authoritatively.
export function validateServiceRequest(type, tableNo) {
  if (!SERVICE_TYPES.includes(type)) {
    throw Object.assign(new Error('Choose a service request'), { status: 400 });
  }
  const table_no = text(tableNo, 30);
  if (!table_no) {
    throw Object.assign(new Error('Enter your table number'), { status: 400 });
  }
  return { request_type: type, table_no };
}

export function upiLink({ upiId, name, amount, note }) {
  const p = new URLSearchParams({
    pa: upiId, pn: name || 'Restaurant',
    am: Number(amount).toFixed(2), cu: 'INR',
  });
  if (note) p.set('tn', String(note).slice(0, 80));
  return `upi://pay?${p.toString()}`;
}

// Returns {items:[{id,name,price,qty,line_total}], total} or throws {status,message}
export function priceOrder(menu, requested) {
  if (!Array.isArray(requested) || requested.length < 1 || requested.length > 30) {
    throw Object.assign(new Error('Add at least one dish to your order'), { status: 400 });
  }
  const byId = new Map((Array.isArray(menu) ? menu : []).map(i => [String(i.id), i]));
  const items = [];
  let total = 0;
  for (const r of requested) {
    const item = byId.get(String(r?.id ?? ''));
    const qty = Number(r?.qty);
    if (!item || item.available === false) {
      throw Object.assign(new Error('One dish is no longer available. Please refresh the menu.'), { status: 400 });
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw Object.assign(new Error('Invalid quantity'), { status: 400 });
    }
    const price = Number(item.price);
    if (!Number.isFinite(price) || price < 0) {
      throw Object.assign(new Error('Menu price is not set for one dish'), { status: 400 });
    }
    const line = Math.round(price * qty * 100) / 100;
    total += line;
    items.push({ id: String(item.id), name: text(item.name, 160), price, qty, line_total: line });
  }
  total = Math.round(total * 100) / 100;
  if (!(total > 0)) throw Object.assign(new Error('Order total must be more than zero'), { status: 400 });
  return { items, total };
}

export default async function handler(req) {
  try {
    if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);
    const origin = req.headers.get('origin');
    if (origin && origin !== new URL(req.url).origin) return json({ error: 'Invalid origin' }, 403);
    const raw = await req.text();
    if (raw.length > 16000) return json({ error: 'Request too large' }, 413);
    let b; try { b = JSON.parse(raw); } catch { return json({ error: 'Invalid request' }, 400); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return json({ error: 'Invalid request' }, 400);

    const env = k => (typeof Netlify !== 'undefined' ? Netlify.env.get(k) : process.env[k]);
    const url = env('SUPABASE_URL');
    const key = env('SUPABASE_PUBLISHABLE_KEY') || env('SUPABASE_ANON_KEY');
    if (!url || !key) return json({ error: 'Ordering is not configured yet' }, 503);

    const USER_ERRORS = /not published|not enabled|service requests are not enabled|enter your table number|choose a service request|invalid service request status|service request not found|pay online|not set up|at least one dish|no longer available|invalid quantity|price is not set|more than zero|order not found|please sign in|cannot manage|restaurant not found|invalid (payment|order) status|valid upi/i;
    async function rpc(name, args, bearer) {
      const headers = { apikey: key, 'content-type': 'application/json' };
      if (bearer) headers.Authorization = bearer;
      const r = await fetch(`${url}/rest/v1/rpc/${name}`, {
        method: 'POST', headers, body: JSON.stringify(args),
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json().catch(() => null);
      if (!r.ok) {
        const msg = data?.message || '';
        if (r.status === 404 || /PGRST202|Could not find the function/i.test(JSON.stringify(data || {}))) {
          const file = name.includes('service')
            ? '20261224193000_service_requests.sql'
            : '20261223180000_qr_rpc_no_service_role.sql';
          throw Object.assign(new Error(`${name.includes('service') ? 'Service requests' : 'Ordering'} setup pending: run supabase/migrations/${file} in Supabase SQL Editor, then refresh.`), { status: 503 });
        }
        if (USER_ERRORS.test(msg)) {
          throw Object.assign(new Error(msg), { status: /please sign in/i.test(msg) ? 401 : 400 });
        }
        throw new Error(`Database request failed (${r.status}) ${msg}`.slice(0, 300));
      }
      return data;
    }
    async function venueBySlug(slug) {
      if (!/^[a-z0-9][a-z0-9-]{2,59}$/.test(slug || '')) return null;
      try {
        const { venue } = await rpc('qr_public_venue', { p_slug: slug, p_record_scan: false });
        return venue;
      } catch (e) {
        if (e.status === 400 && /not published/i.test(e.message)) return null;
        throw e;
      }
    }

    // ---- Guest: menu + ordering config (no scan event recorded) ----
    if (b.action === 'menu') {
      const v = await venueBySlug(b.slug);
      if (!v) return json({ error: 'This restaurant page is not published' }, 404);
      return json({
        venue: {
          id: v.id, name: v.name, slug: v.slug, currency: v.currency || 'INR',
          ordering_enabled: v.ordering_enabled === true,
          // Hidden until the service-requests migration runs (column absent).
          service_enabled: v.service_enabled === true,
          upi_available: UPI_ID_RE.test(v.upi_id || ''),
          menu: Array.isArray(v.menu) ? v.menu : [],
        },
      });
    }

    // ---- Guest: place order (SQL re-prices from menu and inserts) ----
    if (b.action === 'place') {
      const v = await venueBySlug(b.slug);
      if (!v) return json({ error: 'This restaurant page is not published' }, 404);
      if (v.ordering_enabled !== true) return json({ error: 'Ordering is not enabled for this restaurant yet' }, 400);
      const method = b.payment_method === 'upi' ? 'upi' : b.payment_method === 'counter' ? 'counter' : null;
      if (!method) return json({ error: 'Choose Pay online (UPI) or Pay at counter' }, 400);
      if (method === 'upi' && !UPI_ID_RE.test(v.upi_id || '')) {
        return json({ error: 'Online UPI is not set up here. Please pay at the counter.' }, 400);
      }
      priceOrder(v.menu, b.items); // fast validation; SQL recomputes authoritatively
      const token = randomBytes(32).toString('hex');
      const placed = await rpc('qr_place_order', {
        p_slug: b.slug,
        p_items: b.items.map(i => ({ id: String(i.id), qty: Number(i.qty) })),
        p_table_no: text(b.table_no, 30), p_customer_name: text(b.customer_name, 100),
        p_customer_phone: text(b.customer_phone, 20), p_note: text(b.note, 500),
        p_payment_method: method, p_guest_token_hash: hash(token),
      });
      const order = placed.order ?? placed; const orderId = String(order.id); const code = orderId.slice(0, 8).toUpperCase();
      return json({
        order: {
          id: orderId, code, total: Number(order.total),
          currency: order.currency, payment_method: method, payment_status: 'pending',
          items: order.items,
        },
        guest_token: token,
        upi_link: method === 'upi'
          ? upiLink({ upiId: (placed.upi_id || v.upi_id), name: placed.upi_name || v.upi_name || placed.venue_name || v.name, amount: Number(order.total), note: `Order ${code} ${placed.venue_name || v.name}` })
          : null,
        upi_id: method === 'upi' ? (placed.upi_id || v.upi_id) : null,
      });
    }

    // ---- Guest: call for service (waiter / bill / water / clean / menu) ----
    if (b.action === 'service-request') {
      const v = await venueBySlug(b.slug);
      if (!v) return json({ error: 'This restaurant page is not published' }, 404);
      const { request_type, table_no } = validateServiceRequest(b.request_type, b.table_no);
      return json(await rpc('qr_request_service', {
        p_slug: b.slug, p_request_type: request_type,
        p_table_no: table_no, p_note: text(b.note, 200),
      }));
    }

    // ---- Guest: "I have paid" (counter still verifies) ----
    if (b.action === 'claim-paid') {
      if (!/^(\d+|[a-f0-9-]{36})$/i.test(String(b.order_id ?? '')) || !/^[a-f0-9]{64}$/.test(b.guest_token || '')) {
        return json({ error: 'Invalid order' }, 400);
      }
      return json(await rpc('qr_claim_paid', {
        p_order_id: String(b.order_id), p_guest_token_hash: hash(b.guest_token),
      }));
    }

    // ---- Counter / manager (signed in; JWT forwarded, RPC checks auth.uid()) ----
    if (['my-venues', 'orders', 'update-order', 'save-settings', 'service-requests', 'update-service-request', 'save-service-settings'].includes(b.action)) {
      const bearer = req.headers.get('authorization');
      if (!/^Bearer \S+$/.test(bearer || '')) return json({ error: 'Please sign in' }, 401);

      if (b.action === 'my-venues') return json(await rpc('qr_my_venues', {}, bearer));
      if (!uuid.test(b.venue_id || '')) return json({ error: 'Choose a restaurant' }, 400);
      if (b.action === 'orders') {
        return json(await rpc('qr_counter_orders', { p_venue_id: b.venue_id }, bearer));
      }
      if (b.action === 'update-order') {
        if (!uuid.test(b.order_id || '')) return json({ error: 'Invalid order' }, 400);
        if (b.payment_status !== undefined &&
            !['pending', 'claimed_paid', 'paid', 'refunded'].includes(b.payment_status)) {
          return json({ error: 'Invalid payment status' }, 400);
        }
        if (b.order_status !== undefined &&
            !['new', 'accepted', 'preparing', 'served', 'cancelled'].includes(b.order_status)) {
          return json({ error: 'Invalid order status' }, 400);
        }
        return json(await rpc('qr_update_order', {
          p_venue_id: b.venue_id, p_order_id: b.order_id,
          p_payment_status: b.payment_status ?? null,
          p_order_status: b.order_status ?? null,
        }, bearer));
      }
      if (b.action === 'save-settings') {
        const upiId = text(b.upi_id, 120);
        if (upiId && !UPI_ID_RE.test(upiId)) return json({ error: 'Enter a valid UPI ID like restaurant@okhdfcbank' }, 400);
        if (b.ordering_enabled === true && !upiId && b.allow_counter_only !== true) {
          return json({ error: 'Add the restaurant UPI ID, or confirm counter-only ordering.' }, 400);
        }
        return json(await rpc('qr_save_settings', {
          p_venue_id: b.venue_id, p_ordering_enabled: b.ordering_enabled === true,
          p_upi_id: upiId, p_upi_name: text(b.upi_name, 120),
        }, bearer));
      }
      if (b.action === 'service-requests') {
        return json(await rpc('qr_counter_service_requests', { p_venue_id: b.venue_id }, bearer));
      }
      if (b.action === 'update-service-request') {
        if (!uuid.test(b.request_id || '')) return json({ error: 'Service request not found' }, 400);
        if (!['pending', 'accepted', 'completed', 'cancelled'].includes(b.status)) {
          return json({ error: 'Invalid service request status' }, 400);
        }
        return json(await rpc('qr_update_service_request', {
          p_venue_id: b.venue_id, p_request_id: b.request_id, p_status: b.status,
        }, bearer));
      }
      if (b.action === 'save-service-settings') {
        return json(await rpc('qr_save_service_settings', {
          p_venue_id: b.venue_id, p_service_enabled: b.service_enabled === true,
        }, bearer));
      }
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    if (!e.status) console.error('Order API error:', e.message);
    return json({ error: e.status ? e.message : 'Unable to complete this request. Please try again.' }, e.status || 500);
  }
}
export const config = {
  path: '/api/orders', method: ['POST'],
  rateLimit: { action: 'rate_limit', aggregateBy: ['ip', 'domain'], windowSize: 60, windowLimit: 60 },
};
