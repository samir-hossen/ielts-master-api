# Master API Gateway — এক master key, সব free API

IELTS অ্যাপের জন্য বানানো। ভেতরে ৩টা free API, বাইরে শুধু একটা master key।

```
IELTS অ্যাপ ──(master key)──▶ এই gateway ──▶ ১. Gemini (marking/examiner)
                                          ├─▶ ২. Groq (limit শেষ হলে + Whisper voice-to-text)
                                          └─▶ ৩. OpenRouter free (শেষ backup)
```

একটার free limit শেষ হলে gateway নিজে নিজে পরেরটায় চলে যায়।

## ব্যবহার

- Base URL: `https://ielts-master-api.onrender.com/v1`
- Header: `Authorization: Bearer <MASTER_API_KEY>`
- Chat/marking: `POST /v1/chat/completions`, model: `ielts-brain`
- Voice-to-text: `POST /v1/audio/transcriptions`, model: `ielts-ears`
- কোন provider উত্তর দিল জানতে response-এ `gateway_provider` থাকে।

## Key কোথায় থাকে

সব key শুধু Render-এর Environment Variables-এ। GitHub-এ কোনো key নেই।

| Env var | কোথা থেকে ফ্রি পাবেন |
|---|---|
| `MASTER_API_KEY` | Render নিজে বানিয়েছে / dashboard-এ দেখা যায় |
| `GEMINI_API_KEY` | Google AI Studio → Get API key |
| `GROQ_API_KEY` | Groq Console → API Keys |
| `OPENROUTER_API_KEY` | OpenRouter → Settings → Keys |

## সাবধান

- Master key কারো সঙ্গে share করবেন না, public ওয়েবসাইটের কোডে বসাবেন না।
  যে key পাবে সে আপনার free limit ব্যবহার করতে পারবে।
- Render free service ১৫ মিনিট ব্যবহার না হলে ঘুমিয়ে যায়;
  পরের request-এ জাগতে প্রায় ১ মিনিট লাগতে পারে।
- Free limit শেষ হলে টাকা কাটবে না, শুধু ওই দিনের জন্য উত্তর বন্ধ থাকবে
  (পরের provider-এ fallback হবে)।
