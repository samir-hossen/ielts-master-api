// Master API gateway: one master key in front of free Gemini + Groq + OpenRouter.
// Zero dependencies (Node 18+ built-in http + fetch) so it fits Render's free tier.
// Provider keys live ONLY in environment variables, never in code or git.
import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 4000);
const MASTER_KEY = process.env.MASTER_API_KEY || "";

const PROVIDERS = [
  {
    name: "gemini",
    key: process.env.GEMINI_API_KEY || "",
    url:
      process.env.GEMINI_CHAT_URL ||
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    models: [
      process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
      process.env.GEMINI_FALLBACK_MODEL || "gemma-4-31b-it",
    ],
  },
  {
    name: "groq",
    key: process.env.GROQ_API_KEY || "",
    url: process.env.GROQ_CHAT_URL || "https://api.groq.com/openai/v1/chat/completions",
    models: [process.env.GROQ_MODEL || "openai/gpt-oss-120b"],
  },
  {
    name: "openrouter",
    key: process.env.OPENROUTER_API_KEY || "",
    url:
      process.env.OPENROUTER_CHAT_URL ||
      "https://openrouter.ai/api/v1/chat/completions",
    models: [process.env.OPENROUTER_MODEL || "openrouter/free"],
    extraHeaders: { "X-Title": "IELTS Master Gateway" },
  },
];

const WHISPER_URL =
  process.env.GROQ_TRANSCRIBE_URL ||
  "https://api.groq.com/openai/v1/audio/transcriptions";
const WHISPER_MODEL = process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo";

// ---- tiny per-IP rate limit (protects the free quotas) ----
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const max = Number(process.env.RATE_LIMIT_PER_MIN || 60);
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > max;
}

function send(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Api-Key",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    ...extraHeaders,
  });
  res.end(body);
}

function authorized(req) {
  if (!MASTER_KEY) return false;
  const given =
    (req.headers.authorization || "").replace(/^Bearer\s+/i, "") ||
    req.headers["x-api-key"] ||
    "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(MASTER_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function callProvider(provider, model, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const r = await fetch(provider.url, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provider.key}`,
        ...(provider.extraHeaders || {}),
      },
      body: JSON.stringify({ ...payload, model, stream: false }),
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON upstream */
    }
    return { status: r.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

async function chatCompletions(req, res) {
  const raw = await readBody(req, 2 * 1024 * 1024);
  let payload;
  try {
    payload = JSON.parse(raw.toString("utf8") || "{}");
  } catch {
    return send(res, 400, { error: { message: "Invalid JSON body" } });
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
    return send(res, 400, { error: { message: "messages[] is required" } });
  }
  // Optional pin: model "gemini" | "groq" | "openrouter" forces that provider.
  const pin = ["gemini", "groq", "openrouter"].includes(payload.model)
    ? payload.model
    : null;
  const attempts = [];
  for (const provider of PROVIDERS) {
    if (pin && provider.name !== pin) continue;
    if (!provider.key) {
      attempts.push({ provider: provider.name, skipped: "no key configured" });
      continue;
    }
    for (const model of provider.models) {
      try {
        const out = await callProvider(provider, model, payload);
        if (out.status >= 200 && out.status < 300 && out.json) {
          out.json.gateway_provider = provider.name;
          out.json.gateway_model = model;
          return send(res, 200, out.json, {
            "X-Gateway-Provider": provider.name,
          });
        }
        attempts.push({ provider: provider.name, model, status: out.status });
        // 401/403 = bad key, 404/400 = bad model: trying the next one can still work.
        // Anything else non-2xx also falls through to the next provider.
      } catch (e) {
        attempts.push({
          provider: provider.name,
          model,
          error: e.name === "AbortError" ? "timeout" : "network error",
        });
      }
    }
  }
  return send(res, 502, {
    error: {
      message:
        "All free providers failed or hit their limit. Try again in a minute.",
      attempts,
    },
  });
}

async function transcriptions(req, res) {
  const groq = PROVIDERS.find((p) => p.name === "groq");
  if (!groq.key) {
    return send(res, 503, {
      error: { message: "GROQ_API_KEY is not configured on the gateway" },
    });
  }
  let body = await readBody(req, 25 * 1024 * 1024);
  // Let clients send model=ielts-ears; swap it for the real Whisper model name.
  const needle = Buffer.from("ielts-ears");
  const idx = body.indexOf(needle);
  if (idx !== -1) {
    body = Buffer.concat([
      body.subarray(0, idx),
      Buffer.from(WHISPER_MODEL),
      body.subarray(idx + needle.length),
    ]);
  }
  const r = await fetch(WHISPER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${groq.key}`,
      "Content-Type": req.headers["content-type"] || "multipart/form-data",
    },
    body,
  });
  const text = await r.text();
  res.writeHead(r.status, {
    "Content-Type": r.headers.get("content-type") || "application/json",
    "Access-Control-Allow-Origin": "*",
    "X-Gateway-Provider": "groq-whisper",
  });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (url.pathname === "/" || url.pathname === "/health") {
      return send(res, 200, {
        ok: true,
        service: "master-api-gateway",
        master_key_configured: Boolean(MASTER_KEY),
        providers_configured: Object.fromEntries(
          PROVIDERS.map((p) => [p.name, Boolean(p.key)])
        ),
        models: ["ielts-brain", "ielts-ears"],
      });
    }
    const ip = req.headers["x-forwarded-for"]?.split(",")[0] || req.socket.remoteAddress;
    if (rateLimited(ip)) {
      return send(res, 429, { error: { message: "Rate limit: try again in a minute" } });
    }
    if (!MASTER_KEY) {
      return send(res, 503, { error: { message: "MASTER_API_KEY is not set on the server" } });
    }
    if (!authorized(req)) {
      return send(res, 401, { error: { message: "Invalid master API key" } });
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      return send(res, 200, {
        object: "list",
        data: [
          { id: "ielts-brain", object: "model", owned_by: "master-gateway" },
          { id: "ielts-ears", object: "model", owned_by: "master-gateway" },
        ],
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      return await chatCompletions(req, res);
    }
    if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
      return await transcriptions(req, res);
    }
    return send(res, 404, { error: { message: "Not found" } });
  } catch (e) {
    return send(res, e.status || 500, { error: { message: e.message || "Server error" } });
  }
});

server.listen(PORT, () => {
  console.log(`master-api-gateway listening on :${PORT}`);
  console.log(
    "providers configured:",
    PROVIDERS.map((p) => `${p.name}=${p.key ? "yes" : "NO"}`).join(" ")
  );
});
