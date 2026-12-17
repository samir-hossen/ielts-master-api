// Master API gateway: one master key in front of free Gemini + Groq + OpenRouter.
// Zero dependencies (Node 18+ built-in http + fetch) so it fits Render's free tier.
// Provider keys live ONLY in environment variables, never in code or git.
import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 4000);
const MASTER_KEY = process.env.MASTER_API_KEY || "";

// Dollar-safety: only free-tier model names may ever be called, even if an
// env var is changed by mistake. Anything else falls back to the free default.
function freeModel(candidate, fallback, allowed) {
  return candidate && allowed.some((re) => re.test(candidate)) ? candidate : fallback;
}
const GEMINI_MODELS = [
  freeModel(process.env.GEMINI_MODEL, "gemini-3.5-flash-lite", [/flash-lite/i, /^gemma-/i]),
  freeModel(process.env.GEMINI_FALLBACK_MODEL, "gemma-4-31b-it", [/^gemma-/i, /flash-lite/i]),
];
const GROQ_MODEL = freeModel(process.env.GROQ_MODEL, "openai/gpt-oss-120b", [
  /gpt-oss/i,
  /qwen/i,
  /llama/i,
]);
const OPENROUTER_MODEL = freeModel(process.env.OPENROUTER_MODEL, "openrouter/free", [
  /^openrouter\/free$/,
  /:free$/,
]);

const PROVIDERS = [
  {
    name: "gemini",
    key: process.env.GEMINI_API_KEY || "",
    url:
      process.env.GEMINI_CHAT_URL ||
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    models: GEMINI_MODELS,
  },
  {
    name: "groq",
    key: process.env.GROQ_API_KEY || "",
    url: process.env.GROQ_CHAT_URL || "https://api.groq.com/openai/v1/chat/completions",
    models: [GROQ_MODEL],
  },
  {
    name: "openrouter",
    key: process.env.OPENROUTER_API_KEY || "",
    url:
      process.env.OPENROUTER_CHAT_URL ||
      "https://openrouter.ai/api/v1/chat/completions",
    models: [OPENROUTER_MODEL],
    extraHeaders: { "X-Title": "IELTS Master Gateway" },
  },
];

// Extra slots for any other OpenAI-compatible free API the owner adds later:
// CUSTOM_1_NAME / CUSTOM_1_URL / CUSTOM_1_KEY / CUSTOM_1_MODEL ... up to CUSTOM_10_*
// They join the same fallback chain and the same limit dashboard.
for (let i = 1; i <= 10; i++) {
  const key = process.env[`CUSTOM_${i}_KEY`] || "";
  const url = process.env[`CUSTOM_${i}_URL`] || "";
  const model = process.env[`CUSTOM_${i}_MODEL`] || "";
  if (key && url && model) {
    PROVIDERS.push({
      name: (process.env[`CUSTOM_${i}_NAME`] || `custom-${i}`).toLowerCase(),
      key,
      url,
      models: [model],
    });
  }
}

const WHISPER_URL =
  process.env.GROQ_TRANSCRIBE_URL ||
  "https://api.groq.com/openai/v1/audio/transcriptions";
const WHISPER_MODEL = process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo";

// ---- usage stats for the limit dashboard (in-memory; resets when the
// free Render service sleeps/redeploys, so treat counts as "since wake") ----
const stats = {
  started_at: new Date().toISOString(),
  day: new Date().toISOString().slice(0, 10),
  providers: Object.fromEntries(
    PROVIDERS.map((p) => [
      p.name,
      { today: 0, success: 0, failed: 0, last_status: null, last_at: null, rate_headers: {} },
    ])
  ),
};
function record(providerName, status, headers = {}) {
  const today = new Date().toISOString().slice(0, 10);
  if (stats.day !== today) {
    stats.day = today;
    for (const s of Object.values(stats.providers)) s.today = 0;
  }
  const s = stats.providers[providerName];
  if (!s) return;
  s.today += 1;
  if (status >= 200 && status < 300) s.success += 1;
  else s.failed += 1;
  s.last_status = status;
  s.last_at = new Date().toISOString();
  const keep = {};
  for (const [k, v] of Object.entries(headers)) {
    if (/ratelimit|retry-after/i.test(k)) keep[k] = v;
  }
  if (Object.keys(keep).length) s.rate_headers = keep;
}

async function usageReport() {
  let openrouterLive = null;
  const or = PROVIDERS.find((p) => p.name === "openrouter");
  if (or.key) {
    try {
      const r = await fetch("https://openrouter.ai/api/v1/key", {
        headers: { Authorization: `Bearer ${or.key}` },
      });
      const j = await r.json();
      const d = j.data || {};
      openrouterLive = {
        is_free_tier: d.is_free_tier ?? null,
        limit: d.limit ?? null,
        limit_remaining: d.limit_remaining ?? null,
        usage: d.usage ?? null,
        rate_limit: d.rate_limit ?? null,
      };
    } catch {
      openrouterLive = { error: "could not reach OpenRouter" };
    }
  }
  return {
    day_utc: stats.day,
    gateway_started_at: stats.started_at,
    note: "Counts are since the gateway last woke up (free Render sleeps). Provider limits below are the known free-tier caps.",
    providers: PROVIDERS.map((p) => ({
      name: p.name,
      configured: Boolean(p.key),
      models: p.models,
      ...stats.providers[p.name],
    })),
    known_free_limits: {
      gemini: "Flash-Lite ~500 req/day, Gemma ~14,400 req/day (per project)",
      groq: "Chat 1,000 req/day + 200k tokens/day; Whisper 2,000 req/day",
      openrouter: "Free models 50 req/day (20/min)",
    },
    openrouter_live: openrouterLive,
  };
}

const DASHBOARD_HTML = `<!doctype html><html lang="bn"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Master API — Limit Dashboard</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1420;color:#e8ecf4;margin:0;padding:20px}
.card{background:#1a2133;border:1px solid #2a3350;border-radius:14px;padding:16px;margin:12px 0}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #2a3350;background:#0f1420;color:#fff}
button{margin-top:10px;padding:12px 20px;border:0;border-radius:10px;background:#4f7cff;color:#fff;font-weight:700;cursor:pointer}
.big{font-size:28px;font-weight:800}.muted{color:#93a0b8;font-size:13px}pre{white-space:pre-wrap;word-break:break-word}</style></head>
<body><h2>Master API — Limit Dashboard</h2>
<p class="muted">Master key দিন (Render → ielts-master-api → Environment → MASTER_API_KEY)। Key শুধু আপনার browser-এ থাকে।</p>
<input id="k" type="password" placeholder="sk-...">
<button onclick="load()">Limit দেখুন</button>
<div id="out"></div>
<script>
const saved=sessionStorage.getItem('mk'); if(saved) document.getElementById('k').value=saved;
async function load(){
 const k=document.getElementById('k').value.trim(); sessionStorage.setItem('mk',k);
 const out=document.getElementById('out'); out.innerHTML='<p>লোড হচ্ছে…</p>';
 try{
  const r=await fetch('/v1/usage',{headers:{Authorization:'Bearer '+k}});
  const j=await r.json();
  if(!r.ok){out.innerHTML='<div class="card">ভুল master key বা error: '+(j.error?.message||r.status)+'</div>';return;}
  let h='<p class="muted">আজ (UTC): '+j.day_utc+' · Gateway জেগেছে: '+j.gateway_started_at+'</p>';
  for(const p of j.providers){
    h+='<div class="card"><div class="big">'+p.name+'</div>'
      +'<div>Key বসানো: '+(p.configured?'✅ হ্যাঁ':'❌ না')+'</div>'
      +'<div>আজ ব্যবহার: <b>'+p.today+'</b> · সফল: '+p.success+' · ব্যর্থ: '+p.failed+'</div>'
      +'<div class="muted">Free limit: '+(j.known_free_limits[p.name]||'')+'</div>'
      +(p.last_status?'<div class="muted">শেষ status: '+p.last_status+' · '+p.last_at+'</div>':'')
      +(Object.keys(p.rate_headers||{}).length?'<pre>'+JSON.stringify(p.rate_headers,null,2)+'</pre>':'')
      +'</div>';
  }
  if(j.openrouter_live) h+='<div class="card"><b>OpenRouter live</b><pre>'+JSON.stringify(j.openrouter_live,null,2)+'</pre></div>';
  h+='<p class="muted">'+j.note+'</p>';
  out.innerHTML=h;
 }catch(e){out.innerHTML='<div class="card">Error: '+e.message+'</div>';}
}
if(saved) load();
</script></body></html>`;

// ---- tiny per-IP rate limit (protects the free quotas) ----
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 60_000;
  const max = Number(process.env.RATE_LIMIT_PER_MIN || 30);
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
      body: JSON.stringify({
        ...payload,
        model,
        stream: false,
        // Cap answer length so one request can never eat a big chunk of quota.
        max_tokens: Math.min(Number(payload.max_tokens || 1200), 2000),
      }),
    });
    const text = await r.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON upstream */
    }
    record(provider.name, r.status, Object.fromEntries(r.headers.entries()));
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
  const pin = PROVIDERS.some((p) => p.name === payload.model) ? payload.model : null;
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
  record("groq", r.status, Object.fromEntries(r.headers.entries()));
  const text = await r.text();
  res.writeHead(r.status, {
    "Content-Type": r.headers.get("content-type") || "application/json",
    "Access-Control-Allow-Origin": "*",
    "X-Gateway-Provider": "groq-whisper",
  });
  res.end(text);
}

// Text-to-speech: model "ielts-voice" -> Groq Orpheus (free tier, WAV out,
// input capped at 200 chars by Groq, so clients sentence-chunk).
const TTS_URL =
  process.env.GROQ_TTS_URL || "https://api.groq.com/openai/v1/audio/speech";
const TTS_MODEL = process.env.GROQ_TTS_MODEL || "canopylabs/orpheus-v1-english";
const TTS_VOICE = process.env.GROQ_TTS_VOICE || "diana";

function wavWrap(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function geminiSpeech(input) {
  const gemini = PROVIDERS.find((p) => p.name === "gemini");
  if (!gemini?.key) return null;
  const model = process.env.GEMINI_TTS_MODEL || "gemini-2.5-flash-preview-tts";
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "x-goog-api-key": gemini.key, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `Say in a warm British examiner voice at a natural, brisk conversational pace, about 155 words per minute, not slow: ${input}` }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } },
          },
        },
      }),
    }
  );
  record("gemini", r.status, Object.fromEntries(r.headers.entries()));
  if (!r.ok) return null;
  const data = await r.json();
  const b64 =
    data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
  if (!b64) return null;
  return wavWrap(Buffer.from(b64, "base64"));
}

async function speech(req, res) {
  const raw = await readBody(req, 64 * 1024);
  const body = JSON.parse(raw.toString("utf8") || "{}");
  const input = String(body.input || "").slice(0, 500);
  if (!input) return send(res, 400, { error: { message: "input is required" } });

  // 1) Groq Orpheus (needs one-time terms acceptance in the Groq console)
  const groq = PROVIDERS.find((p) => p.name === "groq");
  if (groq?.key) {
    try {
      const r = await fetch(TTS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groq.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: TTS_MODEL,
          voice: body.voice || TTS_VOICE,
          input: input.slice(0, 200),
          response_format: "wav",
        }),
      });
      record("groq", r.status, Object.fromEntries(r.headers.entries()));
      if (r.ok) {
        const audio = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": audio.length,
          "Access-Control-Allow-Origin": "*",
          "X-Gateway-Provider": "groq-orpheus",
        });
        return res.end(audio);
      }
    } catch {}
  }

  // 2) Gemini TTS fallback
  const audio = await geminiSpeech(input).catch(() => null);
  if (audio) {
    res.writeHead(200, {
      "Content-Type": "audio/wav",
      "Content-Length": audio.length,
      "Access-Control-Allow-Origin": "*",
      "X-Gateway-Provider": "gemini-tts",
    });
    return res.end(audio);
  }
  // 3) Google Translate voice fallback (free, natural pace, mp3)
  try {
    const q = encodeURIComponent(input.slice(0, 200));
    const r = await fetch(
      `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en-GB&q=${q}`,
      { headers: { "User-Agent": "Mozilla/5.0" } }
    );
    if (r.ok) {
      const mp3 = Buffer.from(await r.arrayBuffer());
      if (mp3.length > 1000) {
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "Content-Length": mp3.length,
          "Access-Control-Allow-Origin": "*",
          "X-Gateway-Provider": "google-tts",
        });
        return res.end(mp3);
      }
    }
  } catch {}
  return send(res, 502, {
    error: {
      message:
        "Voice failed on Groq, Gemini and Google. Groq Orpheus may need terms acceptance at console.groq.com.",
    },
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (req.method === "GET" && url.pathname === "/dashboard") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(DASHBOARD_HTML);
    }
    if (url.pathname === "/" || url.pathname === "/health") {
      return send(res, 200, {
        ok: true,
        service: "master-api-gateway",
        master_key_configured: Boolean(MASTER_KEY),
        providers_configured: Object.fromEntries(
          PROVIDERS.map((p) => [p.name, Boolean(p.key)])
        ),
        models: ["ielts-brain", "ielts-ears", "ielts-voice"],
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
    if (req.method === "GET" && url.pathname === "/v1/usage") {
      return send(res, 200, await usageReport());
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      return send(res, 200, {
        object: "list",
        data: [
          { id: "ielts-brain", object: "model", owned_by: "master-gateway" },
          { id: "ielts-ears", object: "model", owned_by: "master-gateway" },
          { id: "ielts-voice", object: "model", owned_by: "master-gateway" },
        ],
      });
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      return await chatCompletions(req, res);
    }
    if (req.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
      return await transcriptions(req, res);
    }
    if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
      return await speech(req, res);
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
