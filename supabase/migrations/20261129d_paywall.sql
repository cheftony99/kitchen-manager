-- KitchenPro paywall in the database (2026-11-29)
-- Signed-in users can always READ their own KitchenPro data. Adding, changing or deleting needs a current
-- KitchenPro subscription: active / trialing / past_due (Stripe still retrying), and not past its period end
-- by more than 3 days (grace for webhook delays). No end date = open-ended (owner, promo).

create or replace function public.kp_is_entitled()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.subscriptions
    where user_id = auth.uid() and product = 'kitchen_manager'
      and status in ('active','trialing','past_due')
      and (current_period_end is null or current_period_end > now() - interval '3 days')
  )
$$;
revoke all on function public.kp_is_entitled() from public, anon;
grant execute on function public.kp_is_entitled() to authenticated;

-- Rewrite every write policy on the KitchenPro tables to also require kp_is_entitled().
-- "ALL" policies are split into a read policy (unchanged) and insert/update/delete policies (gated).
do $$
declare
  p record; roles text; w text;
  tbls text[] := array['recipes','recipe_ingredients','recipe_steps','recipe_photos','step_photos','recipe_components',
                       'recipe_books','recipe_book_items','ingredients','ingredient_price_history','invoices',
                       'invoice_line_items','unit_conversions','kitchen_settings','kitchen_dish_costs'];
begin
  for p in select * from pg_policies where schemaname = 'public' and tablename = any(tbls) and cmd in ('INSERT','UPDATE','DELETE','ALL') loop
    roles := (select string_agg(case when r = 'public' then 'public' else quote_ident(r) end, ', ') from unnest(p.roles) r);
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
    if p.cmd = 'ALL' then
      execute format('create policy %I on public.%I for select to %s using (%s)', p.policyname || ' (read)', p.tablename, roles, p.qual);
      w := coalesce(p.with_check, p.qual);
      execute format('create policy %I on public.%I for insert to %s with check ((%s) and public.kp_is_entitled())', p.policyname || ' (add)', p.tablename, roles, w);
      execute format('create policy %I on public.%I for update to %s using ((%s) and public.kp_is_entitled()) with check ((%s) and public.kp_is_entitled())', p.policyname || ' (change)', p.tablename, roles, p.qual, w);
      execute format('create policy %I on public.%I for delete to %s using ((%s) and public.kp_is_entitled())', p.policyname || ' (remove)', p.tablename, roles, p.qual);
    elsif p.cmd = 'INSERT' then
      execute format('create policy %I on public.%I for insert to %s with check ((%s) and public.kp_is_entitled())', p.policyname, p.tablename, roles, p.with_check);
    elsif p.cmd = 'UPDATE' then
      execute format('create policy %I on public.%I for update to %s using ((%s) and public.kp_is_entitled()) with check ((%s) and public.kp_is_entitled())', p.policyname, p.tablename, roles, p.qual, coalesce(p.with_check, p.qual));
    else
      execute format('create policy %I on public.%I for delete to %s using ((%s) and public.kp_is_entitled())', p.policyname, p.tablename, roles, p.qual);
    end if;
  end loop;
end $$;
