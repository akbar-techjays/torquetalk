// Records the demo video from a REAL run: the real server on fresh demo data, the real screens in Chrome, the real
// Gemini Live voice. Only the people are synthetic: their lines are spoken by macOS text-to-speech and streamed to
// the agent as microphone audio, exactly like a phone. Output: demo/torquetalk-demo.mp4 (≤ 2 min) + demo/transcript.md.
//
//   node scripts/demo-video.js            # one full run: ~₹20 of Gemini Live
//   node scripts/demo-video.js --dry      # no Gemini (screens + video pipeline only, agent shows an error)
import '../server/env.js';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { tts, CHUNK } from '../scenarios/audio.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DRY = process.argv.includes('--dry');
const PORT = 8090;
const BASE = `http://localhost:${PORT}`;
const OUT = path.join(root, 'demo');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-demo-'));
const MAX_SEC = 118;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
fs.mkdirSync(OUT, { recursive: true });

// ---------- server (fresh seed data, its own port) ----------
const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: String(PORT), HTTPS_PORT: '8493', PERSIST: '0', DEMO_LOGINS: '1', ENV_KEEP: 'PORT,HTTPS_PORT,PERSIST,DEMO_LOGINS' + (DRY ? ',GEMINI_API_KEY' : ''), ...(DRY ? { GEMINI_API_KEY: 'dry-run' } : {}) },
});
server.stderr.on('data', (d) => { if (/error/i.test(d)) process.stderr.write(`[server] ${d}`); });

// ---------- Chrome over the DevTools protocol ----------
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--remote-debugging-port=9334', `--user-data-dir=${path.join(WORK, 'chrome')}`, '--no-first-run', '--hide-scrollbars',
  '--autoplay-policy=no-user-gesture-required', '--mute-audio', 'about:blank',
], { stdio: 'ignore' });
let cdpWs; let cdpId = 0; const cdpWait = new Map();
const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++cdpId;
  cdpWait.set(id, { resolve, reject });
  cdpWs.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
async function chromeUp() {
  for (let i = 0; i < 50; i++) {
    try { const v = await (await fetch('http://127.0.0.1:9334/json/version')).json(); cdpWs = new WebSocket(v.webSocketDebuggerUrl, { perMessageDeflate: false }); break; } catch { await sleep(200); }
  }
  await new Promise((r) => cdpWs.once('open', r));
  cdpWs.on('message', (d) => { const m = JSON.parse(d); const w = cdpWait.get(m.id); if (w) { cdpWait.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); } });
}
/** One isolated browser (own cookies) per person, like separate phones. */
async function screen(name, { cookie, url, width = 412, height = 915, scale = 2 }) {
  const { browserContextId } = await cdp('Target.createBrowserContext');
  if (cookie) await cdp('Storage.setCookies', { browserContextId, cookies: [{ name: cookie.name, value: cookie.value, domain: 'localhost', path: '/', httpOnly: true }] });
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: width < 600 }, sessionId);
  await cdp('Page.enable', {}, sessionId);
  const s = {
    name, sessionId, width, height,
    go: async (u) => { await cdp('Page.navigate', { url: u.startsWith('http') || u.startsWith('file') ? u : BASE + u }, sessionId); await sleep(1800); },
    eval: async (expr) => (await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId)).result?.value,
    shot: async (file) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId); fs.writeFileSync(file, Buffer.from(r.data, 'base64')); return file; },
  };
  if (url) await s.go(url);
  return s;
}

// ---------- people: a logged-in "phone" that streams the mic and hears the agent ----------
async function login(id, pin) {
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, pin }) });
  const [pair] = (r.headers.get('set-cookie') || '').split(';');
  const [name, ...v] = pair.split('=');
  return { name, value: decodeURIComponent(v.join('=')), header: pair };
}
const VOICES = { R01: 'Tara', M01: 'Rishi', M02: 'Aman', G01: 'Rishi' };
async function person(id, pin, label) {
  const cookie = await login(id, pin);
  const p = { id, label, cookie, audio: [], said: '', last: 0, tools: [], pending: null };
  p.ws = new WebSocket(`ws://localhost:${PORT}/ws`, { headers: { cookie: cookie.header } });
  await new Promise((r) => p.ws.once('open', r));
  p.ws.on('message', (d, bin) => {
    if (bin) { p.audio.push(Buffer.from(d)); p.last = Date.now(); return; }
    const m = JSON.parse(d.toString());
    if (m.type === 'transcript' && m.who === 'agent') { p.said += m.text; p.last = Date.now(); }
    if (m.type === 'transcript' && m.who === 'user') { p.heard = (p.heard || '') + m.text; p.last = Date.now(); }
    if (m.type === 'tool') {
      if (p.heard) { log(`     👂 ${p.heard.trim()}`); p.heard = ''; }
      p.tools.push(m); p.last = Date.now();
      log(`     ⚙ ${m.name} ${m.ok ? '' : `(${m.code})`} ${m.summary || ''}${m.name === 'fill_job_fields' ? ` ${JSON.stringify(m.args)}` : ''}`);
    }
    if (m.type === 'pending') p.pending = m.pending;
  });
  p.ws.send(JSON.stringify({ type: 'start' }));
  await sleep(2500);
  return p;
}
/** Speak a line (or press a button) and wait until the agent is done. Returns { human, agent, agentPcm }. */
async function turn(p, { say, action }) {
  p.audio = []; p.said = ''; p.tools = [];
  const t0 = Date.now();
  p.last = t0;
  let human = null;
  if (say) {
    log(`  ${p.label}: ${say}`);
    human = tts(say, WORK, VOICES[p.id]);
    for (let i = 0; i < human.length; i += CHUNK) { p.ws.send(Buffer.from(human.slice(i, i + CHUNK).buffer.slice(0))); await sleep(40); }
    const quiet = Buffer.alloc(CHUNK * 2);
    for (let i = 0; i < 30; i++) { p.ws.send(quiet); await sleep(40); }
  } else if (action) {
    log(`  ${p.label}: [${action.type}]`);
    p.ws.send(JSON.stringify(action));
  }
  // Keep a silent mic open while the agent works, then wait for 3.5 s of quiet.
  const quiet = Buffer.alloc(CHUNK * 2);
  // Wait for the first reply (up to 12 s: a briefing takes a moment), then for 3.5 s of quiet.
  while (Date.now() - t0 < 40000 && (Date.now() - p.last < 3500 || (p.last <= t0 && Date.now() - t0 < 12000))) { p.ws.send(quiet); await sleep(40); }
  const agentPcm = Buffer.concat(p.audio);
  if (p.said.trim()) log(`     🔊 ${p.said.trim()}`);
  return { human, agent: p.said.trim(), agentPcm, tools: p.tools.map((t) => t.name) };
}

// ---------- audio + slides ----------
function wav(file, int16, rate = 24000) {
  const data = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}
const up = (a16) => { const out = new Int16Array(Math.floor(a16.length * 1.5)); for (let i = 0; i < out.length; i++) { const x = i / 1.5; const j = Math.floor(x); out[i] = (a16[j] || 0) + ((a16[j + 1] || 0) - (a16[j] || 0)) * (x - j); } return out; };
const silence = (sec) => new Int16Array(Math.round(24000 * sec));
const join = (...parts) => { const n = parts.reduce((s, p) => s + p.length, 0); const out = new Int16Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const pcm16 = (buf) => new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 2)));
const narrate = (text) => { const f = path.join(WORK, `n${Date.now()}${Math.random()}.wav`); execFileSync('say', ['-v', 'Rishi', '-r', '185', '-o', f, '--data-format=LEI16@24000', text]); const b = fs.readFileSync(f); return pcm16(b.subarray(44)); };

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const CSS = `*{box-sizing:border-box}body{margin:0;width:1920px;height:1080px;background:#0e1726;color:#eef2f7;font:28px/1.35 -apple-system,"Segoe UI",Roboto,sans-serif;display:flex;flex-direction:column;padding:48px 64px;gap:28px;overflow:hidden}
.top{display:flex;align-items:center;gap:20px}.chip{background:#f5b301;color:#111;font-weight:800;border-radius:999px;padding:6px 18px;font-size:24px;letter-spacing:.04em;text-transform:uppercase}
h1{margin:0;font-size:46px;line-height:1.15}.body{flex:1;display:flex;gap:48px;min-height:0}.shots{display:flex;gap:28px;align-items:flex-start;flex-shrink:0}
.phone{height:860px;border-radius:44px;border:10px solid #000;box-shadow:0 20px 60px #0008;background:#fff}.desk{width:1060px;border-radius:14px;border:8px solid #000;box-shadow:0 20px 60px #0008}
.talk{flex:1;display:flex;flex-direction:column;gap:22px;justify-content:center;min-width:0}.b{border-radius:22px;padding:22px 28px}.who{font-size:20px;font-weight:800;opacity:.75;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
.h{background:#1f2d44}.a{background:#e8f6ee;color:#0b3d22}.m{background:#2a2a2a;color:#bbb;font-style:italic}.note{color:#9fb3c8;font-size:24px}`;
async function slide(stage, file, html) {
  const page = path.join(WORK, `${path.basename(file)}.html`);
  fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>${CSS}</style><body>${html}</body>`);
  await stage.go(`file://${page}`);
  await stage.shot(file);
}
function talkHtml(t) {
  return `${t.human ? `<div class="b h"><div class="who">${esc(t.who)} says</div>“${esc(t.humanText)}”</div>` : ''}
    ${t.agent ? `<div class="b a"><div class="who">TorqueTalk (Gemini Live) says</div>“${esc(t.agent)}”</div>` : t.silentNote ? `<div class="b m">🔇 ${esc(t.silentNote)}</div>` : ''}
    ${t.note ? `<div class="note">${esc(t.note)}</div>` : ''}`;
}

// ---------- the story ----------
async function main() {
  await sleep(2500);
  await chromeUp();
  const stage = await screen('stage', { width: 1920, height: 1080, scale: 1 });
  const desk = await person('R01', '1111', 'Divya (front desk)');
  const mani = await person('M01', '2222', 'Mani');
  const karthik = await person('M02', '3333', 'Karthik');
  const boss = await person('G01', '9999', 'Rajesh (manager)');
  const scr = {
    desk: await screen('desk', { cookie: desk.cookie, url: '/reception' }),
    mani: await screen('mani', { cookie: mani.cookie, url: '/mechanic' }),
    karthik: await screen('karthik', { cookie: karthik.cookie, url: '/mechanic' }),
    boss: await screen('boss', { cookie: boss.cookie, url: '/manager', width: 1440, height: 900, scale: 1.5 }),
  };
  const beats = []; // what goes into the video
  const shot = async (name) => scr[name].shot(path.join(WORK, `${name}-${beats.length}-${Date.now()}.png`));
  async function beat(p, step, { chip, title, shots, keep = 1, silentNote, note, who }) {
    const r = await turn(p, step);
    await sleep(900);
    const imgs = [];
    for (const s of shots || []) imgs.push({ file: await shot(s), desk: s === 'boss' || s === 'activity' });
    beats.push({ chip, title, imgs, keep, who: who || p.label, human: r.human, humanText: step.show || step.say, agent: r.agent, agentPcm: r.agentPcm, silentNote: r.agent ? null : silentNote, note });
    return r;
  }
  const board = async () => (await (await fetch(`${BASE}/api/board`, { headers: { cookie: boss.cookie.header } })).json());
  // The job sheet the front desk just created (whatever plate the agent heard).
  const jobOf = async () => [...(await board()).jobs].sort((a, b) => b.createdAt - a.createdAt).find((j) => j.vehicle.owner === 'Arun');

  if (DRY) {
    // Pipeline check only: create the job through the API and render the screens, no agent.
    await fetch(`${BASE}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: desk.cookie.header }, body: JSON.stringify({ number: 'TN38KL2468', model: 'MT-15', owner: 'Arun', phone: '9876543210', complaints: ['General service', 'Chain noise'], lang: 'ta' }) });
    await sleep(1000);
    const j = await jobOf();
    for (const s of ['desk', 'mani']) await scr[s].go(s === 'desk' ? '/reception' : '/mechanic');
    beats.push({ chip: 'Dry run', title: 'Front desk screen', imgs: [{ file: await shot('desk') }], keep: 1, silentNote: 'dry run', who: 'Divya' });
    await scr.boss.go(`/manager?job=${j.id}`);
    beats.push({ chip: 'Dry run', title: 'Manager screen', imgs: [{ file: await shot('boss'), desk: true }], keep: 1, silentNote: 'dry run', who: 'Rajesh' });
    return render(stage, beats, {});
  }

  // 1. Front desk
  await beat(desk, { say: 'Vanakkam sir. Peru Arun, vandi MT-15. Number T N, three eight, K L, two four six eight. Phone nine eight seven six five, four three two one zero.', show: 'Vanakkam sir. Peru Arun, vandi MT-15. Number TN 38 KL 2468. Phone 98765 43210.' }, { chip: '1 · Front desk', title: 'The advisor talks to the customer. TorqueTalk just listens and fills the job sheet.', shots: ['desk'], silentNote: 'TorqueTalk stays quiet – the form fills itself on screen.' });
  await beat(desk, { say: 'General service pannanum, chain noise varudhu. Odometer 12450, saayangaalam 6 manikku venum.' }, { chip: '1 · Front desk', title: 'No back-and-forth: complaints, odometer and delivery time are captured silently.', shots: ['desk'], silentNote: 'Still silent – nobody has to wait for the assistant.' });
  await beat(desk, { say: 'Sari, job sheet podu.' }, { chip: '1 · Front desk', title: 'One read-back at the end…', shots: ['desk'] });
  await beat(desk, { say: 'Sari.' }, { chip: '1 · Front desk', title: '…and one “sari” creates the job sheet. The customer gets a tracking QR.', shots: ['desk'], note: 'Nothing is saved without a spoken yes – enforced in code, not in the prompt.' });
  const job = await jobOf();
  if (!job) {
    const err = await scr.desk.eval(`(document.getElementById('err')?.textContent || '') + ' | form: ' + JSON.stringify(Object.fromEntries(new FormData(document.getElementById('sheet'))))`);
    await scr.desk.shot(path.join(OUT, 'failed-desk.png'));
    throw new Error(`job sheet was not created: ${err}`);
  }
  log(`  job ${job.id} for ${job.vehicle.number}`);

  // 2. Mechanics
  await beat(mani, { say: '2468 MT-15 paakaporen.' }, { keep: 0, shots: [] });
  await beat(mani, { action: { type: 'brief' } }, { chip: '2 · Mechanic', title: 'Mani picks the bike and presses ▶ Briefing: what to do, what the customer was told, which parts to take.', shots: ['mani'], who: 'Mani taps ▶' });
  await beat(karthik, { say: '2468 MT-15 paakaporen.' }, { keep: 0, shots: [] });
  await beat(mani, { say: 'General service mudinjiduchu, air filter um maathiten.' }, { chip: '2 · Hands-free', title: 'Mechanics just work and talk. Every item is noted on screen – nothing is saved yet.', shots: ['mani'], silentNote: 'Silent – noted: General service done, Air filter.' });
  await beat(karthik, { say: 'Chain romba loose aa irukku, chain kit maathanum.' }, { chip: '2 · Two mechanics, one bike', title: 'Karthik finds extra work. It is flagged for customer approval, not added silently.', shots: ['karthik'], silentNote: 'Silent – noted as extra work that needs the customer’s OK.' });
  await beat(karthik, { say: 'Dei Mani, antha spanner kudu.' }, { keep: 0, shots: [] });
  await beat(mani, { say: 'Ellam mudinjiduchu.' }, { chip: '3 · Finish', title: '“Ellam mudinjiduchu”: everything is checked against the job sheet and the parts counter, and read back once.', shots: ['mani'] });
  await beat(mani, { say: 'Sari.' }, { chip: '3 · Finish', title: 'One yes saves all of it. Karthik is still working, so the job waits.', shots: ['mani'] });

  for (let i = 0; i < 5; i++) {
    const j = await jobOf();
    if (j.status === 'manager_review') break;
    const waiting = j.approvals.find((a) => a.status === 'waiting');
    if (waiting) {
      // The customer approves the chain kit on their link.
      const cust = scr.cust || (scr.cust = await screen('cust', { url: `/c/${j.token}` }));
      await cust.go(`/c/${j.token}`);
      beats.push({ chip: '4 · Customer', title: 'The customer approves the extra work on their phone link – in Tamil.', imgs: [{ file: await cust.shot(path.join(WORK, `cust-a-${Date.now()}.png`)) }], keep: 1, silentNote: 'The customer taps Approve.', who: 'Customer' });
      await cust.eval(`document.querySelector('button[data-consent][data-yes="1"]')?.click()`);
      await sleep(4000);
      await beat(karthik, { say: 'Chain kit maathiten.' }, { keep: 0, shots: [] });
      continue;
    }
    const r = await beat(karthik, { say: 'Ellam mudinjiduchu.' }, { chip: '3 · Finish', title: 'Karthik finishes. Anything unclear is asked once, at the end.', shots: ['karthik'], keep: i === 0 ? 1 : 0 });
    if (karthik.pending) { await beat(karthik, { say: 'Sari.' }, { chip: '3 · Finish', title: 'Last mechanic done: the job goes to the manager by itself.', shots: ['karthik'], keep: 0 }); continue; }
    if (/chain noise|noise/i.test(r.agent)) await beat(karthik, { say: 'Chain adjust pannitten, noise poyiduchu.' }, { keep: 0, shots: [] });
  }
  const done = await jobOf();
  if (beats.length) beats.findLast((b) => b.chip === '3 · Finish').keep = 1;
  log(`  job status: ${done.status}`);

  // 3. Manager, from anywhere
  await scr.boss.go(`/manager?job=${done.id}`);
  await beat(boss, { action: { type: 'brief', jobId: done.id } }, { chip: '5 · Manager, anywhere', title: 'The manager opens the job. TorqueTalk starts with what needs attention.', shots: ['boss'], who: 'Rajesh taps ▶' });
  await beat(boss, { say: 'Chain kit yaaru pottaanga? Customer okay sonnaangala?' }, { chip: '5 · Manager', title: 'Questions are answered only from the records: who did what, approvals, parts counter, estimate.', shots: ['boss'] });
  await beat(boss, { say: 'Sari, approve panni customer-ku anuppu.' }, { chip: '5 · Manager', title: 'Approve by voice – read back first.', shots: ['boss'], keep: 0 });
  await beat(boss, { say: 'Sari.' }, { chip: '5 · Manager', title: 'Approved: the final bill goes to the customer.', shots: ['boss'] });

  // 4. Customer asks for an offer
  const fin = await jobOf();
  const cust = scr.cust || (scr.cust = await screen('cust', { url: `/c/${fin.token}` }));
  await cust.go(`/c/${fin.token}`);
  await cust.eval(`document.getElementById('cOffer')?.click()`);
  await sleep(2500);
  beats.push({ chip: '6 · Customer', title: '“Any offer?” – the agent gives up to the limit the manager set; more goes to the manager.', imgs: [{ file: await cust.shot(path.join(WORK, `cust-b-${Date.now()}.png`)) }], keep: 1, silentNote: 'Customer taps “Any offer?” – 5% applied at once.', who: 'Customer' });

  // 5. Activity + cost
  const act = await screen('activity', { cookie: boss.cookie, url: '/activity', width: 1440, height: 900, scale: 1.5 });
  const stats = (await (await fetch(`${BASE}/api/activity`, { headers: { cookie: boss.cookie.header } })).json()).stats || {};
  beats.push({ chip: '7 · Every step audited', title: `Every agent action, every human decision, reply time and AI cost – ₹${Math.round(stats.costPerJobInr || stats.costInr || 0)} for this whole job.`, imgs: [{ file: await act.shot(path.join(WORK, `act-${Date.now()}.png`)), desk: true }], keep: 1, silentNote: null, who: '' });

  await render(stage, beats, stats);
}

async function render(stage, beats, stats) {
  const segs = [];
  const add = async (html, audio, minSec = 3) => {
    const i = segs.length;
    const png = path.join(WORK, `slide-${i}.png`);
    await slide(stage, png, html);
    const a = audio.length / 24000 < minSec ? join(audio, silence(minSec - audio.length / 24000)) : audio;
    const w = path.join(WORK, `slide-${i}.wav`);
    wav(w, a);
    segs.push({ png, wav: w, sec: a.length / 24000 });
  };
  await add(`<div style="margin:auto;text-align:center"><div class="chip" style="display:inline-block">Build with Google Gemini · Theme 2</div><h1 style="font-size:96px;margin:30px 0 10px">TorqueTalk</h1><div style="font-size:40px;color:#9fb3c8">The job-sheet agent that listens – and speaks only when a person has to decide.</div><div class="note" style="margin-top:40px">Real run: Gemini Live agents, real app screens. People’s lines are text-to-speech.</div></div>`,
    join(narrate('TorqueTalk. A Gemini Live agent for two-wheeler workshops. It listens while people work, keeps the job sheet, and speaks only when a person has to decide.'), silence(0.4)));
  await add(`<div style="margin:auto;max-width:1400px"><div class="chip" style="display:inline-block">The problem</div><h1 style="margin-top:24px">Paper job cards, parts given out but never billed, and no one has hands free to type.</h1><div class="note" style="margin-top:24px">Nobody will hold a conversation with an app to fill a form. So TorqueTalk doesn’t ask them to.</div></div>`,
    join(narrate('In Indian workshops, job cards are on paper, parts leak out unbilled, and mechanics have greasy hands. So the agent does the paperwork from what people already say.'), silence(0.3)));
  const picked = beats.filter((b) => b.keep);
  for (const b of picked) {
    const imgs = b.imgs.map((x) => `<img class="${x.desk ? 'desk' : 'phone'}" src="file://${x.file}">`).join('');
    const audio = join(b.human ? up(b.human) : new Int16Array(0), silence(0.35), b.agentPcm?.length ? pcm16(b.agentPcm) : new Int16Array(0), silence(0.5));
    await add(`<div class="top"><span class="chip">${esc(b.chip)}</span></div><h1>${esc(b.title)}</h1><div class="body"><div class="shots">${imgs}</div><div class="talk">${talkHtml(b)}</div></div>`, audio, b.agentPcm?.length || b.human ? 3 : 5);
  }
  await add(`<div style="margin:auto;text-align:center;max-width:1500px"><h1 style="font-size:64px">Silent by default. One “sari” per job, not per item.</h1><div style="font-size:34px;color:#9fb3c8;margin-top:28px">Gemini Live (native audio, function calling) · one agent per employee · every write behind a code-enforced spoken yes · Tamil, Hindi, English</div><div class="note" style="margin-top:36px">AI cost for this job: ₹${Math.round(stats.costPerJobInr || stats.costInr || 0)} · median reply ${stats.serverMs ? (stats.serverMs / 1000).toFixed(1) + ' s' : 'under a second'}</div></div>`,
    join(narrate('Silent by default. One yes per job, not per item. Every write is checked in code, and the manager and customer stay in the loop.'), silence(0.6)));

  // Fit in two minutes: drop the longest optional beats' tails by speeding up slightly if needed.
  const total = segs.reduce((s, x) => s + x.sec, 0);
  const tempo = total > MAX_SEC ? Math.min(1.25, total / MAX_SEC) : 1;
  log(`\n  ${segs.length} slides, ${total.toFixed(1)} s${tempo > 1 ? ` → tempo ${tempo.toFixed(2)}` : ''}`);
  const list = [];
  for (const [i, s] of segs.entries()) {
    const mp4 = path.join(WORK, `seg-${i}.mp4`);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', s.png, '-i', s.wav, '-filter:a', `atempo=${tempo}`, '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-shortest', mp4]);
    list.push(`file '${mp4}'`);
  }
  fs.writeFileSync(path.join(WORK, 'list.txt'), list.join('\n'));
  const out = path.join(OUT, DRY ? 'torquetalk-demo-dry.mp4' : 'torquetalk-demo.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(WORK, 'list.txt'), '-c', 'copy', '-movflags', '+faststart', out]);
  fs.writeFileSync(path.join(OUT, 'transcript.md'), `# Demo run transcript\n\n${beats.map((b) => `- **${b.who}**: ${b.humanText ? `“${b.humanText}”` : '(action)'}${b.agent ? `\n  - **TorqueTalk**: “${b.agent}”` : '\n  - (agent silent)'}`).join('\n')}\n`);
  log(`  video: ${out}`);
}

main().catch((e) => { console.error('demo failed:', e.message); process.exitCode = 1; }).finally(() => {
  try { chrome.kill(); } catch { /* gone */ }
  try { server.kill(); } catch { /* gone */ }
  setTimeout(() => process.exit(), 500);
});
