// Spoken test runner: streams audio (not text) into Gemini Live at real-time pace, optionally over workshop noise.
//
//   node scenarios/voice.js                         # full demo job, synthesised with macOS `say`, no noise
//   node scenarios/voice.js --noise synth --snr 10  # same, over synthetic engine noise at 10 dB SNR
//   node scenarios/voice.js --noise recordings/bay-noise.pcm --snr 5
//   node scenarios/voice.js --files recordings/     # replay recorded mechanic takes (16 kHz PCM16 .pcm or .wav), in name order
//
// Recorded takes come from the dashboard's "Record voice test" button (saved in recordings/).
import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Workshop } from '../server/workshop.js';
import { LiveSession } from '../server/live.js';
import { SCRIPT, checks } from './demo-script.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const FILES = opt('files');
const NOISE = opt('noise');
const SNR = Number(opt('snr', 10));
const VOICE = opt('voice', 'Rishi');
const seedPath = fileURLToPath(new URL('../data/seed.json', import.meta.url));
const RATE = 16000;
const CHUNK = 640; // 40 ms

function readPcm(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 4).toString() === 'RIFF') {
    // Find the "data" chunk of a 16-bit mono 16 kHz WAV.
    let off = 12;
    while (off < buf.length) {
      const id = buf.subarray(off, off + 4).toString();
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') return new Int16Array(buf.buffer.slice(buf.byteOffset + off + 8, buf.byteOffset + off + 8 + size));
      off += 8 + size;
    }
    throw new Error(`no data chunk in ${file}`);
  }
  return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 2)));
}

function tts(text, dir, i) {
  const out = path.join(dir, `${i}.wav`);
  execFileSync('say', ['-v', VOICE, '-o', out, `--data-format=LEI16@${RATE}`, text]);
  return readPcm(out);
}

/** Synthetic workshop bed: engine idle harmonics + broadband hiss + random clanks. Labelled synthetic, not a real recording. */
function synthNoise(samples) {
  const n = new Float32Array(samples);
  let brown = 0;
  for (let i = 0; i < samples; i++) {
    const t = i / RATE;
    const rpm = 22 + 3 * Math.sin(t * 0.7);
    const engine = 0.5 * Math.sin(2 * Math.PI * rpm * t) + 0.3 * Math.sin(2 * Math.PI * rpm * 2 * t) + 0.2 * Math.sin(2 * Math.PI * rpm * 4.1 * t);
    brown = brown * 0.98 + (Math.random() * 2 - 1) * 0.2;
    const hiss = (Math.random() * 2 - 1) * 0.15;
    const clank = Math.random() < 0.00004 ? 4 : 0;
    n[i] = engine * 0.6 + brown + hiss + clank;
  }
  return n;
}

const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / Math.max(1, a.length));

let noiseBed = null;
let noisePos = 0;
function noiseChunk(len, speechRms) {
  if (!noiseBed) return null;
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) { out[i] = noiseBed[noisePos++ % noiseBed.length]; }
  const target = speechRms / 10 ** (SNR / 20);
  const scale = target / (noiseBed.rms || 1);
  for (let i = 0; i < len; i++) out[i] *= scale;
  return out;
}

async function stream(live, pcm, speechRms) {
  const tailSilence = new Int16Array(Math.round(RATE * 1.2));
  const all = new Int16Array(pcm.length + tailSilence.length);
  all.set(pcm);
  for (let off = 0; off < all.length; off += CHUNK) {
    const slice = all.subarray(off, off + CHUNK);
    const noise = noiseChunk(slice.length, speechRms);
    const outBuf = new Int16Array(slice.length);
    for (let i = 0; i < slice.length; i++) outBuf[i] = Math.max(-32768, Math.min(32767, slice[i] + (noise ? noise[i] : 0)));
    live.sendAudio(Buffer.from(outBuf.buffer));
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function main() {
  const w = new Workshop({ seedPath });
  const live = new LiveSession(w, { apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live' });
  let heard = '';
  let agent = '';
  let lastMsgAt = Date.now();
  let turns = 0;
  const firstAudio = [];
  live.on('transcript', (t) => { lastMsgAt = Date.now(); if (t.who === 'user') heard += t.text; else agent += t.text; });
  live.on('tool', (t) => { lastMsgAt = Date.now(); console.log(`   ⚙ ${t.name}(${JSON.stringify(t.args)}) → ${t.result.ok === false ? `BLOCKED ${t.result.code}` : (t.result.status || t.result.readback || 'ok')}`); });
  live.on('turn', (t) => {
    lastMsgAt = Date.now(); turns++;
    if (t.serverFirstAudioMs != null) firstAudio.push(t.serverFirstAudioMs);
    if (agent.trim()) console.log(`   🤖 ${agent.trim()}`);
    agent = '';
  });
  w.on('agent-event', (e) => live.sendEvent(e));
  w.on('change', () => {
    for (const a of w.state.approvals) if (a.status === 'waiting' && !a._auto) { a._auto = true; setTimeout(() => w.decideApproval(a.id, true, a.role), 1500); }
  });

  if (NOISE) {
    const raw = NOISE === 'synth' ? synthNoise(RATE * 20) : Float32Array.from(readPcm(NOISE));
    noiseBed = raw;
    noiseBed.rms = rms(raw);
    console.log(`Noise: ${NOISE === 'synth' ? 'synthetic engine bed' : NOISE} at ${SNR} dB SNR`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-voice-'));
  const items = FILES
    ? fs.readdirSync(FILES).filter((f) => /\.(pcm|wav)$/.test(f)).sort().map((f) => ({ label: f, pcm: () => readPcm(path.join(FILES, f)) }))
    : SCRIPT.map(([line, hook], i) => ({ label: line, hook, pcm: () => tts(line, tmp, i) }));

  await live.connect();
  for (const item of items) {
    const job = w.state.jobs.find((j) => j.vehicleId === 'V1' && j.status !== 'closed');
    if (item.hook && job) item.hook(w, job.id);
    const pcm = item.pcm();
    heard = '';
    const before = turns;
    console.log(`🔧 (spoken) ${item.label}`);
    await stream(live, pcm, rms(pcm));
    const start = Date.now();
    while (Date.now() - start < 30000) {
      await new Promise((r) => setTimeout(r, 200));
      // Keep feeding noise during the wait so the line is never perfectly silent.
      if (noiseBed) live.sendAudio(Buffer.from(Int16Array.from(noiseChunk(CHUNK, rms(pcm))).buffer));
      if (turns > before && Date.now() - lastMsgAt > 3500 && !w.state.approvals.some((a) => a.status === 'waiting')) break;
    }
    console.log(`   👂 heard: ${heard.trim() || '(nothing)'}`);
  }
  live.close();

  if (!FILES) {
    const results = checks(w);
    console.log(`\nSpoken run${NOISE ? ` with noise (${SNR} dB)` : ''}: ${results.filter((r) => r[1]).length}/${results.length} checks`);
    for (const [name, ok] of results) console.log(`  ${ok ? '✔' : '✘'} ${name}`);
  }
  const sorted = [...firstAudio].sort((a, b) => a - b);
  console.log(`first-audio median ${sorted[Math.floor(sorted.length / 2)]} ms after end of speech (server side) · tool calls ${live.metrics.toolCalls}`);
  process.exit(0);
}

main();
