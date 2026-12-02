import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Workshop, yesOrNo } from '../server/workshop.js';
import { findVehicle, normalizePlate, findPart } from '../server/match.js';

const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const fresh = () => new Workshop({ seedPath });
const say = (w, text = 'sari') => { w.lastUserInputAt = Date.now() + 1; w.lastUserText = text; w.utterances = [...(w.utterances || []), { t: Date.now() + 1, text }]; };

function openJob(w, vehicle = 'TN45AB1234') {
  const p = w.propose({ kind: 'open_job', vehicle, vehicle_id: vehicle === 'TN45AB1234' ? 'V1' : undefined, complaint: 'brake noise' });
  assert.equal(p.ok, true);
  say(w);
  const r = w.confirm(p.pending_id);
  assert.equal(r.status, 'done');
  return r.job_id;
}

test('plate normalisation handles spaces and spoken digits', () => {
  assert.equal(normalizePlate('tn 45 ab 1234'), 'TN45AB1234');
  assert.equal(normalizePlate('TN-45-AB one two three four'), 'TN45AB1234');
});

test('near-miss plates are ambiguous, exact plates match', () => {
  const w = fresh();
  assert.equal(findVehicle(w.state.vehicles, 'TN37CD5678').status, 'match');
  // Exact hit with a one-letter twin (AB vs AV) must still be confirmed.
  assert.equal(findVehicle(w.state.vehicles, 'TN45AB1234').status, 'ambiguous');
  assert.equal(w.findVehicle('TN45AB1234', 'V1').status, 'match');
  const r = findVehicle(w.state.vehicles, '1234');
  assert.equal(r.status, 'ambiguous');
  assert.deepEqual(r.candidates.map((c) => c.number).sort(), ['TN45AB1234', 'TN45AV1234']);
  assert.equal(findVehicle(w.state.vehicles, 'TN45AX1234').status, 'ambiguous');
});

test('part aliases resolve', () => {
  const w = fresh();
  assert.equal(findPart(w.state.parts, 'front pad').sku, 'BRK-PAD-F');
  assert.equal(findPart(w.state.parts, 'rotor').sku, 'DISC-F');
});

test('no write without a spoken answer after the read-back', () => {
  const w = fresh();
  const p = w.propose({ kind: 'open_job', vehicle: 'TN45AB1234', vehicle_id: 'V1', complaint: 'brake noise' });
  const r = w.confirm(p.pending_id);
  assert.equal(r.code, 'WAIT_FOR_YES');
  assert.equal(w.state.jobs.length, 1);
});

test('issue part reduces stock and bills it; undo restores', () => {
  const w = fresh();
  const jobId = openJob(w);
  const p = w.propose({ kind: 'issue_part', job_id: jobId, part: 'front brake pad' });
  assert.match(p.readback, /stock 6 -> 5/);
  say(w);
  w.confirm(p.pending_id);
  assert.equal(w.state.parts.find((x) => x.sku === 'BRK-PAD-F').stock, 5);
  assert.equal(w.jobById(jobId).lines.length, 1);
  w.undo(jobId);
  assert.equal(w.state.parts.find((x) => x.sku === 'BRK-PAD-F').stock, 6);
  assert.equal(w.jobById(jobId).lines.length, 0);
});

test('out of stock, wrong model and duplicate are blocked', () => {
  const w = fresh();
  const jobId = openJob(w);
  assert.equal(w.propose({ kind: 'issue_part', job_id: jobId, part: 'rotor' }).code, 'OUT_OF_STOCK');
  assert.equal(w.propose({ kind: 'issue_part', job_id: jobId, part: 'v belt' }).code, 'WRONG_MODEL');
  const p = w.propose({ kind: 'issue_part', job_id: jobId, part: 'front pad' });
  say(w); w.confirm(p.pending_id);
  assert.equal(w.propose({ kind: 'issue_part', job_id: jobId, part: 'front pad' }).code, 'DUPLICATE_PART');
});

test('duplicate open job is blocked', () => {
  const w = fresh();
  openJob(w);
  assert.equal(w.propose({ kind: 'open_job', vehicle: 'TN45AB1234' }).code, 'VEHICLE_UNCLEAR');
  assert.equal(w.propose({ kind: 'open_job', vehicle_id: 'V1' }).code, 'DUPLICATE_JOB');
});

test('extra work waits for customer consent, Tamil message sent, applied on approval', () => {
  const w = fresh();
  const jobId = openJob(w);
  const events = [];
  w.on('agent-event', (e) => events.push(e));
  const p = w.propose({ kind: 'issue_part', job_id: jobId, part: 'chain kit', extra_work: true });
  say(w);
  const r = w.confirm(p.pending_id);
  assert.equal(r.status, 'waiting_approval');
  assert.equal(w.state.parts.find((x) => x.sku === 'CHAIN-KIT').stock, 3);
  const msg = w.state.messages.at(-1);
  assert.match(msg.text, /வணக்கம்/);
  w.decideApproval(r.approval_id, true, 'customer');
  assert.equal(w.state.parts.find((x) => x.sku === 'CHAIN-KIT').stock, 2);
  assert.match(events[0], /APPROVED/);
});

test('discount over 5% needs manager; declined changes nothing', () => {
  const w = fresh();
  const p = w.propose({ kind: 'apply_discount', job_id: 'J101', discount_pct: 10 });
  assert.deepEqual(p.needs_approval, ['manager']);
  say(w);
  const r = w.confirm(p.pending_id);
  w.decideApproval(r.approval_id, false, 'manager');
  assert.equal(w.jobById('J101').discountPct, 0);
  const p2 = w.propose({ kind: 'apply_discount', job_id: 'J101', discount_pct: 5 });
  assert.deepEqual(p2.needs_approval, []);
});

test('labour over 120% of standard needs manager', () => {
  const w = fresh();
  const p = w.propose({ kind: 'add_labour', job_id: 'J101', labour: 'Clutch overhaul', minutes: 120 });
  assert.deepEqual(p.needs_approval, ['manager']);
  const ok = w.propose({ kind: 'add_labour', job_id: 'J101', labour: 'Clutch overhaul', minutes: 100 });
  assert.deepEqual(ok.needs_approval, []);
});

test('leakage guard blocks close until the issued part is billed; payment required', () => {
  const w = fresh();
  w.counterIssue('J101', 'SPARK-PLUG');
  const blocked = w.propose({ kind: 'close_job', job_id: 'J101', payment_mode: 'upi' });
  assert.equal(blocked.code, 'LEAKAGE');
  assert.match(blocked.say, /Spark plug/);
  const b = w.propose({ kind: 'bill_part', job_id: 'J101', part: 'spark plug' });
  say(w); w.confirm(b.pending_id);
  assert.equal(w.propose({ kind: 'close_job', job_id: 'J101' }).code, 'PAYMENT_REQUIRED');
  const c = w.propose({ kind: 'close_job', job_id: 'J101', payment_mode: 'upi' });
  say(w); w.confirm(c.pending_id);
  assert.equal(w.jobById('J101').status, 'closed');
});

test('close blocked while an approval is waiting', () => {
  const w = fresh();
  const p = w.propose({ kind: 'apply_discount', job_id: 'J101', discount_pct: 10 });
  say(w); w.confirm(p.pending_id);
  assert.equal(w.propose({ kind: 'close_job', job_id: 'J101', payment_mode: 'cash' }).code, 'APPROVAL_PENDING');
});

test('register vehicle validates number and model', () => {
  const w = fresh();
  assert.equal(w.propose({ kind: 'register_vehicle', number: 'hello', model: 'R15 V4', owner_name: 'X' }).code, 'BAD_NUMBER');
  assert.equal(w.propose({ kind: 'register_vehicle', number: 'TN 66 Z 4321', model: 'Pulsar', owner_name: 'X' }).code, 'UNKNOWN_MODEL');
  const p = w.propose({ kind: 'register_vehicle', number: 'TN 66 Z 4321', model: 'R15 V4', owner_name: 'Karthik' });
  say(w); w.confirm(p.pending_id);
  assert.equal(w.findVehicle('TN66Z4321').status, 'match');
});

test('spoken yes/no detection', () => {
  for (const y of ['sari', 'Seri.', 'saadi', 'ok', 'Haan theek hai', 'சரி', 'aama podu', 'illa illa, sari']) assert.equal(yesOrNo(y), 'yes', y);
  for (const n of ['illa', 'venam', 'no no', 'nahi', 'வேண்டாம்', 'sari... illa wait']) assert.equal(yesOrNo(n), 'no', n);
  for (const u of ['', 'High flow ready', 'TN45']) assert.equal(yesOrNo(u), 'unclear', u);
});

test('confirm needs a clear yes, not just any speech', () => {
  const w = fresh();
  const p = w.propose({ kind: 'apply_discount', job_id: 'J101', discount_pct: 5 });
  say(w, 'high flow ready');
  assert.equal(w.confirm(p.pending_id).code, 'NOT_A_CLEAR_YES');
  say(w, 'illa');
  assert.equal(w.confirm(p.pending_id).code, 'MECHANIC_SAID_NO');
  assert.equal(w.jobById('J101').discountPct, 0);
});

test('issuing a part that is issued-but-unbilled bills it instead of taking stock again', () => {
  const w = fresh();
  w.counterIssue('J101', 'SPARK-PLUG');
  const p = w.propose({ kind: 'issue_part', job_id: 'J101', part: 'spark plug' });
  assert.match(p.readback, /add 1 x Spark plug/);
  say(w); w.confirm(p.pending_id);
  assert.equal(w.state.parts.find((x) => x.sku === 'SPARK-PLUG').stock, 11);
  assert.equal(w.jobById('J101').leakage, undefined);
});
