import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Kitchen Manager / KitchenPro Stripe webhook.
// v25: checkout.session.completed only counts when the session is tagged product=kitchen_manager
//      (other products' checkouts on the same Stripe account no longer create KitchenPro access);
//      signatures older than 5 minutes are rejected (replay protection); constant-time compare;
//      trial_will_end no longer writes a column that doesn't exist; cancel_at_period_end is kept in sync.
// v22: Added invoice.payment_succeeded handler to recover from past_due.

const sb = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

const WEBHOOK_SECRET = Deno.env.get('STRIPE_WEBHOOK_SECRET')!;
const STRIPE_KEY = Deno.env.get('STRIPE_SECRET_KEY');
const PRODUCT = 'kitchen_manager';
const TOLERANCE_SEC = 300;

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function verifyStripeSignature(body: string, sigHeader: string, secret: string): Promise<boolean> {
  const parts = sigHeader.split(',');
  const tPart = parts.find(p => p.startsWith('t='));
  const v1s = parts.filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  if (!tPart || !v1s.length) return false;
  const timestamp = tPart.slice(2);
  const age = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(age) || age > TOLERANCE_SEC) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBytes = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${body}`));
  const computed = Array.from(new Uint8Array(sigBytes)).map(b => b.toString(16).padStart(2, '0')).join('');
  return v1s.some(v => safeEqual(computed, v));
}

async function fetchStripeSubscription(subId: string): Promise<any | null> {
  if (!STRIPE_KEY) return null;
  const r = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subId)}`, {
    headers: { Authorization: `Bearer ${STRIPE_KEY}` },
  });
  if (!r.ok) {
    console.error('Failed to fetch subscription', subId, r.status);
    return null;
  }
  return await r.json();
}

Deno.serve(async (req) => {
  if (!WEBHOOK_SECRET) {
    console.error('STRIPE_WEBHOOK_SECRET env var not set');
    return new Response('Server misconfigured', { status: 500 });
  }

  const body = await req.text();
  const sig = req.headers.get('stripe-signature') || '';
  if (!(await verifyStripeSignature(body, sig, WEBHOOK_SECRET))) {
    console.error('Invalid or expired Stripe signature');
    return new Response('Invalid signature', { status: 400 });
  }

  let event: any;
  try { event = JSON.parse(body); }
  catch { return new Response('Bad JSON', { status: 400 }); }

  const obj = event.data?.object;
  if (!obj) return new Response('ok', { status: 200 });
  const md = obj?.metadata ?? {};

  try {
    if (event.type === 'checkout.session.completed') {
      // Only a checkout this app created (tagged kitchen_manager) grants KitchenPro.
      if (md.product !== PRODUCT) {
        console.log(`Ignoring checkout ${obj.id} (product=${md.product ?? 'none'})`);
        return new Response('not-kitchen-manager', { status: 200 });
      }
      const userId = obj.client_reference_id || md.supabase_user_id;
      const subId = obj.subscription;
      if (!userId || !subId) {
        console.error('Checkout missing user or subscription', obj.id);
        return new Response('ok', { status: 200 });
      }
      let trialEnd: string | null = null;
      let periodEnd: string | null = null;
      let stripePriceId: string | null = null;
      let status = 'trialing';
      const sub = await fetchStripeSubscription(subId);
      if (sub) {
        trialEnd = sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
        periodEnd = sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null;
        stripePriceId = sub.items?.data?.[0]?.price?.id ?? null;
        status = sub.status ?? 'trialing';
      }
      const { error } = await sb.from('subscriptions').upsert({
        user_id: userId,
        product: PRODUCT,
        stripe_customer_id: obj.customer,
        stripe_subscription_id: subId,
        stripe_price_id: stripePriceId,
        status,
        trial_ends_at: trialEnd,
        current_period_end: periodEnd,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id,product' });
      if (error) console.error('Upsert error:', error);
      else console.log(`KM subscription created for ${userId} (${status})`);
    }

    // Everything below only touches rows already linked to this Stripe subscription AND product=kitchen_manager,
    // so other products' events are harmless no-ops.
    else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      if (md.product && md.product !== PRODUCT) return new Response('not-kitchen-manager', { status: 200 });
      const sub = obj;
      const { error } = await sb.from('subscriptions')
        .update({
          status: sub.status,
          stripe_price_id: sub.items?.data?.[0]?.price?.id,
          trial_ends_at: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
          current_period_end: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
          cancel_at_period_end: !!sub.cancel_at_period_end,
          updated_at: new Date().toISOString(),
        })
        .eq('stripe_subscription_id', sub.id)
        .eq('product', PRODUCT);
      if (error) console.error('Update error:', error);
      else console.log(`KM subscription ${sub.id} -> ${sub.status}`);
    }

    else if (event.type === 'customer.subscription.trial_will_end') {
      console.log('KM trial ending soon:', obj.id);
    }

    else if (event.type === 'invoice.payment_failed') {
      const subId = obj.subscription;
      if (subId) {
        const { error } = await sb.from('subscriptions')
          .update({ status: 'past_due', updated_at: new Date().toISOString() })
          .eq('stripe_subscription_id', subId)
          .eq('product', PRODUCT);
        if (error) console.error('payment_failed update error:', error);
        else console.log('KM subscription past_due:', subId);
      }
    }

    else if (event.type === 'invoice.payment_succeeded') {
      const subId = obj.subscription;
      if (subId) {
        const sub = await fetchStripeSubscription(subId);
        const newStatus = sub?.status ?? 'active';
        const periodEnd = sub?.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null;
        const { error } = await sb.from('subscriptions')
          .update({ status: newStatus, current_period_end: periodEnd, updated_at: new Date().toISOString() })
          .eq('stripe_subscription_id', subId)
          .eq('product', PRODUCT);
        if (error) console.error('payment_succeeded update error:', error);
        else console.log(`KM subscription ${subId} -> ${newStatus} (payment succeeded)`);
      }
    }

    return new Response('ok', { status: 200 });
  } catch (err: any) {
    console.error('KM webhook error:', err?.message ?? err);
    return new Response('error', { status: 500 });
  }
});
