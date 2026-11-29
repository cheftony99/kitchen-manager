import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// KitchenPro — redeem a promo code on the server.
// Replaces the browser-side redemption, which let any signed-in user write their own subscription row
// and edit promo codes. Uses are counted from promo_redemptions (written only by the server).

const URL_ = Deno.env.get('SUPABASE_URL')!;
const SR = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const PRODUCT = 'kitchen_manager';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', ...cors } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const admin = createClient(URL_, SR, { auth: { persistSession: false, autoRefreshToken: false } });
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: who } = await admin.auth.getUser(token);
    const user = who?.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);

    const { code: raw } = await req.json().catch(() => ({}));
    const code = String(raw ?? '').trim().toUpperCase();
    if (!code || code.length > 64) return json({ error: 'Please enter a code.' }, 400);

    const { data: promo } = await admin.from('promo_codes').select('id, product, max_uses, expires_at').eq('code', code).maybeSingle();
    if (!promo) return json({ error: 'Invalid code. Check spelling and try again.' }, 400);
    if (promo.product && promo.product !== 'both' && promo.product !== PRODUCT) return json({ error: 'This code is not valid for KitchenPro.' }, 400);
    if (promo.expires_at && new Date(promo.expires_at) < new Date()) return json({ error: 'This code has expired.' }, 400);

    const { count: used } = await admin.from('promo_redemptions').select('id', { count: 'exact', head: true }).eq('promo_code_id', promo.id);
    const { count: mine } = await admin.from('promo_redemptions').select('id', { count: 'exact', head: true }).eq('promo_code_id', promo.id).eq('user_id', user.id);
    if (mine) return json({ error: 'You already used this code.' }, 400);
    if ((used ?? 0) >= (promo.max_uses ?? 1)) return json({ error: 'This code has already been used.' }, 400);

    const { data: existing } = await admin.from('subscriptions')
      .select('status, current_period_end').eq('user_id', user.id).eq('product', PRODUCT).maybeSingle();
    if (existing && ['active', 'trialing'].includes(existing.status) &&
        (!existing.current_period_end || new Date(existing.current_period_end) > new Date())) {
      return json({ error: 'You already have an active KitchenPro subscription.' }, 400);
    }

    // Record the redemption first so two quick requests can't both pass the count check.
    const { error: redErr } = await admin.from('promo_redemptions').insert({ promo_code_id: promo.id, user_id: user.id });
    if (redErr) return json({ error: 'Could not redeem code.' }, 500);

    const { error: subErr } = await admin.from('subscriptions').upsert({
      user_id: user.id,
      product: PRODUCT,
      status: 'active',
      stripe_subscription_id: `promo_kp_${code}_${Date.now()}`,
      current_period_end: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'user_id,product' });
    if (subErr) {
      await admin.from('promo_redemptions').delete().eq('promo_code_id', promo.id).eq('user_id', user.id);
      return json({ error: 'Could not activate code.' }, 500);
    }

    await admin.from('promo_codes').update({ used_count: (used ?? 0) + 1 }).eq('id', promo.id);
    return json({ ok: true });
  } catch (e: any) {
    return json({ error: e?.message ?? 'Something went wrong.' }, 500);
  }
});
