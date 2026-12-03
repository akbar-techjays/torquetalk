# TorqueTalk

A voice-first service management app for two-wheeler workshops, built on Gemini Live. Reception, mechanics, the manager and the customer use one mobile-friendly app. Most data entry is done by talking.

- **Reception** speaks the bike number, customer details and complaints. The form fills itself, and they check it and tap Create.
- **Mechanics** talk to an agent that keeps the job sheet up to date: "TN 45 AB 1234 paakaporen", "oil change mudinjiduchu", "450 rupees ku mirror vaanginen". Every update is read back and needs a "sari".
- **Manager** reviews the finished job sheet (work, parts, outside purchases, expenses, photos, who did what), then approves it or returns it with a note.
- **Customer** gets a link (QR at drop-off). It shows extra-work requests to approve. After the manager approves, it also shows the final bill, a UPI QR and a Confirm button.

Built for Theme 2 (voice-driven agentic workflow automation) of Build with Google Gemini. The design and the decisions behind it are in [DESIGN.md](DESIGN.md).

## Run it

```bash
cp .env.example .env        # put GEMINI_API_KEY in it (or export it in your shell)
npm start                   # installs packages if needed, renews the phone certificate, starts the server
```

On a Mac you can instead double-click **`TorqueTalk.command`**. Either way it prints the laptop and phone links.
`npm start` turns on the one-tap demo logins (`DEMO_LOGINS=1`) unless `.env` sets `DEMO_LOGINS=0`; `npm run server` starts the bare server.

Sample staff in `data/seed.json`:

| ID | PIN | Name | Role |
|---|---|---|---|
| R01 | 1111 | Divya | reception |
| M01 | 2222 | Mani | mechanic |
| M02 | 3333 | Karthik | mechanic |
| G01 | 9999 | Rajesh | manager (can open every screen) |

One-tap login buttons for them appear on `/login` when `DEMO_LOGINS=1` (the `npm start` default). Change the PINs in `data/seed.json` before real use.

| Page | Who | What |
|---|---|---|
| `/reception` | Front desk | Voice-filled job sheet form, camera photos, customer QR, today's bikes, payment at the counter |
| `/mechanic` | Each mechanic | Agent chat (voice or typing), active bike card with the work checklist, "My bikes" to switch |
| `/manager` | Owner / manager | Queue by stage, full review, approve / return, edit labour and discount, send to customer, payment |
| `/c/<token>` | Customer (no login) | Status, extra-work approval, final bill + UPI QR, Confirm / Question |

## How it works

```
Phones ─ mic 16 kHz / speaker 24 kHz ─▶ Node server ─▶ one Gemini Live session per logged-in employee
  login cookie, role checks               │   tools run as that employee (role-checked in code)
                                          ▼
              job sheet store: lifecycle, rules, read-back gate, consent, review, audit ─▶ all screens over WebSocket
```

- **Agent, not chatbot.** The model only changes data through tools, and the tools only ever act on the user's **active bike**, which is kept on the server. Switching bikes is a pointer change, so the previous bike's sheet is never touched.
- **Every update needs a yes.** `propose_update` returns a read-back. `confirm_update` only saves if, **in code**, the mechanic answered after the read-back with a clear yes (sari, seri, ok, aama, haan, சரி…). "illa" or "venam" is refused. The Sari / Illa buttons do the same thing on screen.
- **Look-alike plates.** If a plate is one character away from another registered plate (AB / AV), the agent asks "AB-aa AV-aa?". The answer is resolved in code.
- **Several mechanics on one bike.** Every line records who added it. "Already done by Mani at 11:40" stops double entries, and a duplicate part has to be confirmed.
- **Lifecycle enforced in code:** received → in service → manager review → approved, or returned (the manager's note becomes a checklist item) → sent to customer → customer confirmed → paid and closed. The customer can't see the bill before the manager approves it.
- **Extra work** that wasn't in the complaints is put to the customer on their link first. The manager can also record a yes given by phone.
- **Leakage guard.** A part taken from the counter but not billed blocks "service complete".
- **Customer messages** come from fixed Tamil, English and Hindi templates, so amounts are never made up by the model.

## Tests

```bash
npm test                                           # 18 unit tests: lifecycle, roles, gate, context switching, two mechanics, consent, review, customer
npm run scenarios                                  # full job with the live model, typed (reception → 2 mechanics → return → approve → pay), 14 checks
npm run scenarios:voice                            # same job spoken (macOS `say`), streamed in real time
node scenarios/run.js --voice --noise synth --snr 10   # spoken over synthetic engine noise
node scenarios/run.js --files recordings/          # replay recorded mechanic takes to the mechanic agent
```

## Settings (`.env`)

| Key | Default | Notes |
|---|---|---|
| `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | Any Live model on your key |
| `GEMINI_API_VERSION` | `v1alpha` | Live models answered 404 on the default version for this key |
| `VAD_SILENCE_MS` | `450` | Lower answers faster; higher cuts the speaker off less |
| `VOICE_NAME` | model default | e.g. `Kore`, `Puck` |
| `SHOP_NAME` | Demo Two-Wheeler Service | Shown to customers |
| `HTTPS_PORT` | `8443` | LAN HTTPS for phones, active once `npm run cert` has made `certs/` |
| `PUBLIC_URL` | – | Tunnel or Cloud Run address used for QR codes |
| `PERSIST` | `1` | `0` keeps data in memory only |
| `DEMO_LOGINS` | `0` | `1` shows one-tap sample logins on `/login` |
| `SESSION_SECRET` | generated | Signs login cookies; otherwise kept in `data/.session-secret` |
| `STRICT_YES` | `1` | `0` accepts any reply after a read-back (not recommended) |

Shop data (models, parts with prices, stock and fit, the labour rate card with keywords, staff) is in `data/seed.json`. The **Reset demo data** button on `/manager` restores it.

## Phone access (HTTPS)

Phones only allow the microphone and camera on HTTPS.

**Option A: same Wi-Fi or phone hotspot (recommended at the shop).**
```bash
npm run cert     # self-signed certificate for the laptop's current IP; re-run whenever the network changes
npm start        # prints https://<laptop-ip>:8443/login
```
On each phone, open the printed link, tap **Advanced → Proceed** on the certificate warning once, then allow the microphone and camera.

**Option B: quick tunnel.** Run `npm run tunnel` (cloudflared), then set `PUBLIC_URL` to the printed address so QR codes use it. Anyone with the link can reach your server and your Gemini key, so stop the tunnel afterwards. Some networks block `trycloudflare.com`.

**Cloud Run:**
```bash
gcloud run deploy torquetalk --source . --region asia-south1 \
  --allow-unauthenticated --max-instances 1 --min-instances 1 \
  --session-affinity --timeout 3600 \
  --set-env-vars GEMINI_LIVE_MODEL=gemini-3.8-live,GEMINI_API_VERSION=v1alpha \
  --set-secrets GEMINI_API_KEY=gemini-api-key:latest,SESSION_SECRET=tt-session:latest
```
Keep one instance, because data and agent sessions live in that process.

## Troubleshooting
- **Agent hears itself:** use a wired earphone with a mic, or tick **Speaker off** and read the replies.
- **Very loud bay:** tick **Hold to talk**, hold the 🎤 while speaking, or type. The Sari / Illa buttons work too.
- **Phone can't open the link:** the laptop and phone must be on the same network (office Wi-Fi often blocks this, so use the phone's hotspot), and `npm run cert` must have been run on that network.
- **"Agent error":** check the key and model. `GET /healthz` shows the model.

The first prototype (single shared dashboard) is tagged `v1-prototype`.
