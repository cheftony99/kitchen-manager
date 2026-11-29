-- KitchenPro: ingredient prices can be 'estimate' (AI-suggested, flagged until a real price replaces it). Applied 2026-11-29.
alter table public.ingredients drop constraint if exists ingredients_price_source_chk;
alter table public.ingredients add constraint ingredients_price_source_chk check (price_source in ('manual','priceharbor','estimate'));
alter table public.ingredients add column if not exists estimate_note text;
