# TorqueTalk – unit economics

What one bike costs in AI, what it can earn back, and how the numbers were measured.
Rows marked **measured** come from the scenario runs in `scenarios/`. Rows marked **assumption** are placeholders
to replace with the dealer's real figures after the field test.

## AI cost per job (measured)

One full job is the scenario in `scenarios/run.js`: reception intake by voice, two mechanics, 26–27 spoken turns,
one customer approval, a manager return and re-completion.

| Run | AI cost per job | Turns | Tool calls |
|---|---|---|---|
| Typed | ₹24 | 27 | 26 |
| Spoken | ₹25–27 | 26–27 | 26–29 |
| Spoken, workshop noise 10 dB SNR | ₹26 | 27 | 26 |
| Spoken, workshop noise 5 dB SNR | ₹27 | 29 | 30 |

Where the money goes in a spoken job (≈ ₹26):

| Part | ₹ | Why |
|---|---|---|
| Text input | ~10 | System prompt and tool definitions (~2k tokens), re-sent on every model call (~57 calls per job) |
| Audio input | ~9–11 | Recent speech kept in context and re-sent on every call |
| Audio output | ~3 | The agent's spoken replies (~1.8 min) |
| Thinking and text output | ~2 | |

Gemini Live paid-tier rates used, in USD per million tokens: text in 0.75, audio in 3.00, audio out 12.00,
thinking and text out 4.50. ₹88 = US$1. All of these are settings in `.env`.

The cost is counted from Gemini's own `usageMetadata` for every model call, not estimated from minutes.
The running total and the cost per finished job show live on the **Agent activity** page (`/activity`).

**Optimisation already applied.** Every model call re-bills the whole context, so the Live session keeps only a
short rolling window of recent talk (`CONTEXT_TRIGGER_TOKENS=4000`, `CONTEXT_TARGET_TOKENS=2800`). The job sheet
lives on the server and the tools read it fresh, so no memory is lost. This cut the cost per job from about
₹35 to about ₹25, and every check still passed.

**Further levers, not built yet:**
- Shorten the system prompt by moving the parts list into the `check_stock` tool: about −₹4.
- Start a fresh session per bike instead of one per shift: keeps the context small all day.
- Combine the read-back and the save into fewer model calls.

## What one job earns back (assumptions, replace with dealer data)

| Item | Example value | Notes |
|---|---|---|
| Average bill per job | ₹4,720 | Measured: the scenario job's bill |
| Parts or labour missed on paper job cards | 2–5% of the bill | **Assumption.** The leakage guard flags parts taken from the counter but not billed |
| Mechanic and reception minutes saved | 8–12 min per job | **Assumption.** No handwritten job card, no re-typing into the DMS |
| Bikes per day, mid-size dealer | 20 | **Assumption** |

At these example values:
- **Recovered leakage:** 3% × ₹4,720 ≈ **₹140 per job**, against **₹26 of AI**. That is about 5× the AI cost
  before counting any time saved.
- **Monthly, at 20 bikes × 26 days:** about ₹13,500 of AI cost against about ₹73,000 of recovered billing,
  plus about 85 staff-hours.
- **Break-even:** the AI pays for itself if it recovers about 0.6% of the bill.

## Latency (measured)

| Measure | Value |
|---|---|
| Server: end of speech to first audio of the answer | median 0.5–0.65 s across all runs, including 5 dB noise |
| As heard on the phone | Shown per turn on `/activity` (⚡). To be measured on real phones on Thu 4 Dec |

## How to reproduce

```bash
node scenarios/run.js --voice                        # prints "AI voice cost for this job" and the cost split
node scenarios/run.js --voice --noise synth --snr 10
```

Every scenario run uses real Gemini Live sessions, so it spends real quota. Running more than about 4 at once
hit the account's quota on 3 Dec.
