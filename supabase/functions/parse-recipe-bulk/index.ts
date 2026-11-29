import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — parse-recipe-bulk v15: requires a signed-in KitchenPro subscriber.

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const gate = await requireKitchenPro(req);
  if (gate instanceof Response) return gate;

  try {
    const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY');
    if (!ANTHROPIC_KEY) return json({ error: 'AI is not configured' }, 500);

    const { base64, ingredientList } = await req.json();
    if (!base64) return json({ error: 'Missing base64 PDF data' }, 400);

    const prompt = `You are a professional chef's assistant analyzing a restaurant recipe binder or cookbook PDF.

This PDF may contain MULTIPLE recipes. Extract ALL recipes you find.

Existing kitchen ingredients for matching:
${ingredientList || 'None yet'}

For each recipe found, extract:
- Name, category, servings, estimated menu price, description
- Every ingredient with exact quantity and unit
- Every prep step in order

Return ONLY a JSON array (no markdown, no extra text):
[
  {
    "name": "Recipe name",
    "category": "Starter|Main|Dessert|Beverage|Side|Special",
    "servings": 4,
    "menu_price": 0,
    "description": "Brief description",
    "ingredients": [
      {"name": "ingredient name", "quantity": 1.5, "unit": "oz|lb|g|kg|ml|L|cup|tbsp|tsp|each|portion|bunch"}
    ],
    "steps": ["Step 1", "Step 2"]
  }
]

Important rules:
- Find EVERY recipe in the document, even if there are 20+
- Be precise with ingredient quantities and units
- If a range like '1-2 cups' is given, use the first number
- Match ingredient names to the existing kitchen list where possible
- Return ONLY the JSON array, absolutely nothing else`;

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'pdfs-2024-09-25',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-5',
        max_tokens: 8000,
        messages: [{
          role: 'user',
          content: [
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } },
            { type: 'text', text: prompt },
          ],
        }],
      }),
    });

    if (!anthropicRes.ok) {
      const errText = await anthropicRes.text();
      console.error('Anthropic error:', anthropicRes.status, errText);
      return json({ error: `AI error: ${anthropicRes.status}` }, 500);
    }

    const data = await anthropicRes.json();
    const text = data.content?.[0]?.text || '';
    const clean = text.replace(/```json\n?|```/g, '').trim();
    let recipes;
    try {
      recipes = JSON.parse(clean);
      if (!Array.isArray(recipes)) recipes = [recipes];
    } catch {
      const match = clean.match(/\[[\s\S]*\]/);
      if (!match) return json({ error: 'No recipe array found' }, 500);
      try { recipes = JSON.parse(match[0]); } catch { return json({ error: 'Could not parse AI response' }, 500); }
    }
    return json({ recipes, count: recipes.length });
  } catch (err) {
    console.error('Error:', err);
    return json({ error: (err as Error).message }, 500);
  }
});
