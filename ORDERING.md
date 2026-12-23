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

Counter dashboard: `/restaurants/counter.html` (sign in at `/restaurants/`
first with the manager/agent/admin login). It lists orders, pending
payment total, accept/preparing/served/cancel, and ordering settings
(ordering on/off + restaurant UPI ID collected during restaurant setup).

## One-time setup

1. Supabase → SQL Editor → run
   `supabase/migrations/20261223160000_restaurant_ordering.sql` once.
2. Deploy (Netlify redeploys on push to `main`).
3. Open `/restaurants/counter.html`, select the restaurant, enter its UPI
   ID, tick **Ordering ON**, save. Publish the menu as usual.

Prices are recomputed server-side from the venue menu in
`netlify/functions/order-api.mjs`; guests only send dish ids + quantities.
Orders live in `restaurant_orders` (RLS on, service-role only).

## Why not YouPI PG?

Checked 23 Dec 2026: YouPI PG is an experimental, self-hosted gateway that
needs its own always-on server plus an Android phone reading bank SMS/email
alerts to auto-verify, suggests ≤20 transactions/day per account, and is
explicitly not bank/NPCI-approved or production-ready. For many restaurants
that is heavy and risky. The direct UPI QR above needs no extra server, no
gateway fee, and counter confirmation is honest and reliable for dine-in.
Revisit a regulated aggregator (e.g. Razorpay) if automatic verification or
cards/netbanking are needed later.
