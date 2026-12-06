# TorqueTalk – hackathon submission

**Build with Google Gemini · Theme 2: Voice-driven agentic workflow automation**

**Tagline:** The job-sheet agent for two-wheeler workshops that listens while people work and speaks only when a person has to decide.

**Try it:** https://torquetalk-571820525764.asia-south1.run.app/login (one-tap demo logins: front desk, two mechanics, manager; best in Chrome, allow the microphone)

**Demo video (≤ 2 min):** _add the YouTube / Drive link here_ · **Code:** this repository · **Run it locally:** `npm start` (see [README](README.md))

---

## The problem

A typical Indian two-wheeler service centre runs on paper job cards.

- The front desk writes the complaints by hand, and the mechanics never see half of them.
- Mechanics have greasy hands and several bikes at once. Nobody types into an app between jobs, so work done and parts used are written up late or not at all.
- Parts handed out at the counter are often never billed. That leakage goes straight out of the dealer's margin.
- The manager approves bills without knowing who did what, and the customer is called for every extra job.

Voice assistants don't fix this if they turn every entry into a conversation. Nobody in a busy workshop will hold a back-and-forth with an app to fill a form.

## What TorqueTalk does

One mobile web app with a screen per role. Each logged-in person gets their own Gemini Live agent. The agent is **silent by default**: it listens, records what people already say, and speaks only for a read-back, a question that needs an answer, or a decision.

| Step | Who | What happens |
|---|---|---|
| 1 | **Front desk** | Talks to the customer as usual. The agent fills the job sheet on screen (plate lookup, returning customer, complaints, odometer, delivery time) without replying. On "job sheet podu" it reads the form back once; "sari" creates it. |
| 2 | **Mechanic** | Picks the bike and presses ▶ for a spoken briefing: complaints, the estimate told to the customer, parts to take, what other mechanics did, last visit. |
| 3 | **Mechanics (2–3 per bike)** | Just work and talk: "oil change mudinjiduchu", "air filter maathiten", "450 rupees ku mirror vaanginen". Every item is noted on screen and nothing is saved yet. Side talk is ignored. |
| 4 | **Finish** | On "ellam mudinjiduchu" the agent checks the notes against the job sheet and the parts counter, asks only what is unclear, reads everything back once, and one "sari" saves it. When the last mechanic finishes, the job goes to the manager by itself. |
| 5 | **Extra work** | "Chain kit maathanum" becomes a customer approval request on the customer's link, never a silent charge. |
| 6 | **Manager, anywhere** | Opens the job and the agent starts with what needs attention: counter parts not billed, a complaint closed without a reason, bill over the estimate, extra work without approval. It answers questions only from the records, then approves, returns, discounts or sets the offer limit after a spoken yes. |
| 7 | **Customer** | A link (QR at drop-off) shows approvals, then the final bill with a UPI QR. "Any offer?" gets up to the manager's limit at once; anything more goes to the manager. |

Every step lands on a live **Agent activity** page: what each agent heard, every action it took or that the rules blocked, every human decision, reply time and AI cost per job.

## Why it fits Theme 2

- **Agentic, not a chatbot.** The model changes data only through tools, and the tools run as the logged-in employee with role checks in code. It runs a multi-step workflow across four roles: intake, work capture, reconciliation, review, consent, billing and offer.
- **Voice as the input, not the interface.** People talk the way they already talk (Tamil, Tanglish, Hindi, English). The agent turns that into structured records and speaks only when a human decision is needed.
- **Human in the loop where it matters.** Nothing is written without a spoken yes. This is enforced in code: the confirm tool checks that the person answered after the read-back and that the answer is a clear yes ("sari", "haan", "ok"), whatever the model does. There is one yes per job, not one per item.
- **Autonomy with guardrails.** The agent decides when a job is complete (all mechanics finished, all complaints answered, all counter parts billed, no approvals waiting) and hands it on. It gives a customer offer only within a limit the manager set.

## How Gemini is used

- **Gemini Live** (`gemini-3.8-live`, native audio, v1alpha): one streaming session per employee, with phone microphone 16 kHz in and 24 kHz speech out, input and output transcription, and a custom vocabulary of parts, models and plates.
- **Function calling** drives everything:
  - mechanics: `note_work`, `remove_note`, `finish_work`, `confirm_update`
  - front desk: `lookup_vehicle`, `fill_job_fields`, `review_form`
  - manager: `open_job`, `audit_job`, `decide`
- **Silent turns.** The server decides per turn whether the agent's speech is played. Noting work and filling the form are silent; read-backs, questions, answers and system events are spoken. If someone says they finished and the model forgets the closing tool, the server prompts it.
- **Cost control.** A context-window sliding limit, plus job state kept on the server and read fresh by tools. Cost is measured from Gemini's own usage metadata per model call, not estimated.

## Engineering highlights

- **Look-alike plates** (TN45**AB**1234 vs TN45**AV**1234) are always confirmed with "AB-aa AV-aa?", and the answer is resolved in code. A number that is only close to one on record is kept as said and offered as a suggestion, never swapped in.
- **Leakage guard.** A part taken from the counter but not on the bill blocks completion and is flagged to the manager.
- **Several mechanics on one bike.** Every line records who added it, duplicates are caught, and the job completes only when everyone has finished.
- **Lifecycle enforced in code:** received → in service → manager review → approved or returned → sent to customer → confirmed → paid. The customer can't see a bill before the manager approves it.
- **Tested:**
  - 31 unit tests: lifecycle, roles, the read-back gate, plates, hands-free notes, two mechanics, consent, review, offer
  - end-to-end scenarios against the live model, typed, spoken (TTS) and over synthetic workshop noise at 10 and 5 dB SNR
  - the earlier per-item flow passed 14/14 checks in every mode

## Results (measured on scenario runs)

| Measure | Value |
|---|---|
| Server reply time (end of speech → first audio) | median 0.5–0.65 s, including 5 dB noise |
| AI cost per complete job (per-item read-back flow) | ₹24–27 |
| Writes without a spoken yes | 0 (blocked in code; logged on the activity page) |

Unit economics are in [ECONOMICS.md](ECONOMICS.md). Recovering about 3% of a ₹4,700 bill in missed parts is worth about 5× the AI cost. Break-even is about 0.6% of the bill.

## What's next

- Field test numbers from the dealer workshop: noise, accents, real price list.
- WhatsApp delivery for the customer link and approvals.
- A per-bike session instead of a per-shift one, and a shorter prompt, to cut cost further.
- A DMS/ERP export of the closed job sheet.

## Team

Akbar (lead, Gemini agent), Mownika (UI), Anishkumar (store, rules, deploy, tests).
