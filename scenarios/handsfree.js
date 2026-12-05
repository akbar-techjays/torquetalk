// End-to-end hands-free scenario against the live model (typed lines, one session per person):
// front desk talks with the customer (agent silent) → "job sheet podu" read-back → two mechanics talk while working
// (agent silent) → each says "ellam mudinjiduchu" → one read-back each → job goes to the manager by itself →
// manager reviews by voice and approves → customer asks for an offer.
//
//   node scenarios/handsfree.js            (~₹10–15 of Gemini Live; run it once, not in a loop)
import '../server/env.js'; // .env first: it wins over keys exported in the shell
import { fileURLToPath } from 'node:url';
import { Shop } from '../server/shop.js';
import { Agent } from '../server/agent.js';
import { LiveSession } from '../server/live.js';

const MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const shop = new Shop({ seedPath: fileURLToPath(new URL('../data/seed.json', import.meta.url)) });
// The seed already has an open job (J101) on TN37CD5678. This scenario opens a fresh job sheet for that bike, so drop the seeded one first.
shop.state.jobs = shop.state.jobs.filter((j) => j.vehicleId !== 'V3');
const sessions = new Map();
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok }); console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` – ${detail}` : ''}`); };
let jobId = null;

async function session(id, mode) {
  if (sessions.has(id)) return sessions.get(id);
  const emp = shop.publicEmployee(shop.employee(id));
  const s = { emp, form: {}, said: '', last: 0, lastLoud: 0, lastSpeech: 0 };
  s.agent = new Agent(shop, emp, {
    mode,
    onForm: (f) => { Object.assign(s.form, f); s.agent.setForm(s.form); },
    // The front desk screen submits its form after the spoken yes.
    onSubmit: () => {
      const r = shop.createJob({ ...s.form }, emp);
      console.log(`     📄 job sheet: ${r.ok ? r.job.id : r.error}`);
      if (r.ok) jobId = r.job.id;
    },
  });
  s.live = new LiveSession(s.agent, { apiKey: process.env.GEMINI_API_KEY, model: MODEL });
  s.live.on('transcript', (t) => { s.last = Date.now(); if (t.who === 'agent') { s.said += t.text; s.lastSpeech = Date.now(); } });
  s.live.on('muted', (text) => console.log(`     🔇 (not played) ${text.trim().slice(0, 80)}`));
  s.live.on('tool', (t) => {
    s.last = Date.now();
    if (s.agent.isLoud(t.name, t.result)) s.lastLoud = Date.now();
    const r = t.result || {};
    console.log(`     ⚙ ${t.name} → ${r.ok === false ? `${r.code || r.status || 'blocked'}${r.questions ? `: ${r.questions.join(' | ')}` : ''}` : r.readback || r.summary || (r.noted || []).join('; ') || r.removed || r.active_bike || r.vehicle || (r.filled || []).join(',') || r.status || 'ok'}`);
  });
  await s.live.connect();
  sessions.set(id, s);
  return s;
}
shop.on('agent-event', ({ employeeId, text }) => sessions.get(employeeId)?.live.sendEvent(`${text} Tell the mechanic in one short sentence.`));
// The customer approves extra work on their link after 1.5 s.
shop.on('change', () => {
  for (const a of shop.state.approvals) if (a.status === 'waiting' && !a._auto) { a._auto = true; setTimeout(() => shop.decideConsent(a.id, true, { id: 'customer', name: 'Customer' }), 1500); }
});

/** Type one line as a person; wait until the agent is quiet. Returns what was spoken out loud. */
async function line(id, mode, text) {
  const s = await session(id, mode);
  console.log(`  ${s.emp.name}: ${text}`);
  const sent = Date.now();
  s.said = '';
  s.last = sent;
  s.live.sendText(text);
  const t0 = Date.now();
  while ((Date.now() - s.last < 3000 || s.lastSpeech < s.lastLoud) && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 200));
  const said = s.said.trim();
  if (said) console.log(`     🔊 ${said}`);
  return said;
}

const job = () => shop.jobById(jobId);

async function main() {
  console.log('\n— Front desk (agent listens, says nothing until "job sheet podu")');
  const quiet = [];
  quiet.push(await line('R01', 'quiet', 'Vanakkam sir, vandi number TN 37 CD 5678, Priya madam vandi thaane? Phone 90000 00003.'));
  quiet.push(await line('R01', 'quiet', 'General service pannanum, chain noise varudhu nu solraanga. Odometer 12450, saayangaalam 6 manikku venum.'));
  check('front desk: silent while talking with the customer', quiet.every((x) => !x), quiet.filter(Boolean).join(' | '));
  const rb = await line('R01', 'quiet', 'Sari, job sheet podu');
  check('front desk: reads the form back once on "job sheet podu"', !!rb);
  await line('R01', 'quiet', 'sari');
  check('front desk: spoken yes creates the job sheet', !!jobId && job().complaints.length >= 2, jobId ? job().complaints.join(', ') : 'no job');
  if (!jobId) return done();

  console.log('\n— Mani and Karthik on the same bike (agent silent while they work)');
  await line('M01', 'capture', 'TN 37 CD 5678 paakaporen');
  await line('M02', 'capture', '5678 MT-15 paakaporen');
  const work = [];
  work.push(await line('M01', 'capture', 'General service mudinjiduchu, air filter um maathiten'));
  work.push(await line('M02', 'capture', 'Chain romba loose aa irukku, chain kit maathanum'));
  work.push(await line('M02', 'capture', 'Dei Mani, antha spanner kudu'));
  check('mechanics: agent silent while they work', work.every((x) => !x), work.filter(Boolean).join(' | '));
  check('mechanics: nothing saved before "finished"', job().lines.length === 0 && job().activities.every((a) => a.status === 'pending'));

  console.log('\n— Mani finishes first');
  const m1 = await line('M01', 'capture', 'Ellam mudinjiduchu');
  check('Mani: one read-back on finish', !!m1);
  await line('M01', 'capture', 'sari');
  check('Mani: saved, job still with Karthik', job().activities.find((a) => /general service/i.test(a.name))?.status === 'done' && job().status === 'in_service');

  console.log('\n— Karthik finishes (chain kit needs the customer first)');
  await line('M02', 'capture', 'Ellam mudinjiduchu');
  await line('M02', 'capture', 'Chain adjust pannitten, noise poyiduchu'); // answers the open "Chain noise" question if asked
  await line('M02', 'capture', 'Ellam mudinjiduchu');
  await line('M02', 'capture', 'sari');
  await new Promise((r) => setTimeout(r, 4000)); // customer approves the chain kit
  await line('M02', 'capture', 'Chain kit maathiten');
  await line('M02', 'capture', 'Ellam mudinjiduchu');
  await line('M02', 'capture', 'sari');
  check('job went to the manager by itself when the last mechanic finished', job().status === 'manager_review', job().status);

  console.log('\n— Manager, from anywhere');
  const brief = await line('G01', 'talk', `${shop.vehicleById(job().vehicleId).number} job paaru`);
  check('manager: hears the review summary', !!brief);
  const ans = await line('G01', 'talk', 'Chain kit yaaru pottaanga? Customer okay sonnaangala?');
  check('manager: question answered from the record', /karthik/i.test(ans) || /approv|okay|ok sonn/i.test(ans), ans.slice(0, 80));
  await line('G01', 'talk', 'Sari, approve panni customer-ku anuppu');
  await line('G01', 'talk', 'sari');
  check('manager: approved by voice, bill sent to the customer', job().status === 'customer_notified', job().status);

  console.log('\n— Customer');
  const o = shop.customerRespond(job().token, 'query', 'Any offer on this bill?');
  check('customer: offer applied within the manager\'s limit', o.ok && o.offer?.pct > 0, o.offer ? `${o.offer.pct}% saves ₹${o.offer.saved}` : o.error);
  return done();
}

function done() {
  const cost = [...sessions.values()].reduce((s, x) => s + x.live.summary().costInr, 0);
  const pass = checks.filter((c) => c.ok).length;
  console.log(`\n${pass}/${checks.length} checks passed · AI cost ₹${cost.toFixed(1)}`);
  for (const s of sessions.values()) s.live.close();
  setTimeout(() => process.exit(pass === checks.length ? 0 : 1), 300);
}

main().catch((e) => { console.error(e); done(); });
