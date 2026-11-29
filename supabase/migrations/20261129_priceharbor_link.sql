-- KitchenPro <-> PriceHarbor price link (2026-11-29)
alter table public.ingredients
  add column if not exists price_source text not null default 'manual',
  add column if not exists ph_key text,
  add column if not exists ph_name text,
  add column if not exists ph_unit text,          -- '$/lb' | '$/ea' as PriceHarbor tracks it
  add column if not exists ph_factor numeric,     -- KitchenPro units in one PriceHarbor unit, only when units don't convert
  add column if not exists ph_price numeric,      -- PriceHarbor price per its own unit, last synced
  add column if not exists ph_price_kind text,    -- 'invoice' | 'quote'
  add column if not exists ph_vendor text,
  add column if not exists ph_date date,
  add column if not exists ph_synced_at timestamptz;
do $$ begin
  alter table public.ingredients add constraint ingredients_price_source_chk check (price_source in ('manual','priceharbor'));
exception when duplicate_object then null; end $$;
create index if not exists ingredients_owner_ph_key on public.ingredients(owner_id, ph_key);

-- Shared starter ingredients (owner_id null) stay readable, but nobody can edit or delete them
drop policy if exists "users update own ingredients" on public.ingredients;
drop policy if exists "users delete own ingredients" on public.ingredients;
drop policy if exists "users insert own ingredients" on public.ingredients;
create policy "users update own ingredients" on public.ingredients for update using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy "users delete own ingredients" on public.ingredients for delete using ((select auth.uid()) = owner_id);
create policy "users insert own ingredients" on public.ingredients for insert with check ((select auth.uid()) = owner_id);

-- Per-kitchen settings
create table if not exists public.kitchen_settings (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  target_food_cost numeric not null default 30,
  updated_at timestamptz not null default now()
);
alter table public.kitchen_settings enable row level security;
drop policy if exists "own kitchen settings" on public.kitchen_settings;
create policy "own kitchen settings" on public.kitchen_settings for all using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);

-- Plate-cost snapshot written by KitchenPro, read by HQ
create table if not exists public.kitchen_dish_costs (
  recipe_id uuid primary key references public.recipes(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  category text,
  menu_price numeric,
  cost_per_serving numeric,
  food_cost_pct numeric,
  prev_food_cost_pct numeric,
  changed_at timestamptz,          -- when food_cost_pct last moved 0.5 pt or more
  drivers jsonb,                    -- top cost ingredients [{name, cost, vendor, source}]
  updated_at timestamptz not null default now()
);
create index if not exists kitchen_dish_costs_owner on public.kitchen_dish_costs(owner_id);
alter table public.kitchen_dish_costs enable row level security;
drop policy if exists "own dish costs" on public.kitchen_dish_costs;
create policy "own dish costs" on public.kitchen_dish_costs for all using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);

-- invoice-uploads bucket: each signed-in user only reaches files under their own folder (was: anyone, any file)
drop policy if exists invoice_uploads_insert on storage.objects;
drop policy if exists invoice_uploads_select on storage.objects;
drop policy if exists invoice_uploads_delete on storage.objects;
create policy invoice_uploads_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'invoice-uploads' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy invoice_uploads_select on storage.objects for select to authenticated
  using (bucket_id = 'invoice-uploads' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy invoice_uploads_delete on storage.objects for delete to authenticated
  using (bucket_id = 'invoice-uploads' and (storage.foldername(name))[1] = (select auth.uid())::text);
