-- YAM Table ordering + UPI/counter payment (additive).
-- Run once in Supabase SQL Editor. Guests never touch these tables directly;
-- the rate-limited Netlify order API uses the service role and validates
-- prices server-side from restaurant_venues.menu.
begin;
alter table public.restaurant_venues
  add column if not exists ordering_enabled boolean not null default false,
  add column if not exists upi_id text not null default '' check (length(upi_id) <= 120),
  add column if not exists upi_name text not null default '' check (length(upi_name) <= 120);

create table if not exists public.restaurant_orders (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.restaurant_venues(id),
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 30),
  total numeric(12,2) not null check (total > 0),
  currency text not null default 'INR',
  table_no text not null default '' check (length(table_no) <= 30),
  customer_name text not null default '' check (length(customer_name) <= 100),
  customer_phone text not null default '' check (length(customer_phone) <= 20),
  note text not null default '' check (length(note) <= 500),
  payment_method text not null check (payment_method in ('upi','counter')),
  payment_status text not null default 'pending'
    check (payment_status in ('pending','claimed_paid','paid','refunded')),
  order_status text not null default 'new'
    check (order_status in ('new','accepted','preparing','served','cancelled')),
  guest_token_hash text not null check (length(guest_token_hash) = 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists restaurant_orders_venue_time
  on public.restaurant_orders(venue_id, created_at desc);
alter table public.restaurant_orders enable row level security;
-- No anon/authenticated policies: only the server (service_role) reads/writes.
revoke all on public.restaurant_orders from public, anon, authenticated;
grant all on public.restaurant_orders to service_role;
commit;
