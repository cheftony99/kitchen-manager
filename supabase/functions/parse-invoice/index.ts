import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, json, requireKitchenPro } from '../_shared/guard.ts';

// KitchenPro — parse-invoice v31
// Requires a signed-in KitchenPro subscriber. The old storagePath input is gone: it read and deleted
// files from the invoice-uploads bucket with the service key for any caller. The app sends base64 only.
// Reading approach unchanged from v29: chain-of-thought, model transcribes row-by-row, then extracts.

function extractJSON(raw: string): any {
  const clean = raw.replace(/```json\n?/g, '').replace(/```/g, '').trim();
  const lastBrace = raw.lastIndexOf('{"supplier');
  if (lastBrace >= 0) {
    let depth = 0;
    for (let i = lastBrace; i < raw.length; i++) {
      if (raw[i] === '{') depth++;
      else if (raw[i] === '}') { depth--; if (depth === 0) { try { return JSON.parse(raw.slice(lastBrace, i + 1)); } catch (_) { break; } } }
    }
  }
  try { return JSON.parse(clean); } catch (_) { /* fall through */ }
  const start = raw.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    for (let i = start; i < raw.length; i++) {
      if (raw[i] === '{') depth++;
      else if (raw[i] === '}') { depth--; if (depth === 0) { try { return JSON.parse(raw.slice(start, i + 1)); } catch (_) { break; } } }
    }
  }
  return null;
}

const INVOICE_PROMPT = `You are analyzing a supplier invoice for a restaurant kitchen. Read it carefully.

You MUST follow this exact two-step process:

## STEP 1: ROW-BY-ROW TRANSCRIPTION

Go through the invoice table from TOP to BOTTOM. For every visible horizontal row, write one line:

Row N: [LEFT SIDE] ||| [RIGHT SIDE]

Where:
- LEFT SIDE = whatever text appears on the left half (Item#, Brand, Pack, Type, Description)
- RIGHT SIDE = whatever numbers appear on the right half (Ordered, Shipped, Total Weight, Unit Price, Extended, Tax)
- N = sequential row number starting at 1

INCLUDE every row you see, even:
- Section headers like "Cooler", "Freezer", "Dry" → mark as: Row N: [SECTION: Cooler] ||| [no prices]
- Weight detail lines like "Weights 13.05 13.37" → mark as: Row N: [WEIGHTS: 13.05 13.37] ||| [no prices]
- Blank rows → mark as: Row N: [BLANK] ||| [no prices]

CRITICAL: The left side and right side MUST be from the SAME horizontal line. Look at where each Item# sits vertically, then read straight across to the right to find ITS prices. Do NOT read prices sequentially — they must come from the same Y-position as the Item#.

## STEP 2: JSON EXTRACTION

From your transcription above, extract only PRODUCT rows (rows where LEFT SIDE starts with a numeric Item#).

SKIP: section headers, weight lines, blank rows, tax, freight, delivery charges, fuel surcharges, subtotals, credits, deposits.
SKIP items where qty shipped = 0 or extended price = $0.00.

CASE/PACK MATH — convert case prices to per-unit kitchen prices:
- "20/8oz" = 20 units of 8oz. Per-unit = case_price ÷ 20. kitchen_unit = "each".
- "4/5lb" = 4 × 5lb = 20lb total. Per-lb = case_price ÷ 20. kitchen_unit = "lb".
- "36/1lb" = 36 × 1lb. Per-lb = case_price ÷ 36. kitchen_unit = "lb".
- "1/50#" or "50lb" = 50lb. Per-lb = case_price ÷ 50. kitchen_unit = "lb".
- "1/5#" = 1 unit of 5lb = 5lb. Per-lb = case_price ÷ 5. kitchen_unit = "lb".
- "6/1#" = 6 × 1lb = 6lb. Per-lb = case_price ÷ 6. kitchen_unit = "lb".
- "#" means pounds (e.g. 5# = 5lb).
Show your math in review_reason. Set needs_review=true when case math is applied.

CATCH WEIGHT items have a "Total Weight" value — use it: unit_price = extended_price ÷ total_weight, kitchen_unit = "lb".

For each product extract:
1. raw_name: exact text from transcription including Item#
2. clean_name: readable name (BNLS=Boneless, SKNLS=Skinless, FRSH=Fresh, FRZ=Frozen, GRND=Ground)
3. kitchen_unit: lb, oz, each, case, gallon, quart, liter, cup, bunch, bag, box, can, portion
4. unit_price: price per SINGLE kitchen_unit (after case math if applicable)
5. total_price: extended price from invoice
6. category: Protein, Seafood, Dairy, Produce, Dry goods, Spices, Beverages, Bakery, Other
7. needs_review: true if case math applied, self-check failed, or unit ambiguous
8. review_reason: explain why flagged, show math
9. pack_size: pack/size column value
10. order_unit: CS, EA, BX, BG, etc.
11. quantity_ordered: number ordered

VERIFICATION before outputting JSON: For each item, confirm Unit Price × Qty Shipped = Extended Price. If not, go back to your transcription and re-check which price row belongs to that Item#.

Output your Step 1 transcription first, then the JSON. The JSON must be valid with no markdown fences:
{"supplier_name":"...","invoice_number":"...","invoice_date":"YYYY-MM-DD or null","total_amount":0.00,"items":[{"raw_name":"...","clean_name":"...","category":"...","quantity_ordered":1.0,"pack_size":"...","order_unit":"...","kitchen_unit":"...","unit_price":0.0,"total_price":0.0,"needs_review":false,"review_reason":null}]}`;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const gate = await requireKitchenPro(req);
  if (gate instanceof Response) return gate;

  try {
    const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_API_KEY');
    if (!ANTHROPIC_KEY) return json({ error: 'AI is not configured' }, 500);

    let body;
    try { body = await req.json(); } catch { return json({ error: 'Invalid request.' }, 400); }

    const { base64, mediaType } = body;
    if (!base64) return json({ error: 'No file data provided' }, 400);
    const fileMimeType: string = mediaType || 'application/pdf';
    if (fileMimeType === 'image/heic' || fileMimeType === 'image/heif') {
      return json({ error: 'HEIC photos aren’t supported in this browser. Take a screenshot of the invoice and upload that instead.' }, 400);
    }

    const isPDF = fileMimeType === 'application/pdf';
    const fileBlock = isPDF
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } }
      : { type: 'image', source: { type: 'base64', media_type: fileMimeType, data: base64 } };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01',
    };
    if (isPDF) headers['anthropic-beta'] = 'pdfs-2024-09-25';

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 32000,
        thinking: { type: 'enabled', budget_tokens: 10000 },
        messages: [{ role: 'user', content: [fileBlock, { type: 'text', text: INVOICE_PROMPT }] }],
      }),
    });

    if (!res.ok) {
      const e = await res.text();
      console.error('Sonnet error:', res.status, e.slice(0, 500));
      return json({ error: res.status === 529 ? 'AI service temporarily overloaded. Wait a minute and try again.' : `AI error (${res.status})` }, 500);
    }

    const d = await res.json();
    const rawText = (d.content?.filter((b: any) => b.type === 'text') || []).map((b: any) => b.text).join('\n');
    const invoice = extractJSON(rawText);
    if (!invoice) {
      console.error('JSON extraction failed. Raw text (first 2000):', rawText.slice(0, 2000));
      return json({ error: 'Could not read invoice. Try a clearer photo in good lighting.' }, 500);
    }
    if (!invoice.items?.length) return json({ error: 'No items found. Try a photo of just the item and price lines.' }, 400);

    console.log(`Success: ${invoice.items.length} items from ${invoice.supplier_name}`);
    return json({ invoice });
  } catch (err: any) {
    console.error('parse-invoice error:', err?.message ?? err);
    return json({ error: err?.message || 'Server error' }, 500);
  }
});
