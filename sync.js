// Vercel serverless function: keeps your app data in sync across devices.
// Needs an Upstash Redis database connected to this project (Vercel > Storage).
const crypto = require("crypto");

const URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function redis(cmd) {
  const r = await fetch(URL, { method: "POST", headers: { Authorization: "Bearer " + TOKEN, "content-type": "application/json" }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || "Storage error " + r.status);
  return j.result;
}
const keyFor = (code) => "ifd:" + crypto.createHash("sha256").update(String(code)).digest("hex");

module.exports = async function handler(req, res) {
  if (!URL || !TOKEN) return res.status(500).json({ error: "Storage isn't connected. In Vercel, go to Storage, add Upstash Redis, connect it to this project, then redeploy." });
  try {
    if (req.method === "GET") {
      const code = String(req.query.code || "");
      if (code.length < 8) return res.status(400).json({ error: "Sync code must be at least 8 characters." });
      const raw = await redis(["GET", keyFor(code)]);
      return res.status(200).json(raw ? JSON.parse(raw) : {});
    }
    if (req.method === "POST") {
      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
      const code = String((body && body.code) || "");
      if (code.length < 8) return res.status(400).json({ error: "Sync code must be at least 8 characters." });
      const ts = +body.ts || 0, data = body.data || {};
      const k = keyFor(code);
      const cur = await redis(["GET", k]);
      if (cur) { const c = JSON.parse(cur); if ((c.ts || 0) > ts) return res.status(409).json(c); }
      const payload = JSON.stringify({ ts, data });
      if (payload.length > 900000) return res.status(413).json({ error: "Too much data to sync." });
      await redis(["SET", k, payload]);
      return res.status(200).json({ ok: true, ts });
    }
    return res.status(405).json({ error: "GET or POST only" });
  } catch (e) {
    return res.status(500).json({ error: "Sync error: " + e.message });
  }
};
