// Role-specific agent definitions: which tools each role gets, its system prompt, and the dispatcher.
// The model only ever sees the tools its user's role may use, and every tool runs as that user.
import { Type } from '@google/genai';
import { newContext, noteUserInput, saidSince } from './shop.js';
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

const shared = `HOW YOU SPEAK
- Reply in the user's language: Tanglish (Tamil + English part names) by default; Hindi if they speak Hindi; English if they speak English.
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
3. Every change goes through propose_update. As soon as it returns, say the read-back in a few words, ending with "sari-aa?" ("Oil change done, 100 rupees, sari-aa?"). Only after a clear yes, call confirm_update. Then confirm in 2-4 words ("Done, mark aachu").
   Say the bike number ONLY when switching bikes; it is on the mechanic's screen. Say amounts as plain numbers ("450 rupees"), never spell them out.
4. If they say no or correct you, call cancel_update and propose the corrected update.
5. Work on the job sheet that was finished → activity_done. Work not on the sheet → add_work (customer is asked first). Part from the shop → add_part. Part bought outside with a price → add_outside_part. Other money spent → add_expense.
6. When everything is finished ("ellam mudinjiduchu", "service complete"), propose service_complete.
7. Messages starting with "EVENT:" come from the system (customer answers, manager returned a job). Tell the mechanic in one short sentence. Work named "Manager: …" was added by the manager when returning the job; mark it done (or not needed with a reason) like any other work.
8. One sentence can hold several updates ("oil change done, air filter maathiten"): handle them one by one, each with its own read-back.

Active bike right now: ${active ? `${shop.vehicleById(active.vehicleId).number}` : 'none'}
Bikes waiting or in service: ${jobs}
Parts: ${s.parts.map((p) => p.name).join('; ')}`;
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

/** One agent per logged-in employee. */
export class Agent {
  constructor(shop, employee, { onForm } = {}) {
    this.shop = shop;
    this.ctx = newContext(employee);
    this.role = employee.role;
    this.onForm = onForm;
  }

  get declarations() { return this.role === 'reception' ? RECEPTION_TOOLS : this.role === 'mechanic' || this.role === 'manager' ? MECHANIC_TOOLS : []; }
  systemInstruction() { return this.role === 'reception' ? receptionPrompt(this.shop, this.ctx) : mechanicPrompt(this.shop, this.ctx); }

  vocabulary() {
    const s = this.shop.state;
    return [
      ...s.parts.map((p) => p.name), ...s.models, ...s.vehicles.map((v) => v.number),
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
    const asked = this.ctx.askedCandidates;
    if (this.role === 'reception' || !asked || Date.now() - asked.at > 120_000) return null;
    const pick = this.shop.pickCandidate(asked.ids.map((id) => this.shop.vehicleById(id)), saidSince(this.ctx, asked.at));
    if (!pick) return null;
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
    switch (name) {
      case 'set_active_bike': return shop.setActiveBike(ctx, args.query, args.vehicle_id);
      case 'get_job_sheet': return shop.getJobSheet(ctx);
      case 'check_stock': return shop.checkStock(ctx, args.part);
      case 'propose_update': return shop.propose(ctx, args);
      case 'confirm_update': return shop.confirm(ctx, args.pending_id);
      case 'cancel_update': return shop.cancel(ctx, args.pending_id);
      case 'undo_last': return shop.undo(ctx);
      case 'lookup_vehicle': {
        if (args.vehicle_id) {
          const v = shop.vehicleById(String(args.vehicle_id).toUpperCase());
          if (v) { this.lastVehicle = v; return { status: 'match', vehicle_id: v.id, number: v.number, model: v.model, owner: v.owner, phone: v.phone, lang: v.lang, open_job: shop.openJobFor(v.id)?.id || null }; }
        }
        const r = shop.lookupVehicle(args.number);
        if (r.status === 'match') this.lastVehicle = shop.vehicleById(r.vehicle_id);
        return r;
      }
      case 'fill_job_fields': {
        const fields = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== ''));
        if (fields.number) {
          fields.number = normalizePlate(fields.number);
          // The model sometimes re-types a looked-up plate with digits dropped ("TN45AB34"); keep the confirmed one.
          const known = this.lastVehicle?.number;
          if (known && fields.number !== known && levenshtein(fields.number, known) <= 3) fields.number = known;
        }
        this.onForm?.(fields);
        return { ok: true, filled: Object.keys(fields) };
      }
      default: return { ok: false, error: `Unknown tool ${name}` };
    }
  }
}
