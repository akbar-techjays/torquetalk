# TorqueTalk

A voice-first service management app for two-wheeler workshops, built on Gemini Live. Reception, mechanics, the manager and the customer use one mobile-friendly app. Most data entry is done by talking.

**The agent listens silently and speaks only when a person has to decide something.**

- **Reception** talks with the customer as usual. The agent listens and fills the form on screen without replying. On "job sheet podu" it reads the form back once, and a "sari" creates the job sheet.
- **Mechanics** press ▶ to hear the briefing (work, estimate told, parts to take, last visit), then just work and talk: "oil change mudinjiduchu", "450 rupees ku mirror vaanginen". Each item is noted on screen, nothing is saved yet, and the agent stays quiet. On "ellam mudinjiduchu" it checks the notes against the job sheet and the parts counter, asks only what is unclear, reads everything back once, and one "sari" saves it. With 2–3 mechanics on a bike, the job goes to the manager by itself when the last one finishes.
- **Manager**, from anywhere, talks the job through: the agent opens with what looks wrong (counter parts not billed, a complaint closed without a reason, bill over the estimate, extra work without approval), answers questions only from the records, and approves, returns, sets a discount or the customer's offer limit after a spoken yes. Approving sends the bill to the customer.
- **Customer** gets a link (QR at drop-off): extra-work approvals, then the final bill, UPI QR and Confirm. "Any offer?" gets up to the manager's limit at once; more goes to the manager.

Built for Theme 2 (voice-driven agentic workflow automation) of Build with Google Gemini. Submission write-up: [SUBMISSION.md](SUBMISSION.md). The demo video is recorded from a real run with `node scripts/demo-video.js` (real server, real screens, real Gemini Live voice; people's lines are text-to-speech). The design and the decisions behind it are in [DESIGN.md](DESIGN.md).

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
| `/activity` | Manager (and the demo screen) | Live feed of what each agent heard, the actions it took or the rules blocked, every human step, reply time per turn, AI cost so far and per finished job |

## How it works

```
Phones ─ mic 16 kHz / speaker 24 kHz ─▶ Node server ─▶ one Gemini Live session per logged-in employee
  login cookie, role checks               │   tools run as that employee (role-checked in code)
                                          ▼
              job sheet store: lifecycle, rules, read-back gate, consent, review, audit ─▶ all screens over WebSocket
```

- **Agent, not chatbot.** The model only changes data through tools, and the tools only ever act on the user's **active bike**, which is kept on the server. Switching bikes is a pointer change, so the previous bike's sheet is never touched.
- **Silent by default.** Noting work (`note_work`) and filling the form are silent turns: the server does not play them. Only a question, a read-back, an answer or a system event is spoken. If the person says they finished and the model forgets the closing tool, the server prompts it.
- **One yes per job, not per item.** `finish_work` / `review_form` / `decide` return one read-back; nothing is saved before the spoken yes.
- **Every update needs a yes.** `propose_update` returns a read-back. `confirm_update` only saves if, **in code**, the mechanic answered after the read-back with a clear yes (sari, seri, ok, aama, haan, சரி…). "illa" or "venam" is refused. The Sari / Illa buttons do the same thing on screen.
- **Look-alike plates.** If a plate is one character away from another registered plate (AB / AV), the agent asks "AB-aa AV-aa?". The answer is resolved in code.
- **Several mechanics on one bike.** Every line records who added it. "Already done by Mani at 11:40" stops double entries, and a duplicate part has to be confirmed.
- **Lifecycle enforced in code:** received → in service → manager review → approved, or returned (the manager's note becomes a checklist item) → sent to customer → customer confirmed → paid and closed. The customer can't see the bill before the manager approves it.
- **Extra work** that wasn't in the complaints is put to the customer on their link first. The manager can also record a yes given by phone.
- **Leakage guard.** A part taken from the counter but not billed blocks "service complete".
- **Customer messages** come from fixed Tamil, English and Hindi templates, so amounts are never made up by the model.

## Tests

```bash
npm test                                           # 31 unit tests: lifecycle, roles, read-back gate, plates, hands-free notes, two mechanics, consent, review, offer
node scenarios/handsfree.js                        # hands-free flow with the live model, typed: silent desk → 2 mechanics → manager by voice → offer (~₹10–15)
npm run scenarios                                  # one-read-back-per-item flow (MECHANIC_MODE=readback), typed (reception → 2 mechanics → return → approve → pay), 14 checks
npm run scenarios:voice                            # same job spoken (macOS `say`), streamed in real time
node scenarios/run.js --voice --noise synth --snr 10   # spoken over synthetic engine noise (also passes at --snr 5)
node scenarios/extras.js [--voice] [--noise synth --snr 10]  # correction mid-sentence, correcting a read-back,
                                                   # barge-in (spoken only), Hindi/Hinglish mechanic: 11 checks
node scenarios/run.js --files recordings/          # replay recorded mechanic takes to the mechanic agent
```

Each scenario run prints the AI cost of the job and the reply-time median. See [ECONOMICS.md](ECONOMICS.md).
Scenario runs use real Gemini Live sessions: running many at once can hit the account quota.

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
| `MECHANIC_MODE` | `capture` | `capture` = hands-free notes, one read-back at the end; `readback` = read back every item |
| `RECEPTION_MODE` | `quiet` | `quiet` = silent form filling, read-back on "job sheet podu"; `chat` = short reply after each detail |
| `OFFER_LIMIT_PCT` | `5` | Most the agent gives a customer who asks for an offer; the manager can change it per job by voice |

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

**Cloud Run (public HTTPS link, the phone mic works without certificates):**
```bash
gcloud auth login
scripts/deploy-cloudrun.sh <gcp-project-id>          # region asia-south1 by default
```
The script enables the APIs, puts the Gemini key from `.env` into Secret Manager (never printed), and deploys one instance with quick-login buttons and a daily Gemini spend cap (`DAILY_BUDGET_INR`, default ₹300; set it before running to change it). It prints the link.
Keep one instance, because data and agent sessions live in that process.

## Troubleshooting
- **Agent hears itself:** use a wired earphone with a mic, or tick **Speaker off** and read the replies.
- **Very loud bay:** tick **Hold to talk**, hold the 🎤 while speaking, or type. The Sari / Illa buttons work too.
- **Phone can't open the link:** the laptop and phone must be on the same network (office Wi-Fi often blocks this, so use the phone's hotspot), and `npm run cert` must have been run on that network.
- **"Agent error":** check the key and model. `GET /healthz` shows the model.

The first prototype (single shared dashboard) is tagged `v1-prototype`.
