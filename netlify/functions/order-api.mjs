import { createHash, randomBytes } from 'node:crypto';

// YAM Table ordering: guest cart -> order -> pay by restaurant UPI QR
// (amount-specific upi:// intent) or pay at counter (payment pending on
// the counter dashboard). Prices are ALWAYS recomputed here from the
// venue menu; the client only sends item ids + quantities. UPI payment is
// confirmed by counter staff (guest taps "I have paid" -> claimed_paid),
// because a plain UPI QR has no automatic verification callback.

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});
const text = (v, n = 200) => String(v ?? '').trim().slice(0, n);
const hash = v => createHash('sha256').update(v).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const UPI_ID_RE = /^[a-zA-Z0-9.\-_]{2,64}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/;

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
    const url = env('SUPABASE_URL'), key = env('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !key) return json({ error: 'Ordering is not configured yet' }, 503);
    const headers = { apikey: key, 'content-type': 'application/json', Prefer: 'return=representation' };
    if (!key.startsWith('sb_secret_')) headers.Authorization = `Bearer ${key}`;
    async function db(path, method = 'GET', body) {
      const r = await fetch(`${url}/rest/v1/${path}`, {
        method, headers, body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) {
        const detail = await r.text().catch(() => '');
        const e = new Error(`Database request failed (${r.status})`);
        e.dbStatus = r.status; e.detail = detail.slice(0, 300);
        throw e;
      }
      return r.status === 204 ? null : r.json();
    }
    const setupPending = e => e.dbStatus === 404 || /restaurant_orders|ordering_enabled|upi_id|schema cache|does not exist/i.test(e.detail || '');

    async function venueBySlug(slug) {
      if (!/^[a-z0-9][a-z0-9-]{2,59}$/.test(slug || '')) return null;
      const rows = await db(`restaurant_venues?slug=eq.${encodeURIComponent(slug)}&published=eq.true&suspended=eq.false&limit=1`);
      return rows[0] || null;
    }
    async function actor() {
      const bearer = req.headers.get('authorization');
      if (!/^Bearer \S+$/.test(bearer || '')) return null;
      const r = await fetch(`${url}/auth/v1/user`, {
        headers: { apikey: key, Authorization: bearer }, signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return null;
      const user = await r.json();
      return uuid.test(user.id || '') ? user : null;
    }
    // Admin, setup agent (before handover), or assigned active manager.
    async function canManage(user, v) {
      const profiles = await db(`profiles?id=eq.${user.id}&select=id,role,active`);
      const p = profiles[0];
      if (p?.active === true && p.role === 'admin') return true;
      if (p?.active === true && p.role === 'worker' && v.owner_id === user.id && v.agent_support && !v.handed_over_at && !v.suspended) return true;
      const access = await db(`restaurant_manager_access?venue_id=eq.${v.id}&user_id=eq.${user.id}&active=eq.true&select=id`);
      return access.length > 0 && !v.suspended;
    }

    // ---- Guest: menu + ordering config (no scan event recorded) ----
    if (b.action === 'menu') {
      const v = await venueBySlug(b.slug);
      if (!v) return json({ error: 'This restaurant page is not published' }, 404);
      return json({
        venue: {
          id: v.id, name: v.name, slug: v.slug, currency: v.currency || 'INR',
          ordering_enabled: v.ordering_enabled === true,
          upi_available: UPI_ID_RE.test(v.upi_id || ''),
          menu: Array.isArray(v.menu) ? v.menu : [],
        },
      });
    }

    // ---- Guest: place order ----
    if (b.action === 'place') {
      const v = await venueBySlug(b.slug);
      if (!v) return json({ error: 'This restaurant page is not published' }, 404);
      if (v.ordering_enabled !== true) return json({ error: 'Ordering is not enabled for this restaurant yet' }, 400);
      const method = b.payment_method === 'upi' ? 'upi' : b.payment_method === 'counter' ? 'counter' : null;
      if (!method) return json({ error: 'Choose Pay online (UPI) or Pay at counter' }, 400);
      if (method === 'upi' && !UPI_ID_RE.test(v.upi_id || '')) {
        return json({ error: 'Online UPI is not set up here. Please pay at the counter.' }, 400);
      }
      const { items, total } = priceOrder(v.menu, b.items);
      const token = randomBytes(32).toString('hex');
      let rows;
      try {
        rows = await db('restaurant_orders', 'POST', {
          venue_id: v.id, items, total, currency: v.currency || 'INR',
          table_no: text(b.table_no, 30), customer_name: text(b.customer_name, 100),
          customer_phone: text(b.customer_phone, 20), note: text(b.note, 500),
          payment_method: method, payment_status: 'pending', order_status: 'new',
          guest_token_hash: hash(token),
        });
      } catch (e) {
        if (setupPending(e)) return json({ error: 'Ordering setup is pending. Please order with your server.' }, 503);
        throw e;
      }
      const order = rows[0];
      return json({
        order: {
          id: order.id, code: order.id.slice(0, 8).toUpperCase(), total,
          currency: order.currency, payment_method: method, payment_status: 'pending',
          items,
        },
        guest_token: token,
        upi_link: method === 'upi'
          ? upiLink({ upiId: v.upi_id, name: v.upi_name || v.name, amount: total, note: `Order ${order.id.slice(0, 8).toUpperCase()} ${v.name}` })
          : null,
        upi_id: method === 'upi' ? v.upi_id : null,
      });
    }

    // ---- Guest: "I have paid" (counter still verifies) ----
    if (b.action === 'claim-paid') {
      if (!uuid.test(b.order_id || '') || !/^[a-f0-9]{64}$/.test(b.guest_token || '')) {
        return json({ error: 'Invalid order' }, 400);
      }
      const rows = await db(`restaurant_orders?id=eq.${b.order_id}&guest_token_hash=eq.${hash(b.guest_token)}&limit=1`);
      const order = rows[0];
      if (!order) return json({ error: 'Order not found' }, 404);
      if (order.payment_status === 'pending') {
        await db(`restaurant_orders?id=eq.${order.id}`, 'PATCH', {
          payment_status: 'claimed_paid', updated_at: new Date().toISOString(),
        });
      }
      return json({ ok: true, payment_status: order.payment_status === 'paid' ? 'paid' : 'claimed_paid' });
    }

    // ---- Counter / manager (signed in) ----
    if (['my-venues', 'orders', 'update-order', 'save-settings'].includes(b.action)) {
      const user = await actor();
      if (!user) return json({ error: 'Please sign in' }, 401);

      if (b.action === 'my-venues') {
       try {
        const profiles = await db(`profiles?id=eq.${user.id}&select=id,role,active`);
        const p = profiles[0];
        let venues = [];
        if (p?.active === true && p.role === 'admin') {
          venues = await db('restaurant_venues?select=id,name,slug,published,ordering_enabled,upi_id,upi_name,currency&order=name.asc&limit=100');
        } else {
          const [owned, access] = await Promise.all([
            db(`restaurant_venues?owner_id=eq.${user.id}&select=id,name,slug,published,ordering_enabled,upi_id,upi_name,currency&limit=100`),
            db(`restaurant_manager_access?user_id=eq.${user.id}&active=eq.true&select=venue_id`),
          ]);
          const ids = [...new Set([...owned.map(v => v.id), ...access.map(a => a.venue_id)])];
          if (ids.length) {
            venues = await db(`restaurant_venues?id=in.(${ids.join(',')})&select=id,name,slug,published,ordering_enabled,upi_id,upi_name,currency&order=name.asc`);
          }
        }
        return json({ venues });
       } catch (e) {
        if (setupPending(e)) return json({ error: 'Ordering setup pending: run supabase/migrations/20261223160000_restaurant_ordering.sql in Supabase SQL Editor, then refresh.' }, 503);
        throw e;
       }
      }

      if (!uuid.test(b.venue_id || '')) return json({ error: 'Choose a restaurant' }, 400);
      const venueRows = await db(`restaurant_venues?id=eq.${b.venue_id}&limit=1`);
      const v = venueRows[0];
      if (!v) return json({ error: 'Restaurant not found' }, 404);
      if (!(await canManage(user, v))) return json({ error: 'You cannot manage this restaurant' }, 403);

      if (b.action === 'orders') {
        try {
          const orders = await db(
            `restaurant_orders?venue_id=eq.${v.id}&select=id,items,total,currency,table_no,customer_name,customer_phone,note,payment_method,payment_status,order_status,created_at,updated_at&order=created_at.desc&limit=100`);
          return json({
            venue: { id: v.id, name: v.name, slug: v.slug, ordering_enabled: v.ordering_enabled === true, upi_id: v.upi_id || '', upi_name: v.upi_name || '' },
            orders: orders.map(o => ({ ...o, code: o.id.slice(0, 8).toUpperCase() })),
          });
        } catch (e) {
          if (setupPending(e)) return json({ error: 'Ordering setup pending: run the ordering migration in Supabase SQL Editor.' }, 503);
          throw e;
        }
      }
      if (b.action === 'update-order') {
        if (!uuid.test(b.order_id || '')) return json({ error: 'Invalid order' }, 400);
        const patch = { updated_at: new Date().toISOString() };
        if (b.payment_status !== undefined) {
          if (!['pending', 'claimed_paid', 'paid', 'refunded'].includes(b.payment_status)) return json({ error: 'Invalid payment status' }, 400);
          patch.payment_status = b.payment_status;
        }
        if (b.order_status !== undefined) {
          if (!['new', 'accepted', 'preparing', 'served', 'cancelled'].includes(b.order_status)) return json({ error: 'Invalid order status' }, 400);
          patch.order_status = b.order_status;
        }
        const rows = await db(`restaurant_orders?id=eq.${b.order_id}&venue_id=eq.${v.id}`, 'PATCH', patch);
        if (!rows.length) return json({ error: 'Order not found' }, 404);
        return json({ ok: true });
      }
      if (b.action === 'save-settings') {
        const upiId = text(b.upi_id, 120);
        if (upiId && !UPI_ID_RE.test(upiId)) return json({ error: 'Enter a valid UPI ID like restaurant@okhdfcbank' }, 400);
        if (b.ordering_enabled === true && !upiId && b.allow_counter_only !== true) {
          // Counter-only ordering is allowed, but warn via explicit flag from UI.
          return json({ error: 'Add the restaurant UPI ID, or confirm counter-only ordering.' }, 400);
        }
        try {
          await db(`restaurant_venues?id=eq.${v.id}`, 'PATCH', {
            ordering_enabled: b.ordering_enabled === true,
            upi_id: upiId, upi_name: text(b.upi_name, 120) || v.name,
          });
        } catch (e) {
          if (setupPending(e)) return json({ error: 'Ordering setup pending: run the ordering migration in Supabase SQL Editor.' }, 503);
          throw e;
        }
        return json({ ok: true });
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
