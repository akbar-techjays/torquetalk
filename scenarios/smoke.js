// Smoke test against the real Gemini Live API using typed input. Usage: node scenarios/smoke.js
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { Workshop } from '../server/workshop.js';
import { LiveSession } from '../server/live.js';

const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const w = new Workshop({ seedPath });
const live = new LiveSession(w, { apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live' });

let agentText = '';
live.on('status', (s) => console.log('[status]', JSON.stringify(s)));
live.on('transcript', (t) => { if (t.who === 'agent') agentText += t.text; });
live.on('tool', (t) => console.log(`[tool ${t.ms}ms] ${t.name}(${JSON.stringify(t.args)}) -> ${JSON.stringify(t.result).slice(0, 220)}`));
live.on('turn', (t) => { console.log(`[agent] ${agentText.trim()}\n[turn] first audio ${t.serverFirstAudioMs} ms, tools ${t.toolMs} ms`); agentText = ''; });
w.on('agent-event', (e) => live.sendEvent(e));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const steps = process.argv.slice(2).length ? process.argv.slice(2) : [
  'TN45AB1234, brake sound varudhu, job open pannu',
  'sari',
  'front brake pad maathiyachu',
  'sari',
];

await live.connect();
for (const s of steps) {
  console.log(`\n[mechanic] ${s}`);
  live.sendText(s);
  await wait(9000);
}
console.log('\nStock front pad:', w.state.parts.find((p) => p.sku === 'BRK-PAD-F').stock);
console.log('Jobs:', w.state.jobs.map((j) => `${j.id}:${j.status}:${j.lines.map((l) => l.name).join('+')}`).join(' | '));
console.log('Metrics:', live.summary());
live.close();
process.exit(0);
