import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Shop, newContext, noteUserInput, yesOrNo } from '../server/shop.js';
import { Agent } from '../server/agent.js';
import { findVehicle, normalizePlate, findPart } from '../server/match.js';

const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const photoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-photos-'));
const fresh = () => new Shop({ seedPath, photoDir });
const emp = (shop, id) => shop.publicEmployee(shop.employee(id));
const say = (ctx, text = 'sari') => { noteUserInput(ctx, text); ctx.lastUserInputAt = Date.now() + 1; ctx.utterances.at(-1).t = Date.now() + 1; };
const mech = (shop, id = 'M01') => newContext(emp(shop, id));

/** propose + spoken yes + confirm */
function update(shop, ctx, args, answer = 'sari') {
  const p = shop.propose(ctx, args);
  if (!p.ok) return p;
  say(ctx, answer);
  return shop.confirm(ctx, p.pending_id);
}

const FORM = { number: 'TN 45 AB 1234', model: 'FZ-S FI', owner: 'Ravi Kumar', phone: '9000000001', lang: 'ta', complaints: ['General service', 'Front brake noise', 'Engine oil change'], odometer: 15200, fuel: 'half' };
function intake(shop, form = FORM) {
  const r = shop.createJob(form, emp(shop, 'R01'));
  assert.equal(r.ok, true, r.error);
  return shop.jobById(r.job.id);
}
function workOn(shop, ctx, query = 'TN45AB1234', vehicleId = 'V1') {
  const r = shop.setActiveBike(ctx, query, vehicleId);
  assert.equal(r.ok, true, r.say);
  return shop.jobById(ctx.activeJobId);
}

test('plates, look-alike plates and part aliases', () => {
  const s = fresh();
  assert.equal(normalizePlate('TN-45-AB one two three four'), 'TN45AB1234');
  assert.equal(findVehicle(s.state.vehicles, 'TN37CD5678').status, 'match');
  assert.equal(findVehicle(s.state.vehicles, 'TN45AB1234').status, 'ambiguous'); // AB vs AV twin
  assert.equal(findPart(s.state.parts, 'rotor').sku, 'DISC-F');
});

test('login checks the PIN; wrong PIN fails', () => {
  const s = fresh();
  assert.equal(s.login('m01', '2222').role, 'mechanic');
  assert.equal(s.login('M01', '1111'), null);
  assert.equal(s.login('nobody', '1111'), null);
});

test('reception creates a job sheet; activities get rate-card labour; mechanics notified', () => {
  const s = fresh();
  const job = intake(s);
  assert.equal(job.status, 'received');
  assert.deepEqual(job.activities.map((a) => a.labourCode), ['GEN-SERVICE', 'MINOR-ADJUST', 'OIL-CHANGE']);
  assert.ok(s.state.notifications.some((n) => n.role === 'mechanic' && n.jobId === job.id));
  assert.equal(s.createJob(FORM, emp(s, 'R01')).ok, false); // duplicate open job
  assert.equal(s.createJob({ ...FORM, number: 'hello' }, emp(s, 'R01')).field, 'number');
  assert.equal(s.createJob({ ...FORM, number: 'TN01Z1', phone: '123' }, emp(s, 'R01')).field, 'phone');
  assert.equal(s.createJob(FORM, emp(s, 'M01')).ok, false); // mechanics cannot create
});

test('new vehicle is registered at intake', () => {
  const s = fresh();
  const job = intake(s, { ...FORM, number: 'TN66Z4321', model: 'R15 V4', owner: 'Karthik' });
  assert.equal(s.vehicleById(job.vehicleId).number, 'TN66Z4321');
});

test('mechanic: look-alike plate asks, then active bike is set and kept', () => {
  const s = fresh();
  intake(s);
  const ctx = mech(s);
  const r = s.setActiveBike(ctx, 'TN45AB1234');
  assert.equal(r.status, 'ambiguous');
  assert.equal(ctx.activeJobId, null);
  workOn(s, ctx);
  assert.ok(ctx.activeJobId);
});

test('no write without a clear spoken yes', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  const p = s.propose(ctx, { kind: 'activity_done', activity: 'engine oil change' });
  assert.equal(s.confirm(ctx, p.pending_id).code, 'WAIT_FOR_YES');
  say(ctx, 'high flow ready');
  assert.equal(s.confirm(ctx, p.pending_id).code, 'NOT_A_CLEAR_YES');
  say(ctx, 'illa');
  assert.equal(s.confirm(ctx, p.pending_id).code, 'MECHANIC_SAID_NO');
  assert.equal(job.activities.find((a) => a.labourCode === 'OIL-CHANGE').status, 'pending');
  say(ctx, 'sari');
  assert.equal(s.confirm(ctx, p.pending_id).status, 'done');
  assert.equal(job.status, 'in_service');
});

test('updates: activity done, stock part, outside purchase, expense, all attributed', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  assert.equal(update(s, ctx, { kind: 'activity_done', activity: 'engine oil change' }).status, 'done');
  assert.equal(update(s, ctx, { kind: 'add_part', part: 'air filter' }).status, 'done');
  assert.equal(s.state.parts.find((p) => p.sku === 'AIR-FLT').stock, 6);
  assert.equal(update(s, ctx, { kind: 'add_outside_part', part: 'Side mirror', price: 450 }).status, 'done');
  assert.equal(update(s, ctx, { kind: 'add_expense', description: 'Petrol for road test', amount: 50 }).status, 'done');
  assert.equal(job.lines.length, 2);
  assert.ok(job.lines.every((l) => l.addedBy === 'M01'));
  assert.equal(job.activities.find((a) => a.labourCode === 'OIL-CHANGE').doneBy, 'M01');
  const v = s.jobView(job);
  assert.equal(v.bill.parts, 450 + s.state.parts.find((p) => p.sku === 'AIR-FLT').price);
  assert.equal(v.bill.labour, 100);
  assert.equal(v.bill.expenses, 50);
});

test('switching bikes moves context; earlier bike untouched; pending read-back dropped', () => {
  const s = fresh();
  const a = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  const p = s.propose(ctx, { kind: 'add_part', part: 'spark plug' });
  workOn(s, ctx, 'TN37CD5678', null); // J101, already in service
  say(ctx);
  assert.equal(s.confirm(ctx, p.pending_id).code, 'NO_PENDING');
  assert.equal(update(s, ctx, { kind: 'activity_done', activity: 'general service' }).status, 'done');
  assert.equal(s.jobById('J101').activities[0].status, 'done');
  assert.equal(a.activities.every((x) => x.status === 'pending'), true);
  assert.equal(a.lines.length, 0);
});

test('two mechanics on one bike: both tracked, no double "done", duplicate part asks', () => {
  const s = fresh();
  const job = intake(s);
  const mani = mech(s, 'M01');
  const karthik = mech(s, 'M02');
  workOn(s, mani);
  workOn(s, karthik);
  assert.equal(update(s, mani, { kind: 'activity_done', activity: 'general service' }).status, 'done');
  const again = s.propose(karthik, { kind: 'activity_done', activity: 'general service' });
  assert.equal(again.code, 'ALREADY_DONE');
  assert.match(again.say, /Mani/);
  assert.equal(update(s, karthik, { kind: 'add_part', part: 'front brake pad' }).status, 'done');
  const dup = s.propose(mani, { kind: 'add_part', part: 'front pad' });
  assert.equal(dup.code, 'DUPLICATE_PART');
  assert.match(dup.say, /Karthik/);
  assert.deepEqual(Object.keys(job.mechanics).sort(), ['M01', 'M02']);
});

test('extra work asks the customer first; applied when the customer approves on their link', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  const events = [];
  s.on('agent-event', (e) => events.push(e));
  const r = update(s, ctx, { kind: 'add_work', description: 'Chain kit change', part: 'chain kit' });
  assert.equal(r.status, 'waiting_customer');
  assert.equal(job.activities.length, 3);
  const view = s.customerView(job.token);
  assert.equal(view.consents[0].status, 'waiting');
  assert.match(view.consents[0].message, /வணக்கம்/);
  assert.equal(view.final, null);
  s.customerConsent(job.token, view.consents[0].id, true);
  assert.equal(job.activities.length, 4);
  assert.equal(job.activities.at(-1).source, 'found');
  assert.equal(s.state.parts.find((p) => p.sku === 'CHAIN-KIT').stock, 2);
  // "Chain kit maathiten" afterwards points to finishing the work, not a second kit.
  const again = s.propose(ctx, { kind: 'add_part', part: 'chain kit' });
  assert.equal(again.code, 'PART_ALREADY_ON_JOB');
  assert.match(again.say, /activity_done for "Chain kit change"/);
  assert.equal(events[0].employeeId, 'M01');
  assert.match(events[0].text, /APPROVED/);
});

test('service complete needs all work resolved, then manager review; return and re-complete', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  assert.equal(s.propose(ctx, { kind: 'service_complete' }).code, 'WORK_PENDING');
  update(s, ctx, { kind: 'activity_done', activity: 'general service' });
  assert.equal(s.propose(ctx, { kind: 'activity_not_needed', activity: 'brake noise' }).code, 'REASON_NEEDED');
  update(s, ctx, { kind: 'activity_not_needed', activity: 'brake noise', note: 'Cleaned and adjusted, pads fine' });
  update(s, ctx, { kind: 'activity_done', activity: 'oil change' });
  assert.equal(update(s, ctx, { kind: 'service_complete' }).status, 'done');
  assert.equal(job.status, 'manager_review');
  assert.ok(s.state.notifications.some((n) => n.role === 'manager' && n.type === 'review'));
  // Mechanics cannot change it now.
  assert.equal(s.propose(ctx, { kind: 'add_part', part: 'spark plug' }).code, 'LOCKED');
  const mgr = emp(s, 'G01');
  assert.equal(s.review(job.id, 'return', '', mgr).ok, false); // note required
  assert.equal(s.review(job.id, 'return', 'Check rear brake also', mgr).ok, true);
  assert.equal(job.status, 'returned');
  assert.equal(s.review(job.id, 'approve', '', emp(s, 'M01')).ok, false); // managers only
  workOn(s, ctx);
  assert.equal(s.getJobSheet(ctx).manager_note, 'Check rear brake also');
  assert.equal(s.propose(ctx, { kind: 'service_complete' }).code, 'WORK_PENDING');
  assert.equal(update(s, ctx, { kind: 'activity_done', activity: 'check rear brake' }).status, 'done');
  assert.equal(update(s, ctx, { kind: 'service_complete' }).status, 'done');
  assert.equal(s.review(job.id, 'approve', '', mgr).ok, true);
});

test('customer sees nothing final until the manager approves and releases; confirm, pay, close', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  for (const a of ['general service', 'brake noise', 'oil change']) update(s, ctx, { kind: 'activity_done', activity: a });
  update(s, ctx, { kind: 'service_complete' });
  const mgr = emp(s, 'G01');
  assert.equal(s.notifyCustomer(job.id, mgr).ok, false); // not approved yet
  assert.equal(s.customerView(job.token).final, null);
  s.review(job.id, 'approve', '', mgr);
  assert.equal(s.customerView(job.token).final, null); // approved but not released
  assert.equal(s.notifyCustomer(job.id, mgr).ok, true);
  const v = s.customerView(job.token);
  assert.equal(v.final.bill.total, s.jobView(job).bill.total);
  assert.match(v.final.upi, /^upi:\/\/pay\?pa=/);
  assert.equal(s.customerRespond(job.token, 'confirmed').ok, true);
  assert.equal(job.status, 'customer_confirmed');
  assert.equal(s.recordPayment(job.id, 'upi', '', mgr).ok, true);
  assert.equal(job.status, 'closed');
});

test('customer query sends the job back to manager review', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  for (const a of ['general service', 'brake noise', 'oil change']) update(s, ctx, { kind: 'activity_done', activity: a });
  update(s, ctx, { kind: 'service_complete' });
  const mgr = emp(s, 'G01');
  s.review(job.id, 'approve', '', mgr);
  s.notifyCustomer(job.id, mgr);
  s.customerRespond(job.token, 'query', 'Why is labour 450?');
  assert.equal(job.status, 'manager_review');
  assert.ok(s.state.notifications.some((n) => n.type === 'customer_query'));
});

test('manager edits re-open review; leakage blocks completion', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  s.counterIssue(job.id, 'SPARK-PLUG', emp(s, 'G01'));
  for (const a of ['general service', 'brake noise', 'oil change']) update(s, ctx, { kind: 'activity_done', activity: a });
  assert.equal(s.propose(ctx, { kind: 'service_complete' }).code, 'LEAKAGE');
  // Adding the issued part bills it without taking stock again.
  const stock = s.state.parts.find((p) => p.sku === 'SPARK-PLUG').stock;
  update(s, ctx, { kind: 'add_part', part: 'spark plug' });
  assert.equal(s.state.parts.find((p) => p.sku === 'SPARK-PLUG').stock, stock);
  update(s, ctx, { kind: 'service_complete' });
  const mgr = emp(s, 'G01');
  s.review(job.id, 'approve', '', mgr);
  const act = job.activities[0];
  assert.equal(s.edit(job.id, { activityId: act.id, labourAmt: 400 }, mgr).ok, true);
  assert.equal(job.status, 'manager_review');
});

test('undo reverses only the mechanic\'s own last update', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  update(s, ctx, { kind: 'add_part', part: 'air filter' });
  assert.equal(s.undo(ctx).ok, true);
  assert.equal(job.lines.length, 0);
  assert.equal(s.state.parts.find((p) => p.sku === 'AIR-FLT').stock, 7);
  assert.equal(s.undo(mech(s, 'M02')).ok, false);
});

test('agent only exposes tools for its role', () => {
  const s = fresh();
  const rec = new Agent(s, emp(s, 'R01'));
  const m = new Agent(s, emp(s, 'M01'));
  assert.ok(rec.declarations.some((d) => d.name === 'fill_job_fields'));
  assert.ok(!rec.declarations.some((d) => d.name === 'propose_update'));
  assert.equal(rec.run('propose_update', { kind: 'add_part' }).ok, false);
  assert.ok(m.declarations.some((d) => d.name === 'set_active_bike'));
  let filled = null;
  const r2 = new Agent(s, emp(s, 'R01'), { onForm: (f) => { filled = f; } });
  r2.run('fill_job_fields', { owner: 'Ravi', complaints: ['General service'], phone: '' });
  assert.deepEqual(filled, { owner: 'Ravi', complaints: ['General service'] });
  // A looked-up plate re-typed with digits missing is corrected to the confirmed one.
  r2.run('lookup_vehicle', { number: 'TN45AB1234', vehicle_id: 'V1' });
  r2.run('fill_job_fields', { number: 'TN45AB34' });
  assert.equal(filled.number, 'TN45AB1234');
});

test('spoken yes/no detection', () => {
  for (const y of ['sari', 'Seri.', 'ok', 'Haan theek hai', 'சரி', 'illa illa, sari']) assert.equal(yesOrNo(y), 'yes', y);
  for (const n of ['illa', 'venam', 'no no', 'nahi', 'வேண்டாம்']) assert.equal(yesOrNo(n), 'no', n);
  for (const u of ['', 'High flow ready']) assert.equal(yesOrNo(u), 'unclear', u);
});

test('after "AB or AV?", the mechanic\'s answer picks the bike even if the model repeats the plate', () => {
  const s = fresh();
  intake(s);
  const ctx = mech(s);
  assert.equal(s.setActiveBike(ctx, 'TN 45 AB 1234').status, 'ambiguous');
  say(ctx, 'AB');
  const r = s.setActiveBike(ctx, 'TN45AB1234');
  assert.equal(r.ok, true);
  assert.equal(r.active_bike, 'TN45AB1234');
  // An unclear answer keeps asking.
  const c2 = mech(s, 'M02');
  s.setActiveBike(c2, '1234');
  say(c2, 'sari');
  assert.equal(s.setActiveBike(c2, '1234').status, 'ambiguous');
  say(c2, 'R15 wala');
  assert.equal(s.setActiveBike(c2, '1234').ok, false); // V2 has no open job, but it was picked
  assert.equal(s.setActiveBike(c2, '1234').status, 'ambiguous');
});

test('a stock part flagged as extra work becomes extra work on the checklist after customer approval', () => {
  const s = fresh();
  const job = intake(s);
  const ctx = mech(s);
  workOn(s, ctx);
  assert.equal(update(s, ctx, { kind: 'add_part', part: 'chain kit', extra_work: true }).status, 'waiting_customer');
  s.customerConsent(job.token, s.state.approvals.at(-1).id, true);
  const a = job.activities.at(-1);
  assert.equal(a.source, 'found');
  assert.equal(a.labourCode, 'CHAIN-CHANGE');
  assert.equal(update(s, ctx, { kind: 'activity_done', activity: 'chain kit change' }).status, 'done');
});

const tick = () => new Promise((r) => setTimeout(r, 3));

test('a bare "AB" answer to the twin-plate question sets the bike without a tool call', async () => {
  const shop = fresh();
  const job = intake(shop);
  const agent = new Agent(shop, emp(shop, 'M01'));
  agent.noteUserInput('TN 45 AB 1234 paakaporen');
  assert.equal(agent.run('set_active_bike', { query: 'AB 1234' }).status, 'ambiguous');
  await tick();
  const ev = agent.noteUserInput('AB');
  assert.match(ev, /TN45AB1234/);
  assert.equal(shop.activeJob(agent.ctx).id, job.id);
  // The model asking set_active_bike again with the ambiguous text keeps the picked bike.
  assert.equal(agent.run('set_active_bike', { query: 'AB 1234' }).active_bike, 'TN45AB1234');
});

test('"maathanum" (needs changing) makes a stock part extra work; "rear brake" never matches "Front brake noise"', () => {
  const shop = fresh();
  const job = intake(shop);
  const agent = new Agent(shop, emp(shop, 'M01'));
  assert.equal(agent.run('set_active_bike', { vehicle_id: 'V1' }).ok, true);
  agent.noteUserInput('chain romba loose, chain kit maathanum');
  const p = agent.run('propose_update', { kind: 'add_part', part: 'chain kit' });
  assert.ok(p.ok, p.say);
  assert.match(p.readback, /approval/i);
  agent.noteUserInput('rear brake check panniten');
  assert.equal(agent.run('propose_update', { kind: 'activity_done', activity: 'rear brake check' }).code, 'NOT_IN_JOB');
  assert.equal(job.activities.length, 3);
});
