# TorqueTalk – Prototype Build Plan

Goal: a working voice prototype by **Sat 6 Dec** that a mechanic at a Yamaha service centre can use on a real bike, filmed for the prototype video. Source docs: `TorqueTalk – Product Plan.pdf`, `TorqueTalk – Voice Agent for Workshops.pdf`.

Team: Akbar (lead, Gemini/agent), Mownika (dashboard/UI), Anishkumar (store, rules, deploy, test set). Swap owners as you like.

---

## 1. What the prototype must do (scope lock)

One full job, by voice, check-in to close:

1. **Check-in** – "TN45AB1234, brake sound varudhu" → find or create vehicle, open job card, record complaint.
2. **Service** – "Front brake pad maathiyachu" → agent reads back the plan → mechanic says "sari" → part issued, stock 6 → 5, job and bill updated.
3. **Extra work + exception** – "Disc rotor um maathanum" → rotor out of stock / extra work needs customer consent → Tamil consent message sent, customer approves on screen.
4. **Correction + undo** – "Illa, rear pad" → agent undoes and re-applies.
5. **Discount** – "10% discount kudu" → over 5% → manager approval on screen.
6. **Close** – GST bill, Tamil "bike ready" message, payment, close. Leakage check (issued parts = billed parts) blocks close if not.

Always on screen: live job sheet, parts stock, approvals, customer message, action log, **latency meter**, language in/out.

**Out of scope for 6 Dec:** photo proof, owner's brief, diagnose by voice, real WhatsApp/telephony, real DMS integration. (Leakage guard is a 1-line rule; include it as part of `close_job`.)

---

## 2. Architecture

```
Phone (mechanic)                Laptop (dashboard, on screen in video)
 mic + speaker  ── WS ──┐   ┌── WS ── job sheet, stock, approvals, log, latency
                        ▼   ▼
                  Node.js server (Express + ws)
                  - holds GEMINI_API_KEY
                  - relays audio <-> Gemini Live
                  - runs tools + rules (code, not prompt)
                  - pending-action / confirm gate
                  - broadcasts events to all screens of the session
                        │
                        ▼
                  Gemini Live API (native audio, function calling,
                  input/output transcription, VAD, barge-in)
                        │
                  Mock workshop store (JSON in memory, seeded, reset button)
```

Key decisions:
- **Server relay** (not browser-direct) so the key stays server-side and tools run next to the store. Use `@google/genai` → `ai.live.connect(...)`.
- **Model name in env** (`GEMINI_LIVE_MODEL`). Confirm the current Live native-audio model ID and price in AI Studio before recording – the plan flags this as a risk.
- **Two screens, one session**: phone page `/mic?session=demo` (big talk button, audio only) and laptop page `/dashboard?session=demo`. Same server session, so the video shows the mechanic talking at the bike and the dashboard updating at the same time. A laptop + headset mode also works with the same code.
- **Read-back is enforced in code**: write tools only create a *pending action*; only `confirm_action` (called after "sari/yes/haan") commits it. A write without a pending action is rejected by the server, whatever the model does.
- **HTTPS is required for the phone mic** → deploy to Cloud Run (or `ngrok http 8080` as backup).

### Audio path
- Browser: `getUserMedia({ audio: { echoCancellation, noiseSuppression, autoGainControl: true } })` → AudioWorklet → downsample to **16 kHz PCM16** → 20–40 ms chunks over WS.
- Server → Gemini `sendRealtimeInput({ audio })`.
- Gemini audio out (**24 kHz PCM16**) → WS → AudioWorklet playback queue.
- On `serverContent.interrupted` → flush playback immediately (barge-in, target < 0.5 s).
- Mic modes: **hands-free (VAD)** default, **push-to-talk** fallback toggle for very loud bays.

---

## 3. Repo layout

```
torquetalk/
  server/
    index.js            Express + ws, session registry, static files
    gemini.js           Live session: connect, config, tool-call loop, transcripts
    tools/
      definitions.js    function declarations (schemas + "call only when" text)
      handlers.js       tool implementations
    rules.js            stock, 5% discount, 120% labour, leakage, payment-before-close
    store.js            in-memory store + seed + reset + undo stack
    pending.js          pending-action / confirm gate
    messages.js         Tamil + English templates (consent, ready, bill)
    metrics.js          per-turn latency, tool calls, automation rate, tokens
    prompt.js           system instruction
  public/
    mic.html  mic.js    phone page
    dashboard.html  dashboard.js
    audio/capture-worklet.js  playback-worklet.js
    approvals.html      customer + manager approve buttons (or a panel in dashboard)
  data/seed.json        Yamaha models, parts, customers, vehicles
  test/                 unit tests for rules + tools (node:test)
  scenarios/            typed scenario scripts + recorded voice test set
  Dockerfile  .env.example  README.md
```

---

## 4. Tools (function calling)

| Tool | Writes? | Notes |
|---|---|---|
| `find_vehicle(query)` | no | full number, last 4 digits, or owner name; fuzzy match; returns top 2 if low score → "Did you say TN45AB1234 or TN45AV1234?" |
| `register_vehicle(number, model, owner, phone)` | yes | new vehicle |
| `open_job(vehicle_id, complaint)` | yes | one open job per vehicle (duplicate check) |
| `check_stock(part, model)` | no | stock + model fit |
| `propose_action(job_id, action)` | pending | issue part / add labour / discount; returns read-back text |
| `confirm_action(pending_id)` | commit | only after spoken yes |
| `cancel_or_undo(job_id)` | yes | cancel pending or undo last committed |
| `request_customer_consent(job_id, item, est_amount)` | event | Tamil message to customer panel; waits for approve/decline |
| `request_manager_approval(job_id, reason)` | event | discount > 5%, labour > 120% of standard |
| `generate_bill(job_id)` | no | GST lines, totals |
| `close_job(job_id, payment_mode)` | yes | blocked by leakage guard and payment-first rule |
| `handoff_to_human(reason)` | event | after one failed retry on unclear speech |

Rules live in `rules.js` and return a reason the model can speak ("Rotor stock illa – order pannanuma?").

### System prompt essentials (`prompt.js`)
- You are TorqueTalk, a service assistant in a Tamil Nadu two-wheeler workshop. Mechanic speaks Tamil, English, Hindi or a mix.
- Reply in short Tanglish (or Hindi if spoken to in Hindi). One or two sentences.
- Before any change: say a one-line read-back and wait for "sari / ok / yes / haan". Never call `confirm_action` without that.
- Before a slow tool call, say a 2–3 word acknowledgement first ("Sari, checking stock…") – this is the latency fix.
- Never invent prices, stock or part numbers – only use tool results.
- Unclear vehicle number: ask with the two closest matches. Still unclear: hand off.

---

## 5. Seed data for the Yamaha visit (`data/seed.json`)

Use the models that dealer actually services most – ask your friend. A starting set:
- Models: FZ-S FI, R15 V4, MT-15, Ray ZR 125, Fascino 125, Aerox 155.
- Parts (mock SKUs and prices – mark them as sample data on screen): front/rear brake pad, disc rotor (stock 0 to trigger the exception), chain sprocket kit, engine oil 1 L, oil filter, air filter, spark plug, clutch plate set, brake shoe.
- Labour: general service, brake pad change, chain kit change, clutch overhaul, with standard minutes.
- 4–5 vehicles incl. two near-miss numbers (TN45AB1234 / TN45AV1234). **Use your own / friend's bike numbers and fake owner phones** – not real customer data.

Before the visit, ask the dealer for their real price list for 8–10 common parts and swap them in, so the bill on video looks credible.

---

## 6. Day-by-day – everything done before 5 Dec

Code lives in `torquetalk/` (see its README). Status as of Tue 2 Dec night: **built and tested** (details in section 10).

### Tue 2 Dec – build ✅
- [x] Gemini Live audio loop (`gemini-3.8-live`, v1alpha), barge-in, transcripts, session resume
- [x] 8 tools; read-back gate enforced in code (needs a spoken yes after the read-back)
- [x] Rules: stock, model fit, duplicates, 5% discount, 120% labour, extra-work consent, leakage guard, payment-first
- [x] "Did you say…?" for look-alike plates (found by the noise test: AB was heard as AV)
- [x] Dashboard, phone mic page (hands-free + push-to-talk), customer and manager approval pages, QR links
- [x] Latency meter, tool timings, automation rate, cost per session, language display
- [x] Tamil / English / Hindi customer message templates
- [x] 16 unit tests; full-job scenario typed, spoken, and spoken over synthetic noise

### Wed 3 Dec – make it the dealer's, dry run
- [ ] Submit the idea deck (due 3 Dec).
- [ ] Get the dealer's top 10 parts + prices and 3–4 models they service most → edit `torquetalk/data/seed.json`. Set `SHOP_NAME` (or keep a neutral name).
- [ ] Put 2 real test bikes in the seed (friend's/staff bikes, not customers). Keep one look-alike pair for the "Did you say…?" shot.
- [x] Phone HTTPS ready: `npm run cert` + `npm start` gives `https://<laptop-ip>:8443/mic` for phones on the same hotspot (tested: pages + WebSocket over HTTPS). `cloudflared` installed as backup (`npm run tunnel`); its quick tunnel is blocked by the current network's DNS, so the hotspot route is primary.
- [ ] Open `/mic` on the real phone over the hotspot, accept the certificate once, check audio both ways.
- [ ] **Home dry run, twice**: whole job on the phone with a wired earphone mic, with a fan/TV loud. Watch the latency meter. Try push-to-talk.
- [ ] Record the backup video of the dry run (QuickTime screen + phone camera).
- [x] Push the repo to GitHub (private until submission).

### Thu 4 Dec – dealer visit and filming
- [ ] Section 7 checklist: kit, warm-up, shoot list, voice test set, ROI questions.
- [ ] Evening: `node scenarios/voice.js --files recordings/` to replay the mechanics' takes; note X/10.
- [ ] Evening: edit the ≤ 2 min video; fill the ROI slide with the dealer's numbers.

### Fri 5 Dec – buffer only
- [ ] Fix anything the visit exposed; re-run `npm test` and `node scenarios/run.js`; submit early.

---

## 7. Yamaha dealer visit – checklist

**Kit**
- Phone with the app (charged + power bank), laptop with dashboard, phone tripod/clip, 2nd phone for filming.
- Wired earphone with mic **and** a Bluetooth headset (test both; keep whichever gives cleaner transcripts).
- Mobile hotspot (don't rely on shop Wi-Fi). Laptop runs the server + `cloudflared` tunnel; phone opens the https link.
- Typed-input fallback and a pre-recorded backup video of the home dry run.

**Before filming (15 min)**
- Reset store; seed the bike(s) you'll film.
- 3 warm-up turns with the mechanic so they learn "read-back → sari". Let them speak naturally – that is the point.
- Check latency meter numbers on the shop floor.

**Shoot list (maps to deck slide 15)**
1. Wide shot: busy bay, engines running (problem context, 5–10 s).
2. Mechanic at the bike: check-in by number + complaint. Dashboard shows job opened.
3. "Brake pad maathiyachu" → read-back → mechanic interrupts mid-sentence → "sari" → stock drops.
4. Rotor needed → out of stock + Tamil consent message → approve on phone.
5. "Air filter maathiyachu" → read-back → "illa illa, oil filter" → corrected (and "undo" for something already done).
6. Discount → manager approves (the dealer/owner taps approve – great shot).
7. Before "bike ready", press **Issue to job without bill** on the dashboard (parts counter) → leakage guard blocks → "bill la add pannu" → ready → Tamil message → UPI → close.
9. "Did you say…?": say the look-alike plate; agent asks AB or AV.
8. Screen recording of the dashboard metrics (latency, actions, automation rate).
Record laptop screen (QuickTime) and the floor camera in parallel; sync in edit.

**Voice test set (fills the "proof by voice" gap)**
- Ask 2 mechanics to speak the 10 scripted jobs (Tanglish; Hindi if a migrant mechanic is there). Use the dashboard's **⏺ Record voice test** button (saves to `recordings/`), with their consent. Note pass/fail per job → "X of 10 correct with real workshop noise".
- Record 2 min of plain bay noise (same button, label it `bay-noise`) → `node scenarios/voice.js --noise recordings/<file>.pcm --snr 5`.

**ROI questions for the service manager (5 min)**
- Jobs per day (J)? Working days per month?
- How often is a part or labour charge missed on the bill (m)? Typical amount (c)?
- Minutes spent per job on job card / billing entry (t)? Advisor salary (→ w)?
- How do they approve extra work with the customer today? How often is it disputed?
- What software do they use (DMS / Tally / paper)?
- Ask if you may quote them (anonymised) in the deck.

**Permissions and privacy**
- Get the owner's OK to film; ask before showing staff faces; don't film real customers or their number plates – use the friend's/staff's bike.
- Brand note: showing a Yamaha service centre in the video is fine as a field test; don't present TorqueTalk as Yamaha-endorsed or use Yamaha logos in the deck.

---

## 8. Risks and fallbacks

| Risk | Fallback |
|---|---|
| Floor noise breaks recognition | Close-talk wired headset; push-to-talk; "Did you say…?" means a mishearing never writes |
| Latency high on 4G | Spoken acknowledgement first; Cloud Run region asia-south1; min instance 1 |
| Live session drops | Session resumption handle + auto-reconnect; store is server-side so job state survives |
| Model mis-calls a tool | Server-side confirm gate and rules reject bad writes; scenarios re-run after each prompt change |
| Mechanic shy on camera | Let them do 2–3 practice jobs; you act as advisor for the dashboard parts |
| Everything fails on site | Home dry-run video + typed scenario run as backup footage |

---

## 9. Definition of done for 6 Dec
- [ ] Full 6-step job works by voice from a phone on the Cloud Run URL.
- [ ] No write without read-back + yes (enforced in code, unit-tested).
- [ ] Latency meter visible; first reply < 1.5 s median on the floor.
- [ ] Voice test set run at the dealer, result shown on the dashboard.
- [ ] ROI slide filled with dealer numbers.
- [ ] GitHub repo with README; ≤ 2 min video.
