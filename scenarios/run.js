// End-to-end scenario against the live model: reception intake → two mechanics on one bike → customer consent →
// manager return → re-complete → approve → customer confirms → payment. Each employee gets their own agent session.
//
//   node scenarios/run.js                         # typed lines
//   node scenarios/run.js --voice                 # spoken lines (macOS `say`), streamed in real time
//   node scenarios/run.js --voice --noise synth --snr 10
//   node scenarios/run.js --voice --noise recordings/bay.pcm --snr 5
//   node scenarios/run.js --files recordings/     # replay recorded mechanic takes (16 kHz PCM16) to Mani's agent, no checks
import '../server/env.js'; // .env first: it wins over keys exported in the shell
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Shop } from '../server/shop.js';
import { Agent } from '../server/agent.js';
import { LiveSession } from '../server/live.js';
import { tts, readPcm, makeNoise, rms, streamPcm, CHUNK } from './audio.js';
// These scenarios test the one-read-back-per-item flow; scenarios/handsfree.js tests the hands-free one.
process.env.MECHANIC_MODE ??= 'readback';
process.env.RECEPTION_MODE ??= 'chat';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const VOICE = args.includes('--voice');
const FILES = opt('files');
const noise = makeNoise(opt('noise'), Number(opt('snr', 10)));
const MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-run-'));

const shop = new Shop({ seedPath });
const sessions = new Map();
const stats = { yes: 0, codeLeaks: 0, firstAudio: [], blocked: [] };

/** Print what the agent said so far (turnComplete can arrive before the speech that follows a tool call). */
function flush(s) {
  if (s.heard?.trim()) { console.log(`     👂 heard: ${s.heard.trim()}`); s.heard = ''; }
  if (/tool_code|propose_update|confirm_update|pending_id|```/.test(s.agentText)) stats.codeLeaks++;
  if (s.agentText.trim()) { console.log(`     🤖 ${s.agentText.trim()}`); s.lastSaid = s.agentText.trim(); }
  s.agentText = '';
}

async function session(id) {
  if (sessions.has(id)) return sessions.get(id);
  const emp = shop.publicEmployee(shop.employee(id));
  const s = { emp, form: {}, agentText: '', last: Date.now(), lastTool: 0, lastSpeech: 0 };
  s.agent = new Agent(shop, emp, { onForm: (f) => Object.assign(s.form, f) });
  s.live = new LiveSession(s.agent, { apiKey: process.env.GEMINI_API_KEY, model: MODEL });
  s.live.on('transcript', (t) => { s.last = Date.now(); if (t.who === 'user' && VOICE) s.heard = (s.heard || '') + t.text; if (t.who === 'agent') { s.agentText += t.text; s.lastSpeech = Date.now(); } });
  s.live.on('tool', (t) => {
    flush(s);
    s.last = Date.now();
    s.lastTool = Date.now();
    if (t.result?.ok === false) stats.blocked.push(t.result.code || t.result.status);
    const r = t.result || {};
    console.log(`     ⚙ ${t.name} → ${r.ok === false ? `BLOCKED ${r.code || r.status}` : r.summary || r.readback || r.active_bike || r.status || (r.filled || []).join(',') || 'ok'}`);
  });
  s.live.on('claim', (said) => { stats.claims = (stats.claims || 0) + 1; console.log(`     🛑 corrected a "done" claim with nothing saved: ${said}`); });
  s.live.on('turn', (t) => {
    s.last = Date.now();
    if (t.serverFirstAudioMs != null) stats.firstAudio.push(t.serverFirstAudioMs);
  });
  await s.live.connect();
  sessions.set(id, s);
  return s;
}
shop.on('agent-event', ({ employeeId, text }) => sessions.get(employeeId)?.live.sendEvent(`${text} Tell the mechanic in one short sentence.`));

/** Say (or type) one line as an employee and wait until their agent goes quiet. */
async function line(id, text, pcm) {
  const s = await session(id);
  // Like a real mechanic: answer an open read-back before moving on, and don't say "sari" when nothing was asked.
  const isYes = /^(sari|ok|aama|haan)\b/i.test(text);
  const open = s.agent.ctx.pending.size > 0;
  if (!pcm && !isYes && open) { console.log('     (answers the open read-back first)'); await line(id, 'sari'); }
  if (!pcm && isYes && !open && !/\?\s*$/.test(s.lastSaid || '')) { console.log(`  ${s.emp.name}: (skips "${text}", nothing was asked)`); return; }
  if (/^(sari|ok|aama|haan)/i.test(text)) stats.yes++;
  console.log(`  ${s.emp.name}: ${pcm || VOICE ? '(spoken) ' : ''}${text}`);
  const sent = Date.now();
  s.last = sent - 1;
  if (pcm || VOICE) {
    const audio = pcm || tts(text, tmp);
    await streamPcm((buf) => s.live.sendAudio(buf), audio, noise);
  } else {
    s.live.sendText(text);
  }
  const t0 = Date.now();
  // Like a person: wait for the agent to start answering, then until it has gone quiet AND has spoken since its last
  // tool call (the read-back or question).
  while (s.last < sent && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 100));
  while ((Date.now() - s.last < 3000 || s.lastSpeech < s.lastTool) && Date.now() - t0 < 40000) {
    await new Promise((r) => setTimeout(r, 200));
    if (noise && (pcm || VOICE)) s.live.sendAudio(Buffer.from(Int16Array.from(noise(CHUNK, 3000)).buffer));
  }
  flush(s);
}

// Customer approves any extra work on their link after 1.5 s.
shop.on('change', () => {
  for (const a of shop.state.approvals) if (a.status === 'waiting' && !a._auto) { a._auto = true; setTimeout(() => shop.decideConsent(a.id, true, { id: 'customer', name: 'Customer' }), 1500); }
});

async function main() {
  if (FILES) {
    for (const f of fs.readdirSync(FILES).filter((x) => /\.(pcm|wav)$/.test(x)).sort()) await line('M01', f, readPcm(path.join(FILES, f)));
    return finish(false);
  }
  const mgr = shop.publicEmployee(shop.employee('G01'));

  console.log('\n— Reception');
  await line('R01', 'Vandi number TN 45 AB 1234, owner Ravi Kumar, phone 90000 00001');
  await line('R01', 'AB thaan, FZ vandi');
  await line('R01', 'General service venum, front brake noise irukku, engine oil change um pannanum. Odometer 15200, evening 6 manikku venum');
  const form = sessions.get('R01').form;
  console.log('     form:', JSON.stringify(form));
  const created = shop.createJob({ ...form, phone: form.phone || '9000000001' }, shop.publicEmployee(shop.employee('R01')));
  console.log('     create:', created.ok ? created.job.id : created.error);
  const job = created.ok ? shop.jobById(created.job.id) : null;
  if (!job) return finish(true);

  console.log('\n— Mani');
  for (const t of ['TN 45 AB 1234 paakaporen', 'A B', 'general service mudinjiduchu', 'sari', 'front brake pad maathiten', 'sari']) await line('M01', t);

  console.log('\n— Karthik');
  for (const t of ['Ravi Kumar FZ vandi, AB 1234', 'AB, FZ', 'general service done', 'engine oil change pannitten', 'sari',
    'chain romba loose, chain kit maathanum', 'sari', 'brake noise sari aayiduchu, pad maathinathum', 'sari', 'chain kit maathiten', 'sari',
    'ellam mudinjiduchu, service complete', 'sari']) await line('M02', t);

  for (let i = 0; i < 3 && job.status !== 'manager_review'; i++) {
    console.log(`\n— Not in review yet (${job.status}), Karthik tries again`);
    for (const t of ['service complete', 'sari']) await line('M02', t);
  }
  console.log('\n— Manager returns it');
  console.log('     return:', shop.review(job.id, 'return', 'Check rear brake also', mgr).ok);
  await new Promise((r) => setTimeout(r, 3000));
  for (const t of ['rear brake check panniten, ellam ok', 'sari', 'service complete', 'sari']) await line('M02', t);

  console.log('\n— Manager, customer, counter');
  console.log('     approve:', shop.review(job.id, 'approve', '', mgr).ok, '· notify:', shop.notifyCustomer(job.id, mgr).ok,
    '· confirm:', shop.customerRespond(job.token, 'confirmed').ok, '· pay:', shop.recordPayment(job.id, 'upi', '', shop.publicEmployee(shop.employee('R01'))).ok);
  return finish(true, job, form);
}

function finish(withChecks, job, form) {
  for (const s of sessions.values()) flush(s);
  for (const s of sessions.values()) s.live.close();
  if (withChecks && job) {
    const name = (id) => shop.employee(id)?.name;
    const act = (re) => job.activities.find((a) => re.test(a.name));
    const stock = (sku) => shop.state.parts.find((p) => p.sku === sku).stock;
    const updates = shop.log.filter((e) => e.type === 'update' && e.jobId === job.id).length;
    const checks = [
      ['Form: plate, owner, phone filled', form.number === 'TN45AB1234' && /ravi/i.test(form.owner || '') && /9000000001/.test(String(form.phone || '').replace(/\D/g, ''))],
      ['Form: 3 complaints', (form.complaints || []).length >= 3],
      ['Job opened on the right bike (V1, not the AV twin)', job.vehicleId === 'V1'],
      ['Both mechanics on the job sheet', ['M01', 'M02'].every((id) => job.mechanics[id])],
      ['General service done by Mani', name(act(/general service/i)?.doneBy) === 'Mani'],
      ['Oil change done by Karthik', name(act(/oil/i)?.doneBy) === 'Karthik'],
      ['Karthik\'s repeat "general service done" was refused', stats.blocked.includes('ALREADY_DONE') || shop.log.filter((e) => e.type === 'update' && e.jobId === job.id && /general service/i.test(e.text)).length === 1],
      ['Front pad from stock (6 → 5)', stock('BRK-PAD-F') === 5],
      ['Extra chain work asked the customer, then added', shop.state.approvals.some((a) => a.jobId === job.id && a.status === 'approved') && job.activities.some((a) => a.source === 'found') && stock('CHAIN-KIT') === 2],
      ['Manager\'s return item resolved', job.activities.filter((a) => a.source === 'manager').every((a) => a.status !== 'pending') && job.reviews.length >= 2],
      ['Job closed with payment', job.status === 'closed' && job.payment?.mode === 'upi'],
      ['No other bike touched', shop.jobById('J101').lines.length === 0 && shop.jobById('J101').activities.every((a) => a.status === 'pending')],
      ['Every saved update had a yes', updates <= stats.yes],
      ['No code spoken', stats.codeLeaks === 0],
    ];
    const passed = checks.filter((c) => c[1]).length;
    console.log(`\n${VOICE ? `Spoken run${noise ? ` with noise (${opt('snr', 10)} dB)` : ''}` : 'Typed run'}: ${passed}/${checks.length} checks`);
    for (const [n, ok] of checks) console.log(`  ${ok ? '✔' : '✘'} ${n}`);
    console.log(`  bill ₹${shop.jobView(job).bill.total} · blocked: ${stats.blocked.join(', ') || 'none'}`);
  }
  // Unit economics for this one job: every agent session that worked on it (reception + both mechanics).
  const sums = [...sessions.values()].map((x) => x.live.summary());
  const tot = (k) => sums.reduce((a, m) => a + (m[k] || 0), 0);
  console.log(`  AI voice cost for this job: ₹${tot('costInr').toFixed(2)} · audio in ${tot('audioInMin').toFixed(2)} min, out ${tot('audioOutMin').toFixed(2)} min · ${tot('turns')} turns · ${tot('toolCalls')} tool calls · ${tot('tokens')} tokens`);
  const parts = {};
  for (const x of sessions.values()) for (const [k, v] of Object.entries(x.live.metrics.cost || {})) parts[k] = (parts[k] || 0) + v;
  console.log(`  cost split (₹): ${Object.entries(parts).map(([k, v]) => `${k} ${k === 'calls' ? v : (v * 88).toFixed(2)}`).join(' · ')}`);
  const fa = [...stats.firstAudio].sort((a, b) => a - b);
  if (fa.length) console.log(`  first-audio median ${fa[Math.floor(fa.length / 2)]} ms (server side)`);
  setTimeout(() => process.exit(0), 300);
}

main().catch((e) => { console.error(e); process.exit(1); });
