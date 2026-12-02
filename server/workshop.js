// The mock workshop store plus the safety layer: pending actions, read-back gate, approvals, undo and the action log.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { findVehicle, findPart, findLabour, normalizePlate } from './match.js';
import { validate, billTotals, leakage, LIMITS } from './rules.js';
import { customerMessage, rupees } from './messages.js';

const clone = (o) => structuredClone(o);

// Spoken yes / no in Tanglish, Tamil, Hindi and English, including common mis-transcriptions of "sari".
const YES = /\b(s[aeo]a?r[iy]e?|saadi|sorry|seri|sure|ok(ay|ey)?|yes|yeah|yep|haa?n|ha|aama|aamaa|aamam|podu|pannu|pannidu|kudu|confirm|correct|done|theek|thik|right|go ahead|chalo|kar do|karo)\b|சரி|ஆமா|ஆமாம்|போடு|பண்ணு|ஓகே|हाँ|हां|ठीक|ओके/i;
const NO = /\b(illa+|ille|venam|vendam|vend[aa]m|no|nahi|nahin|nako|wait|stop|cancel|thappu|wrong)\b|இல்ல|வேண்டாம்|வேணாம்|नहीं|ना\b|रुको/i;
export function yesOrNo(text) {
  const t = String(text || '');
  if (!t.trim()) return 'unclear';
  const yes = YES.test(t);
  const no = NO.test(t);
  if (no && !yes) return 'no';
  if (yes && !no) return 'yes';
  if (yes && no) {
    // "illa illa, sari" → the last word decides.
    const lastYes = Math.max(...[...t.matchAll(new RegExp(YES.source, 'gi'))].map((m) => m.index));
    const lastNo = Math.max(...[...t.matchAll(new RegExp(NO.source, 'gi'))].map((m) => m.index));
    return lastYes > lastNo ? 'yes' : 'no';
  }
  return 'unclear';
}

export class Workshop extends EventEmitter {
  constructor({ seedPath, statePath, shopName } = {}) {
    super();
    this.seedPath = seedPath;
    this.statePath = statePath;
    this.shopName = shopName;
    this.seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    this.reset({ quiet: true });
    if (statePath && fs.existsSync(statePath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        this.state = saved.state;
        this.log = saved.log || [];
        this.counters = saved.counters || this.counters;
      } catch { /* corrupt state file: keep seed */ }
    }
    // Requires the mechanic to have spoken after a read-back before confirm_action can commit.
    this.lastUserInputAt = 0;
    this.lastUserText = '';
    this.strictYes = process.env.STRICT_YES !== '0';
  }

  reset({ quiet = false } = {}) {
    const s = clone(this.seed);
    if (this.shopName) s.shop.name = this.shopName;
    const now = Date.now();
    s.jobs.forEach((j) => { j.openedAt = now - 45 * 60 * 1000; });
    this.state = { ...s, approvals: [], messages: [], orders: [] };
    this.log = [];
    this.pending = new Map();
    this.undoStack = [];
    this.counters = { job: 102, pending: 1, approval: 1, vehicle: 6, msg: 1, agentSteps: 0, humanSteps: 0 };
    if (!quiet) { this.addLog('system', 'reset', 'Demo data reset'); this.changed(); }
  }

  // ---------- helpers ----------
  addLog(actor, type, text, jobId, extra = {}) {
    const entry = { t: Date.now(), actor, type, text, jobId, ...extra };
    this.log.push(entry);
    if (this.log.length > 500) this.log.shift();
    this.emit('log', entry);
    return entry;
  }

  changed() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.save(), 300);
    this.emit('change');
  }

  save() {
    if (!this.statePath) return;
    try {
      fs.writeFileSync(this.statePath, JSON.stringify({ state: this.state, log: this.log, counters: this.counters }));
    } catch (e) { console.error('save failed', e.message); }
  }

  vehicleById(id) { return this.state.vehicles.find((v) => v.id === id); }
  jobById(id) { return this.state.jobs.find((j) => j.id === String(id || '').toUpperCase()); }
  openJobFor(vehicleId) { return this.state.jobs.find((j) => j.vehicleId === vehicleId && j.status !== 'closed'); }

  resolveJob(ref) {
    if (!ref) return null;
    const byId = this.jobById(ref);
    if (byId) return byId;
    const found = findVehicle(this.state.vehicles, ref);
    if (found.status === 'match') return this.openJobFor(found.vehicle.id) || null;
    return null;
  }

  jobSummary(job) {
    if (!job) return null;
    const v = this.vehicleById(job.vehicleId);
    return {
      job_id: job.id, status: job.status, vehicle: v.number, model: v.model, owner: v.owner, complaint: job.complaint,
      lines: job.lines.map((l) => `${l.qty} x ${l.name} ${rupees(l.price * l.qty)}${l.extra ? ' (extra work)' : ''}`),
      bill: billTotals(job, this.state.shop.gstPct),
      waiting_approvals: this.state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting').map((a) => a.role),
      unbilled_parts: leakage(job, this.state.parts),
    };
  }

  noteUserInput(text) {
    this.lastUserInputAt = Date.now();
    if (text) {
      this.lastUserText = text;
      this.utterances = [...(this.utterances || []), { t: Date.now(), text }].slice(-30);
    }
  }

  /** What the mechanic said after a given time (transcription arrives in pieces). */
  saidSince(t) {
    return (this.utterances || []).filter((u) => u.t > t).map((u) => u.text).join(' ').trim();
  }

  // ---------- read tools ----------
  findVehicle(query, vehicleId) {
    const byId = vehicleId && this.vehicleById(String(vehicleId).toUpperCase());
    const r = byId ? { status: 'match', vehicle: byId } : findVehicle(this.state.vehicles, query);
    const brief = (v) => ({ vehicle_id: v.id, number: v.number, model: v.model, owner: v.owner, open_job: this.openJobFor(v.id)?.id || null });
    if (r.status === 'match') return { status: 'match', ...brief(r.vehicle) };
    if (r.status === 'ambiguous') {
      return { status: 'ambiguous', candidates: r.candidates.map(brief), say: `Ask: "Did you say ${r.candidates.map((c) => `${c.number} (${c.model}, ${c.owner})`).join(' or ')}?" Do not continue until the mechanic picks one, then pass its vehicle_id.` };
    }
    return { status: 'not_found', heard: normalizePlate(query), say: 'Vehicle not found. Ask the number once more, or offer to register it as a new vehicle (model, owner name, phone).' };
  }

  getJob(ref) {
    const job = this.resolveJob(ref);
    if (!job) return { status: 'not_found', open_jobs: this.state.jobs.filter((j) => j.status !== 'closed').map((j) => `${j.id} ${this.vehicleById(j.vehicleId).number}`) };
    return { status: 'ok', ...this.jobSummary(job) };
  }

  checkStock(partQuery, vehicleRef) {
    const part = findPart(this.state.parts, partQuery);
    if (!part) return { status: 'unknown_part', say: `No part matches "${partQuery}". Ask which part.` };
    let fitsModel = null;
    if (vehicleRef) {
      const job = this.resolveJob(vehicleRef);
      const v = job ? this.vehicleById(job.vehicleId) : findVehicle(this.state.vehicles, vehicleRef).vehicle;
      if (v) fitsModel = part.fits === 'all' || part.fits.includes(v.model);
    }
    return { status: 'ok', sku: part.sku, name: part.name, stock: part.stock, price: part.price, fits_vehicle: fitsModel };
  }

  // ---------- write path: propose -> spoken yes -> confirm ----------
  propose(args) {
    const kind = args.kind;
    const action = { kind, qty: Math.max(1, Number(args.qty) || 1), extraWork: !!args.extra_work, allowDuplicate: !!args.allow_duplicate };
    const ctx = { state: this.state };

    if (kind === 'register_vehicle') {
      Object.assign(action, { number: normalizePlate(args.number), model: args.model, owner: args.owner_name, phone: args.phone || '', lang: args.customer_language || 'ta' });
    } else if (kind === 'open_job') {
      const r = args.vehicle_id && this.vehicleById(String(args.vehicle_id).toUpperCase())
        ? { status: 'match', vehicle: this.vehicleById(String(args.vehicle_id).toUpperCase()) }
        : findVehicle(this.state.vehicles, args.vehicle || args.job_id);
      if (r.status !== 'match') {
        const fv = this.findVehicle(args.vehicle || '');
        this.addLog('rules', 'blocked', `open_job: vehicle unclear (${args.vehicle}) – asking ${fv.candidates?.map((c) => c.number).join(' or ') || 'again'}`);
        this.changed();
        return { ok: false, code: 'VEHICLE_UNCLEAR', ...fv };
      }
      ctx.vehicle = r.vehicle;
      action.vehicleId = r.vehicle.id;
      action.complaint = args.complaint || 'Service';
    } else {
      const job = this.resolveJob(args.job_id || args.vehicle);
      if (!job) return { ok: false, code: 'JOB_NOT_FOUND', say: 'No open job for that vehicle. Find the vehicle and open a job first.' };
      if (job.status === 'closed') return { ok: false, code: 'JOB_CLOSED', say: `Job ${job.id} is already closed.` };
      ctx.job = job;
      ctx.vehicle = this.vehicleById(job.vehicleId);
      action.jobId = job.id;
      if (['issue_part', 'return_part', 'bill_part', 'order_part'].includes(kind)) {
        ctx.part = findPart(this.state.parts, args.part);
        if (!ctx.part) return { ok: false, code: 'UNKNOWN_PART', say: `No part matches "${args.part}". Ask which part.` };
        action.sku = ctx.part.sku;
      }
      if (kind === 'add_labour') {
        ctx.labour = findLabour(this.state.labour, args.labour);
        if (!ctx.labour) return { ok: false, code: 'UNKNOWN_LABOUR', say: `Unknown labour "${args.labour}". Options: ${this.state.labour.map((l) => l.name).join(', ')}.` };
        action.code = ctx.labour.code;
        action.minutes = Number(args.minutes) || ctx.labour.minutes;
      }
      if (kind === 'apply_discount') action.pct = Number(args.discount_pct);
      if (kind === 'close_job') action.paymentMode = String(args.payment_mode || '').toLowerCase();
    }

    // An issued-but-unbilled part is billed, never issued a second time (stock must not drop twice).
    if (kind === 'issue_part' && ctx.part && leakage(ctx.job, this.state.parts).some((m) => m.sku === ctx.part.sku)) {
      action.kind = 'bill_part';
      this.addLog('rules', 'converted', `${ctx.part.name} already issued but unbilled – billing it instead of issuing again`, action.jobId);
    }

    const v = validate(action, ctx);
    if (!v.ok) {
      this.addLog('rules', 'blocked', `${kind}: ${v.code} – ${v.say}`, action.jobId);
      this.changed();
      return { ok: false, code: v.code, say: v.say };
    }

    const { readback, amount } = this.describe(action, ctx);
    // One pending action per job (or per vehicle registration) at a time; a new proposal replaces the old one.
    for (const [id, p] of this.pending) if ((p.action.jobId || p.action.vehicleId) === (action.jobId || action.vehicleId)) this.pending.delete(id);
    const id = `P${this.counters.pending++}`;
    this.pending.set(id, { id, action, readback, amount, approvals: v.approvals, createdAt: Date.now() });
    this.addLog('agent', 'readback', readback, action.jobId, { pendingId: id });
    this.changed();
    return {
      ok: true, pending_id: id, readback,
      needs_approval: v.approvals,
      say: 'Read this back to the mechanic in their language and wait for a yes before calling confirm_action.',
    };
  }

  describe(action, { part, labour, vehicle, job }) {
    const tag = job ? `${job.id} (${vehicle.number})` : vehicle?.number || action.number;
    switch (action.kind) {
      case 'register_vehicle': return { readback: `Register ${action.number}, ${action.model}, owner ${action.owner}`, amount: 0 };
      case 'open_job': return { readback: `Open job for ${vehicle.number} ${vehicle.model} (${vehicle.owner}): ${action.complaint}`, amount: 0 };
      case 'issue_part': {
        const amt = part.price * action.qty;
        return { readback: `${tag}: issue ${action.qty} x ${part.name}, ${rupees(amt)}, stock ${part.stock} -> ${part.stock - action.qty}${action.extraWork ? ', extra work needs customer OK' : ''}`, amount: amt };
      }
      case 'return_part': return { readback: `${tag}: return ${action.qty} x ${part.name} to stock and remove from bill`, amount: -part.price * action.qty };
      case 'bill_part': return { readback: `${tag}: add ${action.qty} x ${part.name} (${rupees(part.price * action.qty)}) to the bill`, amount: part.price * action.qty };
      case 'add_labour': {
        const amt = this.labourPrice(labour, action.minutes);
        const over = action.minutes > labour.minutes * LIMITS.maxLabourOverrunRatio;
        return { readback: `${tag}: labour ${labour.name}, ${action.minutes} min, ${rupees(amt)}${over ? ` (over ${Math.round(LIMITS.maxLabourOverrunRatio * 100)}% of standard ${labour.minutes} min, needs manager)` : ''}`, amount: amt };
      }
      case 'apply_discount': {
        const t = billTotals({ ...job, discountPct: action.pct }, this.state.shop.gstPct);
        return { readback: `${tag}: ${action.pct}% discount, new total ${rupees(t.total)}${action.pct > LIMITS.maxDiscountPctWithoutManager ? ' (over 5%, needs manager)' : ''}`, amount: -t.discount };
      }
      case 'order_part': return { readback: `${tag}: order ${action.qty} x ${part.name} from supplier, about 2 days, and tell the customer`, amount: part.price * action.qty };
      case 'mark_ready': return { readback: `${tag}: quality check done, bike ready, send total ${rupees(billTotals(job, this.state.shop.gstPct).total)} to ${vehicle.owner}`, amount: 0 };
      case 'close_job': return { readback: `${tag}: received ${rupees(billTotals(job, this.state.shop.gstPct).total)} by ${action.paymentMode}, close the job`, amount: 0 };
      default: return { readback: action.kind, amount: 0 };
    }
  }

  labourPrice(labour, minutes) {
    return minutes > labour.minutes ? Math.round(labour.rate * minutes / labour.minutes) : labour.rate;
  }

  confirm(pendingId) {
    const p = this.pending.get(pendingId);
    if (!p) return { ok: false, code: 'NO_PENDING', say: 'Nothing pending with that id. Propose the action again.' };
    if (Date.now() - p.createdAt > LIMITS.pendingTtlMs) {
      this.pending.delete(pendingId);
      return { ok: false, code: 'EXPIRED', say: 'That read-back expired. Read it back again.' };
    }
    // Code-level read-back gate: the mechanic must have said something after the read-back was created.
    if (this.lastUserInputAt <= p.createdAt) {
      this.addLog('rules', 'blocked', `confirm ${pendingId} before the mechanic answered`, p.action.jobId);
      this.changed();
      return { ok: false, code: 'WAIT_FOR_YES', say: 'The mechanic has not answered the read-back yet. Ask and wait for "sari" / yes.' };
    }
    const said = this.saidSince(p.createdAt);
    const verdict = this.strictYes ? yesOrNo(said) : 'yes';
    if (verdict !== 'yes') {
      this.addLog('rules', 'blocked', `confirm ${pendingId}: heard "${said}" – not a clear yes`, p.action.jobId);
      this.changed();
      return verdict === 'no'
        ? { ok: false, code: 'MECHANIC_SAID_NO', say: `The mechanic said "${said}". Call cancel_action, or propose the corrected action.` }
        : { ok: false, code: 'NOT_A_CLEAR_YES', say: `Heard "${said}", which is not a clear yes. Ask once more: "sari-aa?". If still unclear, hand off.` };
    }
    this.pending.delete(pendingId);
    this.addLog('mechanic', 'confirmed', `"${said || this.lastUserText || 'yes'}" → ${p.readback}`, p.action.jobId);
    this.counters.humanSteps++;

    if (p.approvals.length) return this.requestApproval(p, p.approvals);
    const result = this.apply(p.action, 'agent');
    return { ok: true, status: 'done', ...result };
  }

  cancel(pendingId) {
    const had = this.pending.delete(pendingId);
    if (had) { this.addLog('mechanic', 'cancelled', `Cancelled ${pendingId}`); this.changed(); }
    return { ok: true, cancelled: had };
  }

  requestApproval(p, roles) {
    const [role, ...rest] = roles;
    const job = this.jobById(p.action.jobId);
    const v = this.vehicleById(job.vehicleId);
    const a = { id: `A${this.counters.approval++}`, role, jobId: job.id, action: p.action, readback: p.readback, amount: p.amount, remaining: rest, status: 'waiting', createdAt: Date.now() };
    this.state.approvals.push(a);
    if (role === 'customer') {
      const item = this.itemLabel(p.action);
      const text = customerMessage('consent', v.lang, { owner: v.owner, model: v.model, number: v.number, item, amount: p.amount, shop: this.state.shop.name });
      this.sendMessage(v, job.id, 'consent', text, a.id);
      a.message = text;
    } else {
      this.addLog('agent', 'approval_requested', `Manager approval: ${p.readback}`, job.id);
    }
    this.counters.agentSteps++;
    this.changed();
    return {
      ok: true, status: 'waiting_approval', approval_id: a.id, role,
      say: role === 'customer'
        ? `Consent message sent to ${v.owner}. Tell the mechanic you are waiting for the customer. You will get an EVENT when they reply.`
        : 'Sent to the manager for approval. You will get an EVENT when they decide.',
    };
  }

  itemLabel(action) {
    if (action.sku) return this.state.parts.find((x) => x.sku === action.sku)?.name || action.sku;
    if (action.code) return this.state.labour.find((x) => x.code === action.code)?.name || action.code;
    return action.kind;
  }

  decideApproval(approvalId, approved, by = 'person') {
    const a = this.state.approvals.find((x) => x.id === approvalId);
    if (!a || a.status !== 'waiting') return { ok: false };
    a.status = approved ? 'approved' : 'declined';
    a.decidedAt = Date.now();
    a.by = by;
    this.counters.humanSteps++;
    this.addLog(a.role, approved ? 'approved' : 'declined', `${a.role === 'customer' ? 'Customer' : 'Manager'} ${approved ? 'approved' : 'declined'}: ${a.readback}`, a.jobId);
    let event;
    if (!approved) {
      event = `${a.role.toUpperCase()} DECLINED: ${a.readback}. Nothing was changed. Tell the mechanic.`;
    } else if (a.remaining.length) {
      this.requestApproval({ action: a.action, readback: a.readback, amount: a.amount }, a.remaining);
      event = `${a.role.toUpperCase()} APPROVED: ${a.readback}. Now waiting for ${a.remaining[0]} approval.`;
    } else {
      const r = this.apply(a.action, 'agent');
      event = `${a.role.toUpperCase()} APPROVED and applied: ${a.readback}. ${r.summary || ''} Tell the mechanic briefly.`;
    }
    this.changed();
    this.emit('agent-event', event);
    return { ok: true };
  }

  sendMessage(vehicle, jobId, kind, text, approvalId) {
    const m = { id: `M${this.counters.msg++}`, to: vehicle.owner, phone: vehicle.phone, lang: vehicle.lang, kind, text, jobId, approvalId, t: Date.now() };
    this.state.messages.push(m);
    this.addLog('agent', 'message', `To ${vehicle.owner} (${vehicle.lang}): ${text}`, jobId);
    return m;
  }

  apply(action, actor) {
    this.undoStack.push({ jobId: action.jobId, state: clone(this.state), label: action.kind });
    if (this.undoStack.length > 30) this.undoStack.shift();
    const s = this.state;
    const job = action.jobId ? this.jobById(action.jobId) : null;
    const part = action.sku ? s.parts.find((p) => p.sku === action.sku) : null;
    const v = job ? this.vehicleById(job.vehicleId) : null;
    let summary = '';

    switch (action.kind) {
      case 'register_vehicle': {
        const nv = { id: `V${this.counters.vehicle++}`, number: action.number, model: action.model, owner: action.owner, phone: action.phone, lang: action.lang };
        s.vehicles.push(nv);
        summary = `Vehicle ${nv.number} registered as ${nv.id}.`;
        break;
      }
      case 'open_job': {
        const nj = { id: `J${this.counters.job++}`, vehicleId: action.vehicleId, complaint: action.complaint, status: 'open', lines: [], issued: {}, discountPct: 0, openedAt: Date.now() };
        s.jobs.push(nj);
        action.jobId = nj.id;
        this.undoStack[this.undoStack.length - 1].jobId = nj.id;
        summary = `Job ${nj.id} opened.`;
        break;
      }
      case 'issue_part': {
        part.stock -= action.qty;
        job.issued[part.sku] = (job.issued[part.sku] || 0) + action.qty;
        this.addLine(job, { type: 'part', sku: part.sku, name: part.name, qty: action.qty, price: part.price, extra: action.extraWork });
        summary = `${part.name} issued. Stock now ${part.stock}.`;
        break;
      }
      case 'return_part': {
        part.stock += action.qty;
        job.issued[part.sku] -= action.qty;
        if (!job.issued[part.sku]) delete job.issued[part.sku];
        this.removeLine(job, part.sku, action.qty);
        summary = `${part.name} returned. Stock now ${part.stock}.`;
        break;
      }
      case 'bill_part':
        this.addLine(job, { type: 'part', sku: part.sku, name: part.name, qty: action.qty, price: part.price });
        summary = `${part.name} added to bill.`;
        break;
      case 'add_labour': {
        const l = s.labour.find((x) => x.code === action.code);
        job.lines.push({ type: 'labour', code: l.code, name: `${l.name} (${action.minutes} min)`, qty: 1, price: this.labourPrice(l, action.minutes), extra: action.extraWork });
        summary = `Labour added.`;
        break;
      }
      case 'apply_discount':
        job.discountPct = action.pct;
        summary = `Discount ${action.pct}% applied.`;
        break;
      case 'order_part': {
        s.orders.push({ jobId: job.id, sku: part.sku, name: part.name, qty: action.qty, etaDays: 2, t: Date.now() });
        this.sendMessage(v, job.id, 'ordered', customerMessage('ordered', v.lang, { owner: v.owner, item: part.name, days: 2, shop: s.shop.name }));
        summary = `${part.name} ordered; customer informed.`;
        break;
      }
      case 'mark_ready': {
        job.status = 'ready';
        const t = billTotals(job, s.shop.gstPct);
        this.sendMessage(v, job.id, 'ready', customerMessage('ready', v.lang, { owner: v.owner, model: v.model, number: v.number, total: t.total, shop: s.shop.name }));
        summary = `Ready message sent with total ${rupees(t.total)}.`;
        break;
      }
      case 'close_job': {
        const t = billTotals(job, s.shop.gstPct);
        job.status = 'closed';
        job.payment = { mode: action.paymentMode, amount: t.total, t: Date.now() };
        job.closedAt = Date.now();
        const nextDue = new Date(Date.now() + 90 * 864e5).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
        this.sendMessage(v, job.id, 'closed', customerMessage('closed', v.lang, { owner: v.owner, total: t.total, payment: action.paymentMode.toUpperCase(), nextDue, shop: s.shop.name }));
        summary = `Job closed, ${rupees(t.total)} by ${action.paymentMode}.`;
        break;
      }
    }
    this.counters.agentSteps++;
    this.addLog(actor, 'done', summary, action.jobId);
    this.changed();
    return { summary, job: job ? this.jobSummary(this.jobById(action.jobId)) : action.jobId ? this.jobSummary(this.jobById(action.jobId)) : undefined, job_id: action.jobId };
  }

  addLine(job, line) {
    const same = job.lines.find((l) => l.type === line.type && l.sku === line.sku && !!l.extra === !!line.extra);
    if (same) same.qty += line.qty; else job.lines.push(line);
  }

  removeLine(job, sku, qty) {
    for (const l of [...job.lines].reverse()) {
      if (qty <= 0) break;
      if (l.sku !== sku) continue;
      const take = Math.min(l.qty, qty);
      l.qty -= take; qty -= take;
    }
    job.lines = job.lines.filter((l) => l.qty > 0);
  }

  undo(jobRef) {
    const job = jobRef ? this.resolveJob(jobRef) : null;
    let idx = this.undoStack.length - 1;
    if (job) while (idx >= 0 && this.undoStack[idx].jobId !== job.id) idx--;
    if (idx < 0) return { ok: false, say: 'Nothing to undo.' };
    // Only the latest change can be undone safely (snapshot restore).
    if (idx !== this.undoStack.length - 1) return { ok: false, say: 'Only the most recent change can be undone.' };
    const entry = this.undoStack.pop();
    this.state = entry.state;
    this.addLog('agent', 'undo', `Undid last change (${entry.label}) on ${entry.jobId || 'store'}`, entry.jobId);
    this.changed();
    return { ok: true, undone: entry.label, job: entry.jobId ? this.jobSummary(this.jobById(entry.jobId)) : null };
  }

  /** Simulates the parts counter handing a part to a job on paper, without billing it (sets up the leakage guard demo). */
  counterIssue(jobId, sku) {
    const job = this.jobById(jobId);
    const part = this.state.parts.find((p) => p.sku === sku);
    if (!job || !part || part.stock < 1) return { ok: false };
    part.stock -= 1;
    job.issued[sku] = (job.issued[sku] || 0) + 1;
    this.addLog('counter', 'issued', `Parts counter issued 1 x ${part.name} to ${job.id} (not billed)`, job.id);
    this.changed();
    return { ok: true };
  }

  handoff(reason) {
    this.addLog('agent', 'handoff', `Handed to a person: ${reason}`);
    this.state.handoff = { reason, t: Date.now() };
    this.changed();
    return { ok: true, say: 'Tell the mechanic a service advisor will take over, in one short sentence.' };
  }

  // ---------- dashboard view ----------
  view() {
    const s = this.state;
    return {
      shop: s.shop,
      parts: s.parts.map(({ sku, name, stock, price }) => ({ sku, name, stock, price })),
      vehicles: s.vehicles,
      jobs: s.jobs.map((j) => ({ ...j, vehicle: this.vehicleById(j.vehicleId), bill: billTotals(j, s.shop.gstPct), leakage: leakage(j, s.parts) })),
      approvals: s.approvals,
      messages: s.messages,
      orders: s.orders,
      pending: [...this.pending.values()].map(({ id, readback, action }) => ({ id, readback, jobId: action.jobId })),
      log: this.log.slice(-150),
      handoff: s.handoff || null,
      automation: {
        agentSteps: this.counters.agentSteps,
        humanSteps: this.counters.humanSteps,
        rate: this.counters.agentSteps + this.counters.humanSteps
          ? Math.round(100 * this.counters.agentSteps / (this.counters.agentSteps + this.counters.humanSteps)) : 0,
      },
    };
  }
}
