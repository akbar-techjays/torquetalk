// The tests below written for the one-read-back-per-item flow run in that mode; the hands-free tests pass mode: 'capture'.
process.env.MECHANIC_MODE = 'readback';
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

test('extra work naming a stock part quotes the part too; a loose word does not add one', () => {
  const shop = fresh();
  intake(shop);
  const ctx = mech(shop);
  shop.setActiveBike(ctx, '', 'V1');
  const p = shop.propose(ctx, { kind: 'add_work', description: 'Chain kit change' });
  assert.ok(p.ok, p.say);
  assert.match(p.readback, /Chain sprocket kit/);
  shop.cancel(ctx, p.pending_id);
  const q = shop.propose(ctx, { kind: 'add_work', description: 'Clutch overhaul' });
  assert.ok(q.ok, q.say);
  assert.doesNotMatch(q.readback, /plate set/);
});

test('a yes joined to the next update saves the previous read-back; "illa … done" does not', () => {
  const shop = fresh();
  const job = intake(shop);
  const ctx = mech(shop);
  shop.setActiveBike(ctx, '', 'V1');
  const p = shop.propose(ctx, { kind: 'activity_done', activity: 'General service' });
  assert.ok(p.ok);
  say(ctx, 'Haan. Spark plug badal diya');
  const q = shop.propose(ctx, { kind: 'add_part', part: 'spark plug' });
  assert.ok(q.ok);
  assert.match(q.also_saved, /General service/);
  assert.equal(job.activities.find((a) => a.name === 'General service').status, 'done');
  say(ctx, 'illa, engine oil change done');
  const r = shop.propose(ctx, { kind: 'activity_done', activity: 'Engine oil change' });
  assert.equal(r.also_saved, undefined);
  assert.ok(!job.lines.some((l) => /spark/i.test(l.name)));
});

test('"FZ" alone answers the twin-plate question; a phone read back with an extra digit keeps the number on record', async () => {
  const shop = fresh();
  intake(shop);
  const agent = new Agent(shop, emp(shop, 'M02'));
  assert.equal(agent.run('set_active_bike', { query: 'AB 1234' }).status, 'ambiguous');
  await tick();
  assert.match(agent.noteUserInput('FZ') || '', /TN45AB1234/);
  const rec = new Agent(shop, emp(shop, 'R01'), { onForm: (f) => { rec.form = f; } });
  rec.run('lookup_vehicle', { vehicle_id: 'V1' });
  rec.run('fill_job_fields', { phone: '90000000001' });
  assert.equal(rec.form.phone, '9000000001');
});

test('reception: a look-alike plate filled without lookup is asked first; the answer fixes the form; a model clash blocks the job', async () => {
  const shop = fresh();
  let form = {};
  const rec = new Agent(shop, emp(shop, 'R01'), { onForm: (f) => Object.assign(form, f) });
  const r = rec.run('fill_job_fields', { number: 'TN45AV1234', owner: 'Ravi Kumar', model: 'FZ-S FI' });
  assert.equal(r.status, 'ask_plate');
  assert.equal(form.number, undefined);
  await tick();
  assert.match(rec.noteUserInput('AB thaan, FZ vandi') || '', /TN45AB1234/);
  assert.equal(form.number, 'TN45AB1234');
  const bad = shop.createJob({ number: 'TN45AV1234', owner: 'Ravi Kumar', phone: '9000000001', model: 'FZ-S FI', complaints: ['General service'] }, emp(shop, 'R01'));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /TN45AB1234/);
});

test('reception keeps a near plate as said (5679 is not 5678) and never swaps it for the one on record', () => {
  const shop = fresh();
  const near = shop.lookupVehicle('TN37CD5679');
  assert.equal(near.status, 'new_vehicle');
  assert.equal(near.number, 'TN37CD5679');
  assert.equal(near.similar.number, 'TN37CD5678');
  assert.equal(shop.lookupVehicle('TN 37 CD 5678').status, 'match');
  const forms = [];
  const a = new Agent(shop, emp(shop, 'R01'), { onForm: (f) => forms.push(f) });
  a.run('lookup_vehicle', { number: 'TN37CD5678' });
  a.run('fill_job_fields', { number: 'TN37CD5678', owner: 'Priya' });
  a.run('fill_job_fields', { number: 'TN37CD5679' }); // customer corrects the last digit
  a.run('fill_job_fields', { phone: '900000003' }); // partial phone: no longer falls back to the old bike's number
  assert.deepEqual(forms.map((f) => f.number).filter(Boolean), ['TN37CD5678', 'TN37CD5679']);
  assert.equal(forms.at(-1).phone, '900000003');
  // A plate re-typed with digits dropped still snaps back to the looked-up one.
  a.run('lookup_vehicle', { number: 'TN37CD5678' });
  a.run('fill_job_fields', { number: 'TN37CD56' });
  assert.equal(forms.at(-1).number, 'TN37CD5678');
});

// ---------- hands-free flow ----------
const capture = (shop, id) => new Agent(shop, emp(shop, id), { mode: 'capture' });

test('hands-free: two mechanics note work silently; nothing is saved until each says finished; the last one sends it to the manager', () => {
  const shop = fresh();
  const job = intake(shop); // General service, Front brake noise, Engine oil change
  const mani = capture(shop, 'M01');
  const karthik = capture(shop, 'M02');
  assert.equal(mani.run('set_active_bike', { vehicle_id: 'V1' }).ok, true);
  assert.equal(karthik.run('set_active_bike', { vehicle_id: 'V1' }).ok, true);

  mani.noteUserInput('general service mudinjiduchu, air filter maathiten');
  const n = mani.run('note_work', { items: [{ kind: 'activity_done', activity: 'general service' }, { kind: 'add_part', part: 'air filter' }] });
  assert.equal(n.ok, true);
  mani.run('note_work', { items: [{ kind: 'activity_done', activity: 'general service' }] }); // said twice: still one note
  assert.equal(job.notes.filter((x) => x.by === 'M01').length, 2);
  assert.equal(job.activities.find((a) => a.name === 'General service').status, 'pending'); // noted, not saved
  assert.equal(job.lines.length, 0);
  assert.equal(mani.isLoud('note_work', n), false);

  karthik.noteUserInput('front brake pad maathiten, brake noise sari aachu');
  karthik.run('note_work', { items: [{ kind: 'add_part', part: 'front brake pad' }, { kind: 'activity_done', activity: 'front brake noise' }] });

  // Mani finishes first: Karthik is still on the bike, so the engine oil is not Mani's question.
  const f = mani.run('finish_work');
  assert.equal(f.ok, true, f.say);
  assert.match(f.readback, /General service done/);
  assert.match(f.readback, /Air filter/);
  assert.match(f.readback, /Karthik still working/);
  say(mani.ctx, 'sari');
  const c = mani.run('confirm_update', { pending_id: f.pending_id });
  assert.equal(c.ok, true, c.say);
  assert.equal(c.sent_to_manager, false);
  assert.equal(job.activities.find((a) => a.name === 'General service').status, 'done');
  assert.equal(job.lines.length, 1);
  assert.equal(job.status, 'in_service');

  // Karthik finishes with the engine oil still open: it is asked before anything is saved.
  const q = karthik.run('finish_work');
  assert.equal(q.code, 'QUESTIONS');
  assert.match(q.questions.join(' '), /Engine oil change/);
  assert.equal(job.lines.length, 1);
  karthik.noteUserInput('oil change um panniten');
  karthik.run('note_work', { items: [{ kind: 'activity_done', activity: 'engine oil change' }, { kind: 'add_part', part: 'engine oil' }] });
  const f2 = karthik.run('finish_work');
  assert.equal(f2.ok, true, f2.say);
  assert.match(f2.readback, /goes to the manager/);
  say(karthik.ctx, 'sari');
  const c2 = karthik.run('confirm_update', { pending_id: f2.pending_id });
  assert.equal(c2.sent_to_manager, true, JSON.stringify(c2.waiting));
  assert.equal(job.status, 'manager_review');
  assert.equal(job.activities.every((a) => a.status === 'done'), true);
});

test('hands-free: a correction removes the wrong note; extra work can go to the customer at once; no yes = nothing saved', () => {
  const shop = fresh();
  const job = intake(shop);
  const mani = capture(shop, 'M01');
  mani.run('set_active_bike', { vehicle_id: 'V1' });
  mani.noteUserInput('air filter maathiten, illa illa, oil filter');
  mani.run('note_work', { items: [{ kind: 'add_part', part: 'air filter' }] });
  mani.run('note_work', { items: [{ kind: 'add_part', part: 'oil filter' }] });
  assert.equal(mani.run('remove_note', { what: 'air filter' }).ok, true);
  assert.deepEqual(job.notes.map((n) => n.sku), ['OIL-FLT']);

  mani.noteUserInput('chain kit maathanum');
  mani.run('note_work', { items: [{ kind: 'add_work', description: 'chain kit change' }] });
  const extra = job.notes.find((n) => n.customer);
  assert.ok(extra);
  assert.equal(shop.askNow(job.id, extra.id, emp(shop, 'M01')).ok, true);
  assert.equal(shop.state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting').length, 1);

  mani.noteUserInput('ellam mudinjiduchu');
  const f = mani.run('finish_work');
  assert.equal(f.code, 'QUESTIONS'); // three complaints still open
  assert.equal(job.lines.length, 0); // nothing saved; the chain kit waits for the customer before stock is taken
});

test('hands-free: finish read-back needs a spoken yes; "illa" saves nothing', () => {
  const shop = fresh();
  const job = intake(shop, { ...FORM, complaints: ['General service'] });
  const mani = capture(shop, 'M01');
  mani.run('set_active_bike', { vehicle_id: 'V1' });
  mani.noteUserInput('general service done');
  mani.run('note_work', { items: [{ kind: 'activity_done', activity: 'general service' }] });
  const f = mani.run('finish_work');
  assert.equal(mani.run('confirm_update', { pending_id: f.pending_id }).code, 'WAIT_FOR_YES');
  say(mani.ctx, 'illa, innum irukku');
  assert.equal(mani.run('confirm_update', { pending_id: f.pending_id }).ok, false);
  assert.equal(job.activities[0].status, 'pending');
  assert.equal(job.status, 'received');
});

test('hands-free: "mudinjiduchu" to a finish question counts; the same question is not asked again', () => {
  const shop = fresh();
  const job = intake(shop, { ...FORM, complaints: ['General service', 'Chain noise'] });
  const mani = capture(shop, 'M01');
  mani.run('set_active_bike', { vehicle_id: 'V1' });
  mani.noteUserInput('ellam mudinjiduchu');
  const q1 = mani.run('finish_work');
  assert.equal(q1.code, 'QUESTIONS');
  assert.equal(q1.questions.length, 2);
  say(mani.ctx, 'general service mudinjiduchu');
  const q2 = mani.run('finish_work'); // model forgot note_work: the answer still counts
  assert.equal(q2.code, 'QUESTIONS');
  assert.equal(q2.questions.length, 1);
  assert.match(q2.questions[0], /Chain noise/);
  say(mani.ctx, 'ella mudinjiruchu');
  const f = mani.run('finish_work');
  assert.equal(f.ok, true);
  assert.ok(f.pending_id);
  assert.equal(job.lines.length, 0);
});

test('manager: open a job by voice, hear the flags, approve with a spoken yes; the customer gets the bill and an offer up to the limit', () => {
  const shop = fresh();
  const job = intake(shop, { ...FORM, complaints: ['General service'] });
  const ctx = mech(shop);
  shop.setActiveBike(ctx, '', 'V1');
  update(shop, ctx, { kind: 'activity_done', activity: 'general service' });
  shop.counterIssue(job.id, 'SPARK-PLUG', emp(shop, 'G01'));
  update(shop, ctx, { kind: 'add_part', part: 'spark plug' }); // bills the counter part
  update(shop, ctx, { kind: 'service_complete' });
  assert.equal(job.status, 'manager_review');

  const boss = new Agent(shop, emp(shop, 'G01'));
  assert.equal(boss.run('open_job', { query: '1234' }).job_id, job.id); // two bikes end in 1234; only AB has a job
  const r = boss.run('open_job', { query: 'TN45AB1234' });
  assert.equal(r.ok, true, r.say);
  assert.equal(r.job_id, job.id);
  assert.ok(Array.isArray(r.flags));
  assert.match(shop.managerBrief(job), /TN45AB1234/);
  const d = boss.run('decide', { decision: 'approve' });
  assert.equal(d.ok, true, d.say);
  assert.equal(boss.run('confirm_update', { pending_id: d.pending_id }).code, 'WAIT_FOR_YES');
  say(boss.ctx, 'sari, anuppu');
  assert.equal(boss.run('confirm_update', { pending_id: d.pending_id }).ok, true);
  assert.equal(job.status, 'customer_notified');

  const before = job.discountPct;
  const offer = shop.customerRespond(job.token, 'query', 'konjam discount kudunga');
  assert.equal(offer.ok, true);
  assert.equal(offer.offer.pct, 5);
  assert.equal(job.discountPct, 5);
  assert.equal(before, 0);
  assert.equal(job.status, 'customer_notified');
  shop.customerRespond(job.token, 'query', 'innum konjam kammi pannunga'); // beyond the limit: the manager decides
  assert.equal(job.status, 'manager_review');
});

test('front desk hands-free: fills silently, "done" reads the form back, a spoken yes submits it', () => {
  const shop = fresh();
  let submitted = 0;
  const desk = new Agent(shop, emp(shop, 'R01'), { mode: 'quiet', onForm: () => {}, onSubmit: () => submitted++ });
  assert.equal(desk.isLoud('fill_job_fields', { ok: true }), false);
  desk.run('fill_job_fields', { number: 'TN07CD1595', owner: 'Akbar', complaints: ['Front brake issue'] });
  assert.equal(desk.run('review_form').code, 'MISSING');
  intake(shop); // TN45AB1234 now has an open job sheet
  desk.setForm({ number: 'TN45AB1234', owner: 'Ravi Kumar', phone: '9000000001', complaints: ['Brake check'] });
  assert.equal(desk.run('review_form').code, 'CANNOT_CREATE'); // said before the yes, not after
  desk.setForm({ number: 'TN07CD1595', owner: 'Akbar', phone: '97156 26138', complaints: ['Front brake issue'] }); // screen, with a hand edit
  desk.noteUserInput('ok job sheet podu');
  assert.equal(desk.missedAction([]), 'The employee said the details are complete. Call review_form now.');
  const r = desk.run('review_form');
  assert.equal(r.ok, true, r.say);
  assert.match(r.readback, /TN07CD1595/);
  say(desk.ctx, 'sari');
  assert.equal(desk.run('confirm_update', { pending_id: r.pending_id }).ok, true);
  assert.equal(submitted, 1);
});

test('a plate heard as someone else\'s bike never overwrites the owner; the desk agent is not biased toward plates on record', () => {
  const shop = fresh();
  const r = shop.createJob({ ...FORM, number: 'TN37CD5678', model: 'MT-15', owner: 'Arun', complaints: ['General service'] }, emp(shop, 'R01'));
  assert.equal(r.ok, false); // J101 is open on this bike anyway; close it to test the owner check
  shop.state.jobs.find((j) => j.vehicleId === 'V3').status = 'closed';
  const c = shop.createJob({ ...FORM, number: 'TN37CD5678', model: 'MT-15', owner: 'Arun', complaints: ['General service'] }, emp(shop, 'R01'));
  assert.equal(c.code, 'OWNER_CLASH');
  assert.equal(shop.vehicleById('V3').owner, 'Priya');
  assert.equal(shop.createJob({ ...FORM, number: 'TN37CD5678', model: 'MT-15', owner: 'Arun', ownerChanged: true, complaints: ['General service'] }, emp(shop, 'R01')).ok, true);
  const desk = new Agent(shop, emp(shop, 'R01'), { mode: 'quiet' });
  assert.equal(desk.vocabulary().some((w) => /^TN\d/.test(w)), false);
});

test('"2468 MT-15" picks the bike in the shop; with no bike picked the hands-free agent is not muted', () => {
  const shop = fresh(); // seed: TN37CD5678 (MT-15) already has job J101
  const karthik = new Agent(shop, emp(shop, 'M02'), { mode: 'capture' });
  assert.equal(karthik.quiet, false);
  const r = karthik.run('set_active_bike', { query: '5678 MT-15' });
  assert.equal(r.ok, true, r.say);
  assert.equal(r.active_bike, 'TN37CD5678');
  intake(shop); // twins TN45AB1234 / TN45AV1234 share "1234": still a question
  assert.equal(new Agent(shop, emp(shop, 'M01'), { mode: 'capture' }).run('set_active_bike', { query: '1234 vandi' }).status, 'ambiguous');
  assert.equal(karthik.quiet, true);
});

test('a pick that does not match the digits said is corrected; "sari" followed by a second finish check still saves', () => {
  const shop = fresh(); // TN37CD5678 (MT-15) has J101
  const r0 = shop.createJob({ number: 'TN38KL2468', model: 'MT-15', owner: 'Arun', phone: '9876543210', complaints: ['General service'] }, emp(shop, 'R01'));
  const karthik = new Agent(shop, emp(shop, 'M02'), { mode: 'capture' });
  karthik.noteUserInput('2468 MT-15 pakka poren');
  const r = karthik.run('set_active_bike', { query: 'TN37CD5678' }); // stale prompt: the model picked the other MT-15
  assert.equal(r.active_bike, 'TN38KL2468', r.say);
  karthik.noteUserInput('general service mudinjiduchu');
  karthik.run('note_work', { items: [{ kind: 'activity_done', activity: 'general service' }] });
  const f = karthik.run('finish_work');
  assert.equal(f.ok, true, f.say);
  say(karthik.ctx, 'sari');
  const again = karthik.run('finish_work'); // model checks again instead of confirm_update
  assert.equal(again.status, 'done');
  assert.equal(shop.jobById(r0.job.id).status, 'manager_review');
});
