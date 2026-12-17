// Local test: mock providers prove auth + fallback without real keys.
// Gemini mock returns 429 (limit), Groq mock answers -> gateway must fall back.
import http from "node:http";
import { spawn } from "node:child_process";

function mock(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, () => resolve({ server: s, port: s.address().port }));
  });
}

const gemini = await mock((req, res) => {
  res.writeHead(429, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: "quota" } }));
});
const groq = await mock((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const parsed = JSON.parse(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-test",
        model: parsed.model,
        choices: [{ message: { role: "assistant", content: "fallback works" } }],
      })
    );
  });
});

const env = {
  ...process.env,
  PORT: "4411",
  MASTER_API_KEY: "sk-test-master",
  GEMINI_API_KEY: "dummy-gemini",
  GROQ_API_KEY: "dummy-groq",
  OPENROUTER_API_KEY: "",
  GEMINI_CHAT_URL: `http://127.0.0.1:${gemini.port}/chat`,
  GROQ_CHAT_URL: `http://127.0.0.1:${groq.port}/chat`,
};
const gw = spawn("node", ["app.mjs"], { env, cwd: new URL(".", import.meta.url).pathname });
await new Promise((r) => setTimeout(r, 800));

let failures = 0;
const check = (name, cond) => {
  console.log(cond ? "PASS" : "FAIL", name);
  if (!cond) failures++;
};

const health = await (await fetch("http://127.0.0.1:4411/health")).json();
check("health ok + providers flagged", health.ok && health.providers_configured.gemini && !health.providers_configured.openrouter);

const noKey = await fetch("http://127.0.0.1:4411/v1/models");
check("no master key -> 401", noKey.status === 401);

const wrongKey = await fetch("http://127.0.0.1:4411/v1/models", {
  headers: { Authorization: "Bearer sk-wrong" },
});
check("wrong master key -> 401", wrongKey.status === 401);

const chat = await fetch("http://127.0.0.1:4411/v1/chat/completions", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: "Bearer sk-test-master",
  },
  body: JSON.stringify({
    model: "ielts-brain",
    messages: [{ role: "user", content: "hello" }],
  }),
});
const chatJson = await chat.json();
check("gemini 429 -> falls back to groq", chat.status === 200 && chatJson.gateway_provider === "groq");
check("answer content passes through", chatJson.choices?.[0]?.message?.content === "fallback works");

const usage = await (
  await fetch("http://127.0.0.1:4411/v1/usage", {
    headers: { Authorization: "Bearer sk-test-master" },
  })
).json();
const groqStats = usage.providers.find((p) => p.name === "groq");
const geminiStats = usage.providers.find((p) => p.name === "gemini");
check("usage counts groq success + gemini failures", groqStats.success === 1 && geminiStats.failed === 2);

const dash = await fetch("http://127.0.0.1:4411/dashboard");
check("dashboard page serves", dash.status === 200 && (await dash.text()).includes("Limit Dashboard"));

gw.kill();
gemini.server.close();
groq.server.close();
console.log(failures === 0 ? "ALL TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
