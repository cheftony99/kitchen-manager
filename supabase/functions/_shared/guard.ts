import { createClient } from 'jsr:@supabase/supabase-js@2';

// KitchenPro AI functions: only a signed-in user with an active or trialing KitchenPro subscription
// may spend the Anthropic budget. The browser sends the user's own access token.
export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

export async function requireKitchenPro(req: Request): Promise<{ userId: string } | Response> {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'Please sign in to KitchenPro first.' }, 401);
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: u, error } = await sb.auth.getUser(token);
  if (error || !u?.user) return json({ error: 'Your sign-in expired. Please sign in again.' }, 401);
  const { data: subs } = await sb.from('subscriptions').select('status')
    .eq('user_id', u.user.id).eq('product', 'kitchen_manager').in('status', ['active', 'trialing']).limit(1);
  if (!subs?.length) return json({ error: 'AI import is part of your KitchenPro subscription. Start your trial to use it.' }, 402);
  return { userId: u.user.id };
}
