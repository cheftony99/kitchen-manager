# HQ "Kitchen" card — KitchenPro plate costs on the Today screen

Paste this whole file into the HQ chat and say: "Add this Kitchen card to HQ's Today screen. Sync from the live site first."

## Where the data comes from
KitchenPro writes a plate-cost snapshot every time it loads or a recipe/price changes:

- Supabase project: `gtswphdflghrairffhzg` (the PriceHarbor/KitchenPro project — the same one HQ already calls for PriceHarbor)
- Table: `public.kitchen_dish_costs` (row-level security: owner only)
  - `recipe_id, name, category, menu_price, cost_per_serving, food_cost_pct, prev_food_cost_pct, changed_at, drivers (jsonb: [{name, cost, vendor, source}]), updated_at`
- Table: `public.kitchen_settings` → `target_food_cost` (default 30)

HQ already holds a PriceHarbor access token for `hq-summary`. That same token works here — KitchenPro and PriceHarbor share logins.

## Fetch (no async arrows in props — plain promise chain)
```js
var KP_URL = 'https://gtswphdflghrairffhzg.supabase.co';
var KP_KEY = 'sb_publishable_SRhl8bGnYbHSCVvBkr-_mA_pVkS3E_n';
function loadKitchenCard(phToken) {
  var h = { apikey: KP_KEY, Authorization: 'Bearer ' + phToken };
  return Promise.all([
    fetch(KP_URL + '/rest/v1/kitchen_dish_costs?select=*&order=food_cost_pct.desc', { headers: h }).then(function (r) { return r.ok ? r.json() : []; }),
    fetch(KP_URL + '/rest/v1/kitchen_settings?select=target_food_cost', { headers: h }).then(function (r) { return r.ok ? r.json() : []; })
  ]).then(function (res) {
    var dishes = res[0] || [], target = (res[1][0] && Number(res[1][0].target_food_cost)) || 30;
    var weekAgo = Date.now() - 7 * 864e5;
    return {
      target: target,
      over: dishes.filter(function (d) { return Number(d.food_cost_pct) > target; }),
      moved: dishes.filter(function (d) { return d.changed_at && Date.parse(d.changed_at) > weekAgo && d.prev_food_cost_pct != null; }),
      count: dishes.length
    };
  });
}
```

## Card (Today screen, same layout every day)
- Title: **Kitchen · plate costs** — small "target 30%" on the right.
- Line 1: "**2 dishes over target**" (red) or "All dishes at or under target" (green).
- Up to 4 rows, worst first: dish name · food cost % badge (red if over target) · if it moved this week: "was 26.1%" in grey · top driver ("Salmon $4.20 · Capital Seaboard").
- Footer link: "Open KitchenPro →" to `https://kitchenpro.restaurant/app` (new tab).
- Empty state (no rows): "Add menu prices to your recipes in KitchenPro to see plate costs here."
- Pastel stripe like the other Today cards; no new nav item needed.
