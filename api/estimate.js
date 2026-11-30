// Vercel serverless function: POST /api/estimate  { "text": "2 eggs and toast" }
// Needs ANTHROPIC_API_KEY set in Vercel > Project > Settings > Environment Variables.

const PROMPT = (t) => `Estimate the nutrition of this food someone ate. Description: """${t}"""
Split it into separate foods. Use typical US portions when no amount is given. Round calories to the nearest 5 and protein to whole grams.
Answer with JSON only, no other text: {"items":[{"n":"short name with amount","c":calories,"p":protein_grams}]}`;

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(200).json({ ok: true, keySet: !!process.env.ANTHROPIC_API_KEY, note: "Estimator is deployed. The app sends POST requests here." });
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
        max_tokens: 400,
        messages: [{ role: "user", content: PROMPT(text) }],
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || "Anthropic error " + r.status;
      return res.status(502).json({ error: "Anthropic said: " + msg });
    }
    const raw = (data.content && data.content[0] && data.content[0].text) || "";
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return res.status(502).json({ error: "Got an answer that wasn't JSON." });
    const parsed = JSON.parse(match[0]);
    const items = (parsed.items || []).slice(0, 12).map((f) => ({
      n: String(f.n || "Food").slice(0, 80),
      c: Math.max(0, Math.round(+f.c || 0)),
      p: Math.max(0, Math.round(+f.p || 0)),
    }));
    return res.status(200).json({ items });
  } catch (e) {
    return res.status(500).json({ error: "Server error: " + e.message });
  }
};
