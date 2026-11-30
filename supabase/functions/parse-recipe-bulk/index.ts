import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — parse-recipe-bulk v2 (chunked).
// The browser splits a big PDF into small overlapping page chunks (or sends one photo) and calls this once per chunk.
// The AI answers through a tool schema, so the reply is always valid, complete JSON.

const UNITS = ['oz','lb','g','kg','ml','L','cup','tbsp','tsp','qt','pt','gal','each','portion','bunch','pinch','to taste'];

const TOOL = {
  name: 'save_recipes',
  description: 'Save every recipe found in this excerpt.',
  input_schema: {
    type: 'object',
    properties: {
      recipes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Recipe title exactly as printed' },
            kind: { type: 'string', enum: ['menu', 'prep'], description: 'menu = a dish sold to guests; prep = a batch item used inside other recipes (sauces, dressings, stocks, rubs, doughs, marinades, pickles, compound butters, etc.)' },
            category: { type: 'string', enum: ['Starter', 'Salad', 'Main', 'Dessert', 'Beverage', 'Side', 'Special'] },
            servings: { type: 'number', description: 'Portions this recipe makes (menu items). Use 1 if it is a single plate. 0 if not stated.' },
            yield_amount: { type: ['number', 'null'], description: 'For prep items: batch yield amount. Use the printed yield if there is one; otherwise ESTIMATE it from the ingredient quantities (see rules) and set yield_estimated true.' },
            yield_estimated: { type: 'boolean', description: 'true if yield_amount was estimated rather than printed' },
            yield_unit: { type: ['string', 'null'], description: 'Unit of the batch yield, one of: oz, lb, g, kg, cup, qt, gal, L, ml, portion, each — else null' },
            menu_price: { type: ['number', 'null'], description: 'Menu/selling price ONLY if printed in the document. Never estimate. Otherwise null.' },
            description: { type: ['string', 'null'] },
            ingredients: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'Ingredient name without quantity, size or prep words (e.g. "red onion", not "1 large red onion, diced")' },
                  quantity: { type: ['number', 'null'], description: 'Numeric amount. Convert fractions (1/2 -> 0.5). First number of a range. null if not given.' },
                  unit: { type: 'string', description: 'One of: ' + UNITS.join(', ') + '. Use "each" for counted items.' },
                  prep: { type: ['string', 'null'], description: 'Prep note like "diced", "minced", "room temp", else null' },
                },
                required: ['name', 'quantity', 'unit'],
              },
            },
            steps: { type: 'array', items: { type: 'string' } },
            page: { type: ['number', 'null'], description: 'Page number within this excerpt where the recipe title appears (1-based)' },
          },
          required: ['name', 'kind', 'category', 'ingredients', 'steps'],
        },
      },
    },
    required: ['recipes'],
  },
};

async function callClaude(key: string, model: string, content: unknown[]) {
  return await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model, max_tokens: 16000,
      tools: [TOOL], tool_choice: { type: 'tool', name: 'save_recipes' },
      messages: [{ role: 'user', content }],
    }),
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);
  const gate = await requireKitchenPro(req);
  if (gate instanceof Response) return gate;

  try {
    const KEY = Deno.env.get('ANTHROPIC_API_KEY');
    if (!KEY) return json({ error: 'AI is not configured' }, 500);
    const body = await req.json();
    const { base64, mediaType = 'application/pdf', chunk, ingredientList, images, url, fileName } = body || {};
    let { text } = body || {};
    // Google Doc link: read it server-side (the doc must be shared "Anyone with the link").
    if (url) {
      const m = String(url).match(/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{20,})/);
      if (!m) return json({ error: 'That is not a Google Docs link.' }, 400);
      const r = await fetch(`https://docs.google.com/document/d/${m[1]}/export?format=txt`, { redirect: 'follow' });
      const t = r.ok ? await r.text() : '';
      if (!r.ok || /<html/i.test(t.slice(0, 300))) return json({ error: 'Could not open that Google Doc. In Google Docs click Share → General access → "Anyone with the link", then try again — or use File → Download → PDF.' }, 400);
      if (t.trim().length < 20) return json({ error: 'That Google Doc looks empty.' }, 400);
      if (body.peek) return json({ chars: t.length, text: t.slice(0, 400000) });
      text = t;
    }
    const imgs = Array.isArray(images) ? images.slice(0, 4) : [];
    if (!base64 && !text && !imgs.length) return json({ error: 'Nothing to read' }, 400);
    if (base64 && base64.length > 14_000_000) return json({ error: 'This piece is too large — try a smaller file.' }, 413);

    const pages = chunk?.pages || 0;
    const isLast = chunk ? !!chunk.isLast : true;
    const overlapRule = (!isLast && pages > 1)
      ? `\nThis is an excerpt of a larger document. Page ${pages} of this excerpt is repeated at the start of the next excerpt.
- Extract recipes whose TITLE appears on pages 1–${pages - 1}. You may read page ${pages} to finish a recipe that started earlier.
- Do NOT extract a recipe whose title first appears on page ${pages}; the next excerpt will handle it.`
      : '';
    const textRule = chunk?.textPart
      ? `\nThis is part ${chunk.index + 1} of ${chunk.total} of a longer text, and parts overlap. It may start or end in the middle of a recipe.
- Only extract recipes that are COMPLETE in this part (title plus its ingredient list). Skip any recipe cut off at the start or the end — another part contains it whole.`
      : '';
    const contRule = !chunk?.textPart && chunk && chunk.index > 0
      ? `\n- If page 1 starts in the middle of a recipe whose title is not shown, skip that partial recipe (the previous excerpt already captured it).`
      : '';

    const prompt = `You are reading a restaurant's recipe export (a professional kitchen's recipe system, binder, or recipe card).
Extract every complete recipe in this ${imgs.length ? (imgs.length > 1 ? 'set of photos (a recipe may continue from one photo to the next — combine it into one recipe)' : 'photo (it may be a phone picture of a recipe card, page or screen — read it carefully even if it is at an angle)') : text ? 'text' : mediaType === 'application/pdf' ? 'PDF excerpt' : 'image'} by calling save_recipes.
${chunk?.textPart ? textRule : overlapRule + contRule}
${fileName ? `File name: "${String(fileName).slice(0, 120)}"${/prep/i.test(String(fileName)) ? ' — this looks like a PREP recipe book: treat every recipe as kind "prep" unless it is clearly a plated dish sold to guests.' : ''}` : ''}
Rules:
- Copy quantities exactly; never invent ingredients, quantities, or prices.
- menu_price only if a selling/menu price is printed. Food cost or plate cost is NOT a menu price.
- kind "prep" for batch items used in other dishes (sauce, dressing, stock, rub, dough, brine, marinade, aioli, pickle, base, mix). kind "menu" for plated/sold dishes.
- When a menu recipe lists a prep item as an ingredient (e.g. "2 oz Caesar dressing"), keep it as an ingredient line with its quantity and unit.
- Ingredient names: plain and consistent across recipes (singular, no brand unless important, no quantities). Put cutting/prep words in "prep".
- Prep items need a batch yield. If one is printed ("Total Yield", "Yield", "Makes", "Batch"), use it exactly. If not, estimate it from the ingredients:
  liquids/purées/soups/sauces → total volume in qt or gal (water and stock count fully; allow for reduction when the method reduces or simmers long);
  dry mixes/rubs/breadings → total weight in lb (or cups for small batches); counted items (meatballs, croutons portions) → each when the method gives a count.
  Round to a sensible kitchen number (e.g. 5 qt, 1.5 gal, 3 lb) and set yield_estimated true.
- Skip cover pages, tables of contents, and indexes.
- If there are no recipes, return an empty list.
${ingredientList ? `\nThe kitchen already stocks these ingredients — reuse these exact names when it is clearly the same item:\n${String(ingredientList).slice(0, 12000)}` : ''}`;

    const content: unknown[] = [];
    if (imgs.length) imgs.forEach((im: any, i: number) => { content.push({ type: 'text', text: `Photo ${i + 1}:` }); content.push({ type: 'image', source: { type: 'base64', media_type: im.mediaType || 'image/jpeg', data: im.base64 } }); });
    else if (text) content.push({ type: 'text', text: `RECIPE TEXT:\n${String(text).slice(0, 200000)}` });
    else if (mediaType === 'application/pdf') content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } });
    else content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } });
    content.push({ type: 'text', text: prompt });

    let res = await callClaude(KEY, 'claude-sonnet-4-5', content);
    if (res.status === 404 || res.status === 400) {
      const t = await res.text();
      console.error('primary model failed', res.status, t.slice(0, 300));
      res = await callClaude(KEY, 'claude-opus-4-5', content);
    }
    if (!res.ok) {
      const t = await res.text();
      console.error('Anthropic error', res.status, t.slice(0, 500));
      return json({ error: res.status === 429 || res.status === 529 ? 'AI is busy — retrying' : `AI error ${res.status}`, retry: res.status === 429 || res.status >= 500 }, 502);
    }
    const data = await res.json();
    const use = (data.content || []).find((c: any) => c.type === 'tool_use');
    let rawR: any = use?.input?.recipes; if (typeof rawR === 'string') { try { rawR = JSON.parse(rawR); } catch { rawR = []; } }
    const recipes = Array.isArray(rawR) ? rawR : (rawR && typeof rawR === 'object' ? Object.values(rawR) : []);
    return json({ recipes, count: recipes.length, truncated: data.stop_reason === 'max_tokens' });
  } catch (err) {
    console.error('Error:', err);
    return json({ error: (err as Error).message }, 500);
  }
});
