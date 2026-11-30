import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — organize-recipes: suggests type, category, books and (for prep items) a batch size
// for a list of recipes. Suggestions only; the browser shows them for the chef to accept or correct.

const TOOL = {
  name: 'suggest',
  description: 'Return one suggestion per recipe id.',
  input_schema: {
    type: 'object',
    properties: {
      suggestions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: ['menu', 'prep'] },
            category: { type: 'string', enum: ['Starter', 'Salad', 'Main', 'Dessert', 'Beverage', 'Side', 'Special'] },
            book_ids: { type: 'array', items: { type: 'string' }, description: 'ids of existing books this recipe belongs in (0–3). Only ids from the list given.' },
            yield_amount: { type: ['number', 'null'], description: 'Only for prep items that have no batch size yet: estimated batch yield. Otherwise null.' },
            yield_unit: { type: ['string', 'null'], description: 'oz, lb, g, kg, cup, qt, gal, L, ml, portion or each — or null' },
            why: { type: 'string', description: 'Very short reason, max 8 words' },
          },
          required: ['id', 'kind', 'category', 'book_ids', 'why'],
        },
      },
    },
    required: ['suggestions'],
  },
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);
  const gate = await requireKitchenPro(req);
  if (gate instanceof Response) return gate;
  try {
    const KEY = Deno.env.get('ANTHROPIC_API_KEY');
    if (!KEY) return json({ error: 'AI is not configured' }, 500);
    const { recipes, books, note } = await req.json();
    if (!Array.isArray(recipes) || !recipes.length) return json({ error: 'No recipes sent' }, 400);
    if (recipes.length > 60) return json({ error: 'Send at most 60 recipes at a time' }, 400);
    const bookList = (Array.isArray(books) ? books : []).map((b: any) => `- id ${b.id}: ${b.icon || ''} ${b.name}`).join('\n') || '(no books yet)';
    const recList = recipes.map((r: any) => {
      const y = r.yield_amount ? ` · batch ${r.yield_amount} ${r.yield_unit || ''}` : '';
      return `id ${r.id} | "${String(r.name).slice(0, 80)}" | now: ${r.kind}, ${r.category}${y}${r.price ? ` · menu price $${r.price}` : ''} | ingredients: ${(r.ingredients || []).slice(0, 25).join(', ')}${r.components?.length ? ` | uses prep: ${r.components.join(', ')}` : ''}${r.steps ? ` | method: ${String(r.steps).slice(0, 200)}` : ''}`;
    }).join('\n');
    const prompt = `You are organizing a restaurant kitchen's recipe library (a seafood restaurant with a hot line, cold/prep station, pizza, bar).
For EVERY recipe below, call suggest with:
- kind: "menu" if it is a plated dish or item sold to guests (has or would have a menu price); "prep" if it is a batch item used inside other dishes (soups made in batches for service count as prep, as do sauces, dressings, stocks, broths, rubs, breadings, doughs, marinades, compound butters, croutons, mashed potatoes, rice, meatballs prepped ahead).
- category: Starter, Salad, Main, Dessert, Beverage, Side or Special (salads → Salad, appetizers → Starter). Prep sauces/broths/dressings → Side unless clearly something else.
- book_ids: which of the kitchen's existing books it belongs in, matching each book's purpose by its name (e.g. a station like "Hot Line" or "Cold & Prep", or a type like "Sauces & Stocks", "Desserts", "Seafood Entrees"). 0–3 books; use only ids from the list. Don't put it in a book that clearly doesn't fit.
- yield_amount / yield_unit: ONLY for prep items whose batch size is missing — estimate from ingredient quantities; else null.
- why: very short reason.
Keep the recipe's current values when they already look right.${note ? `\nChef's instructions: ${String(note).slice(0, 500)}` : ''}

BOOKS:
${bookList}

RECIPES:
${recList}`;
    const call = (model: string) => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 12000, tools: [TOOL], tool_choice: { type: 'tool', name: 'suggest' }, messages: [{ role: 'user', content: prompt }] }),
    });
    let res = await call('claude-sonnet-4-5');
    if (res.status === 404 || res.status === 400) { console.error('primary model', res.status, (await res.text()).slice(0, 300)); res = await call('claude-opus-4-5'); }
    if (!res.ok) {
      const t = await res.text(); console.error('Anthropic error', res.status, t.slice(0, 400));
      return json({ error: `AI error ${res.status}`, retry: res.status === 429 || res.status >= 500 }, 502);
    }
    const data = await res.json();
    const use = (data.content || []).find((c: any) => c.type === 'tool_use');
    const validBooks = new Set((books || []).map((b: any) => b.id));
    const validIds = new Set(recipes.map((r: any) => r.id));
    let rawS: any = use?.input?.suggestions; if (typeof rawS === 'string') { try { rawS = JSON.parse(rawS); } catch { rawS = []; } } if (!Array.isArray(rawS)) rawS = rawS && typeof rawS === 'object' ? Object.values(rawS) : [];
    const suggestions = rawS.filter((s: any) => validIds.has(s.id))
      .map((s: any) => ({ ...s, book_ids: (s.book_ids || []).filter((b: string) => validBooks.has(b)).slice(0, 3) }));
    return json({ suggestions });
  } catch (err) {
    console.error(err);
    return json({ error: (err as Error).message }, 500);
  }
});
