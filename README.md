# TorqueTalk

A Gemini Live voice agent for two-wheeler workshops. The mechanic speaks one line in Tanglish ("TN45AB1234, brake pad maathiyachu"). The agent reads the plan back, waits for "sari", then updates the job card, stock, bill and customer message, and logs every action.

Built for Theme 2 (voice-driven agentic workflow automation) of Build with Google Gemini.

## Run it

```bash
npm install
cp .env.example .env        # put GEMINI_API_KEY in it (or export it in your shell)
npm start                   # http://localhost:8080
```

| Page | Who uses it |
|---|---|
| `/dashboard` | Laptop on the bench: job card, stock, customer phone, manager approvals, action log, latency meter. Has a "Laptop mic" button and a typed fallback. |
| `/mic` | The mechanic's phone at the bike. Big button, hands-free or push-to-talk. |
| `/approve?role=customer` | A second phone acting as the customer (Tamil consent message, Approve / No). |
| `/approve?role=manager` | The owner's phone (discount over 5 %, labour over 120 %). |

The dashboard's **📱 Phone** button shows QR codes for these links.

**Phones need HTTPS for the microphone.** Use a tunnel or Cloud Run (below). On the laptop, `http://localhost` works.

## How it works

```
Phone mic ─ 16 kHz PCM ─▶ Node server ─▶ Gemini Live (gemini-3.8-live, native audio)
Phone speaker ◀ 24 kHz PCM ─┘   │  ▲          function calls
                                ▼  │
                 tools + rules (code) ─ workshop store (mock) ─▶ dashboards over WebSocket
```

- **One audio-to-audio model.** There's no separate speech-to-text and text-to-speech chain. Barge-in flushes playback the moment Gemini reports an interruption.
- **Every write is two steps.** `propose_action` returns a read-back and a `pending_id`. `confirm_action` only commits if, **in code**, the mechanic spoke after the read-back *and* the words are a clear yes (sari, seri, ok, aama, podu, haan, சரி, हाँ…). "illa" / "venam" / "nahi" is refused.
- **Rules run in `server/rules.js`, not the prompt:**
  - stock and model fit
  - duplicate parts and jobs
  - discount over 5 % → manager
  - labour over 120 % of standard → manager
  - extra work → customer consent
  - leakage guard: parts issued but not billed block the job from closing
  - payment before close
- **Look-alike plates.** If a plate is one character from another registered plate (AB / AV), the agent always asks "Did you say X or Y?" before doing anything.
- **Customer messages** come from fixed Tamil, English and Hindi templates, so amounts and names are never made up by the model.
- **Undo** restores the last committed change.

## Tests

```bash
npm test                                         # 16 unit tests: rules, gate, matching
node scenarios/run.js 3                          # full demo job, typed, against the live model, 3 runs
node scenarios/voice.js                          # same job SPOKEN (macOS `say`), streamed in real time
node scenarios/voice.js --noise synth --snr 10   # spoken over synthetic engine noise
node scenarios/voice.js --noise recordings/bay.pcm --snr 5   # over a real bay recording
node scenarios/voice.js --files recordings/      # replay mechanics' recorded takes
```

The dashboard's **⏺ Record voice test** button saves the phone mic's raw audio (16 kHz PCM16) to `recordings/` for the voice test set.

## Demo controls on the dashboard
- **Parts counter → "Issue to job without bill"**: simulates the store handing over a part on paper. The leakage guard then blocks "bike ready" until it is billed.
- **Reset demo**: restores stock, jobs and messages to `data/seed.json`.
- Seed data is sample data. Edit `data/seed.json` to put in the shop's real models, parts and prices.

## Settings (`.env`)
| Key | Default | Notes |
|---|---|---|
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | Any Live model on your key |
| `GEMINI_API_VERSION` | `v1alpha` | Live models answered 404 on the default version for this key |
| `VAD_SILENCE_MS` | `450` | Lower answers faster; higher cuts the mechanic off less |
| `VOICE_NAME` | model default | e.g. `Kore`, `Puck` |
| `SHOP_NAME` | Demo Two-Wheeler Service | Appears in customer messages |
| `HTTPS_PORT` | `8443` | LAN HTTPS for phones, active once `npm run cert` has made `certs/` |
| `PUBLIC_URL` | – | Tunnel or Cloud Run address used for the phone QR codes |
| `STRICT_YES` | `1` | `0` accepts any speech after a read-back as consent (not recommended) |

## Phone access (HTTPS)

**Option A – same Wi-Fi or phone hotspot (recommended for the dealer visit).** No internet tunnel, lowest latency, and nobody outside the hotspot can reach it.
```bash
npm run cert     # self-signed certificate for the laptop's current IP; re-run after joining a new network
npm start        # prints https://<laptop-ip>:8443/mic
```
Connect the laptop to the phone's hotspot (or the same Wi-Fi), open the printed link on the phone, tap **Advanced → Proceed** on the certificate warning once, then allow the microphone. The dashboard's **📱 Phone** QR codes point at this address automatically.

**Option B – quick tunnel over the internet.**
```bash
npm run tunnel   # cloudflared; prints https://<random>.trycloudflare.com
```
Open `https://<random>.trycloudflare.com/mic` on the phone. Set `PUBLIC_URL` to that address so the QR codes use it. Anyone with the link can use your Gemini key, so stop the tunnel after the visit. Some networks' DNS blocks `trycloudflare.com` (the laptop's current network does); use Option A there.

**Cloud Run:**
```bash
gcloud run deploy torquetalk --source . --region asia-south1 \
  --allow-unauthenticated --max-instances 1 --min-instances 1 \
  --session-affinity --timeout 3600 \
  --set-env-vars GEMINI_LIVE_MODEL=gemini-3.8-live,GEMINI_API_VERSION=v1alpha \
  --set-secrets GEMINI_API_KEY=gemini-api-key:latest
```
Keep one instance: the store lives in memory.

## Troubleshooting
- **Agent hears itself / talks to itself**: use a wired earphone with a mic, or turn on "Mute mic while agent talks" on `/mic`.
- **Very loud bay**: switch `/mic` to push-to-talk. Hold, speak, release.
- **"agent error" on the pill**: check the key and model name; `GET /healthz` shows the model.
- **Phone mic does nothing**: the page must be HTTPS, and the browser must have mic permission.
- **Phone can't open the LAN link**: laptop and phone must be on the same network, and some office Wi-Fi blocks device-to-device traffic. Use the phone's hotspot. If the laptop's IP changed, run `npm run cert` again and restart.
