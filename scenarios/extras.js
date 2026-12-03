// The theme's other demo claims, checked against the live model:
//   1. correction inside one sentence     ("engine oil done, illa illa, air filter maathiten" → only the air filter)
//   2. correction of a read-back           ("illa, spark plug" after the air-filter read-back → cancelled, spark plug instead)
//   3. barge-in (spoken only)              mechanic talks over the agent → agent stops and handles the new line
//   4. Hindi / Hinglish mechanic           replies in Hindi, read-back ends "theek hai?", "haan" confirms
//
//   node scenarios/extras.js                 # typed (barge-in is skipped: it needs audio)
//   node scenarios/extras.js --voice         # spoken via macOS `say` (Rishi for Tanglish, Lekha for Hindi)
//   node scenarios/extras.js --voice --noise synth --snr 10
import '../server/env.js'; // .env first: it wins over keys exported in the shell
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Shop } from '../server/shop.js';
import { Agent } from '../server/agent.js';
import { LiveSession } from '../server/live.js';
import { tts, makeNoise, streamPcm } from './audio.js';
// These scenarios test the one-read-back-per-item flow; scenarios/handsfree.js tests the hands-free one.
process.env.MECHANIC_MODE ??= 'readback';
process.env.RECEPTION_MODE ??= 'chat';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const VOICE = args.includes('--voice');
const noise = makeNoise(opt('noise'), Number(opt('snr', 10)));
const MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-extras-'));
const shop = new Shop({ seedPath: fileURLToPath(new URL('../data/seed.json', import.meta.url)) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(id) {
  const emp = shop.publicEmployee(shop.employee(id));
  const s = { emp, text: '', all: '', tools: [], last: Date.now(), lastTool: 0, lastSpeech: 0, audioAt: 0, interrupted: 0 };
  s.agent = new Agent(shop, emp);
  s.live = new LiveSession(s.agent, { apiKey: process.env.GEMINI_API_KEY, model: MODEL });
  s.live.on('transcript', (t) => { s.last = Date.now(); if (t.who === 'user' && VOICE) s.heard = (s.heard || '') + t.text; if (t.who === 'agent') { s.text += t.text; s.all += t.text; s.lastSpeech = Date.now(); } });
  s.live.on('audio', () => { s.audioAt = Date.now(); });
  s.live.on('claim', (said) => console.log(`     🛑 corrected a "done" claim with nothing saved: ${said}`));
  s.live.on('interrupted', () => { s.interrupted++; console.log('     ✂ agent interrupted'); });
  s.live.on('tool', (t) => {
    flush(s);
    s.last = s.lastTool = Date.now();
    const r = t.result || {};
    s.tools.push({ name: t.name, ok: r.ok !== false, code: r.code, args: t.args, r });
    console.log(`     ⚙ ${t.name} → ${r.ok === false ? `BLOCKED ${r.code || r.status}` : r.summary || r.readback || r.active_bike || r.status || 'ok'}`);
  });
  await s.live.connect();
  return s;
}
function flush(s) { if (s.heard?.trim()) { console.log(`     👂 heard: ${s.heard.trim()}`); s.heard = ''; } if (s.text.trim()) { console.log(`     🤖 ${s.text.trim()}`); s.asked = /\?\s*$/.test(s.text.trim()); } s.text = ''; }

/** Say or type a line and wait for the agent to answer and go quiet. */
async function line(s, text, { voice = 'Rishi', spoken = text } = {}) {
  console.log(`  ${s.emp.name}: ${VOICE ? '(spoken) ' : ''}${text}`);
  const sent = Date.now();
  s.last = sent - 1;
  if (VOICE) await streamPcm((b) => s.live.sendAudio(b), tts(spoken, tmp, voice), noise);
  else s.live.sendText(text);
  const t0 = Date.now();
  while (s.last < sent && Date.now() - t0 < 20000) await sleep(100);
  while ((Date.now() - s.last < 3000 || s.lastSpeech < s.lastTool) && Date.now() - t0 < 40000) await sleep(200);
  flush(s);
}

const results = [];
const check = (name, ok, detail = '') => { results.push([name, !!ok]); console.log(`  ${ok ? '✔' : '✘'} ${name}${detail ? ` – ${detail}` : ''}`); };
const job3 = () => shop.jobById('J101'); // TN37CD5678, seeded in service
const lineNames = (job) => job.lines.map((l) => l.name.toLowerCase());

async function correctionInSentence() {
  console.log('\n— 1. Correction inside one sentence (Mani, TN 37 CD 5678)');
  const s = await open('M01');
  await line(s, 'TN 37 CD 5678 paakaporen');
  const n = s.tools.length;
  await line(s, 'engine oil maathiten, illa illa, air filter maathiten');
  if (s.agent.ctx.pending.size || s.asked) await line(s, 'sari');
  const proposed = s.tools.slice(n).filter((t) => t.name === 'propose_update' && t.ok);
  check('Only the corrected item was proposed', proposed.length >= 1 && proposed.every((t) => /air filter/i.test(t.r.readback || '')), proposed.map((t) => t.r.readback).join(' | '));
  check('Air filter saved, engine oil not', lineNames(job3()).some((x) => x.includes('air filter')) && !lineNames(job3()).some((x) => x.includes('engine oil')));
  return s;
}

async function correctionOfReadback(s) {
  console.log('\n— 2. Correcting a read-back (Mani)');
  const n = s.tools.length;
  await line(s, 'spark plug maathiten');
  await line(s, 'illa illa, spark plug illa, oil filter maathiten');
  if (s.agent.ctx.pending.size || s.asked) await line(s, 'sari');
  const after = s.tools.slice(n);
  check('First read-back cancelled or replaced (nothing saved without a yes)', !lineNames(job3()).some((x) => x.includes('spark')), lineNames(job3()).join(', '));
  check('Corrected part saved after "sari"', lineNames(job3()).some((x) => x.includes('oil filter')) || after.some((t) => t.name === 'propose_update' && t.ok && /oil filter/i.test(t.r.readback || '')), after.map((t) => t.name + (t.ok ? '' : `!${t.code}`)).join(', '));
  s.live.close();
}

async function bargeIn() {
  console.log('\n— 3. Barge-in: talking over the agent (Karthik)');
  if (!VOICE) { console.log('  (skipped: needs --voice)'); return; }
  const s = await open('M02');
  // Ask for something that makes the agent talk for a while, then start speaking as soon as its audio starts.
  console.log('  Karthik: (spoken) TN 37 CD 5678, ella pending velaiyum detail-a sollunga');
  s.audioAt = 0;
  await streamPcm((b) => s.live.sendAudio(b), tts('TN 37 CD 5678, ella pending velaiyum detail-a sollunga', tmp), noise);
  const t0 = Date.now();
  while (!s.audioAt && Date.now() - t0 < 15000) await sleep(50);
  await sleep(700); // the agent is mid-sentence
  const n = s.tools.length;
  const before = s.interrupted;
  await line(s, 'wait wait, general service mudinjiduchu');
  check('Agent stopped talking when interrupted', s.interrupted > before);
  check('Interrupting line was acted on', s.tools.slice(n).some((t) => t.name === 'propose_update' && /general service/i.test(t.r.readback || t.r.say || '')) || /general service/i.test(s.all.slice(-200)));
  s.live.close();
}

async function hindi() {
  console.log('\n— 4. Hindi / Hinglish mechanic (Karthik, TN 45 EF 9012)');
  const created = shop.createJob({ number: 'TN45EF9012', owner: 'Lakshmi', phone: '9000000003', complaints: ['General service', 'Front brake noise'] }, shop.publicEmployee(shop.employee('R01')));
  if (!created.ok) { check('Hindi job created', false, created.error); return; }
  const job = shop.jobById(created.job.id);
  const s = await open('M02');
  const v = { voice: 'Lekha' };
  await line(s, 'TN 45 EF 9012 pe kaam shuru kar raha hoon', { ...v, spoken: 'टी एन 45 ई एफ 9012 पे काम शुरू कर रहा हूँ' });
  await line(s, 'general service ho gaya', { ...v, spoken: 'जनरल सर्विस हो गया' });
  const readback = s.all.slice(-160);
  await line(s, 'haan', { ...v, spoken: 'हाँ' });
  await line(s, 'spark plug badal diya', { ...v, spoken: 'स्पार्क प्लग बदल दिया' });
  // Answer every question the agent asks, like a person would (it re-asks anything it could not save).
  for (let i = 0; i < 3 && (s.agent.ctx.pending.size || s.asked); i++) await line(s, 'haan theek hai', { ...v, spoken: 'हाँ ठीक है' });
  const hindiWords = /\b(hai|ho gaya|kar|diya|theek|haan|kya|liye|rupaye|rupees)\b|[ऀ-ॿ]/i;
  check('Agent answered in Hindi', hindiWords.test(s.all) && !/sari-aa|panren|aachu/i.test(s.all), s.all.slice(0, 120));
  check('Read-back asked "theek hai?" (not "sari-aa?")', /theek|ठीक|sahi|सही/i.test(readback) || /theek hai\?|ठीक है\?/i.test(s.all));
  check('"haan" confirmed the general service', job.activities.find((a) => /general service/i.test(a.name))?.status === 'done');
  check('Spark plug saved from stock', job.lines.some((l) => /spark plug/i.test(l.name)));
  check('No code spoken', !/print\(|tool_code|propose_update|confirm_update|pending_id|```/.test(s.all));
  s.live.close();
}

async function main() {
  const s = await correctionInSentence();
  await correctionOfReadback(s);
  await bargeIn();
  await hindi();
  const passed = results.filter((r) => r[1]).length;
  console.log(`\n${VOICE ? `Spoken extras${noise ? ` with noise (${opt('snr', 10)} dB)` : ''}` : 'Typed extras'}: ${passed}/${results.length} checks`);
  for (const [n, ok] of results) console.log(`  ${ok ? '✔' : '✘'} ${n}`);
  setTimeout(() => process.exit(0), 300);
}
main().catch((e) => { console.error(e); process.exit(1); });
