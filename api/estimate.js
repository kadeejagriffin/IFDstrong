// Vercel serverless function: POST /api/estimate  { "text": "2 eggs and toast" }
// Needs ANTHROPIC_API_KEY set in Vercel > Project > Settings > Environment Variables.

const TOOL = {
  name: "log_food",
  description: "Log the estimated nutrition for each food in the description.",
  input_schema: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            n: { type: "string", description: "Short food name with amount, e.g. '2 oz chicken strips'" },
            c: { type: "number", description: "Calories, rounded to nearest 5" },
            p: { type: "number", description: "Protein in grams, whole number" }
          },
          required: ["n", "c", "p"]
        }
      }
    },
    required: ["items"]
  }
};

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).json({ ok: true, keySet: !!process.env.ANTHROPIC_API_KEY });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY is missing in Vercel. Add it, then redeploy." });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const text = String((body && body.text) || "").trim().slice(0, 500);
  if (!text) return res.status(400).json({ error: "No food description" });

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
        max_tokens: 600,
        temperature: 0,
        tools: [TOOL],
        tool_choice: { type: "tool", name: "log_food" },
        messages: [{
          role: "user",
          content: `Estimate the nutrition of what I ate: "${text}". Split it into separate foods. Use typical US portions when no amount is given.`
        }],
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || "Anthropic error " + r.status;
      return res.status(502).json({ error: "Anthropic said: " + msg });
    }
    const blocks = data.content || [];
    const tool = blocks.find((b) => b.type === "tool_use");
    let items = tool && tool.input && tool.input.items;
    if (!items) {
      const raw = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) { try { items = JSON.parse(match[0]).items; } catch (e) {} }
      if (!items) return res.status(502).json({ error: "Unexpected answer: " + raw.slice(0, 120) });
    }
    items = items.slice(0, 12).map((f) => ({
      n: String(f.n || "Food").slice(0, 80),
      c: Math.max(0, Math.round(+f.c || 0)),
      p: Math.max(0, Math.round(+f.p || 0)),
    }));
    return res.status(200).json({ items });
  } catch (e) {
    return res.status(500).json({ error: "Server error: " + e.message });
  }
};
