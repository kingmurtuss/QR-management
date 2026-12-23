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
-- Demo restaurant seed: run once in Supabase SQL Editor (idempotent upsert by slug)
insert into public.restaurant_venues
 (owner_id, slug, name, tagline, address, accent, currency, wifi_enabled, wifi_ssid, wifi_password,
  loyalty_enabled, reward_name, reward_target, menu, published, ordering_enabled, upi_id, upi_name)
select u.id, 'zaika-darbar', 'Zaika Darbar',
 'Hyderabadi biryani, kebabs aur chai — scan karke order karo',
 'Banjara Hills, Hyderabad', '#a44b32', 'INR', true, 'Zaika Darbar Guest', 'welcome123',
 true, 'A coffee on the house', 6,
 $menu$[{"id": "1", "name": "Chicken Biryani", "category": "Biryani", "description": "Hyderabadi dum biryani, raita aur mirchi ka salan ke saath.", "price": 299, "diet": "Non-veg", "allergens": "", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "2", "name": "Mutton Biryani", "category": "Biryani", "description": "Slow-cooked mutton, fragrant basmati, saffron.", "price": 399, "diet": "Non-veg", "allergens": "", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "3", "name": "Veg Biryani", "category": "Biryani", "description": "Seasonal sabzi, whole spices, raita.", "price": 199, "diet": "Vegetarian", "allergens": "Milk", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "4", "name": "Butter Chicken", "category": "Mains", "description": "Creamy tomato makhani, tandoori chicken.", "price": 329, "diet": "Non-veg", "allergens": "Milk", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "5", "name": "Paneer Butter Masala", "category": "Mains", "description": "Soft paneer, rich makhani gravy.", "price": 279, "diet": "Vegetarian", "allergens": "Milk", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "6", "name": "Dal Tadka", "category": "Mains", "description": "Yellow dal, ghee tadka, garlic.", "price": 189, "diet": "Vegetarian", "allergens": "", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "7", "name": "Chicken 65", "category": "Starters", "description": "Spicy, curry leaves, lemon.", "price": 249, "diet": "Non-veg", "allergens": "Egg", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "8", "name": "Apollo Fish", "category": "Starters", "description": "Batter fish tossed in spicy sauce.", "price": 299, "diet": "Non-veg", "allergens": "Fish", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "9", "name": "Veg Manchuria", "category": "Starters", "description": "Crisp veg dumplings, garlic sauce.", "price": 179, "diet": "Vegetarian", "allergens": "Gluten, soy", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "10", "name": "Butter Naan", "category": "Breads", "description": "Tandoor naan, butter brush.", "price": 59, "diet": "Vegetarian", "allergens": "Gluten, milk", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "11", "name": "Sweet Lassi", "category": "Drinks", "description": "Thick curd, malai top.", "price": 99, "diet": "Vegetarian", "allergens": "Milk", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}, {"id": "12", "name": "Gulab Jamun (2 pc)", "category": "Desserts", "description": "Warm jamun, rose syrup.", "price": 89, "diet": "Vegetarian", "allergens": "Milk, gluten", "image": "https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=800&q=80", "available": true}]$menu$::jsonb,
 true, true, 'demo@upi', 'DEMO ONLY — do not pay'
from auth.users u where u.email='murtazaalisuratwala@gmail.com'
on conflict (slug) do update set
 name=excluded.name, tagline=excluded.tagline, address=excluded.address,
 menu=excluded.menu, published=true, ordering_enabled=true,
 upi_id='demo@upi', upi_name='DEMO ONLY — do not pay',
 wifi_enabled=true, wifi_ssid='Zaika Darbar Guest', wifi_password='welcome123';
select slug, name, published, ordering_enabled, jsonb_array_length(menu) as dishes
from public.restaurant_venues where slug='zaika-darbar';
