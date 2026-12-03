// Workflow visibility: one feed of what each agent heard, which actions it took (and which the rules blocked),
// what it said back and how fast, plus every step where a person stepped in (customer, manager, counter).
// Also keeps the AI cost per job, so the demo can show unit economics next to the work.
import { EventEmitter } from 'node:events';

const HUMAN = {
  job_created: { icon: '🧾', label: 'Job sheet created' },
  consent_asked: { icon: '⏳', label: 'Waiting for the customer' },
  consent_approved: { icon: '👍', label: 'Customer approved' },
  consent_declined: { icon: '✋', label: 'Customer declined' },
  approved: { icon: '✅', label: 'Manager approved' },
  returned: { icon: '↩', label: 'Manager returned the job' },
  edited: { icon: '✎', label: 'Manager edited' },
  customer_notified: { icon: '📲', label: 'Bill released to the customer' },
  customer_confirmed: { icon: '🙂', label: 'Customer confirmed' },
  customer_query: { icon: '❓', label: 'Customer has a question' },
  closed: { icon: '💰', label: 'Paid and closed' },
  counter_issue: { icon: '📦', label: 'Parts counter issued a part' },
};
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

export class Activity extends EventEmitter {
  constructor(shop) {
    super();
    this.shop = shop;
    this.feed = [];
    this.seq = 0;
    this.open = new Map(); // employeeId -> turn being built
    this.serverMs = [];
    this.perceivedMs = [];
    this.costClosed = 0; // cost of Live sessions already closed
    this.sessions = new Map(); // employeeId -> live session, for running cost
    this.costByJob = new Map(); // jobId -> ₹ ; '_intake:<receptionId>' until the job sheet exists
    this.lastCost = new Map(); // employeeId -> session cost already attributed
    shop.on('log', (e) => this.onLog(e));
  }

  /** Called for every Live session the server starts; its cost counts until it closes. */
  track(employee, live, agent) {
    const prev = this.sessions.get(employee.id);
    if (prev && prev.live !== live) this.costClosed += prev.live.summary().costInr;
    this.sessions.set(employee.id, { live, agent, employee });
    this.lastCost.set(employee.id, 0);
    live.on('transcript', (t) => (t.who === 'user' ? this.heard(employee, t.text) : this.replied(employee, t.text)));
    live.on('tool', (t) => this.tool(employee, t));
    // Server reply time: from the last thing heard to the first audio of the answer.
    live.on('audio', () => {
      const o = this.open.get(employee.id);
      if (o && o.heardAt && o.serverMs == null) { o.serverMs = Date.now() - o.heardAt; this.serverMs.push(o.serverMs); }
    });
  }

  turn(employee) {
    let o = this.open.get(employee.id);
    if (!o) {
      o = { kind: 'turn', id: ++this.seq, t: Date.now(), who: { id: employee.id, name: employee.name, role: employee.role }, said: '', tools: [], reply: '', serverMs: null, perceivedMs: null, jobId: null };
      this.open.set(employee.id, o);
    }
    clearTimeout(o.timer);
    o.timer = setTimeout(() => this.finish(employee.id), 2500);
    return o;
  }

  heard(employee, text) {
    const cur = this.open.get(employee.id);
    if (cur && (cur.reply || cur.tools.length)) this.finish(employee.id); // a new thing said after the agent answered
    const o = this.turn(employee);
    o.said += text;
    o.heardAt = Date.now();
  }

  replied(employee, text) { this.turn(employee).reply += text; }

  tool(employee, t) {
    const r = t.result || {};
    const o = this.turn(employee);
    o.tools.push({ name: t.name, ok: r.ok !== false, code: r.code || (r.status === 'ambiguous' ? 'AMBIGUOUS' : null), summary: t.summary, ms: t.ms });
  }

  /** Reply time as the user felt it (end of their speech to the first sound), reported by their screen. */
  perceived(employee, ms) {
    if (!(ms > 0 && ms < 15000)) return;
    this.perceivedMs.push(ms);
    const o = this.open.get(employee.id) || [...this.feed].reverse().find((x) => x.kind === 'turn' && x.who.id === employee.id);
    if (o && o.perceivedMs == null) { o.perceivedMs = ms; if (!this.open.has(employee.id)) this.emit('item', this.view(o)); }
  }

  finish(id) {
    const o = this.open.get(id);
    if (!o) return;
    clearTimeout(o.timer);
    this.open.delete(id);
    delete o.timer;
    o.said = o.said.trim();
    o.reply = o.reply.trim();
    if (!o.said && !o.tools.length && !o.reply) return;
    // Cost of this turn goes to the bike the agent was working on.
    const s = this.sessions.get(id);
    if (s) {
      const now = s.live.summary().costInr;
      const delta = Math.max(0, now - (this.lastCost.get(id) || 0));
      this.lastCost.set(id, now);
      o.jobId = s.agent?.ctx.activeJobId || null;
      const key = o.jobId || (s.employee.role === 'reception' ? `_intake:${id}` : '_other');
      this.costByJob.set(key, (this.costByJob.get(key) || 0) + delta);
      o.costInr = Number(delta.toFixed(2));
    }
    this.push(o);
  }

  onLog(e) {
    const h = HUMAN[e.type];
    if (!h) return;
    if (e.type === 'job_created') {
      // Intake talk becomes part of the new job's cost.
      const k = `_intake:${e.by}`;
      if (this.costByJob.has(k)) { this.costByJob.set(e.jobId, (this.costByJob.get(e.jobId) || 0) + this.costByJob.get(k)); this.costByJob.delete(k); }
    }
    this.push({ kind: 'human', id: ++this.seq, t: e.t, type: e.type, icon: h.icon, label: h.label, text: String(e.text).replace(/\.?\s*Customer approval will be asked first\.?/, ''), who: { id: e.by, name: e.byName, role: e.role }, jobId: e.jobId || null });
  }

  push(item) {
    this.feed.push(item);
    if (this.feed.length > 400) this.feed.shift();
    this.emit('item', this.view(item));
  }

  view(item) {
    const job = item.jobId && this.shop.jobById(item.jobId);
    const plate = job ? this.shop.vehicleById(job.vehicleId)?.number : null;
    const { timer, heardAt, ...rest } = item;
    return { ...rest, plate };
  }

  stats() {
    const turns = this.feed.filter((x) => x.kind === 'turn');
    const tools = turns.flatMap((x) => x.tools);
    const running = [...this.sessions.values()].reduce((sum, s) => sum + (s.live.summary().costInr || 0), 0);
    const closedJobs = this.shop.state.jobs.filter((j) => ['customer_notified', 'customer_confirmed', 'closed'].includes(j.status) && this.costByJob.has(j.id));
    const perJob = closedJobs.length ? closedJobs.reduce((s, j) => s + this.costByJob.get(j.id), 0) / closedJobs.length : null;
    return {
      turns: turns.length,
      actions: tools.filter((t) => t.ok).length,
      blocked: tools.filter((t) => !t.ok).length,
      human: this.feed.filter((x) => x.kind === 'human').length,
      serverMs: median(this.serverMs),
      perceivedMs: median(this.perceivedMs),
      costInr: Number((this.costClosed + running).toFixed(2)),
      costPerJobInr: perJob == null ? null : Number(perJob.toFixed(2)),
      jobsCosted: closedJobs.length,
    };
  }

  snapshot() { return { feed: this.feed.slice(-200).map((x) => this.view(x)), stats: this.stats() }; }
}
