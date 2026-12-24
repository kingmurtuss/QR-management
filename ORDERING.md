# Ordering + payment (UPI QR / pay at counter)

Guest flow: scan table QR → menu → **Add +** dishes → cart → table number +
name → choose payment:

- **Pay online (UPI)** — shows a QR + "Open UPI app" button for the
  restaurant's own UPI ID with the exact bill amount filled in
  (`upi://pay?pa=<restaurant-upi>&am=<total>&cu=INR`). Money goes directly
  to the restaurant. Guest taps **I have paid**; counter staff verify the
  credit in their UPI/bank app and tap **Mark paid** (a plain UPI QR has no
  automatic verification callback).
- **Pay at counter** — order appears on the counter dashboard as
  **payment pending**; staff collect cash/UPI at the counter and tap
  **Mark paid**.

Counter dashboard: `/restaurants/counter.html` — it reuses the same
Google/manager session as `/restaurants/` (same `qr-field-ops-auth`
storage key, legacy Supabase key migrated), and also offers its own
**Continue with Google** button returning straight to the counter page.
For that return URL to work, Supabase Auth → URL Configuration must
allow `https://cool-alpaca-655170.netlify.app/restaurants/counter.html`
(or a `.../restaurants/**` wildcard) in Redirect URLs, with Site URL
set to the Netlify origin. It lists orders, pending
payment total, accept/preparing/served/cancel, and ordering settings
(ordering on/off + restaurant UPI ID collected during restaurant setup).

## One-time setup

1. **Required, not optional:** Supabase → SQL Editor → run
   `supabase/migrations/20261223180000_qr_rpc_no_service_role.sql` once
   (idempotent, safe to re-run). It adds ordering columns if missing,
   a column-limited public-read RLS policy for published venues, and
   SECURITY DEFINER RPCs (`qr_public_venue`, `qr_place_order`,
   `qr_claim_paid`, feedback/loyalty/event, and signed-in counter RPCs
   that check `auth.uid()`).
2. Deploy (Netlify redeploys on push to `main`). Netlify only needs
   `SUPABASE_URL` + `SUPABASE_PUBLISHABLE_KEY` — **no service_role
   secret** is used by the guest or counter APIs, so no secret key
   needs to be copied between Supabase and Netlify.
3. Open `/restaurants/counter.html`, select the restaurant, enter its UPI
   ID, tick **Ordering ON**, save. Publish the menu as usual.

Prices are recomputed in SQL (`qr_place_order`) from the venue menu;
guests only send dish ids + quantities. Anon can only execute the RPCs
and read safe columns of published venues — no direct order writes.

## Why not YouPI PG?

Checked 23 Dec 2026: YouPI PG is an experimental, self-hosted gateway that
needs its own always-on server plus an Android phone reading bank SMS/email
alerts to auto-verify, suggests ≤20 transactions/day per account, and is
explicitly not bank/NPCI-approved or production-ready. For many restaurants
that is heavy and risky. The direct UPI QR above needs no extra server, no
gateway fee, and counter confirmation is honest and reliable for dine-in.
Revisit a regulated aggregator (e.g. Razorpay) if automatic verification or
cards/netbanking are needed later.

## Call for service (waiter / bill / water)

Guest flow: scan table QR (or tap the NFC table card) → **🛎 Call for
service** button (bottom-left, shown when service is ON) → table number
(prefilled from the link or remembered on the phone) + optional note →
tap **🔔 Call Waiter**, **🧾 Request Bill**, **💧 Water**,
**🧹 Clean Table** or **📖 Printed Menu** → "Request sent! Staff has
been alerted."

Counter dashboard (`/restaurants/counter.html`) shows a
**🛎 Service requests** card above Orders with a pending count pill;
new pending requests beep. Staff tap **Accept**, then **Done ✓**
(or **Cancel**). The card also has the **Service requests ON/OFF**
toggle for the restaurant (default ON once the migration runs).

Per-table QR/NFC cards: link each table's card to
`/restaurants/?venue=<slug>&table=<n>` (e.g.
`?venue=zaika-darbar&table=5`) so the table number is prefilled for
both service calls and checkout; the guest can still edit it.
Repeat taps of the same request from the same table within 2 minutes
return the existing open request instead of creating duplicates.

One-time setup: Supabase → SQL Editor → run
`supabase/migrations/20261224193000_service_requests.sql` once
(idempotent, safe to re-run; requires the earlier
`20261223180000_qr_rpc_no_service_role.sql` RPCs). Until it runs, the
guest button stays hidden and the counter card shows a setup-pending
note while orders keep working. No service_role secret is used:
guests and counter go through SECURITY DEFINER RPCs
(`qr_request_service`, `qr_counter_service_requests`,
`qr_update_service_request`, `qr_save_service_settings`).
