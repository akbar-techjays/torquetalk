// HTTP + WebSocket server. Pages: /mic (phone at the bike), /dashboard (laptop), /approve (customer / manager phones).
import 'dotenv/config';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { Workshop } from './workshop.js';
import { LiveSession } from './live.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 8080);
const MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) { console.error('GEMINI_API_KEY is not set. Copy .env.example to .env.'); process.exit(1); }

const recordingsDir = path.join(root, 'recordings');
const workshop = new Workshop({
  seedPath: path.join(root, 'data/seed.json'),
  statePath: process.env.PERSIST === '0' ? null : path.join(root, 'data/state.json'),
  shopName: process.env.SHOP_NAME,
});

const app = express();
app.use(express.static(path.join(root, 'public'), { extensions: ['html'] }));
app.get('/', (_req, res) => res.redirect('/dashboard'));
app.get('/healthz', (_req, res) => res.json({ ok: true, model: MODEL }));
app.get('/api/state', (_req, res) => res.json(workshop.view()));

// LAN addresses, so phones on the same Wi-Fi/hotspot can reach the laptop without a tunnel.
const lanIps = () => Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const certDir = path.join(root, 'certs');
const hasCert = fs.existsSync(path.join(certDir, 'key.pem')) && fs.existsSync(path.join(certDir, 'cert.pem'));

// Links for the phone QR codes: PUBLIC_URL (tunnel / Cloud Run) wins, else the LAN HTTPS address.
app.get('/api/links', (_req, res) => {
  const base = process.env.PUBLIC_URL?.replace(/\/$/, '')
    || (hasCert && lanIps()[0] ? `https://${lanIps()[0]}:${HTTPS_PORT}` : null);
  res.json({ base });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const upgrade = (req, socket, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
};
server.on('upgrade', upgrade);
const secure = hasCert ? https.createServer({
  key: fs.readFileSync(path.join(certDir, 'key.pem')),
  cert: fs.readFileSync(path.join(certDir, 'cert.pem')),
}, app) : null;
secure?.on('upgrade', upgrade);

// ---------- shared state ----------
let live = null;        // the one Gemini Live session
let audioOwner = null;  // the socket that hears the agent
let recorder = null;    // optional raw mic recording for the voice test set
const turns = [];       // recent latency samples
const clients = new Set();
const history = [];     // recent conversation items, replayed to screens that (re)connect
let lastMetrics = null;

function broadcast(msg) {
  if (['transcript', 'tool', 'event', 'interrupted'].includes(msg.type)) {
    const prev = history.at(-1);
    if (msg.type === 'transcript' && prev?.type === 'transcript' && prev.who === msg.who) prev.text += msg.text;
    else history.push({ ...msg });
    if (history.length > 200) history.shift();
  }
  if (msg.type === 'metrics') lastMetrics = msg;
  const data = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === 1) c.send(data);
}

let stateTimer = null;
function pushState() {
  clearTimeout(stateTimer);
  stateTimer = setTimeout(() => broadcast({ type: 'state', view: workshop.view() }), 60);
}
workshop.on('change', pushState);
workshop.on('agent-event', (text) => {
  if (live?.open) live.sendEvent(text);
  broadcast({ type: 'event', text: text.replace(/\s*Tell the mechanic.*$/, '') });
});

function liveStatus(extra = {}) {
  broadcast({ type: 'live', open: !!live?.open, model: MODEL, owner: audioOwner?.label || null, ...extra });
}

async function startLive(ws) {
  audioOwner = ws;
  if (live?.open) { liveStatus(); return; }
  live?.close();
  live = new LiveSession(workshop, { apiKey: API_KEY, model: MODEL, voice: process.env.VOICE_NAME });
  live.on('status', (s) => liveStatus({ status: s }));
  live.on('audio', (buf) => { if (audioOwner?.readyState === 1) audioOwner.send(buf); });
  live.on('interrupted', () => { audioOwner?.readyState === 1 && audioOwner.send(JSON.stringify({ type: 'interrupted' })); broadcast({ type: 'interrupted' }); });
  live.on('transcript', (t) => broadcast({ type: 'transcript', ...t }));
  live.on('tool', (t) => broadcast({ type: 'tool', name: t.name, args: t.args, ok: t.result?.ok !== false, code: t.result?.code, ms: t.ms }));
  live.on('turn', (t) => { broadcast({ type: 'turn', ...t }); });
  live.on('metrics', (m) => broadcast({ type: 'metrics', ...m }));
  live.on('error', (e) => console.error('live error', e));
  try {
    await live.connect();
  } catch (e) {
    console.error('connect failed', e.message);
    liveStatus({ status: { state: 'error', error: e.message } });
  }
}

function stopLive() {
  live?.close();
  live = null;
  audioOwner = null;
  liveStatus();
}

function startRecording(label) {
  fs.mkdirSync(recordingsDir, { recursive: true });
  const file = path.join(recordingsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${(label || 'take').replace(/[^\w-]/g, '')}.pcm`);
  recorder = { file, stream: fs.createWriteStream(file), label };
  broadcast({ type: 'recording', on: true, file: path.basename(file) });
}

function stopRecording() {
  if (!recorder) return;
  recorder.stream.end();
  broadcast({ type: 'recording', on: false, file: path.basename(recorder.file) });
  recorder = null;
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  ws.label = url.searchParams.get('role') || 'dashboard';
  clients.add(ws);
  ws.send(JSON.stringify({ type: 'state', view: workshop.view() }));
  ws.send(JSON.stringify({ type: 'live', open: !!live?.open, model: MODEL, owner: audioOwner?.label || null }));
  ws.send(JSON.stringify({ type: 'turns', turns }));
  ws.send(JSON.stringify({ type: 'history', items: history }));
  if (lastMetrics) ws.send(JSON.stringify(lastMetrics));

  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      if (ws === audioOwner && live?.open) {
        live.sendAudio(data);
        recorder?.stream.write(data);
      }
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    switch (msg.type) {
      case 'start': await startLive(ws); break;
      case 'stop': if (ws === audioOwner) stopLive(); break;
      case 'audio_end': if (ws === audioOwner) live?.endAudio(); break;
      case 'take_audio': audioOwner = ws; liveStatus(); break;
      case 'text':
        if (!live?.open) await startLive(ws);
        live?.sendText(String(msg.text || '').slice(0, 500));
        break;
      case 'latency': {
        const sample = { t: Date.now(), ms: Math.round(msg.ms), kind: 'first_reply' };
        turns.push(sample);
        if (turns.length > 50) turns.shift();
        broadcast({ type: 'latency', ...sample });
        break;
      }
      case 'approve': workshop.decideApproval(msg.id, !!msg.approved, msg.by || ws.label); break;
      case 'counter_issue': workshop.counterIssue(msg.jobId, msg.sku); break;
      case 'reset':
        workshop.reset();
        turns.length = 0;
        history.length = 0;
        lastMetrics = null;
        if (live?.open) { stopLive(); }
        broadcast({ type: 'turns', turns });
        break;
      case 'record': if (msg.on) startRecording(msg.label); else stopRecording(); break;
      case 'clear_handoff': delete workshop.state.handoff; workshop.changed(); break;
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    if (ws === audioOwner) {
      // Keep the Live session briefly so a phone screen lock / network blip doesn't lose context.
      audioOwner = null;
      setTimeout(() => { if (!audioOwner && live?.open) stopLive(); }, 60_000);
      liveStatus();
    }
  });
});

server.listen(PORT, () => {
  console.log(`TorqueTalk on http://localhost:${PORT}  (model ${MODEL})`);
  console.log(`  dashboard: /dashboard   phone mic: /mic   approvals: /approve?role=customer | manager`);
});
secure?.listen(HTTPS_PORT, () => {
  for (const ip of lanIps()) console.log(`  phones on the same Wi-Fi/hotspot: https://${ip}:${HTTPS_PORT}/mic  (accept the certificate warning once)`);
});
