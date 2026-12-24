-- Call for service: guest taps table QR/NFC card -> Call Waiter / Request
-- Bill / Water / Clean Table / Printed Menu -> counter portal alert with
-- table number, staff Accept + mark Done.
-- Run once in Supabase SQL Editor (idempotent, safe to re-run). Same model
-- as 20261223180000_qr_rpc_no_service_role.sql: publishable (anon) key +
-- SECURITY DEFINER RPCs, no service_role secret anywhere. Anon/authenticated
-- get EXECUTE on the RPCs only; no direct table access.
begin;

alter table public.restaurant_venues
  add column if not exists service_enabled boolean not null default true;

create table if not exists public.restaurant_service_requests (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.restaurant_venues(id) on delete cascade,
  request_type text not null check (request_type in ('waiter','bill','water','clean','menu')),
  table_no text not null default '',
  note text not null default '',
  status text not null default 'pending'
    check (status in ('pending','accepted','completed','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists restaurant_service_requests_venue_status_created_idx
  on public.restaurant_service_requests (venue_id, status, created_at desc);

-- RPC-only, like orders: RLS on and no direct table access for app roles.
alter table public.restaurant_service_requests enable row level security;
revoke all on public.restaurant_service_requests from public, anon, authenticated;

-- ---------- guest RPC (anon + authenticated) ----------
create or replace function public.qr_request_service(
  p_slug text, p_request_type text, p_table_no text, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v public.restaurant_venues;
  r public.restaurant_service_requests;
  v_table text := left(trim(coalesce(p_table_no,'')), 30);
begin
  select * into v from public.restaurant_venues
   where slug = p_slug and published = true and coalesce(suspended,false) = false;
  if not found then raise exception 'This restaurant page is not published'; end if;
  if not coalesce(v.service_enabled,false) then
    raise exception 'Service requests are not enabled for this restaurant yet'; end if;
  if p_request_type is null
     or p_request_type not in ('waiter','bill','water','clean','menu') then
    raise exception 'Choose a service request'; end if;
  if v_table = '' then raise exception 'Enter your table number'; end if;

  -- Dedupe: same table + same request already open in the last 2 minutes
  -- returns the existing row instead of spamming the counter queue.
  select * into r from public.restaurant_service_requests
   where venue_id = v.id and table_no = v_table
     and request_type = p_request_type
     and status in ('pending','accepted')
     and created_at > now() - interval '2 minutes'
   order by created_at desc limit 1;
  if not found then
    insert into public.restaurant_service_requests
      (venue_id, request_type, table_no, note)
    values (v.id, p_request_type, v_table, left(coalesce(p_note,''),200))
    returning * into r;
  end if;

  return jsonb_build_object(
    'request', jsonb_build_object('id', r.id, 'request_type', r.request_type,
      'table_no', r.table_no, 'status', r.status, 'created_at', r.created_at),
    'venue_name', v.name);
end $$;

-- ---------- counter RPCs (signed-in only; auth.uid() checked) ----------
create or replace function public.qr_counter_service_requests(p_venue_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v public.restaurant_venues; requests jsonb;
begin
  if auth.uid() is null then raise exception 'Please sign in'; end if;
  select * into v from public.restaurant_venues where id = p_venue_id;
  if not found then raise exception 'Restaurant not found'; end if;
  if not public.qr_can_manage(p_venue_id) then
    raise exception 'You cannot manage this restaurant'; end if;
  select coalesce(jsonb_agg(x order by ord, ca desc), '[]'::jsonb) into requests from (
    select jsonb_build_object('id',s.id,'request_type',s.request_type,
      'table_no',s.table_no,'note',s.note,'status',s.status,
      'created_at',s.created_at,'updated_at',s.updated_at) as x,
      case when s.status in ('pending','accepted') then 0 else 1 end as ord,
      s.created_at as ca
    from public.restaurant_service_requests s where s.venue_id = v.id
    order by ord, s.created_at desc
    limit 100) q;
  return jsonb_build_object(
    'venue', jsonb_build_object('id',v.id,'name',v.name,
      'service_enabled',coalesce(v.service_enabled,false)),
    'requests', requests);
end $$;

create or replace function public.qr_update_service_request(
  p_venue_id uuid, p_request_id uuid, p_status text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Please sign in'; end if;
  if not public.qr_can_manage(p_venue_id) then
    raise exception 'You cannot manage this restaurant'; end if;
  if p_status is null
     or p_status not in ('pending','accepted','completed','cancelled') then
    raise exception 'Invalid service request status'; end if;
  update public.restaurant_service_requests set
    status = p_status,
    completed_at = case when p_status = 'completed' then now() else completed_at end,
    updated_at = now()
  where id = p_request_id and venue_id = p_venue_id;
  if not found then raise exception 'Service request not found'; end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.qr_save_service_settings(
  p_venue_id uuid, p_service_enabled boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Please sign in'; end if;
  if not public.qr_can_manage(p_venue_id) then
    raise exception 'You cannot manage this restaurant'; end if;
  update public.restaurant_venues
     set service_enabled = coalesce(p_service_enabled,false)
   where id = p_venue_id;
  if not found then raise exception 'Restaurant not found'; end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.qr_request_service(text,text,text,text) from public;
revoke all on function public.qr_counter_service_requests(uuid) from public, anon;
revoke all on function public.qr_update_service_request(uuid,uuid,text) from public, anon;
revoke all on function public.qr_save_service_settings(uuid,boolean) from public, anon;
grant execute on function public.qr_request_service(text,text,text,text) to anon, authenticated;
grant execute on function public.qr_counter_service_requests(uuid) to authenticated;
grant execute on function public.qr_update_service_request(uuid,uuid,text) to authenticated;
grant execute on function public.qr_save_service_settings(uuid,boolean) to authenticated;

notify pgrst, 'reload schema';
commit;

-- Verify: should return Zaika Darbar with service_enabled = true.
select slug, name, published, service_enabled
from public.restaurant_venues where slug = 'zaika-darbar';
