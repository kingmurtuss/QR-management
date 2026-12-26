-- QR guest/counter without service_role: publishable (anon) key + RLS + RPC.
-- Run once in Supabase SQL Editor (idempotent). Netlify only needs
-- SUPABASE_URL + SUPABASE_PUBLISHABLE_KEY (already set). No secret key
-- needs to be copied anywhere. All privileged work happens inside
-- SECURITY DEFINER functions that validate inputs and re-price orders
-- from the venue menu; anon/authenticated get EXECUTE only, plus a
-- column-limited public read of published venues.
begin;

-- Columns the code relies on (no-ops if the earlier setup already ran).
alter table public.restaurant_venues
  add column if not exists ordering_enabled boolean not null default false,
  add column if not exists upi_id text not null default '',
  add column if not exists upi_name text not null default '',
  add column if not exists suspended boolean not null default false,
  add column if not exists agent_support boolean not null default false,
  add column if not exists handed_over_at timestamptz,
  add column if not exists handed_over_by uuid,
  add column if not exists theme text;
alter table public.restaurant_orders
  add column if not exists venue_id uuid references public.restaurant_venues(id),
  add column if not exists items jsonb not null default '[]'::jsonb,
  add column if not exists total numeric(12,2) not null default 0,
  add column if not exists currency text not null default 'INR',
  add column if not exists table_no text not null default '',
  add column if not exists customer_name text not null default '',
  add column if not exists customer_phone text not null default '',
  add column if not exists note text not null default '',
  add column if not exists payment_method text not null default 'counter',
  add column if not exists payment_status text not null default 'pending',
  add column if not exists order_status text not null default 'new',
  add column if not exists guest_token_hash text not null default '',
  add column if not exists paid_at timestamptz,
  add column if not exists created_at timestamptz not null default now(),
  add column if not exists updated_at timestamptz not null default now();

-- Legacy NOT NULL columns we do not supply must not block RPC inserts.
do $$
declare r record; keep text[];
begin
  for r in
    select table_name, column_name from information_schema.columns
    where table_schema='public'
      and table_name in ('restaurant_orders','restaurant_events','restaurant_feedback','restaurant_members')
      and is_nullable='NO' and column_default is null and is_identity='NO'
  loop
    keep := case r.table_name
      when 'restaurant_orders' then array['venue_id','items','total','currency','table_no','customer_name','customer_phone','note','payment_method','payment_status','order_status','guest_token_hash']
      when 'restaurant_events' then array['venue_id','event']
      when 'restaurant_feedback' then array['venue_id','rating','food','service','message','name']
      else array['venue_id','name','token_hash'] end;
    if not (r.column_name = any(keep)) then
      execute format('alter table public.%I alter column %I drop not null', r.table_name, r.column_name);
    end if;
  end loop;
end $$;

-- Public venue read: published + not suspended, safe columns only
-- (no wifi_password, owner, or agent fields; wifi password is returned
-- by the RPC only when wifi_enabled).
alter table public.restaurant_venues enable row level security;
drop policy if exists qr_public_venue_read on public.restaurant_venues;
create policy qr_public_venue_read on public.restaurant_venues
  for select to anon, authenticated
  using (published = true and coalesce(suspended,false) = false);
grant select (id, slug, name, tagline, address, accent, currency,
  wifi_enabled, wifi_ssid, loyalty_enabled, reward_name, reward_target,
  menu, published, ordering_enabled, upi_id, upi_name, theme, suspended)
  on public.restaurant_venues to anon, authenticated;
-- Guests never write orders directly; only via qr_place_order below.
revoke insert, update, delete on public.restaurant_orders from anon;

drop function if exists public.qr_submit_feedback(uuid,int,int,int,text,text);
drop function if exists public.qr_join_loyalty(uuid,text,text);
drop function if exists public.qr_get_card(uuid,text);
drop function if exists public.qr_record_event(uuid,text);
drop function if exists public.qr_public_venue(text,boolean);
drop function if exists public.qr_place_order(text,jsonb,text,text,text,text,text,text);
drop function if exists public.qr_claim_paid(uuid,text);
drop function if exists public.qr_my_venues();
drop function if exists public.qr_counter_orders(uuid);
drop function if exists public.qr_update_order(uuid,uuid,text,text);
drop function if exists public.qr_save_settings(uuid,boolean,text,text);

-- ---------- helpers (not granted to anon/authenticated) ----------
create or replace function public.qr_venue_json(v public.restaurant_venues)
returns jsonb language sql stable security definer set search_path = public as $$
  select (to_jsonb(v) - 'owner_id' - 'created_by' - 'agent_support'
          - 'suspended' - 'handed_over_at' - 'handed_over_by')
         || case when coalesce(v.wifi_enabled,false) then '{}'::jsonb
                 else jsonb_build_object('wifi_ssid','','wifi_password','') end;
$$;

create or replace function public.qr_can_manage(p_venue_id uuid)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare v public.restaurant_venues; p record; uid uuid := auth.uid();
begin
  if uid is null then return false; end if;
  select * into v from public.restaurant_venues where id = p_venue_id;
  if not found then return false; end if;
  select role, active into p from public.profiles where id = uid;
  if p.active and p.role = 'admin' then return true; end if;
  if coalesce(v.suspended,false) then return false; end if;
  if p.active and p.role = 'worker' and v.owner_id = uid
     and coalesce(v.agent_support,false) and v.handed_over_at is null then return true; end if;
  return exists (select 1 from public.restaurant_manager_access
                 where venue_id = v.id and user_id = uid and active = true);
end $$;

-- ---------- guest RPCs (anon + authenticated) ----------
create or replace function public.qr_public_venue(p_slug text, p_record_scan boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.restaurant_venues; themes jsonb := '[]'::jsonb;
begin
  select * into v from public.restaurant_venues
   where slug = p_slug and published = true and coalesce(suspended,false) = false;
  if not found then raise exception 'This restaurant page is not published'; end if;
  begin
    select coalesce(jsonb_agg(jsonb_build_object(
             'venue_id', venue_id, 'kind', kind, 'status', status,
             'service_name', service_name)), '[]'::jsonb)
      into themes from public.restaurant_requests
     where venue_id = v.id and kind = 'addon' and status = 'completed';
  exception when others then themes := '[]'::jsonb; end;
  if p_record_scan then
    insert into public.restaurant_events (venue_id, event) values (v.id, 'scan');
  end if;
  return jsonb_build_object('venue', public.qr_venue_json(v), 'theme_requests', themes);
end $$;

create or replace function public.qr_guest_venue_id(p_venue_id uuid)
returns public.restaurant_venues language plpgsql stable security definer set search_path = public as $$
declare v public.restaurant_venues;
begin
  select * into v from public.restaurant_venues
   where id = p_venue_id and published = true and coalesce(suspended,false) = false;
  if not found then raise exception 'This restaurant page is not published'; end if;
  return v;
end $$;

create or replace function public.qr_submit_feedback(
  p_venue_id uuid, p_rating int, p_food int, p_service int,
  p_message text, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.qr_guest_venue_id(p_venue_id);
  if p_rating is null or p_rating < 1 or p_rating > 5 then
    raise exception 'Choose a rating from 1 to 5'; end if;
  insert into public.restaurant_feedback (venue_id, rating, food, service, message, name)
  values (p_venue_id, p_rating, p_food, p_service,
          left(coalesce(p_message,''),2000), left(coalesce(p_name,''),100));
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.qr_join_loyalty(
  p_venue_id uuid, p_name text, p_token_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.restaurant_venues; card jsonb;
begin
  v := public.qr_guest_venue_id(p_venue_id);
  if not coalesce(v.loyalty_enabled,false) then
    raise exception 'Loyalty is currently unavailable'; end if;
  if coalesce(trim(p_name),'') = '' then raise exception 'Enter your first name'; end if;
  insert into public.restaurant_members (venue_id, name, token_hash)
  values (p_venue_id, left(trim(p_name),100), p_token_hash)
  returning to_jsonb(restaurant_members) - 'token_hash' into card;
  return jsonb_build_object('card', card);
end $$;

create or replace function public.qr_get_card(p_venue_id uuid, p_token_hash text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare card jsonb;
begin
  perform public.qr_guest_venue_id(p_venue_id);
  select jsonb_build_object('id',id,'name',name,'stamps',stamps,
           'redemptions',redemptions,'created_at',created_at,'updated_at',updated_at)
    into card from public.restaurant_members
   where venue_id = p_venue_id and token_hash = p_token_hash limit 1;
  if card is null then raise exception 'Card not found on this device'; end if;
  return jsonb_build_object('card', card);
end $$;

create or replace function public.qr_record_event(p_venue_id uuid, p_event text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform public.qr_guest_venue_id(p_venue_id);
  if p_event not in ('menu','wifi','loyalty','review') then
    raise exception 'Invalid event'; end if;
  insert into public.restaurant_events (venue_id, event) values (p_venue_id, p_event);
  return jsonb_build_object('ok', true);
end $$;

-- Order insert: prices recomputed here from the menu; client sends ids+qty.
create or replace function public.qr_place_order(
  p_slug text, p_items jsonb, p_table_no text, p_customer_name text,
  p_customer_phone text, p_note text, p_payment_method text,
  p_guest_token_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v public.restaurant_venues; req jsonb; dish jsonb; qty int; price numeric;
  items jsonb := '[]'::jsonb; total numeric := 0; o public.restaurant_orders;
begin
  select * into v from public.restaurant_venues
   where slug = p_slug and published = true and coalesce(suspended,false) = false;
  if not found then raise exception 'This restaurant page is not published'; end if;
  if not coalesce(v.ordering_enabled,false) then
    raise exception 'Ordering is not enabled for this restaurant yet'; end if;
  if p_payment_method not in ('upi','counter') then
    raise exception 'Choose Pay online (UPI) or Pay at counter'; end if;
  if p_payment_method = 'upi' and coalesce(v.upi_id,'') !~
     '^[A-Za-z0-9.\-_]{2,64}@[A-Za-z][A-Za-z0-9.\-]{1,63}$' then
    raise exception 'Online UPI is not set up here. Please pay at the counter.'; end if;
  if jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) < 1 or jsonb_array_length(p_items) > 30 then
    raise exception 'Add at least one dish to your order'; end if;
  for req in select * from jsonb_array_elements(p_items) loop
    qty := (req->>'qty')::int;
    if qty is null or qty < 1 or qty > 20 then raise exception 'Invalid quantity'; end if;
    select d into dish from jsonb_array_elements(coalesce(v.menu,'[]'::jsonb)) d
     where d->>'id' = req->>'id' limit 1;
    if dish is null or coalesce((dish->>'available')::boolean, true) = false then
      raise exception 'One dish is no longer available. Please refresh the menu.'; end if;
    price := (dish->>'price')::numeric;
    if price is null or price < 0 then
      raise exception 'Menu price is not set for one dish'; end if;
    total := total + round(price * qty, 2);
    items := items || jsonb_build_object('id', dish->>'id', 'name', left(dish->>'name',160),
      'price', price, 'qty', qty, 'line_total', round(price * qty, 2));
  end loop;
  if total <= 0 then raise exception 'Order total must be more than zero'; end if;
  insert into public.restaurant_orders
    (venue_id, items, total, currency, table_no, customer_name, customer_phone,
     note, payment_method, payment_status, order_status, guest_token_hash)
  values (v.id, items, total, coalesce(v.currency,'INR'),
    left(coalesce(p_table_no,''),30), left(coalesce(p_customer_name,''),100),
    left(coalesce(p_customer_phone,''),20), left(coalesce(p_note,''),500),
    p_payment_method, 'pending', 'new', p_guest_token_hash)
  returning * into o;
  return jsonb_build_object(
    'order', jsonb_build_object('id', o.id, 'total', o.total, 'currency', o.currency,
      'payment_method', o.payment_method, 'payment_status', o.payment_status,
      'items', o.items),
    'upi_id', case when p_payment_method='upi' then v.upi_id end,
    'upi_name', coalesce(nullif(v.upi_name,''), v.name),
    'venue_name', v.name);
end $$;

create or replace function public.qr_claim_paid(p_order_id uuid, p_guest_token_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st text;
begin
  update public.restaurant_orders
     set payment_status = 'claimed_paid', updated_at = now()
   where id = p_order_id and guest_token_hash = p_guest_token_hash
     and payment_status = 'pending'
  returning payment_status into st;
  if st is null then
    select payment_status into st from public.restaurant_orders
     where id = p_order_id and guest_token_hash = p_guest_token_hash;
    if st is null then raise exception 'Order not found'; end if;
  end if;
  return jsonb_build_object('ok', true,
    'payment_status', case when st='paid' then 'paid' else 'claimed_paid' end);
end $$;

-- ---------- counter RPCs (signed-in only; auth.uid() checked) ----------
create or replace function public.qr_my_venues()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare uid uuid := auth.uid(); p record; result jsonb;
begin
  if uid is null then raise exception 'Please sign in'; end if;
  select role, active into p from public.profiles where id = uid;
  select coalesce(jsonb_agg(x order by x->>'name'), '[]'::jsonb) into result from (
    select jsonb_build_object('id',v.id,'name',v.name,'slug',v.slug,
      'published',v.published,'ordering_enabled',coalesce(v.ordering_enabled,false),
      'upi_id',coalesce(v.upi_id,''),'upi_name',coalesce(v.upi_name,''),
      'currency',coalesce(v.currency,'INR')) as x
    from public.restaurant_venues v
    where (p.active and p.role='admin')
       or v.owner_id = uid
       or exists (select 1 from public.restaurant_manager_access a
                  where a.venue_id=v.id and a.user_id=uid and a.active=true)
    limit 100) s;
  return jsonb_build_object('venues', result);
end $$;

create or replace function public.qr_counter_orders(p_venue_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v public.restaurant_venues; orders jsonb;
begin
  if auth.uid() is null then raise exception 'Please sign in'; end if;
  select * into v from public.restaurant_venues where id = p_venue_id;
  if not found then raise exception 'Restaurant not found'; end if;
  if not public.qr_can_manage(p_venue_id) then
    raise exception 'You cannot manage this restaurant'; end if;
  select coalesce(jsonb_agg(x order by x->>'created_at' desc), '[]'::jsonb) into orders from (
    select jsonb_build_object('id',o.id,'code',upper(left(o.id::text,8)),
      'items',o.items,'total',o.total,'currency',o.currency,'table_no',o.table_no,
      'customer_name',o.customer_name,'customer_phone',o.customer_phone,'note',o.note,
      'payment_method',o.payment_method,'payment_status',o.payment_status,
      'order_status',o.order_status,'created_at',o.created_at,'updated_at',o.updated_at) as x
    from public.restaurant_orders o where o.venue_id = v.id
    order by o.created_at desc limit 100) s;
  return jsonb_build_object(
    'venue', jsonb_build_object('id',v.id,'name',v.name,'slug',v.slug,
      'ordering_enabled',coalesce(v.ordering_enabled,false),
      'upi_id',coalesce(v.upi_id,''),'upi_name',coalesce(v.upi_name,'')),
    'orders', orders);
end $$;

create or replace function public.qr_update_order(
  p_venue_id uuid, p_order_id uuid, p_payment_status text, p_order_status text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Please sign in'; end if;
  if not public.qr_can_manage(p_venue_id) then
    raise exception 'You cannot manage this restaurant'; end if;
  if p_payment_status is not null and p_payment_status not in
     ('pending','claimed_paid','paid','refunded') then
    raise exception 'Invalid payment status'; end if;
  if p_order_status is not null and p_order_status not in
     ('new','accepted','preparing','served','cancelled') then
    raise exception 'Invalid order status'; end if;
  update public.restaurant_orders set
    payment_status = coalesce(p_payment_status, payment_status),
    order_status = coalesce(p_order_status, order_status),
    paid_at = case when p_payment_status='paid' then now() else paid_at end,
    updated_at = now()
  where id = p_order_id and venue_id = p_venue_id;
  if not found then raise exception 'Order not found'; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.qr_save_settings(
  p_venue_id uuid, p_ordering_enabled boolean, p_upi_id text, p_upi_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Please sign in'; end if;
  if not public.qr_can_manage(p_venue_id) then
    raise exception 'You cannot manage this restaurant'; end if;
  if coalesce(p_upi_id,'') <> '' and p_upi_id !~
     '^[A-Za-z0-9.\-_]{2,64}@[A-Za-z][A-Za-z0-9.\-]{1,63}$' then
    raise exception 'Enter a valid UPI ID like restaurant@okhdfcbank'; end if;
  update public.restaurant_venues set
    ordering_enabled = coalesce(p_ordering_enabled,false),
    upi_id = left(coalesce(p_upi_id,''),120),
    upi_name = left(coalesce(nullif(p_upi_name,''),
      (select name from public.restaurant_venues where id=p_venue_id)),120)
  where id = p_venue_id;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.qr_venue_json(public.restaurant_venues) from public, anon, authenticated;
revoke all on function public.qr_can_manage(uuid) from public, anon, authenticated;
revoke all on function public.qr_guest_venue_id(uuid) from public, anon, authenticated;
grant execute on function public.qr_public_venue(text, boolean) to anon, authenticated;
grant execute on function public.qr_submit_feedback(uuid,int,int,int,text,text) to anon, authenticated;
grant execute on function public.qr_join_loyalty(uuid,text,text) to anon, authenticated;
grant execute on function public.qr_get_card(uuid,text) to anon, authenticated;
grant execute on function public.qr_record_event(uuid,text) to anon, authenticated;
grant execute on function public.qr_place_order(text,jsonb,text,text,text,text,text,text) to anon, authenticated;
grant execute on function public.qr_claim_paid(uuid,text) to anon, authenticated;
grant execute on function public.qr_my_venues() to authenticated;
grant execute on function public.qr_counter_orders(uuid) to authenticated;
grant execute on function public.qr_update_order(uuid,uuid,text,text) to authenticated;
grant execute on function public.qr_save_settings(uuid,boolean,text,text) to authenticated;

notify pgrst, 'reload schema';
commit;

-- Verify: should return Zaika Darbar with 12 dishes.
select slug, name, published, ordering_enabled, jsonb_array_length(menu) as dishes
from public.restaurant_venues where slug = 'zaika-darbar';
