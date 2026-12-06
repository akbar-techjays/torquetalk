// The workshop store (v2): employees, job sheets and their lifecycle, the read-back gate for every
// mechanic update, customer consent, manager review, customer link, notifications and the audit log.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findVehicle, findPart, normalizePlate, levenshtein } from './match.js';
import { LIMITS, PAYMENT_MODES, STATUS_LABEL, WORKABLE, PLATE_RE, fits, billTotals, leakage } from './rules.js';
import { customerMessage, rupees } from './messages.js';
import { installCapture, OFFER_RE } from './capture.js';

const clone = (o) => structuredClone(o);
const levenshteinOk = (a, b) => a.length > 3 && levenshtein(a, b) <= 1; // "Ravi" / "Ravee
const clean = (s, max = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');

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

/** Per-user conversation state for the agent: active bike, what the user said, pending read-backs, undo. */
export function newContext(employee) {
  return { employee, activeJobId: null, utterances: [], lastUserInputAt: 0, pending: new Map(), undo: [], askedCandidates: null };
}
export function noteUserInput(ctx, text) {
  ctx.lastUserInputAt = Date.now();
  if (text) ctx.utterances = [...ctx.utterances, { t: Date.now(), text }].slice(-30);
}
// Tamil/Hindi/English "needs to be done" markers: maathanum, pannanum, venum, chahiye, need, should.
const NEEDS_RE = /(\w(anum|anam)\b|\bvenum\b|\bvendum\b|chahiye|badalna|\bneeds?\b|\bshould\b|\bhas to\b)/i;
// Letters as the speech recogniser may write them: "A B", "A.B.", "ay bee", "ஏ பி", "ए बी" → "AB".
const LETTER_NAMES = { ay: 'A', ae: 'A', ey: 'A', eh: 'A', bee: 'B', be: 'B', bi: 'B', vee: 'V', vi: 'V', we: 'V', ve: 'V', see: 'C', cee: 'C', si: 'C', dee: 'D', di: 'D', ef: 'F', eff: 'F', jee: 'G', gee: 'G', ji: 'G', ech: 'H', aitch: 'H', em: 'M', en: 'N', 'ஏ': 'A', 'பி': 'B', 'வி': 'V', 'சி': 'C', 'டி': 'D', 'எஃப்': 'F', 'ஜி': 'G', 'ए': 'A', 'बी': 'B', 'वी': 'V', 'सी': 'C', 'डी': 'D', 'एफ': 'F', 'जी': 'G' };
export function spokenLetters(text = '') {
  const toks = String(text).split(/[\s,.!?-]+/).filter(Boolean).map((w) => LETTER_NAMES[w.toLowerCase()] || (/^[a-z]$/i.test(w) ? w.toUpperCase() : w));
  // Join runs of single letters: "A B" -> "AB".
  return toks.reduce((out, w) => (/^[A-Z]$/.test(w) && /(^|\s)[A-Z]+$/.test(out) && /[A-Z]$/.test(out) && out.split(' ').at(-1).length < 3 ? out + w : `${out} ${w}`), '').trim();
}
export const saidSince = (ctx, t) => ctx.utterances.filter((u) => u.t > t).map((u) => u.text).join(' ').trim();

export class Shop extends EventEmitter {
  constructor({ seedPath, statePath, photoDir, shopName } = {}) {
    super();
    this.seedPath = seedPath;
    this.statePath = statePath;
    this.photoDir = photoDir;
    this.shopName = shopName;
    this.seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    this.strictYes = process.env.STRICT_YES !== '0';
    this.reset({ quiet: true });
    if (statePath && fs.existsSync(statePath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (saved.version === 2) Object.assign(this, { state: saved.state, log: saved.log, counters: saved.counters });
      } catch { /* corrupt state file: keep seed */ }
    }
  }

  reset({ quiet = false } = {}) {
    const s = clone(this.seed);
    if (this.shopName) s.shop.name = this.shopName;
    s.employees = s.employees.map(({ pin, ...e }) => {
      const salt = crypto.randomBytes(8).toString('hex');
      return { ...e, salt, pinHash: hashPin(pin, salt) };
    });
    this.state = { ...s, jobs: [], approvals: [], notifications: [] };
    this.log = [];
    this.counters = { job: 101, pending: 1, approval: 1, vehicle: s.vehicles.length + 1, line: 1, act: 1, exp: 1, photo: 1, note: 1, agentSteps: 0, humanSteps: 0 };
    const hourAgo = Date.now() - 60 * 60 * 1000;
    for (const j of s.jobs) {
      const job = this.newJob({ vehicleId: j.vehicleId, complaints: j.complaints, createdBy: j.createdBy, odometer: j.odometer, fuel: j.fuel, promisedAt: j.promisedAt }, j.id);
      job.status = j.status;
      job.createdAt = hourAgo;
    }
    if (!quiet) { this.addLog(null, 'reset', 'Demo data reset'); this.changed(); }
  }

  // ---------- helpers ----------
  addLog(actor, type, text, jobId, extra = {}) {
    const entry = { t: Date.now(), by: actor?.id || 'system', byName: actor?.name || 'System', role: actor?.role || 'system', type, text, jobId, ...extra };
    this.log.push(entry);
    if (this.log.length > 2000) this.log.shift();
    this.emit('log', entry);
    return entry;
  }

  changed(jobId) {
    if (jobId) { const j = this.jobById(jobId); if (j) j.version++; }
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.save(), 300);
    this.emit('change', jobId);
  }

  save() {
    if (!this.statePath) return;
    try {
      fs.writeFileSync(this.statePath, JSON.stringify({ version: 2, state: this.state, log: this.log, counters: this.counters }));
    } catch (e) { console.error('save failed', e.message); }
  }

  employee(id) { return this.state.employees.find((e) => e.id === String(id || '').toUpperCase()); }
  publicEmployee(e) { return e && { id: e.id, name: e.name, role: e.role }; }
  vehicleById(id) { return this.state.vehicles.find((v) => v.id === id); }
  jobById(id) { return this.state.jobs.find((j) => j.id === String(id || '').toUpperCase()); }
  jobByToken(token) { return this.state.jobs.find((j) => j.token === token); }
  openJobFor(vehicleId) { return this.state.jobs.find((j) => j.vehicleId === vehicleId && j.status !== 'closed'); }
  partBySku(sku) { return this.state.parts.find((p) => p.sku === sku); }

  login(id, pin) {
    const e = this.employee(id);
    if (!e || e.active === false) return null;
    const a = Buffer.from(hashPin(pin, e.salt), 'hex');
    const b = Buffer.from(e.pinHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? this.publicEmployee(e) : null;
  }

  /** Rate-card labour for a piece of work, matched on keywords ("engine oil change" → Oil change). */
  labourFor(text) {
    const t = String(text || '').toLowerCase();
    let best = null;
    for (const l of this.state.labour) {
      for (const k of [l.name.toLowerCase(), ...(l.keywords || [])]) {
        if (t.includes(k) && (!best || k.length > best.k.length)) best = { l, k };
      }
    }
    return best?.l || null;
  }

  newActivity(name, { source = 'customer', labour, status = 'pending', by } = {}) {
    const l = labour === undefined ? this.labourFor(name) : labour;
    return { id: `A${this.counters.act++}`, name: clean(name, 80), source, labourCode: l?.code || null, labourAmt: l?.rate || 0, status, doneBy: null, doneAt: null, note: '', addedBy: by || null };
  }

  newJob({ vehicleId, complaints, createdBy, odometer, fuel, promisedAt, estimate }, id) {
    const job = {
      id: id || `J${++this.counters.job}`,
      vehicleId, status: 'received', createdBy, createdAt: Date.now(),
      odometer: Number(odometer) || null, fuel: clean(fuel, 20) || null, promisedAt: clean(promisedAt, 40) || null, estimate: Number(estimate) || null,
      complaints: complaints.map((c) => clean(c, 120)).filter(Boolean),
      activities: [], lines: [], issued: {}, expenses: [], photos: [], mechanics: {}, reviews: [],
      discountPct: 0, token: crypto.randomBytes(9).toString('base64url'), customer: { notifiedAt: null, openedAt: null, response: null, note: '', respondedAt: null },
      payment: null, version: 1,
    };
    job.activities = job.complaints.map((c) => this.newActivity(c));
    this.state.jobs.push(job);
    return job;
  }

  /** Everything a screen needs about one job. */
  jobView(job) {
    const v = this.vehicleById(job.vehicleId);
    const name = (id) => this.employee(id)?.name || id;
    return {
      ...job,
      statusLabel: STATUS_LABEL[job.status],
      vehicle: v,
      bill: billTotals(job, this.state.shop.gstPct),
      leakage: leakage(job, this.state.parts),
      createdByName: name(job.createdBy),
      mechanicList: Object.entries(job.mechanics).map(([id, m]) => ({ id, name: name(id), ...m })),
      activities: job.activities.map((a) => ({ ...a, doneByName: a.doneBy ? name(a.doneBy) : null })),
      lines: job.lines.map((l) => ({ ...l, addedByName: name(l.addedBy) })),
      expenses: job.expenses.map((e) => ({ ...e, addedByName: name(e.addedBy) })),
      approvals: this.state.approvals.filter((a) => a.jobId === job.id),
    };
  }

  /** What the agent hears about a job: short and plain. */
  jobBrief(job) {
    const v = this.vehicleById(job.vehicleId);
    const name = (id) => this.employee(id)?.name || id;
    const t = billTotals(job, this.state.shop.gstPct);
    const lastReturn = job.status === 'returned' ? job.reviews.at(-1) : null;
    return {
      job_id: job.id, vehicle: v.number, model: v.model, owner: v.owner, status: STATUS_LABEL[job.status],
      complaints: job.complaints,
      activities: job.activities.map((a) => `${a.name}: ${a.status === 'done' ? `done by ${name(a.doneBy)}` : a.status === 'not_needed' ? `not needed (${a.note})` : 'PENDING'}${a.source === 'found' ? ' [extra work]' : ''}`),
      parts: job.lines.map((l) => `${l.qty} x ${l.name} ${rupees(l.price * l.qty)}${l.source === 'outside' ? ' (outside purchase)' : ''} by ${name(l.addedBy)}`),
      expenses: job.expenses.map((e) => `${e.description} ${rupees(e.amount)} by ${name(e.addedBy)}`),
      waiting_customer_consent: this.state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting').map((a) => a.readback),
      unbilled_parts: leakage(job, this.state.parts).map((m) => `${m.qty} x ${m.name}`),
      total: rupees(t.total),
      manager_note: lastReturn?.note || undefined,
    };
  }

  // ---------- notifications ----------
  notify({ role, employeeId, jobId, type, text }) {
    const n = { id: `N${this.counters.note++}`, role: role || null, employeeId: employeeId || null, jobId, type, text, t: Date.now(), readBy: [] };
    this.state.notifications.push(n);
    if (this.state.notifications.length > 300) this.state.notifications.shift();
    this.emit('notify', n);
    return n;
  }
  notificationsFor(emp) {
    return this.state.notifications.filter((n) => n.employeeId === emp.id || n.role === emp.role).slice(-50).reverse()
      .map((n) => ({ ...n, read: n.readBy.includes(emp.id) }));
  }
  markRead(emp, ids) {
    for (const n of this.state.notifications) if ((ids === 'all' || ids.includes(n.id)) && !n.readBy.includes(emp.id)) n.readBy.push(emp.id);
    this.changed();
  }

  // ---------- reception ----------
  lookupVehicle(plate) {
    const r = findVehicle(this.state.vehicles, plate);
    const brief = (v) => ({ vehicle_id: v.id, number: v.number, model: v.model, owner: v.owner, phone: v.phone, lang: v.lang, open_job: this.openJobFor(v.id)?.id || null });
    // Front desk: a plate that is only CLOSE to one on record is a different number (TN07CD1595 is not TN07CD1591).
    // Keep what was said and only suggest the near one; never swap it in.
    const typed = normalizePlate(plate);
    const near = r.status === 'match' ? (r.fuzzy ? r.vehicle : null) : r.status === 'ambiguous' && r.candidates.every((c) => c.score < 0.9) ? r.candidates[0] : null;
    if (near && PLATE_RE.test(typed)) {
      return { status: 'new_vehicle', number: typed, similar: brief(near), say: `Not on record. Keep ${typed} as said. A similar plate ${near.number} (${near.model}, ${near.owner}) exists: the screen shows it; do not mention it unless the employee asks.` };
    }
    if (r.status === 'match') return { status: 'match', ...brief(r.vehicle) };
    if (r.status === 'ambiguous') return { status: 'ambiguous', candidates: r.candidates.map(brief), say: `Ask: "${r.candidates.map((c) => c.number).join(' or ')}?"` };
    return { status: 'new_vehicle', number: normalizePlate(plate), say: 'New vehicle. Collect model, owner name, phone and language.' };
  }

  /** Reception submits the reviewed form. Creates the vehicle if new, then the job sheet. */
  createJob(form, actor, { dryRun = false } = {}) {
    if (!['reception', 'manager'].includes(actor.role)) return { ok: false, error: 'Only reception or a manager can create job sheets.' };
    const number = normalizePlate(form.number);
    if (!PLATE_RE.test(number)) return { ok: false, field: 'number', error: `"${form.number}" is not a valid registration number.` };
    const phone = String(form.phone || '').replace(/[^\d+]/g, '');
    if (phone.replace(/\D/g, '').length < 10) return { ok: false, field: 'phone', error: 'Customer phone number needs 10 digits.' };
    const complaints = (Array.isArray(form.complaints) ? form.complaints : String(form.complaints || '').split(/\n|;/)).map((c) => clean(c, 120)).filter(Boolean);
    if (!complaints.length) return { ok: false, field: 'complaints', error: 'Add at least one complaint or service request.' };
    if (!clean(form.owner)) return { ok: false, field: 'owner', error: 'Customer name is required.' };

    let v = this.state.vehicles.find((x) => x.number === number);
    // A misheard look-alike plate ("AV" for "AB") shows up as a model that doesn't match the bike on record.
    const norm = (m) => String(m || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (v && form.model && norm(form.model) !== norm(v.model) && !form.modelChanged) {
      const twin = this.state.vehicles.find((x) => x !== v && norm(x.model) === norm(form.model) && levenshtein(x.number, number) <= 1);
      return { ok: false, field: 'number', error: `${number} is on record as a ${v.model} (${v.owner}), not a ${form.model}.${twin ? ` Did you mean ${twin.number} (${twin.model}, ${twin.owner})?` : ' Check the number, or correct the model.'}` };
    }
    if (v && this.openJobFor(v.id)) return { ok: false, field: 'number', error: `${number} already has an open job sheet (${this.openJobFor(v.id).id}).` };
    // A misheard plate that lands on someone else's bike shows up as a different owner: never overwrite silently.
    const first = (n) => String(n || '').toLowerCase().trim().split(/\s+/)[0];
    if (v && clean(form.owner) && first(form.owner) !== first(v.owner) && !levenshteinOk(first(form.owner), first(v.owner)) && !form.ownerChanged) {
      return { ok: false, field: 'number', code: 'OWNER_CLASH', error: `${number} is on record as ${v.owner}'s ${v.model}, not ${clean(form.owner, 60)}'s. Check the number. If the bike has a new owner, confirm it.` };
    }
    if (dryRun) return { ok: true };
    const lang = ['ta', 'en', 'hi'].includes(form.lang) ? form.lang : 'ta';
    if (!v) {
      v = { id: `V${this.counters.vehicle++}`, number, model: clean(form.model, 40) || 'Unknown', owner: clean(form.owner, 60), phone, lang };
      this.state.vehicles.push(v);
    } else {
      Object.assign(v, { model: clean(form.model, 40) || v.model, owner: clean(form.owner, 60), phone, lang });
    }
    const job = this.newJob({ vehicleId: v.id, complaints, createdBy: actor.id, odometer: form.odometer, fuel: form.fuel, promisedAt: form.promisedAt, estimate: form.estimate });
    this.addLog(actor, 'job_created', `Job sheet ${job.id} created for ${v.number} (${v.model}, ${v.owner}): ${complaints.join(', ')}`, job.id, { via: form.via || 'form' });
    this.notify({ role: 'mechanic', jobId: job.id, type: 'new_job', text: `New bike ${v.number} ${v.model}: ${complaints.join(', ')}` });
    this.notify({ role: 'manager', jobId: job.id, type: 'new_job', text: `Job ${job.id} received: ${v.number}` });
    this.changed(job.id);
    return { ok: true, job: this.jobView(job) };
  }

  addPhoto(jobId, kind, buffer, mime, actor) {
    const job = this.jobById(jobId);
    if (!job) return { ok: false, error: 'No such job.' };
    if (!this.photoDir) return { ok: false, error: 'Photo storage is off.' };
    const ext = mime === 'image/png' ? 'png' : 'jpg';
    const id = `P${this.counters.photo++}`;
    const dir = path.join(this.photoDir, job.id);
    fs.mkdirSync(dir, { recursive: true });
    const file = `${id}.${ext}`;
    fs.writeFileSync(path.join(dir, file), buffer);
    const photo = { id, kind: ['intake', 'damage', 'part', 'receipt'].includes(kind) ? kind : 'intake', file, by: actor.id, t: Date.now() };
    job.photos.push(photo);
    this.addLog(actor, 'photo', `Photo (${photo.kind}) added to ${job.id}`, job.id);
    this.changed(job.id);
    return { ok: true, photo };
  }

  // ---------- mechanic agent: context ----------
  activeJob(ctx) { return ctx.activeJobId ? this.jobById(ctx.activeJobId) : null; }

  setActiveBike(ctx, query, vehicleId) {
    const byId = vehicleId && this.vehicleById(String(vehicleId).toUpperCase());
    let r = byId ? { status: 'match', vehicle: byId } : findVehicle(this.state.vehicles, query);
    // "2468 MT-15", "AB 1234 FZ vandi": the plate's digits are in there with other words. Try them, preferring bikes in the shop.
    // The model can pick a bike from a stale list in its prompt (a job created after its session started):
    // if the mechanic said four digits and the pick doesn't end with them, go by what was said.
    const saidDigits = [...new Set(`${query || ''} ${ctx.utterances.at(-1)?.text || ''}`.match(/\b\d{4}\b/g) || [])];
    if (r.status === 'match' && saidDigits.length && !saidDigits.some((d) => r.vehicle.number.endsWith(d))) r = { status: 'none' };
    if (r.status !== 'match' && saidDigits.length && !String(query || '').match(/\b\d{4}\b/)) query = `${query || ''} ${saidDigits.join(' ')}`;
    // Look-alike plates (AB / AV share 1234) still always get the question.
    if (r.status !== 'match' && r.reason !== 'similar_plate' && !byId) {
      for (const d of saidDigits.length ? saidDigits : String(query || '').match(/\d{4}/g) || []) {
        const cands = this.state.vehicles.filter((v) => v.number.endsWith(d));
        if (cands.length === 1) { r = { status: 'match', vehicle: cands[0] }; break; }
        if (cands.length > 1) { r = findVehicle(this.state.vehicles, d); break; }
      }
    }
    // After "AB-aa AV-aa?", the mechanic's answer settles it: pick the one candidate their reply (or the query) points to.
    const asked = ctx.askedCandidates;
    if (r.status !== 'match' && asked && Date.now() - asked.at < 120_000 && ctx.lastUserInputAt > asked.at) {
      const reply = `${query || ''} ${saidSince(ctx, asked.at)}`;
      const pick = this.pickCandidate(asked.ids.map((id) => this.vehicleById(id)), reply);
      if (pick) r = { status: 'match', vehicle: pick };
    }
    // The server already settled the question from the mechanic's answer (see Agent.noteUserInput): keep that bike.
    const picked = ctx.pickedAt && Date.now() - ctx.pickedAt < 60_000 && this.activeJob(ctx);
    if (r.status === 'ambiguous' && picked && r.candidates.some((c) => c.id === picked.vehicleId)) r = { status: 'match', vehicle: this.vehicleById(picked.vehicleId) };
    if (r.status === 'ambiguous') {
      ctx.askedCandidates = { ids: r.candidates.map((c) => c.id), at: Date.now() };
      return { ok: false, status: 'ambiguous', candidates: r.candidates.map((c) => ({ vehicle_id: c.id, number: c.number, model: c.model, owner: c.owner })), say: `Ask: "${r.candidates.map((c) => `${c.number} (${c.model})`).join(' or ')}?" Then call set_active_bike again with the vehicle_id they pick. Active bike is unchanged.` };
    }
    if (r.status !== 'match') return { ok: false, status: 'not_found', heard: normalizePlate(query), say: 'No bike with that number. Ask the number again. A new bike needs a job sheet from reception first.' };
    ctx.askedCandidates = null;
    const job = this.openJobFor(r.vehicle.id);
    if (!job) return { ok: false, status: 'no_job', say: `${r.vehicle.number} has no open job sheet. Reception must create one first.` };
    if (!WORKABLE.includes(job.status)) return { ok: false, status: 'locked', say: `${r.vehicle.number} is at "${STATUS_LABEL[job.status]}". Mechanics cannot change it now.` };
    const prev = this.activeJob(ctx);
    if (prev && prev.id !== job.id) this.releaseIfIdle(prev, ctx.employee.id);
    ctx.activeJobId = job.id;
    for (const id of ctx.pending.keys()) ctx.pending.delete(id); // read-backs never carry over to another bike
    const m = job.mechanics[ctx.employee.id] || { since: Date.now() };
    m.last = Date.now();
    m.finishedAt = null; // back on the bike: working again
    job.mechanics[ctx.employee.id] = m;
    this.addLog(ctx.employee, 'active_bike', `${ctx.employee.name} is now on ${r.vehicle.number}${prev && prev.id !== job.id ? ` (was ${this.vehicleById(prev.vehicleId).number})` : ''}`, job.id);
    this.emit('context', { employeeId: ctx.employee.id, jobId: job.id });
    this.changed(job.id);
    return { ok: true, active_bike: r.vehicle.number, ...this.jobBrief(job), say: 'Say the bike number, model and the pending work in one short sentence. Every update now goes to this bike.' + (ctx.capture ? ' Then listen silently.' : '') };
  }

  /** Which of the candidate bikes does a reply point to? Uses the parts of the plates that differ ("AB" vs "AV"), model or owner. */
  pickCandidate(cands, reply) {
    // Model / owner words from the reply as heard ("FZ-S FI" stays intact); plate letters from the letter-joined form.
    const plain = (x) => String(x).toLowerCase().replace(/[^a-z0-9\u0B80-\u0BFF\u0900-\u097F]+/g, ' ').trim();
    const words = ` ${plain(reply)} `;
    reply = spokenLetters(reply);
    const flat = normalizePlate(reply);
    const hits = cands.filter((v) => {
      const others = cands.filter((o) => o !== v);
      // The letters/digits that make this plate different from the others, e.g. "AB" in TN45AB1234 vs TN45AV1234.
      const series = v.number.replace(/^[A-Z]{2}\d{1,2}/, '').replace(/\d+$/, '');
      const uniqueSeries = series && others.every((o) => !o.number.includes(series));
      return flat.includes(v.number)
        || (uniqueSeries && new RegExp(`(^|[^A-Z])${series}([^A-Z]|$)`).test(String(reply).toUpperCase().replace(/[\s.-]/g, ' ')))
        || words.includes(` ${plain(v.model)} `) || words.includes(` ${plain(v.owner).split(' ')[0]} `)
        // "FZ" for "FZ-S FI", "R15" for "R15 V4": the first word of the model, said on its own.
        || words.includes(` ${plain(v.model).split(' ')[0]} `);
    });
    return hits.length === 1 ? hits[0] : null;
  }

  getJobSheet(ctx) {
    const job = this.activeJob(ctx);
    if (!job) return { ok: false, say: 'No active bike. Ask which bike they are working on.' };
    return { ok: true, active_bike: this.vehicleById(job.vehicleId).number, ...this.jobBrief(job) };
  }

  checkStock(ctx, partQuery) {
    const part = findPart(this.state.parts, partQuery);
    if (!part) return { ok: false, say: `No part matches "${partQuery}". Ask which part.` };
    const job = this.activeJob(ctx);
    const v = job && this.vehicleById(job.vehicleId);
    return { ok: true, name: part.name, stock: part.stock, price: part.price, fits_active_bike: v ? fits(part, v.model) : null };
  }

  /** Pending work on the job that a part is probably for ("Front brake pad" -> "Front brake noise"). */
  relatedPending(job, partName) {
    const words = partName.toLowerCase().split(/\W+/).filter((w) => w.length > 3 && !['change', 'with'].includes(w));
    return job.activities.find((a) => a.status === 'pending' && words.some((w) => a.name.toLowerCase().includes(w))) || null;
  }

  findActivity(job, name) {
    const q = String(name || '').toLowerCase().trim();
    if (!q) return null;
    const lab = this.labourFor(q);
    const score = (a) => {
      const n = a.name.toLowerCase();
      if (n === q) return 1;
      if (n.includes(q) || q.includes(n)) return 0.8;
      // "rear brake" must never land on "Front brake noise" (and the other way round).
      for (const [x, y] of [['front', 'rear'], ['left', 'right']]) if ((q.includes(x) && n.includes(y)) || (q.includes(y) && n.includes(x))) return 0;
      const words = q.split(/\W+/).filter((w) => w.length > 3);
      const hit = words.filter((w) => n.includes(w)).length;
      const byWords = words.length ? 0.75 * hit / words.length : 0;
      const byLabour = lab && a.labourCode === lab.code ? 0.7 : 0;
      return Math.max(byWords, byLabour) + (a.status === 'pending' ? 0.05 : 0);
    };
    const ranked = job.activities.map((a) => ({ a, s: score(a) })).filter((x) => x.s >= 0.4).sort((x, y) => y.s - x.s);
    return ranked[0]?.a || null;
  }

  // ---------- mechanic agent: write path (propose → read-back → spoken yes → confirm) ----------
  propose(ctx, args) {
    if (!['mechanic', 'manager'].includes(ctx.employee.role)) return { ok: false, code: 'NOT_ALLOWED', say: 'Only mechanics can update the job sheet.' };
    const job = this.activeJob(ctx);
    if (!job) return { ok: false, code: 'NO_ACTIVE_BIKE', say: 'No active bike. Ask which bike they are working on and call set_active_bike first.' };
    if (!WORKABLE.includes(job.status)) return { ok: false, code: 'LOCKED', say: `This job is at "${STATUS_LABEL[job.status]}". It cannot be changed now.` };
    const v = this.vehicleById(job.vehicleId);
    const tag = v.number;
    const kind = args.kind;
    const qty = Math.max(1, Math.round(Number(args.qty) || 1));
    const name = (id) => this.employee(id)?.name || id;
    const recent = (t) => Date.now() - t < LIMITS.duplicateWindowMs;
    const action = { kind, jobId: job.id, qty };
    let readback = '';
    let consent = false;
    let amount = 0;
    // "Haan. Plug badal diya": the yes to the last read-back came joined to the next update (common in noise).
    // Honour it before moving on, but only when the answer STARTS with a yes and has no no in it.
    let alsoSaved = null;
    for (const old of [...ctx.pending.values()]) {
      const said = saidSince(ctx, old.createdAt);
      const head = said.split(/[\s,.!?।]+/).filter(Boolean).slice(0, 2).join(' ');
      if (old.action.jobId === job.id && yesOrNo(head) === 'yes' && !NO.test(said)) {
        const r = this.confirm(ctx, old.id);
        if (r.ok) alsoSaved = r.summary || (r.status === 'waiting_customer' ? 'customer asked' : r.status);
      }
    }
    const also = alsoSaved ? { also_saved: alsoSaved } : {};
    const fail = (code, say) => { if (!ctx.quiet) { this.addLog(ctx.employee, 'blocked', `${kind}: ${code} – ${say}`, job.id); this.changed(); } return { ok: false, code, say: alsoSaved ? `(Their yes to the previous read-back was saved: ${alsoSaved}. Tell them.) ${say}` : say, ...also }; };

    switch (kind) {
      case 'activity_done':
      case 'activity_not_needed': {
        const a = this.findActivity(job, args.activity);
        if (!a) return fail('NOT_IN_JOB', `"${args.activity}" is not on ${tag}'s job sheet. Activities: ${job.activities.map((x) => x.name).join(', ')}. If they fitted a part, use add_part. Only work NOT yet done that the customer must approve is add_work.`);
        if (a.status === 'done') return fail('ALREADY_DONE', `${a.name} was already marked done by ${name(a.doneBy)} at ${new Date(a.doneAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}.`);
        if (kind === 'activity_not_needed' && !clean(args.note)) return fail('REASON_NEEDED', `Ask why ${a.name} is not needed (one line), then propose again with note.`);
        action.activityId = a.id;
        action.note = clean(args.note);
        readback = kind === 'activity_done'
          ? `${tag}: ${a.name} done${a.labourAmt ? `, labour ${rupees(a.labourAmt)}` : ''}`
          : `${tag}: ${a.name} not needed – ${action.note}`;
        break;
      }
      case 'add_part':
      case 'add_work': {
        // A stock part for extra work is the same as extra work with that part: one customer approval, and the work goes on the checklist.
        // "Chain kit maathanum" (needs changing) is found work, not done work: the customer is asked even if the model forgot extra_work.
        const lastSaid = ctx.utterances.at(-1)?.text || '';
        if (kind === 'add_part' && args.part && !args.extra_work && NEEDS_RE.test(lastSaid)) args = { ...args, extra_work: true };
        if (kind === 'add_part' && !(args.extra_work && args.part)) { /* plain part: handled below */ } else {
        action.kind = 'add_work';
        const desc = clean(args.description, 80) || (args.part ? `${clean(args.part, 60)} change` : '');
        if (!desc) return fail('DESCRIPTION_NEEDED', 'Ask what the extra work is.');
        const existing = this.findActivity(job, desc);
        if (existing && existing.status === 'pending' && existing.name.toLowerCase() === desc.toLowerCase()) return fail('DUPLICATE_WORK', `${existing.name} is already on the job sheet, still pending. They most likely finished it: propose activity_done for "${existing.name}" now.`);
        if (existing && existing.name.toLowerCase() === desc.toLowerCase()) return fail('DUPLICATE_WORK', `${existing.name} is already on the job sheet (${existing.status === 'done' ? 'done' : existing.status}).`);
        const l = this.labourFor(desc);
        action.description = desc;
        action.labourCode = l?.code || null;
        amount = l?.rate || 0;
        // "Chain kit change" names a stock part: quote the customer for the part too, not just the labour.
        let partQuery = args.part;
        if (!partQuery) {
          const named = findPart(this.state.parts.filter((x) => fits(x, v.model)), desc);
          // Only a clear part name ("chain kit", "air filter"), never a single loose word ("clutch overhaul").
          const clear = named && [named.name, ...(named.aliases || [])].some((n) => n.includes(' ') && desc.toLowerCase().includes(n.toLowerCase()));
          if (clear && named.stock >= qty && !job.lines.some((l) => l.sku === named.sku)) partQuery = named.name;
        }
        if (partQuery) {
          const part = findPart(this.state.parts, partQuery);
          if (!part) return fail('UNKNOWN_PART', `No part matches "${args.part}". Ask which part.`);
          if (!fits(part, v.model)) return fail('WRONG_MODEL', `${part.name} does not fit ${v.model}.`);
          const onJob = job.lines.find((l) => l.sku === part.sku);
          if (onJob && !args.allow_duplicate) {
            const rel = this.relatedPending(job, part.name);
            if (rel) return fail('PART_ALREADY_ON_JOB', `${part.name} is already on this job (added by ${name(onJob.addedBy)}). They most likely mean "${rel.name}" is finished: propose activity_done for "${rel.name}" now.`);
            const pendingWork = job.activities.filter((a) => a.status === 'pending').map((a) => a.name);
            return fail('PART_ALREADY_ON_JOB', `${part.name} is already on this job (added by ${name(onJob.addedBy)}). This is not new work. If they finished the work it was for, propose activity_done for it${pendingWork.length ? ` (pending: ${pendingWork.join(', ')})` : ''}. Only if a second ${part.name} is really needed, ask and use allow_duplicate=true.`);
          }
          if (part.stock < qty) return fail('OUT_OF_STOCK', `${part.name} stock is ${part.stock}. It can be bought outside (add_outside_part) after the customer agrees.`);
          action.sku = part.sku;
          amount += part.price * qty;
        }
        consent = true;
        readback = `${tag}: extra work "${desc}"${action.sku ? ` with ${qty} x ${this.partBySku(action.sku).name}` : ''}, about ${rupees(amount)}. Customer approval will be asked first`;
        break;
        }
        let part = findPart(this.state.parts, args.part);
        // "Engine oil" with no grade: take the one that fits this bike rather than refusing.
        if (part && !fits(part, v.model)) part = findPart(this.state.parts.filter((x) => fits(x, v.model)), args.part) || part;
        if (!part) return fail('UNKNOWN_PART', `No part matches "${args.part}". Ask which part.`);
        // Already handed over by the parts counter but not billed: bill it, never take stock twice.
        if (leakage(job, this.state.parts).some((m) => m.sku === part.sku)) {
          action.kind = 'bill_issued';
          action.sku = part.sku;
          readback = `${tag}: add ${qty} x ${part.name} (${rupees(part.price * qty)}) to the bill. Already taken from the counter, stock unchanged`;
          break;
        }
        if (!fits(part, v.model)) return fail('WRONG_MODEL', `${part.name} does not fit ${v.model}.`);
        if (part.stock < qty) return fail('OUT_OF_STOCK', `${part.name} stock is ${part.stock}. Offer to record it as an outside purchase (add_outside_part) with the price paid.`);
        const dup = job.lines.find((l) => l.sku === part.sku);
        // "Chain kit maathiten" when the kit is already on the job for pending work means the work is done, not a second kit.
        const forWork = dup && job.activities.find((a) => a.status === 'pending' && ((a.labourCode && a.labourCode === this.labourFor(part.name)?.code) || a.name.toLowerCase().includes(part.name.toLowerCase())));
        if (forWork && !args.allow_duplicate) return fail('PART_ALREADY_ON_JOB', `${part.name} is already on the job for "${forWork.name}" (added by ${name(dup.addedBy)}). If they finished that work, propose activity_done for "${forWork.name}". Only if a second ${part.name} was really fitted, ask and use allow_duplicate=true.`);
        const rel = dup && this.relatedPending(job, part.name);
        if (dup && rel && !args.allow_duplicate) return fail('DUPLICATE_PART', `${part.name} was already added by ${name(dup.addedBy)}. They most likely mean "${rel.name}" is finished: propose activity_done for "${rel.name}" now. Only if they say a second ${part.name} was fitted, use allow_duplicate=true.`);
        if (dup && !args.allow_duplicate) return fail('DUPLICATE_PART', `${part.name} was already added by ${name(dup.addedBy)}${recent(dup.at) ? ' a short while ago' : ''}. Ask if a second one is really needed; if yes, propose again with allow_duplicate=true.`);
        action.sku = part.sku;
        consent = !!args.extra_work;
        amount = part.price * qty;
        readback = `${tag}: ${qty} x ${part.name}, ${rupees(amount)}, stock ${part.stock} -> ${part.stock - qty}${consent ? '. Extra work, customer approval first' : ''}`;
        break;
      }
      case 'add_outside_part': {
        const pname = clean(args.part, 60);
        const price = Math.round(Number(args.price));
        if (!pname) return fail('PART_NEEDED', 'Ask which part was bought.');
        if (!(price > 0) || price > 100000) return fail('PRICE_NEEDED', `Ask how much ${pname} cost (rupees).`);
        const dup = job.lines.find((l) => l.source === 'outside' && l.name.toLowerCase() === pname.toLowerCase());
        if (dup && !args.allow_duplicate) return fail('DUPLICATE_PART', `${dup.name} (${rupees(dup.price)}) was already added by ${name(dup.addedBy)}. Is this a second one? If yes, propose again with allow_duplicate=true.`);
        Object.assign(action, { name: pname, price });
        consent = !!args.extra_work;
        amount = price * qty;
        readback = `${tag}: outside purchase ${qty} x ${pname}, ${rupees(amount)}${consent ? '. Extra work, customer approval first' : ''}`;
        break;
      }
      case 'add_expense': {
        const desc = clean(args.description, 80);
        const amt = Math.round(Number(args.amount));
        if (!desc) return fail('DESCRIPTION_NEEDED', 'Ask what the expense was for.');
        if (!(amt > 0) || amt > 100000) return fail('AMOUNT_NEEDED', `Ask the amount for ${desc} in rupees.`);
        const dup = job.expenses.find((e) => e.amount === amt && e.description.toLowerCase() === desc.toLowerCase());
        if (dup && !args.allow_duplicate) return fail('DUPLICATE_EXPENSE', `${dup.description} ${rupees(dup.amount)} was already added by ${name(dup.addedBy)}. Is this a second one?`);
        Object.assign(action, { description: desc, amount: amt });
        amount = amt;
        readback = `${tag}: expense "${desc}", ${rupees(amt)}`;
        break;
      }
      case 'remove_part': {
        const q = String(args.part || '').toLowerCase();
        const line = [...job.lines].reverse().find((l) => l.name.toLowerCase().includes(q) || (l.sku && findPart(this.state.parts, q)?.sku === l.sku));
        if (!line) return fail('NOT_ON_JOB', `No "${args.part}" on ${tag}'s job sheet.`);
        action.lineId = line.id;
        readback = `${tag}: remove ${line.qty} x ${line.name} from the job${line.source === 'stock' ? ' and put it back in stock' : ''}`;
        break;
      }
      case 'service_complete': {
        const pending = job.activities.filter((a) => a.status === 'pending');
        if (pending.length) return fail('WORK_PENDING', `Still pending: ${pending.map((a) => a.name).join(', ')}. Each must be done or marked not needed (with a reason).`);
        const waiting = this.state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting');
        if (waiting.length) return fail('CONSENT_PENDING', `Still waiting for the customer on: ${waiting.map((a) => a.readback).join('; ')}.`);
        const missing = leakage(job, this.state.parts);
        if (missing.length) return fail('LEAKAGE', `Issued from the counter but not on the bill: ${missing.map((m) => `${m.qty} x ${m.name} (${rupees(m.value)})`).join(', ')}. Add it (add_part) or remove it first.`);
        readback = `${tag}: all work finished, send to the manager for review. Total ${rupees(billTotals(job, this.state.shop.gstPct).total)}`;
        break;
      }
      default:
        return { ok: false, code: 'UNKNOWN_KIND', say: `Unknown update ${kind}.` };
    }

    // The bike is on screen and was confirmed when it was picked; repeating the plate in every read-back costs 2–3 s of speech.
    readback = readback.replace(new RegExp(`^${tag}: `), '');
    readback = readback.charAt(0).toUpperCase() + readback.slice(1);
    // One read-back at a time. An unanswered one is replaced, and the model is told so it can ask again.
    const dropped = [...ctx.pending.values()].filter((x) => x.action.jobId === job.id).map((x) => x.readback);
    for (const id of ctx.pending.keys()) ctx.pending.delete(id);
    const id = `P${this.counters.pending++}`;
    ctx.pending.set(id, { id, action, readback, amount, consent, createdAt: Date.now() });
    if (!ctx.quiet) {
      this.addLog(ctx.employee, 'readback', readback, job.id, { pendingId: id, via: 'agent' });
      this.emit('pending', { employeeId: ctx.employee.id, pending: { id, readback, jobId: job.id } });
    }
    if (dropped.length) { also.not_saved = dropped; ctx.reask = dropped; }
    return { ok: true, ...also, pending_id: id, bike: tag, readback, say: (dropped.length ? `NOT saved (no yes heard): ${dropped.join('; ')}. After this one, ask about it again. ` : '') + (alsoSaved ? `First say the previous update was saved (${alsoSaved}) in 2-3 words. Then s` : 'S') + 'ay this back in a few words in the mechanic\'s language, ending with "sari-aa?" (Hindi: "theek hai?", English: "correct?"). Do not say the bike number. Wait for their answer before confirm_update.' };
  }

  confirm(ctx, pendingId) {
    const p = ctx.pending.get(pendingId);
    if (!p) return { ok: false, code: 'NO_PENDING', say: 'Nothing pending with that id. Propose the update again.' };
    if (Date.now() - p.createdAt > LIMITS.pendingTtlMs) { ctx.pending.delete(pendingId); return { ok: false, code: 'EXPIRED', say: 'That read-back expired. Read it back again.' }; }
    if (p.action.jobId !== ctx.activeJobId) { ctx.pending.delete(pendingId); return { ok: false, code: 'BIKE_CHANGED', say: 'The active bike changed. Propose again on the right bike.' }; }
    // Code-level read-back gate: the mechanic must answer after the read-back, and the answer must be a clear yes.
    if (ctx.lastUserInputAt <= p.createdAt) {
      this.addLog(ctx.employee, 'blocked', `confirm ${pendingId} before the mechanic answered`, p.action.jobId);
      return { ok: false, code: 'WAIT_FOR_YES', say: 'The mechanic has not answered the read-back yet. Wait for "sari" / yes.' };
    }
    const said = saidSince(ctx, p.createdAt);
    const verdict = this.strictYes ? yesOrNo(said) : 'yes';
    if (verdict !== 'yes') {
      this.addLog(ctx.employee, 'blocked', `confirm ${pendingId}: heard "${said}" – not a clear yes`, p.action.jobId);
      return verdict === 'no'
        ? { ok: false, code: 'MECHANIC_SAID_NO', say: `The mechanic said "${said}". Call cancel_update, or propose the corrected update.` }
        : { ok: false, code: 'NOT_A_CLEAR_YES', say: `Heard "${said}", not a clear yes. Ask once more: "sari-aa?"` };
    }
    ctx.pending.delete(pendingId);
    this.emit('pending', { employeeId: ctx.employee.id, pending: null });
    this.counters.humanSteps++;
    const job = this.jobById(p.action.jobId);
    if (p.batch) return this.applyFinish(ctx, job, p);
    if (p.manager) return this.applyManager(ctx, job, p);
    if (p.consent) return this.askCustomer(ctx, job, p);
    const r = this.apply(job, p.action, ctx.employee);
    if (r.undo) { ctx.undo.push(r.undo); ctx.undo = ctx.undo.slice(-20); }
    const reask = ctx.reask?.length ? ctx.reask : null;
    ctx.reask = null;
    return { ok: true, status: 'done', summary: r.summary, active_bike: this.vehicleById(job.vehicleId).number,
      ...(reask ? { say: `Saved. Then ask again about the earlier one that was NOT saved (no yes heard): ${reask.join('; ')}. Propose it again.` } : {}) };
  }

  cancel(ctx, pendingId) {
    // A read-back is cancelled by the mechanic's answer, not by the model second-guessing words said before it
    // ("oil maathiten, illa illa, air filter" → the "illa" was already handled by proposing the air filter).
    const p = ctx.pending.get(pendingId);
    if (p && ctx.lastUserInputAt <= p.createdAt) return { ok: false, code: 'NO_ANSWER_YET', say: 'The mechanic has not answered this read-back yet. Keep it and wait for their answer.' };
    const had = ctx.pending.delete(pendingId);
    if (had) { this.addLog(ctx.employee, 'cancelled', `Cancelled ${pendingId}`, ctx.activeJobId); this.emit('pending', { employeeId: ctx.employee.id, pending: null }); }
    return { ok: true, cancelled: had };
  }

  /** Apply a confirmed update. Returns a summary and how to reverse it. */
  apply(job, action, actor) {
    const now = Date.now();
    let summary = '';
    let undo = null;
    const part = action.sku ? this.partBySku(action.sku) : null;
    const newLine = (extra) => ({ id: `L${this.counters.line++}`, qty: action.qty, addedBy: actor.id, at: now, ...extra });

    switch (action.kind) {
      case 'activity_done':
      case 'activity_not_needed': {
        const a = job.activities.find((x) => x.id === action.activityId);
        const before = { status: a.status, doneBy: a.doneBy, doneAt: a.doneAt, note: a.note };
        Object.assign(a, action.kind === 'activity_done' ? { status: 'done', doneBy: actor.id, doneAt: now } : { status: 'not_needed', doneBy: actor.id, doneAt: now, note: action.note });
        summary = `${a.name} ${a.status === 'done' ? 'done' : 'marked not needed'}.`;
        undo = { jobId: job.id, label: summary, fn: () => Object.assign(a, before) };
        break;
      }
      case 'add_work': {
        const l = action.labourCode ? this.state.labour.find((x) => x.code === action.labourCode) : null;
        const a = this.newActivity(action.description, { source: 'found', labour: l, by: actor.id });
        job.activities.push(a);
        let line = null;
        if (part) {
          part.stock -= action.qty;
          job.issued[part.sku] = (job.issued[part.sku] || 0) + action.qty;
          line = newLine({ sku: part.sku, name: part.name, price: part.price, source: 'stock', extra: true });
          job.lines.push(line);
        }
        summary = `Extra work "${a.name}" added${part ? ` with ${part.name} (stock ${part.stock})` : ''}.`;
        undo = { jobId: job.id, label: summary, fn: () => {
          job.activities = job.activities.filter((x) => x.id !== a.id);
          if (line) { job.lines = job.lines.filter((x) => x.id !== line.id); part.stock += action.qty; job.issued[part.sku] -= action.qty; if (!job.issued[part.sku]) delete job.issued[part.sku]; }
        } };
        break;
      }
      case 'add_part': {
        part.stock -= action.qty;
        job.issued[part.sku] = (job.issued[part.sku] || 0) + action.qty;
        const line = newLine({ sku: part.sku, name: part.name, price: part.price, source: 'stock', extra: !!action.extra });
        job.lines.push(line);
        summary = `${action.qty} x ${part.name} added. Stock now ${part.stock}.`;
        undo = { jobId: job.id, label: summary, fn: () => { job.lines = job.lines.filter((x) => x.id !== line.id); part.stock += action.qty; job.issued[part.sku] -= action.qty; if (!job.issued[part.sku]) delete job.issued[part.sku]; } };
        break;
      }
      case 'bill_issued': {
        const line = newLine({ sku: part.sku, name: part.name, price: part.price, source: 'stock' });
        job.lines.push(line);
        summary = `${part.name} added to the bill.`;
        undo = { jobId: job.id, label: summary, fn: () => { job.lines = job.lines.filter((x) => x.id !== line.id); } };
        break;
      }
      case 'add_outside_part': {
        const line = newLine({ sku: null, name: action.name, price: action.price, source: 'outside', extra: !!action.extra });
        job.lines.push(line);
        summary = `Outside purchase ${action.name} ${rupees(action.price * action.qty)} added.`;
        undo = { jobId: job.id, label: summary, fn: () => { job.lines = job.lines.filter((x) => x.id !== line.id); } };
        break;
      }
      case 'add_expense': {
        const e = { id: `E${this.counters.exp++}`, description: action.description, amount: action.amount, addedBy: actor.id, at: now };
        job.expenses.push(e);
        summary = `Expense ${action.description} ${rupees(action.amount)} added.`;
        undo = { jobId: job.id, label: summary, fn: () => { job.expenses = job.expenses.filter((x) => x.id !== e.id); } };
        break;
      }
      case 'remove_part': {
        const line = job.lines.find((l) => l.id === action.lineId);
        const idx = job.lines.indexOf(line);
        job.lines.splice(idx, 1);
        const p = line.sku && line.source === 'stock' ? this.partBySku(line.sku) : null;
        if (p) { p.stock += line.qty; job.issued[p.sku] = Math.max(0, (job.issued[p.sku] || 0) - line.qty); if (!job.issued[p.sku]) delete job.issued[p.sku]; }
        summary = `${line.name} removed${p ? `, stock now ${p.stock}` : ''}.`;
        undo = { jobId: job.id, label: summary, fn: () => { job.lines.splice(idx, 0, line); if (p) { p.stock -= line.qty; job.issued[p.sku] = (job.issued[p.sku] || 0) + line.qty; } } };
        break;
      }
      case 'service_complete': {
        const prev = job.status;
        job.status = 'manager_review';
        job.completedBy = actor.id;
        job.completedAt = now;
        const v = this.vehicleById(job.vehicleId);
        this.notify({ role: 'manager', jobId: job.id, type: 'review', text: `${v.number} ${v.model} is ready for review (${rupees(billTotals(job, this.state.shop.gstPct).total)}), finished by ${actor.name}` });
        summary = 'Sent to the manager for review.';
        undo = { jobId: job.id, label: summary, fn: () => { if (job.status === 'manager_review') job.status = prev; } };
        break;
      }
    }
    if (['received', 'returned'].includes(job.status) && action.kind !== 'service_complete') job.status = 'in_service';
    this.counters.agentSteps++;
    this.addLog(actor, 'update', summary, job.id, { kind: action.kind, via: 'agent' });
    this.changed(job.id);
    return { summary, undo };
  }

  undo(ctx) {
    const u = ctx.undo.at(-1);
    if (!u) return { ok: false, say: 'Nothing of yours to undo.' };
    const job = this.jobById(u.jobId);
    if (!WORKABLE.includes(job.status) && job.status !== 'manager_review') return { ok: false, say: `That job is at "${STATUS_LABEL[job.status]}"; ask the manager.` };
    ctx.undo.pop();
    u.fn();
    this.addLog(ctx.employee, 'undo', `Undid: ${u.label}`, job.id);
    this.changed(job.id);
    return { ok: true, undone: u.label, bike: this.vehicleById(job.vehicleId).number };
  }

  // ---------- customer consent for extra work ----------
  askCustomer(ctx, job, p) {
    const v = this.vehicleById(job.vehicleId);
    const item = p.action.description || p.action.name || this.partBySku(p.action.sku)?.name || p.action.kind;
    const a = {
      id: `C${this.counters.approval++}`, jobId: job.id, action: { ...p.action, extra: true }, readback: p.readback, amount: p.amount,
      status: 'waiting', askedBy: ctx.employee.id, createdAt: Date.now(),
      message: customerMessage('consent', v.lang, { owner: v.owner, model: v.model, number: v.number, item, amount: p.amount, shop: this.state.shop.name }),
    };
    this.state.approvals.push(a);
    this.addLog(ctx.employee, 'consent_asked', `Customer approval asked: ${item} ${rupees(p.amount)}`, job.id);
    this.notify({ role: 'manager', jobId: job.id, type: 'consent', text: `${v.number}: customer approval needed for ${item} (${rupees(p.amount)}). Call ${v.owner} ${v.phone} if they have not answered.` });
    this.changed(job.id);
    return { ok: true, status: 'waiting_customer', say: `Customer approval request is on ${v.owner}'s link. Tell the mechanic to continue other work; you will get an EVENT when they answer.` };
  }

  /** Customer (through their link) or a manager (after a phone call) answers a consent request. */
  decideConsent(approvalId, approved, decidedBy) {
    const a = this.state.approvals.find((x) => x.id === approvalId);
    if (!a || a.status !== 'waiting') return { ok: false, error: 'Already answered.' };
    const job = this.jobById(a.jobId);
    a.status = approved ? 'approved' : 'declined';
    a.decidedAt = Date.now();
    a.decidedBy = decidedBy.id || 'customer';
    this.counters.humanSteps++;
    const who = decidedBy.role === 'manager' ? `${decidedBy.name} (customer said by phone)` : 'Customer';
    this.addLog(decidedBy.role ? decidedBy : { id: 'customer', name: 'Customer', role: 'customer' }, approved ? 'consent_approved' : 'consent_declined', `${who} ${approved ? 'approved' : 'declined'}: ${a.readback}`, job.id);
    let summary = '';
    if (approved && WORKABLE.includes(job.status)) {
      const asker = this.employee(a.askedBy);
      // Stock can change while waiting; re-check before taking it.
      const part = a.action.sku && a.action.kind !== 'add_outside_part' ? this.partBySku(a.action.sku) : null;
      if (part && part.stock < a.action.qty) summary = `but ${part.name} is now out of stock`;
      else summary = this.apply(job, a.action, this.publicEmployee(asker) || decidedBy).summary;
    }
    const mechs = Object.values(job.mechanics);
    const auto = mechs.length && mechs.every((m) => m.finishedAt) ? this.tryComplete(job, this.publicEmployee(this.employee(a.askedBy)) || decidedBy) : null;
    const text = `CUSTOMER ${approved ? 'APPROVED' : 'DECLINED'} for ${this.vehicleById(job.vehicleId).number}: ${a.readback}. ${approved ? summary : 'Nothing was changed.'}${auto?.ok ? ' All work is finished, so the job went to the manager.' : ''}`;
    this.notify({ employeeId: a.askedBy, jobId: job.id, type: 'consent_result', text });
    this.emit('agent-event', { employeeId: a.askedBy, text });
    this.changed(job.id);
    return { ok: true };
  }

  // ---------- manager ----------
  requireManager(actor) { return actor?.role === 'manager'; }

  review(jobId, decision, note, actor) {
    if (!this.requireManager(actor)) return { ok: false, error: 'Managers only.' };
    const job = this.jobById(jobId);
    if (!job) return { ok: false, error: 'No such job.' };
    if (job.status !== 'manager_review') return { ok: false, error: `Job is at "${STATUS_LABEL[job.status]}", not waiting for review.` };
    const v = this.vehicleById(job.vehicleId);
    if (decision === 'approve') {
      const waiting = this.state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting');
      if (waiting.length) return { ok: false, error: 'A customer approval is still waiting.' };
      job.status = 'approved';
    } else if (decision === 'return') {
      if (!clean(note)) return { ok: false, error: 'Say what needs to be fixed.' };
      job.status = 'returned';
      // The manager's note becomes work on the checklist, so the job cannot go back for review until it is resolved.
      job.activities.push(this.newActivity(`Manager: ${clean(note, 70)}`, { source: 'manager', labour: null, by: actor.id }));
      for (const m of Object.values(job.mechanics)) m.finishedAt = null;
      for (const id of Object.keys(job.mechanics)) {
        const text = `MANAGER RETURNED ${v.number}: ${clean(note, 300)}`;
        this.notify({ employeeId: id, jobId: job.id, type: 'returned', text });
        this.emit('agent-event', { employeeId: id, text });
      }
    } else return { ok: false, error: 'Unknown decision.' };
    job.reviews.push({ by: actor.id, decision, note: clean(note, 300), t: Date.now() });
    this.counters.humanSteps++;
    this.addLog(actor, decision === 'approve' ? 'approved' : 'returned', `${actor.name} ${decision === 'approve' ? 'approved' : 'returned'} ${job.id}${note ? `: ${clean(note, 300)}` : ''}`, job.id);
    this.changed(job.id);
    return { ok: true, job: this.jobView(job) };
  }

  /** Manager edits during review: labour amount, remove a line or expense, discount. */
  edit(jobId, change, actor) {
    if (!this.requireManager(actor)) return { ok: false, error: 'Managers only.' };
    const job = this.jobById(jobId);
    if (!job || !['manager_review', 'approved'].includes(job.status)) return { ok: false, error: 'Only jobs in review can be edited.' };
    let text = '';
    if (change.activityId && change.labourAmt !== undefined) {
      const a = job.activities.find((x) => x.id === change.activityId);
      const amt = Math.round(Number(change.labourAmt));
      if (!a || !(amt >= 0)) return { ok: false, error: 'Bad labour change.' };
      text = `Labour for ${a.name}: ${rupees(a.labourAmt)} → ${rupees(amt)}`;
      a.labourAmt = amt;
    } else if (change.removeLine) {
      const l = job.lines.find((x) => x.id === change.removeLine);
      if (!l) return { ok: false, error: 'No such line.' };
      job.lines = job.lines.filter((x) => x !== l);
      if (l.sku && l.source === 'stock') { const p = this.partBySku(l.sku); p.stock += l.qty; job.issued[l.sku] = Math.max(0, (job.issued[l.sku] || 0) - l.qty); if (!job.issued[l.sku]) delete job.issued[l.sku]; }
      text = `Removed ${l.qty} x ${l.name}`;
    } else if (change.removeExpense) {
      const e = job.expenses.find((x) => x.id === change.removeExpense);
      if (!e) return { ok: false, error: 'No such expense.' };
      job.expenses = job.expenses.filter((x) => x !== e);
      text = `Removed expense ${e.description}`;
    } else if (change.discountPct !== undefined) {
      const pct = Number(change.discountPct);
      if (!(pct >= 0 && pct <= 50)) return { ok: false, error: 'Discount must be 0–50%.' };
      job.discountPct = pct;
      text = `Discount ${pct}%`;
    } else return { ok: false, error: 'Nothing to change.' };
    if (job.status === 'approved') job.status = 'manager_review'; // any change re-opens review
    this.addLog(actor, 'edited', `${actor.name}: ${text}`, job.id);
    this.changed(job.id);
    return { ok: true, job: this.jobView(job) };
  }

  /** Manager releases the approved job to the customer. Only now does the customer see the final bill. */
  notifyCustomer(jobId, actor) {
    if (!this.requireManager(actor)) return { ok: false, error: 'Managers only.' };
    const job = this.jobById(jobId);
    if (!job) return { ok: false, error: 'No such job.' };
    if (job.status !== 'approved') return { ok: false, error: 'The manager must approve the job sheet before the customer is notified.' };
    const v = this.vehicleById(job.vehicleId);
    const t = billTotals(job, this.state.shop.gstPct);
    job.status = 'customer_notified';
    job.customer = { ...job.customer, notifiedAt: Date.now(), response: null, note: '', respondedAt: null,
      message: customerMessage('ready', v.lang, { owner: v.owner, model: v.model, number: v.number, total: t.total, shop: this.state.shop.name }) };
    this.counters.agentSteps++;
    this.addLog(actor, 'customer_notified', `Service summary and bill ${rupees(t.total)} released to ${v.owner}`, job.id);
    this.changed(job.id);
    return { ok: true, token: job.token, job: this.jobView(job) };
  }

  recordPayment(jobId, mode, ref, actor) {
    if (!['manager', 'reception'].includes(actor?.role)) return { ok: false, error: 'Reception or manager only.' };
    const job = this.jobById(jobId);
    if (!job || !['customer_notified', 'customer_confirmed'].includes(job.status)) return { ok: false, error: 'Payment is taken after the customer has been sent the bill.' };
    if (!PAYMENT_MODES.includes(mode)) return { ok: false, error: 'Payment mode must be cash, UPI or card.' };
    const v = this.vehicleById(job.vehicleId);
    const t = billTotals(job, this.state.shop.gstPct);
    job.payment = { mode, amount: t.total, ref: clean(ref, 40), by: actor.id, t: Date.now() };
    job.status = 'closed';
    job.closedAt = Date.now();
    const nextDue = new Date(Date.now() + 90 * 864e5).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    job.customer.thanks = customerMessage('closed', v.lang, { owner: v.owner, total: t.total, payment: mode.toUpperCase(), nextDue, shop: this.state.shop.name });
    this.addLog(actor, 'closed', `${rupees(t.total)} received by ${mode}; job closed`, job.id);
    this.changed(job.id);
    return { ok: true, job: this.jobView(job) };
  }

  /** Simulates the parts counter handing over a part on paper without billing it (leakage guard demo). */
  counterIssue(jobId, sku, actor) {
    const job = this.jobById(jobId);
    const part = this.partBySku(sku);
    if (!job || !part || part.stock < 1 || !WORKABLE.includes(job.status)) return { ok: false };
    part.stock -= 1;
    job.issued[sku] = (job.issued[sku] || 0) + 1;
    this.addLog(actor, 'counter_issue', `Parts counter issued 1 x ${part.name} to ${job.id} (not billed)`, job.id);
    this.changed(job.id);
    return { ok: true };
  }

  // ---------- customer link ----------
  customerView(token) {
    const job = this.jobByToken(token);
    if (!job) return null;
    if (!job.customer.openedAt) { job.customer.openedAt = Date.now(); this.changed(job.id); }
    const v = this.vehicleById(job.vehicleId);
    const released = ['customer_notified', 'customer_confirmed', 'closed'].includes(job.status);
    const t = billTotals(job, this.state.shop.gstPct);
    const shop = this.state.shop;
    return {
      shop: { name: shop.name, upiId: shop.upiId },
      job: { id: job.id, status: job.status, statusLabel: released ? STATUS_LABEL[job.status] : 'Being serviced', complaints: job.complaints, promisedAt: job.promisedAt },
      vehicle: { number: v.number, model: v.model, owner: v.owner, lang: v.lang },
      consents: this.state.approvals.filter((a) => a.jobId === job.id).map(({ id, status, message, amount, readback }) => ({ id, status, message, amount, readback })),
      // The final summary and bill appear only after the manager approved and released it.
      final: released ? {
        message: job.customer.message,
        work: job.activities.filter((a) => a.status === 'done').map((a) => ({ name: a.name, labour: a.labourAmt })),
        parts: job.lines.map((l) => ({ name: l.name, qty: l.qty, amount: l.price * l.qty })),
        expenses: job.expenses.map((e) => ({ name: e.description, amount: e.amount })),
        bill: t,
        upi: shop.upiId ? `upi://pay?pa=${encodeURIComponent(shop.upiId)}&pn=${encodeURIComponent(shop.name)}&am=${t.total}&cu=INR&tn=${encodeURIComponent(`${job.id} ${v.number}`)}` : null,
        response: job.customer.response, note: job.customer.note, paid: job.payment, thanks: job.customer.thanks || null,
        offer: job.customer.offer ? { pct: job.customer.offer.pct, saved: job.customer.offer.saved } : null,
      } : null,
    };
  }

  customerRespond(token, response, note) {
    const job = this.jobByToken(token);
    if (!job) return { ok: false, error: 'Link not found.' };
    if (!['customer_notified', 'customer_confirmed'].includes(job.status)) return { ok: false, error: 'Nothing to confirm yet.' };
    if (!['confirmed', 'query'].includes(response)) return { ok: false, error: 'Bad response.' };
    const v = this.vehicleById(job.vehicleId);
    if (response === 'query' && OFFER_RE.test(String(note || ''))) {
      const offer = this.customerOffer(job, clean(note, 300));
      if (offer) return offer;
    }
    job.customer = { ...job.customer, response, note: clean(note, 300), respondedAt: Date.now() };
    job.status = response === 'confirmed' ? 'customer_confirmed' : 'manager_review';
    this.counters.humanSteps++;
    const text = response === 'confirmed' ? `${v.owner} confirmed the bill for ${v.number}` : `${v.owner} has a question about ${v.number}: ${clean(note, 300) || '(no note)'}`;
    this.addLog({ id: 'customer', name: v.owner, role: 'customer' }, response === 'confirmed' ? 'customer_confirmed' : 'customer_query', text, job.id);
    this.notify({ role: 'manager', jobId: job.id, type: response === 'confirmed' ? 'customer_confirmed' : 'customer_query', text });
    this.changed(job.id);
    return { ok: true };
  }

  customerConsent(token, approvalId, approved) {
    const job = this.jobByToken(token);
    const a = this.state.approvals.find((x) => x.id === approvalId);
    if (!job || !a || a.jobId !== job.id) return { ok: false, error: 'Not found.' };
    return this.decideConsent(approvalId, approved, { id: 'customer', name: 'Customer' });
  }

  // ---------- lists ----------
  board() {
    const s = this.state;
    return {
      shop: s.shop,
      employees: s.employees.map((e) => this.publicEmployee(e)),
      parts: s.parts.map(({ sku, name, stock, price }) => ({ sku, name, stock, price })),
      models: s.models,
      labour: s.labour.map(({ code, name, rate }) => ({ code, name, rate })),
      jobs: s.jobs.map((j) => this.jobView(j)),
      automation: {
        agentSteps: this.counters.agentSteps, humanSteps: this.counters.humanSteps,
        rate: this.counters.agentSteps + this.counters.humanSteps ? Math.round(100 * this.counters.agentSteps / (this.counters.agentSteps + this.counters.humanSteps)) : 0,
      },
    };
  }

  history(jobId) { return this.log.filter((e) => e.jobId === jobId); }
}


installCapture(Shop);
