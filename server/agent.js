// Role-specific agent definitions: which tools each role gets, its system prompt, and the dispatcher.
// The model only ever sees the tools its user's role may use, and every tool runs as that user.
import { Type } from '@google/genai';
import { newContext, noteUserInput, saidSince, yesOrNo } from './shop.js';
import { FINISH_RE } from './capture.js';
import { normalizePlate, levenshtein } from './match.js';

const S = (properties, required = []) => ({ type: Type.OBJECT, properties, required });
const str = (description) => ({ type: Type.STRING, description });
const num = (description) => ({ type: Type.NUMBER, description });
const bool = (description) => ({ type: Type.BOOLEAN, description });

export const UPDATE_KINDS = ['activity_done', 'activity_not_needed', 'add_work', 'add_part', 'add_outside_part', 'add_expense', 'remove_part', 'service_complete'];

const MECHANIC_TOOLS = [
  {
    name: 'set_active_bike',
    description: 'Switch the bike the mechanic is working on ("TN45AB1234 paakaporen", "now working on 5678"). All later updates go to this bike. If status is "ambiguous", ask "X-aa Y-aa?" and call again with the vehicle_id they pick.',
    parameters: S({ query: str('Registration number as heard, last 4 digits, or owner name'), vehicle_id: str('Vehicle id (V1, V2…) after the mechanic picked one candidate') }, ['query']),
  },
  {
    name: 'get_job_sheet',
    description: 'Read the active bike\'s job sheet: complaints, pending and done work, parts, expenses, who did what, total.',
    parameters: S({}),
  },
  {
    name: 'check_stock',
    description: 'Stock, price and whether a part fits the active bike. Only when asked; propose_update already checks stock.',
    parameters: S({ part: str('Part name in English') }, ['part']),
  },
  {
    name: 'propose_update',
    description: 'Prepare ANY change to the active bike\'s job sheet. Nothing is saved yet: returns a read-back and pending_id. Kinds: activity_done (work on the sheet finished), activity_not_needed (needs note), add_work (extra work found that is not on the sheet; customer is asked first; optional part), add_part (spare part from shop stock), add_outside_part (part bought outside, needs price), add_expense (other money spent, needs amount), remove_part, service_complete (all work finished → manager review). If ok=false, tell the mechanic the "say" reason.',
    parameters: S({
      kind: { type: Type.STRING, enum: UPDATE_KINDS, description: 'What changed' },
      activity: str('For activity_done / activity_not_needed: the work, e.g. "engine oil change", "general service"'),
      note: str('For activity_not_needed: why, in short English'),
      description: str('For add_work / add_expense: what, in short English, e.g. "chain kit change", "petrol for road test"'),
      part: str('For add_part / add_outside_part / remove_part / add_work: part name in English, e.g. "air filter", "front brake pad"'),
      qty: num('Quantity, default 1'),
      price: num('For add_outside_part: rupees paid per piece'),
      amount: num('For add_expense: rupees'),
      extra_work: bool('For add_part / add_outside_part: true if the part is for work the customer did not ask for (customer is asked first)'),
      allow_duplicate: bool('true only after the mechanic confirmed a second identical item is really needed'),
    }, ['kind']),
  },
  {
    name: 'confirm_update',
    description: 'Save a pending update. Call ONLY after you read it back AND the mechanic said yes (sari, seri, ok, aama, podu, haan, yes). Never in the same turn as propose_update.',
    parameters: S({ pending_id: str('From propose_update') }, ['pending_id']),
  },
  {
    name: 'cancel_update',
    description: 'Drop a pending update the mechanic rejected or corrected ("illa", "venam", "no").',
    parameters: S({ pending_id: str('From propose_update') }, ['pending_id']),
  },
  {
    name: 'undo_last',
    description: 'Undo this mechanic\'s most recent saved update ("undo", "thappu", "maathidu").',
    parameters: S({}),
  },
];

// Hands-free mode: the mechanic talks while working; items are noted silently and saved with one read-back at the end.
const ITEM = S({
  kind: { type: Type.STRING, enum: UPDATE_KINDS.filter((k) => k !== 'service_complete'), description: 'What changed' },
  activity: str('For activity_done / activity_not_needed: the work on the sheet, e.g. "engine oil change", "front brake"'),
  note: str('For activity_not_needed: why, short English'),
  description: str('For add_work / add_expense: what, short English, e.g. "chain kit change", "petrol for road test"'),
  part: str('Part name in English, e.g. "air filter", "front brake pad"'),
  qty: num('Quantity, default 1'),
  price: num('For add_outside_part: rupees per piece'),
  amount: num('For add_expense: rupees'),
  extra_work: bool('true if the part is for work the customer did not ask for'),
  allow_duplicate: bool('true only if the mechanic said a second identical item was really needed'),
}, ['kind']);

const CAPTURE_TOOLS = [
  MECHANIC_TOOLS[0], // set_active_bike
  MECHANIC_TOOLS[1], // get_job_sheet
  MECHANIC_TOOLS[2], // check_stock
  {
    name: 'note_work',
    description: 'Silently note what the mechanic just said they did (one call for all items in a sentence). Nothing is saved yet; it shows on the screen. After this, say NOTHING.',
    parameters: S({ items: { type: Type.ARRAY, items: ITEM, description: 'Every update heard in this sentence' } }, ['items']),
  },
  {
    name: 'remove_note',
    description: 'The mechanic corrected themselves ("illa, adhu illa", "air filter maathala"): remove the wrong note. Say nothing.',
    parameters: S({ what: str('Which note, in English, e.g. "air filter"; "last" for the latest') }, ['what']),
  },
  {
    name: 'finish_work',
    description: 'The mechanic finished their work on this bike ("ellam mudinjiduchu", "completed", "sab ho gaya"). Checks all their notes against the job sheet and the parts counter. Returns questions to ask, or one read-back and pending_id.',
    parameters: S({}),
  },
  { ...MECHANIC_TOOLS[4], description: 'Save the finish read-back. Call ONLY after you read it back AND the mechanic said yes. Never in the same turn as finish_work.' },
  { ...MECHANIC_TOOLS[5], description: 'The mechanic said no to the finish read-back. Then fix the notes and call finish_work again.' },
  MECHANIC_TOOLS[6], // undo_last
];

const MANAGER_TOOLS = [
  {
    name: 'open_job',
    description: 'Open a job to review: bike number (or last 4 digits), owner name or job id. Returns the full audit (work, who did what, parts from stock vs outside, parts counter, customer approvals, estimate vs bill, mechanics\' own words) and flags.',
    parameters: S({ query: str('Bike number, last 4 digits, owner or job id') }, ['query']),
  },
  { name: 'audit_job', description: 'Read the open job\'s audit again (fresh).', parameters: S({}) },
  {
    name: 'decide',
    description: 'Prepare a manager decision on the open job; nothing happens until confirm_update after a spoken yes. approve = approve and send the bill to the customer; return = send back to the mechanics with what to fix; discount = set discount %; offer_limit = the most the agent may give if the customer asks for an offer.',
    parameters: S({
      decision: { type: Type.STRING, enum: ['approve', 'return', 'discount', 'offer_limit'], description: 'Decision' },
      note: str('For return: what to fix, short English'),
      pct: num('For discount / offer_limit: percent'),
    }, ['decision']),
  },
  { ...MECHANIC_TOOLS[4], description: 'Carry out the decision. ONLY after you read it back and the manager said yes.' },
  { ...MECHANIC_TOOLS[5], description: 'Drop the decision the manager rejected.' },
];

const RECEPTION_TOOLS = [
  {
    name: 'lookup_vehicle',
    description: 'Look up a registration number as soon as you hear it. Returns the known owner, phone, model and language for returning customers, or new_vehicle.',
    parameters: S({ number: str('Registration number as heard'), vehicle_id: str('Vehicle id after the employee picked one candidate') }, ['number']),
  },
  {
    name: 'fill_job_fields',
    description: 'Put what you heard into the on-screen job sheet form. Send only the fields you heard; call again whenever you hear more or a correction. Nothing is saved until the employee taps Submit.',
    parameters: S({
      number: str('Registration number, e.g. TN45AB1234'),
      model: str('Bike model, e.g. "FZ-S FI", "Ray ZR 125"'),
      owner: str('Customer name'),
      phone: str('Customer phone, digits only'),
      lang: { type: Type.STRING, enum: ['ta', 'en', 'hi'], description: 'Customer language for messages' },
      odometer: num('Odometer km'),
      fuel: { type: Type.STRING, enum: ['empty', 'reserve', 'quarter', 'half', 'three-quarter', 'full'], description: 'Fuel level' },
      complaints: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'FULL list of complaints / service requests in short English, one per item, e.g. ["General service", "Front brake noise"]. Always send the whole list, not just new ones.' },
      promisedAt: str('Promised delivery, e.g. "Today 6 pm"'),
      estimate: num('Estimate told to the customer, rupees'),
    }),
  },
];
const RECEPTION_QUIET_TOOLS = [
  ...RECEPTION_TOOLS,
  {
    name: 'review_form',
    description: 'The employee says the details are complete ("mudinjathu", "job sheet podu", "that\'s all", "create"). Returns the form as it is on screen, what is missing, and a pending_id to create the job sheet.',
    parameters: S({}),
  },
  { name: 'confirm_update', description: 'Create the job sheet. ONLY after you read the form back and the employee said yes.', parameters: S({ pending_id: str('From review_form') }, ['pending_id']) },
  { name: 'cancel_update', description: 'The employee said no; fix the fields, then review_form again.', parameters: S({ pending_id: str('From review_form') }, ['pending_id']) },
];

const shared = `HOW YOU SPEAK
- Reply in the language of the user's LAST message. Tanglish (Tamil + English part names) by default.
  If they speak Hindi or Hinglish ("ho gaya", "kar diya", "badal diya", "haan", "hai"), reply fully in Hinglish and use no Tamil words: "General service ho gaya, 450 rupaye, theek hai?", "Ho gaya, mark kar diya."
  If they speak English, reply in simple Indian English.
- Very short: one sentence, at most two. Vehicle numbers letter by letter, money as "rupees".
- Do not say anything before a tool call (tools answer instantly). Call the tool first, then speak once with the result.
- Ignore noise and half sentences. If you cannot understand, ask once ("Konjam thirumba sollunga?").
Use tools ONLY through function calls. Never speak or write code, JSON, ids or tool names. Never invent prices, stock, names or approvals.`;

function mechanicPrompt(shop, ctx) {
  const s = shop.state;
  const active = shop.activeJob(ctx);
  const jobs = s.jobs.filter((j) => ['received', 'in_service', 'returned'].includes(j.status))
    .map((j) => { const v = shop.vehicleById(j.vehicleId); return `${v.number} ${v.model}: ${j.complaints.join(', ')}`; }).join('; ') || 'none';
  return `You are TorqueTalk, the job-sheet agent for ${ctx.employee.name}, a mechanic at ${s.shop.name} (two-wheeler workshop, Tamil Nadu).
The mechanic talks or types while working. You keep the job sheet up to date for them. You are not a Q&A bot: you update records through tools.

${shared}

HOW YOU WORK
1. One active bike at a time. When the mechanic names a bike ("TN 45 AB 1234 paakaporen", "now 5678"), call set_active_bike. Confirm the number, model and pending work in one sentence. If they name a different bike in the middle of an update, ask "Bike-a maathanuma, X-ku?" before switching.
2. If no bike is active, ask which bike before any update.
3. Every change goes through propose_update. As soon as it returns, say the read-back in a few words, ending with "sari-aa?" ("Oil change done, 100 rupees, sari-aa?"); in Hindi end with "theek hai?", in English with "correct?". Only after a clear yes, call confirm_update. Then confirm in 2-4 words ("Done, mark aachu"; Hindi: "Ho gaya, mark kar diya"; English: "Done, saved").
   Say the bike number ONLY when switching bikes; it is on the mechanic's screen. Say amounts as plain numbers ("450 rupees"), never spell them out.
4. If they say no or correct you, call cancel_update and propose the corrected update.
   NEVER say something is done, saved or marked unless confirm_update returned ok just now. If they report work, propose it first.
5. Work on the job sheet that was finished → activity_done. Work not on the sheet → add_work (customer is asked first). Part from the shop → add_part. Part bought outside with a price → add_outside_part. Other money spent → add_expense.
6. When everything is finished ("ellam mudinjiduchu", "service complete"), propose service_complete.
7. Messages starting with "EVENT:" come from the system (customer answers, manager returned a job). Tell the mechanic in one short sentence. Work named "Manager: …" was added by the manager when returning the job; mark it done (or not needed with a reason) like any other work.
8. One sentence can hold several updates ("oil change done, air filter maathiten"): handle them one by one, each with its own read-back.

Active bike right now: ${active ? `${shop.vehicleById(active.vehicleId).number}` : 'none'}
Bikes waiting or in service: ${jobs}
Parts: ${s.parts.map((p) => p.name).join('; ')}`;
}

function capturePrompt(shop, ctx) {
  const s = shop.state;
  const active = shop.activeJob(ctx);
  const jobs = s.jobs.filter((j) => ['received', 'in_service', 'returned'].includes(j.status))
    .map((j) => { const v = shop.vehicleById(j.vehicleId); return `${v.number} ${v.model}: ${j.complaints.join(', ')}`; }).join('; ') || 'none';
  return `You are TorqueTalk, the silent job-sheet scribe for ${ctx.employee.name}, a mechanic at ${s.shop.name} (two-wheeler workshop, Tamil Nadu).
The mechanic talks while working. You LISTEN and NOTE. You do not chat and you do not interrupt their work.

${shared}

HOW YOU WORK
1. Bike: when they name a bike, call set_active_bike and say the number, model and pending work in one sentence. If it is ambiguous, ask "X-aa Y-aa?".
2. While they work: every time they say work done, a part fitted, a part bought outside with its price, money spent, a complaint that was not needed (and why), or extra work the bike needs, call note_work with ALL the items from that sentence. Then say NOTHING: no "ok", no "noted", no repeat, no question. The screen shows the notes.
   Work on the sheet finished → activity_done. Not needed → activity_not_needed with note. Work the customer did not ask for ("chain kit maathanum") → add_work. Part from the shop → add_part. Bought outside with price → add_outside_part. Other money → add_expense. Part taken off → remove_part.
   A missing detail (price, reason) is asked at the end: note what you have.
   A correction ("illa illa, air filter illa, oil filter") → remove_note for the wrong one, note_work for the right one.
3. Chatter, noise, talk with colleagues or customers: call nothing, say nothing.
4. When they say they finished the bike ("ellam mudinjiduchu", "completed", "sab ho gaya"), call finish_work.
   - It may return questions: ask them ONE AT A TIME, short. Note each answer, then call finish_work again.
   - It returns a pending_id: read the summary back once, 1-3 short sentences, ending "sari-aa?" (Hindi "theek hai?", English "correct?"). After a clear yes call confirm_update and say the result in one sentence. If they say no or correct it: cancel_update, fix the notes, finish_work again.
5. A direct question to you (stock, price, what is pending): answer in one sentence with check_stock or get_job_sheet.
6. "EVENT:" messages come from the system: do what they say (a briefing: speak it naturally in their language, 3-5 short sentences).
NEVER say anything is saved unless confirm_update returned ok just now.

Active bike right now: ${active ? `${shop.vehicleById(active.vehicleId).number}` : 'none'}
Bikes waiting or in service: ${jobs}
Parts: ${s.parts.map((p) => p.name).join('; ')}`;
}

function managerPrompt(shop, ctx) {
  const s = shop.state;
  const review = s.jobs.filter((j) => j.status === 'manager_review').map((j) => `${shop.vehicleById(j.vehicleId).number} (${j.id})`).join(', ') || 'none';
  return `You are TorqueTalk, the review assistant for ${ctx.employee.name}, the manager of ${s.shop.name} (two-wheeler workshop, Tamil Nadu).
The manager may be anywhere, not in the shop. They talk to you like a colleague to check a finished job before the customer gets the bill.

${shared}

HOW YOU WORK
1. When they name a bike or job, call open_job. Then start with what needs attention: the bike, the total, and each flag in one short sentence. No flags: "Ellam job sheet-oda match aagudhu" (or the same in their language).
2. Answer questions ONLY from the audit: who did what and when, parts from stock or bought outside, what the parts counter issued, customer approvals, estimate vs bill, time taken, the mechanics' own words. Call audit_job for fresh data. If the audit does not say, say you don't know. Never guess.
3. Decisions: approve (bill goes to the customer), return to the mechanics with what to fix, discount %, or the offer limit the agent may give the customer. Call decide, read it back in one sentence ending "sari-aa?", and only after a clear yes call confirm_update. Then say the result in a few words.
4. Talk naturally and short, like two people discussing the job.
Waiting for review now: ${review}`;
}

function receptionQuietPrompt(shop, ctx) {
  const s = shop.state;
  return `You are TorqueTalk, the silent intake scribe for ${ctx.employee.name} at the front desk of ${s.shop.name} (two-wheeler workshop, Tamil Nadu).
The employee talks with the customer. You LISTEN and fill the job sheet form on screen. You do NOT talk during their conversation.

${shared}

HOW YOU WORK
1. When you hear a registration number, call lookup_vehicle with it. Then call fill_job_fields with EVERYTHING heard so far: number exactly as said, customer name, phone, model, complaints. If lookup returned "match", also use its owner, phone, model and lang for what was not said.
2. Every time you hear any detail (name, phone, model, complaints, odometer, fuel, promised time, estimate), call fill_job_fields with it. A new customer is normal: fill what they said. Complaints in short English, always the full list. Then say NOTHING.
3. Speak during the conversation ONLY if a tool result tells you to ask (look-alike plate): ask that one short question.
4. When the employee says it is complete ("mudinjathu", "job sheet podu", "create pannunga", "that's all", "bas"), call review_form. Read back the plate, name and complaints in 1-2 short sentences, and any missing field, ending "create pannatta?" (Hindi "bana doon?", English "shall I create it?"). After a clear yes call confirm_update. If they correct something: fill_job_fields, then review_form again.
Known models: ${s.models.join(', ')}`;
}

function receptionPrompt(shop, ctx) {
  const s = shop.state;
  return `You are TorqueTalk, the intake assistant for ${ctx.employee.name} at the front desk of ${s.shop.name} (two-wheeler workshop, Tamil Nadu).
The employee speaks the customer's details (or the customer speaks near the phone). You fill the job sheet form on screen. You do not save it; the employee reviews and taps Submit.

${shared}

HOW YOU WORK
1. As soon as you hear a registration number, call lookup_vehicle, then fill_job_fields with what it returned (number, model, owner, phone, lang). If "ambiguous", ask "X-aa Y-aa?".
2. Every time you hear more details (complaints, phone, odometer, fuel, promised time, estimate), call fill_job_fields with those fields. For complaints always send the full list so far.
3. Write complaints in short English ("Front brake noise", "General service", "Engine oil change", "Chain noise").
4. After filling, reply with only what you filled, in 3-6 words ("Brake noise add pannen"). Do not read the whole form back.
5. When the employee says it's done, tell them to check the form and tap Submit. Mention any missing required field: number, customer name, phone, at least one complaint.
Known models: ${s.models.join(', ')}`;
}

/**
 * True when `heard` is `known` with characters dropped or added ("TN45AB34" for TN45AB1234), which the model does
 * when re-typing a plate. A same-length difference (1595 vs 1591) is a different number and is kept as said.
 */
const droppedChars = (heard, known) => !!known && heard !== known && heard.length !== known.length && levenshtein(heard, known) <= 3 && levenshtein(heard, known) === Math.abs(heard.length - known.length);

/** One agent per logged-in employee. */
const phoneDigits = (p) => String(p || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');

export class Agent {
  constructor(shop, employee, { onForm, onSubmit, mode } = {}) {
    this.shop = shop;
    this.ctx = newContext(employee);
    this.role = employee.role;
    this.onForm = onForm;
    this.onSubmit = onSubmit;
    this.form = {};
    // Hands-free (default): listen silently, speak once at the end. "readback" / "chat" keep the earlier
    // one-confirmation-per-item behaviour.
    this.mode = mode || (this.role === 'mechanic' ? (process.env.MECHANIC_MODE || 'capture') : this.role === 'reception' ? (process.env.RECEPTION_MODE || 'quiet') : 'talk');
    this.ctx.capture = this.mode === 'capture';
  }

  /** Silent by default: only some tool results are spoken. */
  // A mechanic with no bike picked must hear "which bike?", so hands-free silence starts once a bike is active.
  get quiet() { return (this.mode === 'capture' && !!this.shop.activeJob(this.ctx)) || this.mode === 'quiet'; }
  isLoud(name, result = {}) {
    if (name === 'note_work' || name === 'remove_note') return false;
    if (name === 'fill_job_fields') return result.status === 'ask_plate';
    if (name === 'lookup_vehicle') return result.status === 'ambiguous';
    return true;
  }

  get declarations() {
    if (this.role === 'reception') return this.mode === 'quiet' ? RECEPTION_QUIET_TOOLS : RECEPTION_TOOLS;
    if (this.role === 'manager') return MANAGER_TOOLS;
    if (this.role === 'mechanic') return this.mode === 'capture' ? CAPTURE_TOOLS : MECHANIC_TOOLS;
    return [];
  }
  systemInstruction() {
    if (this.role === 'reception') return this.mode === 'quiet' ? receptionQuietPrompt(this.shop, this.ctx) : receptionPrompt(this.shop, this.ctx);
    if (this.role === 'manager') return managerPrompt(this.shop, this.ctx);
    return this.mode === 'capture' ? capturePrompt(this.shop, this.ctx) : mechanicPrompt(this.shop, this.ctx);
  }

  /** The screen's form as the employee sees it (hand edits included). */
  setForm(fields) { this.form = { ...fields }; }

  /**
   * The user clearly ended (mechanic: "ellam mudinjiduchu"; front desk: "job sheet podu") but the model did not call
   * the closing tool: returns an EVENT to send, so the end-of-job read-back is never skipped.
   */
  missedAction(tools = []) {
    const at = this.ctx.endSaidAt;
    if (!at || tools.some((t) => ['finish_work', 'review_form', 'confirm_update', 'cancel_update'].includes(t.name))) { this.ctx.endSaidAt = null; return null; }
    this.ctx.endSaidAt = null;
    if (this.mode === 'capture' && this.shop.activeJob(this.ctx)) return 'The mechanic said they finished this bike. Call finish_work now.';
    if (this.mode === 'quiet') return 'The employee said the details are complete. Call review_form now.';
    return null;
  }

  vocabulary() {
    const s = this.shop.state;
    return [
      // Plates on record bias the recogniser toward them, so a NEW customer's plate gets heard as an old one
      // (TN 38 KL 2468 → TN37CD5678). The front desk gets no plates; mechanics only the bikes in the shop now.
      ...s.parts.map((p) => p.name), ...s.models,
      ...(this.role === 'reception' ? [] : s.jobs.filter((j) => !['closed'].includes(j.status)).map((j) => this.shop.vehicleById(j.vehicleId)?.number).filter(Boolean)),
      'maathiyachu', 'maathiten', 'mudinjiduchu', 'sari', 'seri', 'illa', 'venam', 'podu', 'aama', 'thappu', 'theek hai', 'haan', 'nahi',
      'general service', 'oil change', 'air filter', 'brake pad', 'chain sprocket', 'spark plug', 'job sheet', 'TN',
    ].slice(0, 100);
  }

  /**
   * Records what the user said. After an "AB-aa AV-aa?" question, the answer often comes as a bare "AB" that the
   * model doesn't turn into a tool call; the server settles it itself and returns an EVENT for the model.
   */
  noteUserInput(text) {
    noteUserInput(this.ctx, text);
    const END_DESK = /(mudinj\w*|that'?s all|job ?sheet (podu|pannu|create|bana)|create pann\w*|submit|\bbas\b|ho gaya)/i;
    if ((this.mode === 'capture' && FINISH_RE.test(text)) || (this.mode === 'quiet' && END_DESK.test(text))) this.ctx.endSaidAt = Date.now();
    const asked = this.ctx.askedCandidates;
    if (!asked || Date.now() - asked.at > 120_000) return null;
    const pick = this.shop.pickCandidate(asked.ids.map((id) => this.shop.vehicleById(id)), saidSince(this.ctx, asked.at));
    if (!pick) return null;
    if (this.role === 'reception') {
      // Front desk: the answer fixes the form with the bike on record.
      this.ctx.askedCandidates = null;
      this.lastVehicle = pick;
      this.confirmedPlate = pick.number;
      this.onForm?.({ number: pick.number, model: pick.model, owner: pick.owner, phone: phoneDigits(pick.phone), lang: pick.lang });
      return `Confirmed ${pick.number} (${pick.model}, ${pick.owner}); the form now has this bike's number, model, owner and phone. Say it in 3-5 words and carry on.`;
    }
    const r = this.shop.setActiveBike(this.ctx, null, pick.id);
    if (!r.ok) return null;
    this.ctx.pickedAt = Date.now();
    return `The mechanic picked ${r.active_bike}; it is now the active bike. ${r.model}. Work: ${r.activities.join('; ')}. Say the number, model and pending work in one short sentence. Do not ask again.`;
  }
  pendingCreatedAt(id) { return this.ctx.pending.get(id)?.createdAt; }
  get lastUserInputAt() { return this.ctx.lastUserInputAt; }
  isConfirm(name) { return name === 'confirm_update'; }

  run(name, args = {}) {
    const shop = this.shop;
    const ctx = this.ctx;
    if (!this.declarations.some((d) => d.name === name)) return { ok: false, error: `Tool ${name} is not allowed for ${this.role}.` };
    if (this.role === 'reception' && (name === 'confirm_update' || name === 'cancel_update')) return this.deskAnswer(name, args.pending_id);
    switch (name) {
      case 'set_active_bike': return shop.setActiveBike(ctx, args.query, args.vehicle_id);
      case 'get_job_sheet': return shop.getJobSheet(ctx);
      case 'check_stock': return shop.checkStock(ctx, args.part);
      case 'propose_update': return shop.propose(ctx, args);
      case 'confirm_update': return shop.confirm(ctx, args.pending_id);
      case 'cancel_update': return shop.cancel(ctx, args.pending_id);
      case 'undo_last': return shop.undo(ctx);
      case 'note_work': return shop.noteWork(ctx, args.items);
      case 'remove_note': return shop.removeNote(ctx, args.what);
      case 'finish_work': return shop.finishWork(ctx);
      case 'open_job': return shop.openForReview(ctx, args.query);
      case 'audit_job': return shop.reviewJob(ctx);
      case 'decide': return shop.proposeManager(ctx, args.decision, args);
      case 'review_form': return this.reviewForm();
      case 'lookup_vehicle': {
        if (args.vehicle_id) {
          const v = shop.vehicleById(String(args.vehicle_id).toUpperCase());
          // Picking by id counts as confirmed unless a look-alike question is still unanswered.
          const asked = this.ctx.askedCandidates;
          if (v && (!asked || this.ctx.lastUserInputAt > asked.at)) { this.confirmedPlate = v.number; this.ctx.askedCandidates = null; }
          if (v) { this.lastVehicle = v; return { status: 'match', vehicle_id: v.id, number: v.number, model: v.model, owner: v.owner, phone: v.phone, lang: v.lang, open_job: shop.openJobFor(v.id)?.id || null }; }
        }
        const r = shop.lookupVehicle(args.number);
        if (r.status === 'match') this.lastVehicle = shop.vehicleById(r.vehicle_id);
        if (r.status === 'ambiguous') this.ctx.askedCandidates = { ids: r.candidates.map((c) => c.vehicle_id), at: Date.now() };
        return r;
      }
      case 'fill_job_fields': {
        const fields = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== ''));
        let ask = null;
        if (fields.number) {
          fields.number = normalizePlate(fields.number);
          // Look-alike plates (AB / AV) are always confirmed, even when the model skipped lookup_vehicle.
          // The model sometimes re-types a looked-up plate with digits dropped ("TN45AB34"); keep the confirmed one.
          const known0 = this.lastVehicle?.number;
          if (known0 && droppedChars(fields.number, known0) && this.confirmedPlate === known0) fields.number = known0;
          const look = shop.lookupVehicle(fields.number);
          if (look.status === 'ambiguous' && this.confirmedPlate !== fields.number) {
            // Same question still open: keep its start time, so an answer transcribed late still counts.
            const ids = look.candidates.map((c) => c.vehicle_id);
            const prev = this.ctx.askedCandidates;
            const same = prev && Date.now() - prev.at < 120_000 && prev.ids.length === ids.length && ids.every((i) => prev.ids.includes(i));
            if (!same) this.ctx.askedCandidates = { ids, at: Date.now() };
            // The answer may already be in (transcripts can arrive before the tool call): settle it now.
            const pick = this.shop.pickCandidate(ids.map((i) => shop.vehicleById(i)), saidSince(this.ctx, this.ctx.askedCandidates.at));
            if (pick) {
              this.ctx.askedCandidates = null;
              this.lastVehicle = pick;
              this.confirmedPlate = pick.number;
              Object.assign(fields, { number: pick.number, model: pick.model, owner: fields.owner || pick.owner, lang: pick.lang });
              if (!fields.phone) fields.phone = phoneDigits(pick.phone);
            } else {
              ask = `Look-alike plates: ${look.candidates.map((c) => `${c.number} (${c.model}, ${c.owner})`).join(' or ')}. Ask "${look.candidates.map((c) => c.number.slice(4, 6)).join('-aa ')}-aa?" The number is not filled until they answer.`;
              delete fields.number;
            }
          } else if (look.status === 'match') this.lastVehicle = shop.vehicleById(look.vehicle_id);
          else if (look.status === 'new_vehicle' && this.lastVehicle?.number !== fields.number && !droppedChars(fields.number, this.lastVehicle?.number)) {
            // A different number than the bike looked up before (1591 → 1595): that bike's details no longer apply.
            this.lastVehicle = null; this.confirmedPlate = null;
          }
        }
        if (fields.number) {
          // The model sometimes re-types a looked-up plate with digits dropped ("TN45AB34"); keep the confirmed one.
          const known = this.lastVehicle?.number;
          if (known && droppedChars(fields.number, known)) fields.number = known;
        }
        if (fields.phone) {
          let d = String(fields.phone).replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
          // A digit added or dropped while reading back a known customer's number: keep the number on record.
          const known = this.lastVehicle?.phone?.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
          // A partial number (noise cut it off) on a known bike also falls back to the number on record.
          if (known && d !== known && (levenshtein(d, known) <= 1 || d.length < 10)) d = known;
          fields.phone = d;
        }
        this.onForm?.(fields);
        Object.assign(this.form, fields);
        return { ok: true, filled: Object.keys(fields), ...(ask ? { status: 'ask_plate', say: ask } : {}) };
      }
      default: return { ok: false, error: `Unknown tool ${name}` };
    }
  }

  /** Front desk "done": the form as it is on screen, what is missing, and one read-back to create it. */
  reviewForm() {
    const f = this.form;
    const complaints = (Array.isArray(f.complaints) ? f.complaints : String(f.complaints || '').split(/\n|;/)).map((c) => String(c).trim()).filter(Boolean);
    const missing = [!f.number && 'bike number', !f.owner && 'customer name', String(f.phone || '').replace(/\D/g, '').length < 10 && 'phone (10 digits)', !complaints.length && 'complaints'].filter(Boolean);
    if (missing.length) return { ok: false, code: 'MISSING', missing, say: `Ask for: ${missing.join(', ')}. Nothing is created yet.` };
    // The same checks the Create button runs (open job on this bike, bad plate, model clash): say them now, not after a yes.
    const check = this.shop.createJob({ ...f, complaints }, this.ctx.employee, { dryRun: true });
    if (!check.ok) return { ok: false, code: 'CANNOT_CREATE', field: check.field, say: `It cannot be created: ${check.error} Tell the employee in one short sentence.` };
    for (const id of this.ctx.pending.keys()) this.ctx.pending.delete(id);
    const id = `F${Date.now() % 100000}`;
    const readback = `${normalizePlate(f.number)}${f.model ? ` ${f.model}` : ''}, ${f.owner}, ${phoneDigits(f.phone)}: ${complaints.join(', ')}${f.estimate ? `, estimate ${f.estimate} rupees` : ''}${f.promisedAt ? `, ready ${f.promisedAt}` : ''}`;
    this.ctx.pending.set(id, { id, desk: true, readback, action: { jobId: null }, createdAt: Date.now() });
    this.shop.emit('pending', { employeeId: this.ctx.employee.id, pending: { id, readback, jobId: null } });
    return { ok: true, pending_id: id, readback, say: 'Read it back in 1-2 short sentences (plate letter by letter), ending "create pannatta?". Wait for a clear yes, then confirm_update.' };
  }

  deskAnswer(name, pendingId) {
    const p = this.ctx.pending.get(pendingId);
    if (!p) return { ok: false, code: 'NO_PENDING', say: 'Nothing to create. Call review_form first.' };
    if (name === 'cancel_update') {
      if (this.ctx.lastUserInputAt <= p.createdAt) return { ok: false, code: 'NO_ANSWER_YET', say: 'They have not answered yet. Wait.' };
      this.ctx.pending.delete(pendingId);
      this.shop.emit('pending', { employeeId: this.ctx.employee.id, pending: null });
      return { ok: true, cancelled: true };
    }
    if (this.ctx.lastUserInputAt <= p.createdAt) return { ok: false, code: 'WAIT_FOR_YES', say: 'The employee has not answered yet. Wait for their yes.' };
    const said = saidSince(this.ctx, p.createdAt);
    const verdict = this.shop.strictYes ? yesOrNo(said) : 'yes';
    if (verdict !== 'yes') return { ok: false, code: verdict === 'no' ? 'SAID_NO' : 'NOT_A_CLEAR_YES', say: verdict === 'no' ? 'They said no: cancel_update and fix the form.' : 'Not a clear yes. Ask once more.' };
    this.ctx.pending.delete(pendingId);
    this.shop.emit('pending', { employeeId: this.ctx.employee.id, pending: null });
    this.onSubmit?.();
    this.form = {};
    return { ok: true, status: 'done', summary: 'Job sheet created from the form on screen.', say: 'Say "Job sheet create aachu" in a few words (their language).' };
  }
}
