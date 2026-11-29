-- KitchenPro security lockdown (2026-11-29)

-- 1) Subscriptions: only the server (Stripe webhook, promo function) writes them. Browsers can read their own.
drop policy if exists "users insert own subscription" on public.subscriptions;
drop policy if exists "users update own subscription" on public.subscriptions;

-- 2) Promo codes: no browser reads or edits. Redemption happens in the kitchenpro-redeem-promo / priceharbor-redeem-promo functions.
drop policy if exists "authenticated read promo codes" on public.promo_codes;
drop policy if exists "authenticated update promo codes" on public.promo_codes;
drop policy if exists "users insert own redemptions" on public.promo_redemptions;
revoke execute on function public.increment_promo_used(uuid) from public, anon, authenticated;

-- 3) Affiliates: each user sees only their own row; a referral code is resolved by a narrow function that returns just the id.
drop policy if exists "anyone can lookup affiliate code" on public.affiliates;
create or replace function public.kp_affiliate_for_code(p_code text)
returns uuid language sql stable security definer set search_path = public as
$$ select id from public.affiliates where affiliate_code = p_code limit 1 $$;
revoke all on function public.kp_affiliate_for_code(text) from public, anon;
grant execute on function public.kp_affiliate_for_code(text) to authenticated;

-- 4) Referrals: the referred user or the affiliate who owns it, nobody else.
drop policy if exists "authenticated read all referrals" on public.referrals;
create policy "read own referrals" on public.referrals for select to authenticated
  using (referred_user_id = (select auth.uid()) or affiliate_id in (select id from public.affiliates where user_id = (select auth.uid())));

-- 5) Recipes and their parts: shared starter rows (owner_id null) stay readable, but only an owner can write.
drop policy if exists "users insert own recipes" on public.recipes;
drop policy if exists "users update own recipes" on public.recipes;
drop policy if exists "users delete own recipes" on public.recipes;
create policy "users insert own recipes" on public.recipes for insert with check ((select auth.uid()) = owner_id);
create policy "users update own recipes" on public.recipes for update using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy "users delete own recipes" on public.recipes for delete using ((select auth.uid()) = owner_id);

do $$
declare t text; col text;
begin
  foreach t in array array['recipe_ingredients','recipe_steps','recipe_photos','step_photos','recipe_components'] loop
    col := case when t = 'recipe_components' then 'parent_recipe_id' else 'recipe_id' end;
    execute format('drop policy if exists %I on public.%I', 'users insert own '||t, t);
    execute format('drop policy if exists %I on public.%I', 'users update own '||t, t);
    execute format('drop policy if exists %I on public.%I', 'users delete own '||t, t);
    execute format('drop policy if exists %I on public.%I', 'users read own '||t, t);
    execute format('drop policy if exists %I on public.%I', 'users manage own recipe photos', t);
    execute format('drop policy if exists %I on public.%I', 'users manage own step photos', t);
    execute format('drop policy if exists %I on public.%I', 'users manage own recipe components', t);
    execute format('create policy %I on public.%I for select using (exists (select 1 from public.recipes r where r.id = %I.%I and (r.owner_id = (select auth.uid()) or r.owner_id is null)))', 'read '||t, t, t, col);
    execute format('create policy %I on public.%I for insert with check (exists (select 1 from public.recipes r where r.id = %I.%I and r.owner_id = (select auth.uid())))', 'insert own '||t, t, t, col);
    execute format('create policy %I on public.%I for update using (exists (select 1 from public.recipes r where r.id = %I.%I and r.owner_id = (select auth.uid())))', 'update own '||t, t, t, col);
    execute format('create policy %I on public.%I for delete using (exists (select 1 from public.recipes r where r.id = %I.%I and r.owner_id = (select auth.uid())))', 'delete own '||t, t, t, col);
  end loop;
end $$;

-- 6) Recipe photos in storage: only inside your own folder (the app always writes <user id>/...).
drop policy if exists recipe_photos_insert on storage.objects;
drop policy if exists recipe_photos_update on storage.objects;
drop policy if exists recipe_photos_delete on storage.objects;

-- 7) Trigger-only function should not be callable over the API.
revoke execute on function public.handle_new_user() from public, anon, authenticated;
