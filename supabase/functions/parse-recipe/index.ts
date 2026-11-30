import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — parse-recipe v18: requires a signed-in KitchenPro subscriber; no key info on GET.

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const gate = await requireKitchenPro(req);
  if (gate instanceof Response) return gate;

  try {
    const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY');
    if (!ANTHROPIC_KEY) return json({ error: 'AI is not configured' }, 500);

    const { base64, mediaType, ingredientList } = await req.json();
    if (!base64 || !mediaType) return json({ error: 'Missing base64 or mediaType' }, 400);

    const isPDF = mediaType === 'application/pdf';

    const prompt = `You are extracting structured recipe data. Be extremely precise with ingredient quantities and units.

Existing kitchen ingredients for matching:
${ingredientList || 'None'}

Instructions:
1. Read every ingredient listed including the exact amount and unit (e.g. "2 cups", "1.5 lbs", "3 tablespoons")
2. Convert abbreviated units: tbsp=tablespoon, tsp=teaspoon, oz=oz, lb=lb, c=cup, pt=pint, qt=quart, g=g, kg=kg, ml=ml, L=L
3. If a range is given (e.g. "1-2 cups"), use the first number
4. Extract every single prep step in order
5. Match ingredient names to the existing kitchen list where possible

Return ONLY this JSON with no markdown, no explanation, no extra text:
{
  "name": "exact recipe name from document",
  "category": "one of: Starter, Salad, Main, Dessert, Beverage, Side, Special",
  "servings": <number>,
  "menu_price": <number or 0>,
  "description": "1-2 sentence description",
  "ingredients": [
    {"name": "ingredient name", "quantity": <number>, "unit": "oz|lb|g|kg|ml|L|cup|tbsp|tsp|each|portion|bunch"}
  ],
  "steps": [
    "Complete step 1 text",
    "Complete step 2 text"
  ]
}`;

    const content = isPDF
      ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }, { type: 'text', text: prompt }]
      : [{ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } }, { type: 'text', text: prompt }];

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01',
    };
    if (isPDF) headers['anthropic-beta'] = 'pdfs-2024-09-25';

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'claude-opus-4-5', max_tokens: 3000, messages: [{ role: 'user', content }] }),
    });

    if (!anthropicRes.ok) {
      const errText = await anthropicRes.text();
      console.error('Anthropic error:', anthropicRes.status, errText);
      return json({ error: `AI error: ${anthropicRes.status}` }, 500);
    }

    const data = await anthropicRes.json();
    const text = data.content?.[0]?.text || '';
    const clean = text.replace(/```json\n?|```/g, '').trim();
    let recipe;
    try {
      recipe = JSON.parse(clean);
    } catch {
      const match = clean.match(/\{[\s\S]*\}/);
      if (!match) return json({ error: 'No JSON found in response' }, 500);
      try { recipe = JSON.parse(match[0]); } catch { return json({ error: 'Could not parse AI response' }, 500); }
    }
    return json({ recipe });
  } catch (err) {
    console.error('Error:', err);
    return json({ error: (err as Error).message }, 500);
  }
});
