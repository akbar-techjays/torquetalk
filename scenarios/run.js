// Full demo job against the real Gemini Live API with typed input, with checks at the end.
// Usage: node scenarios/run.js [runs=1]
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { Workshop } from '../server/workshop.js';
import { LiveSession } from '../server/live.js';

const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const VERBOSE = process.env.VERBOSE !== '0';

import { SCRIPT, checks } from './demo-script.js';

async function runOnce(n) {
  const w = new Workshop({ seedPath });
  const live = new LiveSession(w, { apiKey: process.env.GEMINI_API_KEY, model: MODEL });
  let agent = '';
  let lastMsgAt = Date.now();
  let turnsDone = 0;
  const firstAudio = [];
  const codeLeaks = [];
  live.on('transcript', (t) => { lastMsgAt = Date.now(); if (t.who === 'agent') agent += t.text; });
  live.on('tool', (t) => {
    lastMsgAt = Date.now();
    if (VERBOSE) console.log(`   ⚙ ${t.name}(${JSON.stringify(t.args)}) → ${t.result.ok === false ? `BLOCKED ${t.result.code}` : (t.result.status || t.result.readback || 'ok')}`);
  });
  live.on('turn', (t) => {
    lastMsgAt = Date.now();
    turnsDone++;
    if (t.serverFirstAudioMs != null) firstAudio.push(t.serverFirstAudioMs);
    if (/tool_code|<tools?>|print\(/.test(agent)) codeLeaks.push(agent);
    if (VERBOSE && agent.trim()) console.log(`   🤖 ${agent.trim()}`);
    agent = '';
  });
  w.on('agent-event', (e) => live.sendEvent(e));
  // Customer and manager say yes 1.5 s after being asked.
  w.on('change', () => {
    for (const a of w.state.approvals) {
      if (a.status === 'waiting' && !a._auto) { a._auto = true; setTimeout(() => w.decideApproval(a.id, true, a.role), 1500); }
    }
  });

  const idle = async (minTurns) => {
    const start = Date.now();
    while (Date.now() - start < 30000) {
      await new Promise((r) => setTimeout(r, 200));
      if (turnsDone >= minTurns && Date.now() - lastMsgAt > 3500 && !w.state.approvals.some((a) => a.status === 'waiting')) return;
    }
  };

  await live.connect();
  for (const [line, hook] of SCRIPT) {
    const job = w.state.jobs.find((j) => j.vehicleId === 'V1' && j.status !== 'closed');
    if (hook && job) hook(w, job.id);
    if (VERBOSE) console.log(`🔧 ${line}`);
    const before = turnsDone;
    live.sendText(line);
    await idle(before + 1);
  }
  live.close();
  const results = checks(w);
  const sorted = [...firstAudio].sort((a, b) => a - b);
  console.log(`\nRun ${n}: ${results.filter((r) => r[1]).length}/${results.length} checks`);
  for (const [name, ok] of results) console.log(`  ${ok ? '✔' : '✘'} ${name}`);
  console.log(`  first-audio median ${sorted[Math.floor(sorted.length / 2)]} ms (server side, typed input) · tool calls ${live.metrics.toolCalls} · code leaks ${codeLeaks.length}`);
  return results.every((r) => r[1]) && !codeLeaks.length;
}

const runs = Number(process.argv[2] || 1);
let pass = 0;
for (let i = 1; i <= runs; i++) if (await runOnce(i)) pass++;
console.log(`\n${pass}/${runs} full runs passed`);
process.exit(pass === runs ? 0 : 1);
