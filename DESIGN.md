# TorqueTalk v2 – Bike Service Management: Design

Status: **built 2–3 Dec (v2).** Section 0 lists the decisions. Section 11 lists where the build differs from this design. It reworks the 2 Dec prototype, a single voice agent with one shared dashboard, into a role-based app covering intake, mechanics, manager approval and the customer. Section 10 lists the decisions to make before building.

---

## 0. Decisions (2 Dec)

| # | Decision |
|---|---|
| D1 | Build the full v2 on 3–4 Dec; **dealer filming moves to Fri 5 Dec** (no buffer day). |
| D2 | Customer notification: **on-screen link + QR only** (the customer scans it at the counter). No WhatsApp/SMS for the POC. |
| D3 | **Every mechanic update** gets a read-back and needs a spoken or typed "sari" before it is saved. |
| D4 | **Extra work found mid-job asks the customer** for consent before it is done (customer link page shows the request). |
| D5 | Default: labour from the rate card (manager can edit at review); stock parts from the price list; outside purchases at the price the mechanic says. |
| D6 | Default: keep stock tracking and the leakage guard. |
| Other gaps | Proposals in section 10 are the defaults until changed. |

## 1. What we keep and what changes

| Area | Today's prototype | v2 |
|---|---|---|
| Voice agent | One Gemini Live session for the whole shop | One agent session per logged-in employee. Each speaks to the same tool server, which checks that employee's role on every call |
| Who's talking | Anonymous "mechanic" | Employee login (ID + PIN); every write records who made it |
| Vehicle context | Plate mentioned in each sentence | An **active bike** stored server-side for each mechanic; "now TN 38 CD 5678" switches it |
| Job sheet | Lines + bill | Complaints → activities (pending/done/not needed), parts, outside purchases, expenses, photos, labour, mechanics' contributions |
| Approvals | Customer consent mid-job, manager for discounts | **Manager reviews the finished job**, then the customer is notified; mid-job consent is an open question (D4) |
| Customer | Fake WhatsApp panel | Per-job secret link (`/c/<token>`) with summary, bill and UPI pay QR, plus Confirm / Query buttons |

**Reused as-is:**
- plate matching, including "Did you say AB or AV?" for look-alike plates
- part aliases, the rules engine and the read-back → spoken "sari" gate
- undo, Tamil/English/Hindi message templates
- the audio pipeline, latency meter, LAN HTTPS for phones
- the test harness (typed, spoken and noisy)

## 2. Architecture

```
 Phones / laptop (one PWA, role-based screens)
   Reception ─ form + mic + camera ─┐
   Mechanic  ─ chat + mic ──────────┤  HTTPS + WebSocket (per user)
   Manager   ─ queue + review ──────┤
   Customer  ─ /c/<token> (no login)┘
                    │
            Node server (Express + ws)
   ┌─────────── auth (signed cookie, role) ───────────┐
   │ Agent gateway: one Gemini Live session per user   │──▶ Gemini Live (audio + text in, audio out, tool calls)
   │   tools = backend operations, role-checked        │
   │ Job sheet service: lifecycle, rules, audit        │
   │ Notifications: in-app over WebSocket              │
   │ Photo store: data/photos/<job>/…                  │
   └──────── store: JSON file (data/state.json) ───────┘
```

**Design principles**
- **The model never writes data.** It calls tools. The server checks the role, the active job, the rules and, for money and status changes, the spoken or tapped confirmation.
- **Voice and text share one brain.** Typing in the chat goes to the same Live session through `sendText`, so a mechanic can switch between speaking and typing mid-conversation.
- **Hard rules live in server code, not the prompt:** the job status lifecycle, who may move a job to which status, and that the customer is notified only after manager approval.

## 3. Data model (stored as JSON collections for the POC; same shape moves to SQL later)

```
employee(id, name, role[reception|mechanic|manager], pin_hash, phone, lang, active)
customer(id, name, phone, lang)
vehicle(id, reg_no UNIQUE, model, customer_id, odometer_last)
job_sheet(id, vehicle_id, status, created_by, created_at, odometer, fuel_level,
          promised_at, estimate_amt, labour_amt, discount_pct, total_amt, version)
complaint(id, job_id, text, source[customer|mechanic_found])
activity(id, job_id, complaint_id?, name, labour_code?, status[pending|done|not_needed],
         labour_amt, done_by?, done_at?, note)
job_part(id, job_id, sku?, name, qty, unit_price, source[stock|outside_purchase],
         added_by, added_at)
expense(id, job_id, description, amount, added_by, receipt_photo_id?, added_at)
photo(id, job_id, kind[intake|damage|part|receipt], path, taken_by, taken_at)
job_assignment(job_id, employee_id, first_seen_at, last_seen_at)   -- who has worked on it
review(id, job_id, manager_id, decision[approved|returned], note, at)
notification(id, employee_id?, role?, job_id, type, text, created_at, read_at)
customer_message(id, job_id, token UNIQUE, text, sent_at, opened_at,
                 response[confirmed|query]?, response_note, responded_at)
payment(id, job_id, mode[cash|upi|card], amount, ref, received_by, at)
audit_log(id, actor_id, job_id?, action, via[voice|chat|form|tap], before_json, after_json, at)
agent_context(employee_id PK, active_job_id, updated_at)
```

**Conflicts between mechanics:**
- Every write is a single server transaction that checks the job's `version`.
- "Activity done" is idempotent: if someone else already marked it, the agent says "Already done by Mani at 11:40".
- A part or expense that duplicates another mechanic's entry (same item, same job, within 30 minutes) asks "Mani already added an air filter. Is this a second one?"

## 4. Roles and permissions

| Action | Reception | Mechanic | Manager | Customer (link) |
|---|---|---|---|---|
| Create / edit job sheet at intake | ✔ | – | ✔ | – |
| Take photos | ✔ | ✔ | ✔ | – |
| Set active bike, update activities, parts, expenses | – | ✔ (jobs in service) | ✔ | – |
| Mark service complete → manager review | – | ✔ | ✔ | – |
| Approve / return job, edit prices, discount | – | – | ✔ | – |
| Send customer notification | – | – | ✔ (only after approval) | – |
| View own job, confirm / query, see pay QR | – | – | – | ✔ |
| Audit log | – | own entries | all | – |

These checks run in the HTTP routes **and** in the tool dispatcher. The agent only ever receives the tools its user's role allows.

## 5. Job sheet lifecycle

```
draft ─submit─▶ received ─first mechanic update─▶ in_service ─mark complete─▶ manager_review
                                                     ▲                               │
                                                     └──────── returned (note) ◀─────┤
                                                                                     ▼
 closed ◀─paid & delivered─ customer_confirmed ◀─confirm─ customer_notified ◀─send─ approved
                                     │
                       customer query └─▶ back to manager_review (note shown)
```

The server enforces each step:
- **received** needs a plate, customer phone and at least one complaint.
- **manager_review** needs no activity left pending (each is done or marked not needed with a reason), and every outside purchase to have an amount.
- **customer_notified** is only allowed from **approved**.

## 6. Screens (mobile-first, one app)

- **Login:** employee ID + 4-digit PIN; the role decides the home screen.
- **Reception:**
  - "New job" opens a form: plate, model, customer name and phone, language, odometer, fuel, complaints, promised time.
  - The big mic button fills the form *live* while the employee talks to the customer (fields light up as they fill).
  - Camera buttons take intake photos (front, back, sides, damage).
  - The employee reviews and corrects, then taps **Submit**, and the job goes to the service queue.
- **Mechanic:** chat screen.
  - A pinned **active bike banner** at the top shows the plate, model and complaints, and turns red if the bike is ambiguous.
  - The checklist of activities sits underneath. The mic button and text box send to the same conversation, and each reply shows chips for what changed.
  - A "My bikes today" list lets the mechanic switch bikes by tapping as well as by voice.
- **Manager:**
  - A queue with badges (in service, awaiting review, customer queries).
  - The review screen shows complaints vs completed work, pending items, photos, parts (stock vs outside), expenses, labour, totals, each mechanic's contributions and the full history.
  - **Approve**, or **Return** with a note (voice or typed).
  - Then **Send to customer**.
- **Customer `/c/<token>`:**
  - Plate, work done, parts, labour, total, a UPI QR or link for the exact amount, and **Confirm** / **I have a question**.
  - Shown in the customer's language.

## 7. AI agent design

**One agent, three role prompts and tool sets.** Each user's session gets a system prompt for their role and only the tools that role may use.

**Reception tools**
- `fill_job_fields({plate?, model?, customer_name?, phone?, lang?, odometer?, fuel?, complaints[]?, promised_at?})` fills the on-screen form; nothing is saved until the employee taps Submit.
- `lookup_vehicle(plate)` pre-fills a returning customer.

**Mechanic tools**
- `set_active_bike(plate | vehicle_id)` uses the look-alike plate check.
- `get_job_sheet()` reads the active bike's job.
- `update_activity(name, status[done|not_needed], note?)`
- `add_found_work(description)` adds an extra repair the mechanic found.
- `add_part(name, qty, price?, source[stock|outside])` and `add_expense(description, amount)`
- `mark_service_complete()`
- `undo_last()`
- The existing `propose_*` / `confirm` gate covers money and status changes.

**Manager tools (optional voice):** `get_queue()`, `review_job(id)`, `approve(id)`, `return_job(id, note)`. Buttons do the same.

**Context switching:**
- `agent_context.active_job_id` is stored server-side for each employee, never only in the model's memory.
- Every write tool **ignores any job the model names** and uses the active job. Writing to a different bike requires an explicit `set_active_bike`, which the agent confirms aloud: "Sari, now TN 38 CD 5678, Pulsar, complaint: clutch hard."
- Each tool response starts with the active plate, so the agent and the chat always show which bike an update went to.
- If no bike is active, or a sentence names a bike other than the active one ("TN45 la oil change done" while TN38 is active), the agent asks before writing.
- Switching never touches the previous bike's data: it is just a pointer change, and it is logged.

**Confirmation rules (proposal, see D3):**
- Ticking an activity done or not needed is written immediately, said back in one line, and can be undone.
- Parts, money, found work and "service complete" get a read-back and need a spoken "sari".

**Voice:**
- Gemini Live native audio, with Tanglish, Tamil, English and Hindi in and out, using the existing barge-in and noise handling.
- Reception uses the same pipeline; the agent's replies there are short ("Got it, brake noise and oil change").

## 8. API

```
POST /api/login {employeeId, pin} → cookie            POST /api/logout
GET  /api/me
GET  /api/jobs?status=…   GET /api/jobs/:id   GET /api/jobs/:id/history
POST /api/jobs (draft)    PATCH /api/jobs/:id (reception/manager)   POST /api/jobs/:id/submit
POST /api/jobs/:id/photos (multipart, client-compressed ≤ 300 KB)
POST /api/jobs/:id/complete        (mechanic)
POST /api/jobs/:id/review {decision, note}  (manager)
POST /api/jobs/:id/notify          (manager, approved only) → customer link + WhatsApp share text
POST /api/jobs/:id/payment {mode, amount, ref}
GET  /api/notifications   POST /api/notifications/:id/read
GET  /c/:token  (page)    POST /api/c/:token/respond {response, note}
WS   /ws  → per-user agent audio/text + live job and notification events
```

## 9. Build plan

| Step | Content | Effort |
|---|---|---|
| 1 | SQLite store + migration from seed, auth + roles, lifecycle, audit | ½ day |
| 2 | Reception: form, live voice fill, camera photos, submit | ½ day |
| 3 | Mechanic chat: one Live session per user, active-bike context, new tools, checklist UI, multiple mechanics | 1 day |
| 4 | Manager queue + review + return/approve + in-app notifications | ½ day |
| 5 | Customer link page, UPI QR, confirm/query, payment close | ¼ day |
| 6 | Tests: lifecycle, role checks, context switching, two mechanics on one bike, voice scenarios | ½ day |

That is about 3 working days. Against "before 5 Dec" it can only fit if the dealer filming moves to Fri 5 Dec, or the scope is cut (see D1).

## 10. Open questions and risks

**Decisions needed (D1–D6)**
- **D1 Timeline:** v2 needs about 3 days. Either move the dealer visit to 5 Dec or later, or cut the scope for the visit (for example: reception + mechanic chat + manager approve + customer link, with no photos on the manager screen and no payment).
- **D2 Customer channel:** the real WhatsApp Business API needs Meta business verification, so it can't be done by 5 Dec. Options:
  - (a) The manager's phone opens WhatsApp with the message and link pre-filled (`wa.me`), and the manager taps Send. This is real WhatsApp with no setup.
  - (b) SMS gateway (MSG91, Twilio), which needs DLT registration in India.
  - (c) Show the link and QR on screen only.
- **D3 Confirmation strictness:** should every mechanic update need a spoken "sari" (safer, slower), or only money and status changes (proposal)?
- **D4 Extra work mid-job:** the spec only notifies the customer at the end. Indian workshops usually call the customer before doing unplanned paid work. Keep a mid-job consent step (we have it today), or leave it to the manager review?
- **D5 Prices:**
  - Labour: does each activity carry a standard labour price from a rate card, or does the manager enter labour at review?
  - Stock parts: priced from the price list, or as the mechanic says?
- **D6 Inventory:** the spec doesn't mention stock. Keep stock tracking (with the leakage guard) or drop it for v2?

**Requirements the spec doesn't define**
- **Mechanic assignment:** who assigns mechanics to a bike? The proposal is that mechanics self-assign by saying the plate, and the manager can see who is on what.
- **Completion with several mechanics:** when two mechanics share a bike, who declares it complete? The proposal is any assigned mechanic, but only when no activity is pending.
- **Estimate at intake:** customers often want a rough amount at drop-off, and the spec has none. The proposal is an optional estimate that the manager compares at review.
- **Customer disagreement:** the customer's "query" goes back to the manager. Is payment blocked until it's resolved?
- **Payment and delivery:** is the job closed by the customer confirming, or only by payment and handover? The proposal is payment and handover.
- **Editing after approval:** any change re-opens manager review.
- **Discounts and GST invoice:** a discount is manager-only. A proper GST invoice is out of scope for the POC.
- **Photo and phone-number consent:** add a line on the customer page. Photos are kept for 90 days.

**Technical risks**
- **Concurrent sessions:** one Live session per active user means 3–6 concurrent sessions at a small shop. That is fine for cost and quota, and session resumption already handles the 15-minute limit.
- **Noisy bays:** the read-back stays for money changes; push-to-talk and text are fallbacks.
- **Camera:** on phones it needs HTTPS, which the LAN HTTPS already covers. Photos are compressed in the browser before upload.
- **Poor network in the bay:** v2 assumes connectivity. Queuing typed updates offline is a later item.

## 11. As built (3 Dec)

- **Store:** one JSON file (`data/state.json`) written after each change, not SQLite. Vehicles carry the customer's name, phone and language; there is no separate customer table. The entity shapes follow section 3, so a move to SQL/Firestore is mechanical.
- **Manager voice tools are not built.** The manager uses buttons. The mechanic tools are also given to the manager, because the manager can open the mechanic screen.
- **Mechanic tools:** `set_active_bike`, `get_job_sheet`, `check_stock`, `propose_update` (activity_done, activity_not_needed, add_work, add_part, add_outside_part, add_expense, remove_part, service_complete), `confirm_update`, `cancel_update`, `undo_last`. **Reception tools:** `lookup_vehicle`, `fill_job_fields`.
- **Look-alike plates:** after "AB-aa AV-aa?", the server resolves the mechanic's answer itself (series letters, model or owner name). Found in testing: the model kept re-sending the plate instead of the picked vehicle id.
- **Manager return:** the manager's note becomes a checklist item ("Manager: …"), so the job can't be completed again until it is resolved.
- **Undo:** each mechanic can undo only their own last update, using reverse operations rather than a snapshot, so another mechanic's work is never rolled back.
- **Login:** employee ID + PIN (scrypt hash), HMAC-signed cookie (14 h), and a limit on wrong PINs per IP. Customer links use a random token.
- **Payment** can be recorded by reception or the manager once the customer has been sent the bill.
