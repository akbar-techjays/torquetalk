// Hands-free capture. The mechanic talks while working; the agent notes each item silently (shown on screen, not
// saved). When the mechanic says they finished, everything is checked against the job sheet and the parts counter
// and read back ONCE; one spoken yes saves it all. When every mechanic on the bike has finished, the job goes to the
// manager by itself. Also: the spoken briefing, the manager's audit and decisions, and the customer's offer.
import { LIMITS, WORKABLE, STATUS_LABEL, billTotals, leakage, fits } from './rules.js';
import { rupees } from './messages.js';
import { yesOrNo, saidSince } from './shop.js';

const clean = (s, max = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const ITEM_KEYS = ['kind', 'activity', 'note', 'description', 'part', 'qty', 'price', 'amount', 'extra_work', 'allow_duplicate'];
const pick = (o = {}) => Object.fromEntries(ITEM_KEYS.filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== '').map((k) => [k, o[k]]));
// The store's messages talk about propose_update; in capture mode the agent notes instead.
const forCapture = (say = '') => String(say).replace(/propose_update|propose/g, 'note').replace(/\bpropose again\b/g, 'note again');

// "Offer", "discount", "konjam kammi pannunga", "kuraichu", "kam karo", "chhoot".
export const OFFER_RE = /\b(offer|discount|kammi|kuraich\w*|kuraiy\w*|kuraikk\w*|concession|reduce|less|kam kar\w*|chhoot|chhut|rebate)\b|கம்மி|குறை|डिस्काउंट|छूट|कम/i;
// The mechanic ending their work on a bike (not one item): "ellam mudinjiduchu", "sab ho gaya", "completed".
// A short "it's done" answer to "X mudinjiducha?": "mudinjiduchu", "aachu", "pannitten", "done", "ho gaya", "haan".
const DONE_RE = /mudinj|mudich|aach|pannit|panniten|maathit|maathin|done|complete|finish|ho gaya|kar diya|\b(haan|ha|yes|ok|okay|sari|aama|aamaa)\b/i;
export const FINISH_RE = /\b(ellam|ella|ellaame|all|sab|motham|full|velai|vandi)\b\W+(\w+\W+){0,2}(mudinj\w*|mudich\w*|complete\w*|finish\w*|over|aachu|ho gaya|khatam|done)|^\W*(mudinjiduchu|mudinjathu|mudinjidichu|completed|finished|that'?s all|avlo thaan|avlothaan|bas|ho gaya sab)\W*$/i;

const quietCtx = (employee, jobId, heard) => ({
  employee, activeJobId: jobId, utterances: heard ? [{ t: Date.now(), text: heard }] : [], lastUserInputAt: 0,
  pending: new Map(), undo: [], askedCandidates: null, quiet: true,
});

/** One note per thing: saying it twice, or correcting it, replaces the earlier note. */
function keyOf(a = {}, args = {}) {
  if (a.activityId) return `act:${a.activityId}`;
  if (a.kind === 'add_work') return `work:${String(a.description).toLowerCase()}`;
  if (a.sku) return `part:${a.sku}`;
  if (a.kind === 'add_outside_part') return `out:${String(a.name).toLowerCase()}`;
  if (a.kind === 'add_expense') return `exp:${String(a.description).toLowerCase()}`;
  if (a.lineId) return `rm:${a.lineId}`;
  return `${args.kind}:${String(args.activity || args.description || args.part || '').toLowerCase()}`;
}
const labelOf = (args) => [args.kind?.replace(/_/g, ' '), args.activity || args.description || args.part, args.amount || args.price ? rupees(args.amount || args.price) : ''].filter(Boolean).join(' ');

export function installCapture(Shop) {
  Object.assign(Shop.prototype, {
    /** Run the normal checks for one update without saving anything. */
    dryRun(job, employee, args, heard) {
      const ctx = quietCtx(employee, job.id, heard);
      const r = this.propose(ctx, { ...args });
      return { r, p: r.ok ? ctx.pending.get(r.pending_id) : null };
    },

    noteWork(ctx, items) {
      const job = this.activeJob(ctx);
      if (!job) return { ok: false, code: 'NO_ACTIVE_BIKE', say: 'No active bike. Ask which bike they are working on (this question is allowed).' };
      if (!WORKABLE.includes(job.status)) return { ok: false, code: 'LOCKED', say: `This job is at "${STATUS_LABEL[job.status]}".` };
      job.notes ??= [];
      const heard = ctx.utterances.at(-1)?.text || '';
      const noted = [];
      for (const raw of [].concat(items || []).slice(0, 8)) {
        const args = pick(raw);
        if (!args.kind || args.kind === 'service_complete') continue;
        const { r, p } = this.dryRun(job, ctx.employee, args, heard);
        const key = keyOf(p?.action, args);
        const prev = job.notes.find((n) => n.by === ctx.employee.id && n.state === 'noted' && n.key === key);
        this.counters.workNote = (this.counters.workNote || 0) + 1;
        const note = prev || { id: `W${this.counters.workNote}`, by: ctx.employee.id, t: Date.now(), state: 'noted' };
        Object.assign(note, {
          args, key, heard: clean(heard), activityId: p?.action.activityId || null, sku: p?.action.sku || null,
          label: r.ok ? r.readback : labelOf(args), problem: r.ok ? null : r.code, customer: !!p?.consent, t: Date.now(),
        });
        if (!prev) job.notes.push(note);
        noted.push(note.label + (note.problem ? ' (to check)' : ''));
      }
      if (!noted.length) return { ok: false, code: 'NOTHING', say: 'Nothing to note. Say nothing.' };
      this.addLog(ctx.employee, 'noted', `Noted: ${noted.join('; ')}`, job.id, { via: 'agent' });
      this.changed(job.id);
      return { ok: true, noted, say: 'Noted on screen. Say NOTHING and keep listening.' };
    },

    removeNote(ctx, what) {
      const job = this.activeJob(ctx);
      const mine = (job?.notes || []).filter((n) => n.by === ctx.employee.id && n.state === 'noted');
      if (!mine.length) return { ok: false, say: 'There are no notes to remove.' };
      const words = String(what || '').toLowerCase().split(/\W+/).filter((w) => w.length > 2 && !['last', 'note', 'remove', 'the'].includes(w));
      const score = (n) => words.filter((w) => `${n.label} ${JSON.stringify(n.args)}`.toLowerCase().includes(w)).length;
      const best = words.length ? [...mine].reverse().sort((a, b) => score(b) - score(a))[0] : mine.at(-1);
      if (words.length && !score(best)) return { ok: false, say: `No note matches "${what}". Notes: ${mine.map((n) => n.label).join('; ')}` };
      job.notes = job.notes.filter((n) => n !== best);
      this.addLog(ctx.employee, 'note_removed', `Removed note: ${best.label}`, job.id);
      this.changed(job.id);
      return { ok: true, removed: best.label, say: 'Removed on screen. Say nothing.' };
    },

    /** Mechanics on the bike who have not said they finished. */
    stillWorking(job, exceptId) {
      return Object.entries(job.mechanics).filter(([id, m]) => id !== exceptId && !m.finishedAt).map(([id]) => this.employee(id)?.name || id);
    },

    /** A mechanic who only looked at a bike (no notes, nothing saved) is not counted as working on it. */
    releaseIfIdle(job, employeeId) {
      const m = job.mechanics[employeeId];
      if (!m || m.finishedAt) return;
      const did = (job.notes || []).some((n) => n.by === employeeId) || job.lines.some((l) => l.addedBy === employeeId)
        || job.activities.some((a) => a.doneBy === employeeId || a.addedBy === employeeId) || job.expenses.some((e) => e.addedBy === employeeId);
      if (!did) delete job.mechanics[employeeId];
    },

    /** "Mudinjiduchu": check this mechanic's notes, ask what is unclear, or read everything back once. */
    finishWork(ctx) {
      const job = this.activeJob(ctx);
      if (!job) return { ok: false, code: 'NO_ACTIVE_BIKE', say: 'No active bike. Ask which bike they finished.' };
      if (!WORKABLE.includes(job.status)) return { ok: false, code: 'LOCKED', say: `This job is at "${STATUS_LABEL[job.status]}".` };
      const me = ctx.employee.id;
      job.notes ??= [];
      // "Sari" to the read-back, but the model checked again instead of saving: the yes counts.
      for (const p of ctx.pending.values()) {
        if (p.batch && p.action.jobId === job.id && ctx.lastUserInputAt > p.createdAt && yesOrNo(saidSince(ctx, p.createdAt)) === 'yes') return this.confirm(ctx, p.id);
      }
      // The agent asked "X mudinjiducha?" and the mechanic answered "mudinjiduchu" / "ellam mudinjiduchu", but the
      // model called finish_work again without noting it: the answer counts, so the same question is not asked again.
      const ask = ctx.finishAsk;
      let repeatNote = '';
      if (ask?.jobId === job.id && ctx.lastUserInputAt > ask.at && !job.notes.some((n) => n.by === me && n.t > ask.at)) {
        const said = saidSince(ctx, ask.at);
        const open0 = ask.activityIds.map((id) => job.activities.find((a) => a.id === id && a.status === 'pending')).filter(Boolean);
        if (open0.length && DONE_RE.test(said) && yesOrNo(said) !== 'no') {
          const words = said.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
          const named = open0.filter((a) => words.some((w) => a.name.toLowerCase().includes(w)));
          const all = /\b(ellam|ella|ellaame|all|sab|everything|motham|rendum|moonum)\b/i.test(said);
          const done = named.length ? named : all || open0.length === 1 ? open0 : [open0[0]];
          this.noteWork(ctx, done.map((a) => ({ kind: 'activity_done', activity: a.name })));
          this.addLog(ctx.employee, 'finish_answer', `"${clean(said, 80)}" taken as done: ${done.map((a) => a.name).join(', ')}`, job.id, { via: 'agent' });
        } else if (said) repeatNote = ` They already answered "${clean(said, 120)}". If that answers a question, note it with note_work and do NOT ask it again.`;
      }
      ctx.finishAsk = null;
      const mine = job.notes.filter((n) => n.by === me && n.state === 'noted');
      const checked = mine.map((n) => ({ n, ...this.dryRun(job, ctx.employee, n.args, n.heard) }));
      const questions = checked.filter((x) => !x.r.ok).map((x) => `${x.n.label}: ${forCapture(x.r.say)}`);
      const others = this.stillWorking(job, me);
      const covered = new Set(job.notes.filter((n) => n.state === 'noted').map((n) => n.activityId).filter(Boolean));
      const open = job.activities.filter((a) => a.status === 'pending' && !covered.has(a.id));
      // With nobody else on the bike, every complaint must be answered and every part from the counter billed.
      const askedActs = [];
      if (!others.length) {
        for (const a of open) askedActs.push(a.id);
        for (const a of open) questions.push(`"${a.name}" is still pending: ask if it was done, or why it is not needed`);
        const noted = new Set(mine.map((n) => n.sku).filter(Boolean));
        const unbilled = leakage(job, this.state.parts).filter((m) => !noted.has(m.sku));
        if (unbilled.length) questions.push(`Taken from the parts counter but not on the bill: ${unbilled.map((m) => `${m.qty} x ${m.name}`).join(', ')}. Ask if it was fitted (note add_part) or given back`);
      }
      if (questions.length) {
        this.addLog(ctx.employee, 'finish_check', `Before saving, asked: ${questions.join(' | ')}`, job.id, { via: 'agent' });
        this.changed(job.id);
        ctx.finishAsk = { jobId: job.id, at: Date.now(), activityIds: askedActs };
        return { ok: false, code: 'QUESTIONS', questions, say: `Nothing is saved yet. Ask these ONE AT A TIME, short, in their language. After each answer call note_work FIRST (done → activity_done, not needed → activity_not_needed with the reason), then finish_work again. Never ask the same question twice.${repeatNote}` };
      }
      const ok = checked.map((x) => x);
      const extra = ok.filter((x) => x.p.consent).reduce((s, x) => s + x.p.amount, 0);
      const now = ok.filter((x) => !x.p.consent).reduce((s, x) => s + (x.p.amount || 0), 0);
      const lines = ok.map((x) => x.r.readback);
      const tail = others.length ? `${others.join(', ')} still working on it` : 'then the job goes to the manager';
      const readback = `${lines.length ? lines.join('; ') : 'Nothing new from you'}. ${tail}`;
      for (const [id, p] of ctx.pending) if (p.action.jobId === job.id) ctx.pending.delete(id);
      const id = `P${this.counters.pending++}`;
      ctx.pending.set(id, { id, batch: true, noteIds: mine.map((n) => n.id), action: { kind: 'finish', jobId: job.id }, readback, amount: now, consent: false, createdAt: Date.now() });
      this.addLog(ctx.employee, 'readback', readback, job.id, { pendingId: id, via: 'agent' });
      this.emit('pending', { employeeId: ctx.employee.id, pending: { id, readback, jobId: job.id } });
      return {
        ok: true, pending_id: id, readback, items: lines.length, adds: rupees(now), ...(extra ? { needs_customer_ok: rupees(extra) } : {}),
        say: 'Read this back ONCE in 1-3 short sentences in their language (amounts as plain numbers), ending "sari-aa?" (Hindi "theek hai?", English "correct?"). Wait for a clear yes, then confirm_update.',
      };
    },

    /** One note → the normal update (or a customer approval request for extra work). */
    applyNote(job, employee, n) {
      const { r, p } = this.dryRun(job, employee, n.args, n.heard);
      if (!r.ok) { n.state = 'noted'; n.problem = r.code; return { ok: false, label: n.label, say: forCapture(r.say) }; }
      if (p.consent) {
        this.askCustomer(quietCtx(employee, job.id), job, p);
        n.state = 'asked';
        return { ok: true, asked: true, label: p.readback };
      }
      const a = this.apply(job, p.action, employee);
      n.state = 'saved';
      return { ok: true, summary: a.summary, undo: a.undo };
    },

    /** The mechanic tapped "Ask customer now" on a noted extra job: the approval goes out at once. */
    askNow(jobId, noteId, actor) {
      const job = this.jobById(jobId);
      const n = job?.notes?.find((x) => x.id === noteId && x.state === 'noted');
      if (!n || !n.customer) return { ok: false, error: 'Nothing to ask the customer.' };
      if (!WORKABLE.includes(job.status)) return { ok: false, error: `Job is at "${STATUS_LABEL[job.status]}".` };
      this.counters.humanSteps++;
      const r = this.applyNote(job, actor, n);
      this.changed(job.id);
      return r.ok ? { ok: true } : { ok: false, error: r.say };
    },

    applyFinish(ctx, job, p) {
      const saved = [];
      const asked = [];
      const failed = [];
      for (const id of p.noteIds) {
        const n = job.notes.find((x) => x.id === id);
        if (!n || n.state !== 'noted') continue;
        const r = this.applyNote(job, ctx.employee, n);
        if (r.undo) { ctx.undo.push(r.undo); ctx.undo = ctx.undo.slice(-20); }
        (r.asked ? asked : r.ok ? saved : failed).push(r.asked ? r.label : r.ok ? r.summary : `${r.label}: ${r.say}`);
      }
      const m = job.mechanics[ctx.employee.id] || { since: Date.now() };
      job.mechanics[ctx.employee.id] = { ...m, last: Date.now(), finishedAt: failed.length ? null : Date.now() };
      this.addLog(ctx.employee, 'mechanic_finished', `${ctx.employee.name} finished on ${this.vehicleById(job.vehicleId).number}: ${saved.length} saved${asked.length ? `, ${asked.length} sent to the customer` : ''}`, job.id, { via: 'agent' });
      const done = failed.length ? { ok: false, waiting: [] } : this.tryComplete(job, ctx.employee);
      this.changed(job.id);
      const say = failed.length
        ? `Some items could not be saved: ${failed.join('; ')}. Ask about them, note the answer, then call finish_work again.`
        : done.ok ? 'Say in one short sentence: saved, and the job went to the manager.'
          : `Say in one short sentence: saved; the job waits for ${done.waiting.join(', ')}.`;
      return { ok: true, status: 'done', summary: saved.join(' '), customer_asked: asked, sent_to_manager: !!done.ok, waiting: done.waiting, say };
    },

    /** Every mechanic finished and nothing open → manager review, without anyone pressing a button. */
    tryComplete(job, actor) {
      if (!WORKABLE.includes(job.status)) return { ok: false, waiting: [] };
      const waiting = [];
      const working = this.stillWorking(job);
      if (working.length) waiting.push(`${working.join(', ')} (still working)`);
      const pending = job.activities.filter((a) => a.status === 'pending');
      if (pending.length) waiting.push(`pending work: ${pending.map((a) => a.name).join(', ')}`);
      const consent = this.state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting');
      if (consent.length) waiting.push('the customer\'s approval');
      const unbilled = leakage(job, this.state.parts);
      if (unbilled.length) waiting.push(`unbilled counter parts: ${unbilled.map((m) => m.name).join(', ')}`);
      if (waiting.length) return { ok: false, waiting };
      this.apply(job, { kind: 'service_complete', jobId: job.id, qty: 1 }, actor);
      return { ok: true, waiting: [] };
    },

    /** What the mechanic hears on ▶: the work, what the customer was told, parts to take, history. */
    briefing(job, forId) {
      const v = this.vehicleById(job.vehicleId);
      const name = (id) => this.employee(id)?.name || id;
      const pend = job.activities.filter((a) => a.status === 'pending');
      const done = job.activities.filter((a) => a.status !== 'pending');
      const parts = this.state.parts.filter((p) => fits(p, v.model) && p.stock > 0);
      const take = [];
      for (const a of pend) {
        const t = a.name.toLowerCase();
        if (a.labourCode === 'GEN-SERVICE') take.push(...parts.filter((p) => /^(OIL-10W|OIL-FLT)/.test(p.sku)).map((p) => p.name));
        const hit = parts.find((p) => [p.name, ...(p.aliases || [])].some((n) => n.includes(' ') && t.includes(n.toLowerCase())))
          || parts.find((p) => [p.name, ...(p.aliases || [])].filter((n) => n.split(' ').filter((w) => w.length > 3 && t.includes(w.toLowerCase())).length >= 2).length);
        if (hit) take.push(hit.name);
      }
      const prevJob = this.state.jobs.filter((j) => j.vehicleId === v.id && j.id !== job.id && j.status === 'closed').at(-1);
      const notes = (job.notes || []).filter((n) => n.state === 'noted' && n.by !== forId);
      const ret = job.status === 'returned' ? job.reviews.at(-1) : null;
      const out = [
        `${v.number}, ${v.model}, owner ${v.owner}.`,
        ret ? `The manager sent it back: ${ret.note}.` : '',
        pend.length ? `To do: ${pend.map((a) => a.name).join(', ')}.` : 'All work on the sheet is done.',
        done.length ? `Already done: ${done.map((a) => `${a.name} by ${name(a.doneBy)}`).join(', ')}.` : '',
        job.estimate ? `Customer was told about ${rupees(job.estimate)}.` : '',
        job.promisedAt ? `Promised ${job.promisedAt}.` : '',
        take.length ? `Parts you may need, in stock: ${[...new Set(take)].join(', ')}.` : '',
        notes.length ? `${[...new Set(notes.map((n) => name(n.by)))].join(', ')} noted: ${notes.map((n) => n.label).join('; ')}.` : '',
        this.state.approvals.some((a) => a.jobId === job.id && a.status === 'waiting') ? 'A customer approval is still waiting.' : '',
        prevJob ? `Last visit: ${prevJob.activities.filter((a) => a.status === 'done').map((a) => a.name).join(', ') || 'service'}.` : '',
      ];
      return out.filter(Boolean).join(' ');
    },

    // ---------- manager ----------
    /** Everything the manager may ask about one job, plus what looks wrong. Facts only, from the records. */
    audit(job) {
      const v = this.vehicleById(job.vehicleId);
      const name = (id) => this.employee(id)?.name || id;
      const t = billTotals(job, this.state.shop.gstPct);
      const approvals = this.state.approvals.filter((a) => a.jobId === job.id);
      const tm = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
      const flags = [];
      const unbilled = leakage(job, this.state.parts);
      if (unbilled.length) flags.push(`Taken from the parts counter but not on the bill: ${unbilled.map((m) => `${m.qty} x ${m.name} (${rupees(m.value)})`).join(', ')}`);
      for (const a of job.activities) {
        if (a.status === 'not_needed' && clean(a.note).length < 6) flags.push(`"${a.name}" marked not needed with no real reason`);
        if (a.status === 'pending') flags.push(`"${a.name}" is still pending`);
        if (a.status === 'done' && a.source === 'customer' && !a.labourAmt && !job.lines.some((l) => a.name.toLowerCase().split(/\W+/).some((w) => w.length > 3 && l.name.toLowerCase().includes(w)))) {
          flags.push(`"${a.name}" marked done with no labour or part billed`);
        }
      }
      const extraNoOk = job.activities.filter((a) => a.source === 'found' && !approvals.some((x) => x.status === 'approved' && String(x.readback).toLowerCase().includes(a.name.toLowerCase())));
      if (extraNoOk.length) flags.push(`Extra work without a recorded customer approval: ${extraNoOk.map((a) => a.name).join(', ')}`);
      if (approvals.some((a) => a.status === 'waiting')) flags.push('A customer approval is still waiting');
      const outside = job.lines.filter((l) => l.source === 'outside');
      if (outside.length && !job.photos.some((p) => p.kind === 'receipt')) flags.push(`Outside purchase with no receipt photo: ${outside.map((l) => `${l.name} ${rupees(l.price * l.qty)}`).join(', ')}`);
      if (job.estimate && t.total > job.estimate * 1.1) flags.push(`Bill ${rupees(t.total)} is ${Math.round(100 * (t.total / job.estimate - 1))}% over the ${rupees(job.estimate)} estimate told to the customer`);
      const big = job.expenses.filter((e) => e.amount >= 500);
      if (big.length) flags.push(`Large expense: ${big.map((e) => `${e.description} ${rupees(e.amount)}`).join(', ')}`);
      if (job.customer?.response === 'query') flags.push(`Customer asked: ${job.customer.note || '(no note)'}`);
      return {
        job_id: job.id, vehicle: v.number, model: v.model, owner: v.owner, phone: v.phone, status: STATUS_LABEL[job.status],
        complaints: job.complaints, estimate_told: job.estimate ? rupees(job.estimate) : null, promised: job.promisedAt,
        work: job.activities.map((a) => `${a.name} [${a.source === 'found' ? 'extra' : a.source}]: ${a.status === 'done' ? `done by ${name(a.doneBy)} at ${tm(a.doneAt)}` : a.status === 'not_needed' ? `not needed – ${a.note} (${name(a.doneBy)})` : 'PENDING'}${a.labourAmt ? `, labour ${rupees(a.labourAmt)}` : ''}`),
        parts: job.lines.map((l) => `${l.qty} x ${l.name} ${rupees(l.price * l.qty)} ${l.source === 'outside' ? 'bought outside' : 'from stock'}${l.extra ? ' (extra work)' : ''} by ${name(l.addedBy)}`),
        counter_issued: Object.entries(job.issued || {}).map(([sku, q]) => `${q} x ${this.partBySku(sku)?.name || sku}`),
        expenses: job.expenses.map((e) => `${e.description} ${rupees(e.amount)} by ${name(e.addedBy)}`),
        customer_approvals: approvals.map((a) => `${a.readback}: ${a.status}`),
        mechanics: Object.entries(job.mechanics).map(([id, m]) => `${name(id)}${m.finishedAt ? ` finished ${tm(m.finishedAt)}` : ' still working'}`),
        mechanic_words: (job.notes || []).slice(-12).map((n) => `${name(n.by)} said "${n.heard}" → ${n.label} (${n.state})`),
        time_taken_min: job.completedAt ? Math.round((job.completedAt - job.createdAt) / 60000) : null,
        bill: { parts: rupees(t.parts), labour: rupees(t.labour), expenses: rupees(t.expenses), discount: `${t.discountPct}% ${rupees(t.discount)}`, gst: rupees(t.gst), total: rupees(t.total) },
        offer_limit_pct: this.offerLimit(job),
        flags,
      };
    },

    /** Spoken summary when the manager opens a job. */
    managerBrief(job) {
      const a = this.audit(job);
      return `${a.vehicle} ${a.model}, ${a.owner}, ${a.status}, total ${a.bill.total}. ${a.flags.length ? `${a.flags.length} thing${a.flags.length > 1 ? 's' : ''} to check: ${a.flags.join('. ')}.` : 'Everything matches the job sheet and the parts counter.'}`;
    },

    openForReview(ctx, query) {
      const q = String(query || '').trim();
      let job = this.jobById(q.toUpperCase());
      if (!job) {
        const r = this.lookupVehicle(q);
        let vid = r.vehicle_id || r.similar?.vehicle_id;
        if (r.status === 'ambiguous') {
          // The exact plate said, or the only look-alike that has a job in the shop, settles it.
          const flat = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
          const withJob = r.candidates.filter((c) => this.state.jobs.some((j) => j.vehicleId === c.vehicle_id && j.status !== 'closed'));
          vid = r.candidates.find((c) => c.number === flat)?.vehicle_id || (withJob.length === 1 ? withJob[0].vehicle_id : null);
        }
        if (r.status === 'ambiguous' && !vid) return { ok: false, status: 'ambiguous', say: `Ask: "${r.candidates.map((c) => `${c.number} (${c.model})`).join(' or ')}?"` };
        job = vid ? [...this.state.jobs].reverse().find((j) => j.vehicleId === vid) : null;
      }
      if (!job) {
        const review = this.state.jobs.filter((j) => j.status === 'manager_review').map((j) => this.vehicleById(j.vehicleId).number);
        return { ok: false, say: `No job found for "${q}". Waiting for review: ${review.join(', ') || 'none'}.` };
      }
      ctx.activeJobId = job.id;
      this.emit('context', { employeeId: ctx.employee.id, jobId: job.id });
      return { ok: true, ...this.audit(job), say: 'Start with the flags, one short sentence each. If none, say it all matches.' };
    },

    reviewJob(ctx) {
      const job = this.activeJob(ctx);
      if (!job) return { ok: false, say: 'No job open. Ask which bike.' };
      return { ok: true, ...this.audit(job) };
    },

    /** Manager decisions go through the same read-back + spoken yes as the mechanics' updates. */
    proposeManager(ctx, kind, args = {}) {
      if (ctx.employee.role !== 'manager') return { ok: false, say: 'Managers only.' };
      const job = this.activeJob(ctx);
      if (!job) return { ok: false, say: 'No job open. Ask which bike.' };
      const v = this.vehicleById(job.vehicleId);
      const t = billTotals(job, this.state.shop.gstPct);
      let readback;
      const action = { kind, jobId: job.id };
      if (kind === 'approve') {
        if (!['manager_review', 'approved'].includes(job.status)) return { ok: false, say: `It is at "${STATUS_LABEL[job.status]}", not waiting for review.` };
        if (this.state.approvals.some((a) => a.jobId === job.id && a.status === 'waiting')) return { ok: false, say: 'A customer approval is still waiting; it cannot be approved yet.' };
        readback = `Approve ${v.number} and send the bill of ${rupees(t.total)} to ${v.owner}`;
      } else if (kind === 'return') {
        if (job.status !== 'manager_review') return { ok: false, say: `It is at "${STATUS_LABEL[job.status]}".` };
        action.note = clean(args.note, 300);
        if (!action.note) return { ok: false, say: 'Ask what the mechanic must fix.' };
        readback = `Send ${v.number} back to the mechanics: ${action.note}`;
      } else if (kind === 'discount') {
        const pct = Number(args.pct);
        if (!(pct >= 0 && pct <= 50)) return { ok: false, say: 'Discount must be 0 to 50 percent.' };
        if (!['manager_review', 'approved'].includes(job.status)) return { ok: false, say: 'Discount can be changed only during review.' };
        action.pct = pct;
        readback = `Discount ${pct}% on ${v.number}: total ${rupees(billTotals({ ...job, discountPct: pct }, this.state.shop.gstPct).total)}`;
      } else if (kind === 'offer_limit') {
        const pct = Number(args.pct);
        if (!(pct >= 0 && pct <= 20)) return { ok: false, say: 'Offer limit must be 0 to 20 percent.' };
        action.pct = pct;
        readback = `If ${v.owner} asks for an offer, give up to ${pct}% without asking you`;
      } else return { ok: false, say: 'Unknown decision.' };
      for (const id of ctx.pending.keys()) ctx.pending.delete(id);
      const id = `P${this.counters.pending++}`;
      ctx.pending.set(id, { id, manager: true, action, readback, amount: 0, consent: false, createdAt: Date.now() });
      this.addLog(ctx.employee, 'readback', readback, job.id, { pendingId: id, via: 'agent' });
      this.emit('pending', { employeeId: ctx.employee.id, pending: { id, readback, jobId: job.id } });
      return { ok: true, pending_id: id, readback, say: 'Read this back in one sentence ending "sari-aa?". After a clear yes, confirm_update.' };
    },

    applyManager(ctx, job, p) {
      const a = p.action;
      let r;
      let summary;
      if (a.kind === 'approve') {
        if (job.status === 'manager_review') { r = this.review(job.id, 'approve', '', ctx.employee); if (!r.ok) return { ok: false, say: r.error }; }
        r = this.notifyCustomer(job.id, ctx.employee);
        if (!r.ok) return { ok: false, say: r.error };
        summary = 'Approved; the bill is on the customer\'s link.';
      } else if (a.kind === 'return') {
        r = this.review(job.id, 'return', a.note, ctx.employee);
        if (!r.ok) return { ok: false, say: r.error };
        summary = 'Sent back to the mechanics.';
      } else if (a.kind === 'discount') {
        r = this.edit(job.id, { discountPct: a.pct }, ctx.employee);
        if (!r.ok) return { ok: false, say: r.error };
        summary = `Discount ${a.pct}% set.`;
      } else if (a.kind === 'offer_limit') {
        job.offerLimitPct = a.pct;
        this.addLog(ctx.employee, 'edited', `${ctx.employee.name}: customer offer limit ${a.pct}%`, job.id);
        this.changed(job.id);
        summary = `Offer limit ${a.pct}% set.`;
      }
      return { ok: true, status: 'done', summary };
    },

    // ---------- customer ----------
    offerLimit(job) { return job.offerLimitPct ?? Number(process.env.OFFER_LIMIT_PCT ?? LIMITS.maxDiscountPctWithoutManager); },

    /** Customer asked for an offer: give up to the manager's limit at once; anything more goes to the manager. */
    customerOffer(job, note) {
      const v = this.vehicleById(job.vehicleId);
      const limit = this.offerLimit(job);
      if (!(limit > (job.discountPct || 0))) return null; // nothing more to give: the manager decides
      const before = billTotals(job, this.state.shop.gstPct).total;
      job.discountPct = limit;
      const after = billTotals(job, this.state.shop.gstPct).total;
      job.customer = { ...job.customer, offer: { pct: limit, saved: before - after, at: Date.now(), note } };
      this.counters.agentSteps++;
      this.addLog({ id: 'customer', name: v.owner, role: 'customer' }, 'offer_given', `${v.owner} asked "${note}": ${limit}% offer applied by the agent (limit set by the manager), ${rupees(before)} → ${rupees(after)}`, job.id, { via: 'agent' });
      this.notify({ role: 'manager', jobId: job.id, type: 'offer', text: `${v.number}: ${v.owner} asked for an offer; ${limit}% (${rupees(before - after)}) given automatically` });
      this.changed(job.id);
      return { ok: true, offer: { pct: limit, saved: before - after, total: after } };
    },
  });
}
