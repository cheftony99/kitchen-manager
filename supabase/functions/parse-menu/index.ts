import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — parse-menu: reads a restaurant menu (PDF, photos, text or a web page) and
// returns every item with its price(s), matched to the kitchen's recipes where possible.

const TOOL = {
  name: 'save_menu',
  description: 'Save every priced item on the menu.',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Item name as printed' },
            section: { type: ['string', 'null'], description: 'Menu section heading, e.g. Appetizers, Entrees, Pizza, Desserts, Drinks' },
            description: { type: ['string', 'null'] },
            prices: { type: 'array', description: 'All prices for this item. One entry if single price; several for sizes (cup/bowl, half/full, small/large, lunch/dinner).',
              items: { type: 'object', properties: { label: { type: ['string', 'null'] }, price: { type: 'number' } }, required: ['price'] } },
            recipe_id: { type: ['string', 'null'], description: 'id of the kitchen recipe that IS this menu item (same dish), or null if none clearly matches. Never match a prep item/sauce to a plated dish.' },
            match_confidence: { type: 'string', enum: ['high', 'medium', 'low', 'none'] },
          },
          required: ['name', 'prices', 'recipe_id', 'match_confidence'],
        },
      },
    },
    required: ['items'],
  },
};

function htmlToText(h: string) {
  return h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&[a-z]+;/g, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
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
    const { base64, mediaType = 'application/pdf', images, url, recipes } = body || {};
    let { text } = body || {};
    if (url) {
      let u: URL;
      try { u = new URL(String(url)); } catch { return json({ error: 'That link does not look right.' }, 400); }
      if (!/^https?:$/.test(u.protocol)) return json({ error: 'Use an http(s) link.' }, 400);
      const gd = u.href.match(/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{20,})/);
      const target = gd ? `https://docs.google.com/document/d/${gd[1]}/export?format=txt` : u.href;
      const r = await fetch(target, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 KitchenPro menu reader' } });
      const ct = r.headers.get('content-type') || '';
      if (!r.ok) return json({ error: `Could not open that page (${r.status}).${gd ? ' Share the doc as "Anyone with the link".' : ''}` }, 400);
      if (/pdf/i.test(ct)) {
        const buf = new Uint8Array(await r.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        body.base64 = btoa(s);
      } else {
        const raw = await r.text();
        text = /html/i.test(ct) || /<html/i.test(raw.slice(0, 500)) ? htmlToText(raw) : raw;
        if (text.length < 40) return json({ error: 'That page has no readable menu text (it may load its menu with an app or image). Try a screenshot or PDF instead.' }, 400);
      }
    }
    const imgs = Array.isArray(images) ? images.slice(0, 6) : [];
    const pdf = body.base64 || base64;
    if (!pdf && !text && !imgs.length) return json({ error: 'Nothing to read' }, 400);

    const recList = (Array.isArray(recipes) ? recipes : []).slice(0, 600).map((r: any) => `${r.id} | ${String(r.name).slice(0, 80)}${r.kind === 'prep' ? ' (prep item — do not match to plated dishes)' : ''}${r.price ? ` | now $${r.price}` : ''}`).join('\n');
    const prompt = `Read this restaurant menu and call save_menu with EVERY item that has a price.
- Copy names and prices exactly. Prices as numbers (e.g. 18.5). "Market price"/"MP" items: skip.
- Sizes/variants (cup/bowl, 6"/12", half/dozen, lunch/dinner): list each in prices with its label.
- Add-ons ("add shrimp +8") are not items — skip them.
- Match each item to the kitchen's recipe that is the same dish (spelling, word order and small wording differences are fine, e.g. "Ceasar Salad" = "Caesar Salad"). Use null when no recipe clearly is that dish. Never match a prep item to a plated dish.

KITCHEN RECIPES (id | name):
${recList || '(none yet)'}`;

    const content: unknown[] = [];
    if (imgs.length) imgs.forEach((im: any, i: number) => { content.push({ type: 'text', text: `Menu photo ${i + 1}:` }); content.push({ type: 'image', source: { type: 'base64', media_type: im.mediaType || 'image/jpeg', data: im.base64 } }); });
    else if (pdf) content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } });
    else content.push({ type: 'text', text: `MENU TEXT:\n${String(text).slice(0, 150000)}` });
    content.push({ type: 'text', text: prompt });

    const call = (model: string) => fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 16000, tools: [TOOL], tool_choice: { type: 'tool', name: 'save_menu' }, messages: [{ role: 'user', content }] }),
    });
    let res = await call('claude-sonnet-4-5');
    if (res.status === 404 || res.status === 400) { console.error('primary model', res.status, (await res.text()).slice(0, 300)); res = await call('claude-opus-4-5'); }
    if (!res.ok) {
      const t = await res.text(); console.error('Anthropic error', res.status, t.slice(0, 400));
      return json({ error: `AI error ${res.status}`, retry: res.status === 429 || res.status >= 500 }, 502);
    }
    const data = await res.json();
    const use = (data.content || []).find((c: any) => c.type === 'tool_use');
    const valid = new Set((recipes || []).map((r: any) => r.id));
    const items = (use?.input?.items || []).filter((x: any) => x && x.name && Array.isArray(x.prices) && x.prices.length)
      .map((x: any) => ({ ...x, recipe_id: valid.has(x.recipe_id) ? x.recipe_id : null }));
    return json({ items, truncated: data.stop_reason === 'max_tokens' });
  } catch (err) {
    console.error(err);
    return json({ error: (err as Error).message }, 500);
  }
});
