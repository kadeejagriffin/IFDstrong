// Vercel serverless function: POST /api/estimate  { "text": "2 oz grilled chicken and 1 cup rice" }
// Claude splits the description into foods and grams, then USDA FoodData Central supplies the real numbers.
// Needs ANTHROPIC_API_KEY and USDA_API_KEY in Vercel > Project > Settings > Environment Variables.

const TOOL = {
  name: "log_food",
  description: "Split what the person ate into separate foods with amounts.",
  input_schema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            n: { type: "string", description: "Short display name with amount, e.g. '2 oz grilled chicken strips'" },
            q: { type: "string", description: "Short generic USDA search phrase for the food as eaten, e.g. 'chicken breast grilled', 'rice brown cooked', 'chicken tenders breaded fried', 'banana raw'" },
            g: { type: "number", description: "Amount eaten in grams" },
            c: { type: "number", description: "Your own calorie estimate, rounded to nearest 5" },
            p: { type: "number", description: "Your own protein estimate in grams" }
          },
          required: ["n", "q", "g", "c", "p"]
        }
      }
    },
    required: ["items"]
  }
};

// Shared answer cache, so every device gets the same numbers for the same description.
// Uses the Upstash Redis database from Vercel Storage if one is connected.
const crypto = require("crypto");
const RURL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const RTOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
async function redis(cmd) {
  if (!RURL || !RTOKEN) return null;
  try {
    const r = await fetch(RURL, { method: "POST", headers: { Authorization: "Bearer " + RTOKEN, "content-type": "application/json" }, body: JSON.stringify(cmd) });
    const j = await r.json();
    return j.result;
  } catch (e) { return null; }
}
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9./ ]+/g, " ").replace(/\s+/g, " ").trim();
const cacheKey = (t) => "est2:" + crypto.createHash("sha256").update(norm(t)).digest("hex");

async function withTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, Object.assign({}, opts, { signal: ctl.signal })); } finally { clearTimeout(t); }
}

async function usdaLookup(item) {
  const key = process.env.USDA_API_KEY || "DEMO_KEY";
  try {
    const r = await withTimeout("https://api.nal.usda.gov/fdc/v1/foods/search?api_key=" + encodeURIComponent(key), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: item.q, dataType: ["Survey (FNDDS)", "Foundation", "SR Legacy"], pageSize: 3 })
    }, 6000);
    if (!r.ok) return null;
    const j = await r.json();
    for (const f of j.foods || []) {
      const nut = f.foodNutrients || [];
      const kcal = nut.find((x) => (x.unitName || "").toUpperCase() === "KCAL" && /energy/i.test(x.nutrientName || ""));
      const prot = nut.find((x) => x.nutrientNumber === "203" || /^protein$/i.test(x.nutrientName || ""));
      if (!kcal || !prot) continue;
      const g = Math.max(0, +item.g || 0);
      const c = Math.round((kcal.value * g / 100) / 5) * 5;
      const p = Math.round(prot.value * g / 100);
      return { c, p, m: f.description };
    }
  } catch (e) {}
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).json({ ok: true, keySet: !!process.env.ANTHROPIC_API_KEY, usdaKeySet: !!process.env.USDA_API_KEY });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY is missing in Vercel. Add it, then redeploy." });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const text = String((body && body.text) || "").trim().slice(0, 500);
  if (!text) return res.status(400).json({ error: "No food description" });

  const cached = await redis(["GET", cacheKey(text)]);
  if (cached) { try { return res.status(200).json({ items: JSON.parse(cached), cached: true }); } catch (e) {} }

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5",
        max_tokens: 800,
        tools: [TOOL],
        tool_choice: { type: "tool", name: "log_food" },
        messages: [{
          role: "user",
          content: `Here's what I ate: "${text}". Split it into separate foods. Use typical US portions when no amount is given, and convert every amount to grams of the food as eaten.`
        }],
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || "Anthropic error " + r.status;
      return res.status(502).json({ error: "Anthropic said: " + msg });
    }
    const tool = (data.content || []).find((b) => b.type === "tool_use");
    const raw = (tool && tool.input && tool.input.items) || [];
    if (!raw.length) return res.status(502).json({ error: "Couldn't split that into foods. Try describing it differently." });

    const items = await Promise.all(raw.slice(0, 12).map(async (f) => {
      const ai = { n: String(f.n || "Food").slice(0, 80), c: Math.max(0, Math.round(+f.c || 0)), p: Math.max(0, Math.round(+f.p || 0)) };
      const u = await usdaLookup(f);
      // If USDA's match is wildly off from a sane estimate, it probably matched the wrong food. Keep the AI number.
      if (u && ai.c > 0 && (u.c / ai.c > 2.5 || u.c / ai.c < 0.4)) return Object.assign(ai, { src: "ai" });
      if (u) return { n: ai.n, c: u.c, p: u.p, src: "usda", m: String(u.m || "").slice(0, 80) };
      return Object.assign(ai, { src: "ai" });
    }));
    await redis(["SET", cacheKey(text), JSON.stringify(items)]);
    return res.status(200).json({ items });
  } catch (e) {
    return res.status(500).json({ error: "Server error: " + e.message });
  }
};
