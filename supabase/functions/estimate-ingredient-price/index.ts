import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — estimate-ingredient-price v1
// Suggests a typical US foodservice (distributor) price for an ingredient, per the unit the kitchen uses.
// The app saves the result with price_source='estimate' and an "Estimated" tag until a real invoice price replaces it.

const UNITS = ['oz', 'lb', 'g', 'kg', 'ml', 'L', 'cup', 'tbsp', 'tsp', 'qt', 'gallon', 'each', 'portion', 'bunch', 'case'];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const gate = await requireKitchenPro(req);
  if (gate instanceof Response) return gate;

  try {
    const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY');
    if (!ANTHROPIC_KEY) return json({ error: 'AI is not configured' }, 500);

    const body = await req.json().catch(() => ({}));
    const name = String(body.name ?? '').trim().slice(0, 120);
    const unit = UNITS.includes(body.unit) ? body.unit : 'oz';
    if (!name) return json({ error: 'Missing ingredient name' }, 400);

    const prompt = `You price ingredients for a US restaurant's recipe costing.
Ingredient: "${name}"
Give the typical price a US restaurant pays a foodservice distributor (Sysco/US Foods/local wholesale, not retail grocery) for this ingredient right now, expressed per ONE ${unit}.
Use standard case sizes to work out the per-${unit} price. If the ingredient is ambiguous, assume the most common restaurant form.
Reply with ONLY this JSON, no other text:
{"unit_price": <number, USD per 1 ${unit}>, "low": <number>, "high": <number>, "basis": "<under 12 words, e.g. 'from 4/1 gal case ~$38'>"}`;

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 300, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!res.ok) {
      console.error('Anthropic error:', res.status, (await res.text()).slice(0, 300));
      return json({ error: res.status === 529 ? 'AI is busy — try again in a minute.' : `AI error (${res.status})` }, 500);
    }
    const d = await res.json();
    const text: string = d.content?.find((b: any) => b.type === 'text')?.text ?? '';
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return json({ error: 'Could not estimate this one — type the price instead.' }, 500);
    let out: any;
    try { out = JSON.parse(m[0]); } catch { return json({ error: 'Could not estimate this one — type the price instead.' }, 500); }
    const p = Number(out.unit_price);
    if (!(p > 0) || p > 10000) return json({ error: 'Could not estimate this one — type the price instead.' }, 500);
    const r4 = (n: unknown) => (Number(n) > 0 ? Math.round(Number(n) * 10000) / 10000 : null);
    return json({ unit_price: r4(p), low: r4(out.low), high: r4(out.high), unit, basis: String(out.basis ?? '').slice(0, 80) });
  } catch (err) {
    console.error('estimate error', err);
    return json({ error: (err as Error).message }, 500);
  }
});
