// HTTP + WebSocket server for TorqueTalk v2.
// Pages: /login, /reception, /mechanic, /manager (employees, by role) and /c/<token> (customer link, no login).
import './env.js'; // .env first: it wins over keys exported in the shell
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { Shop } from './shop.js';
import { Agent } from './agent.js';
import { LiveSession } from './live.js';
import { makeAuth, loadSecret, loginLimiter } from './auth.js';
import { Activity } from './activity.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.8-live';
const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) { console.error('GEMINI_API_KEY is not set. Copy .env.example to .env.'); process.exit(1); }

const dataDir = path.join(root, 'data');
const persist = process.env.PERSIST !== '0';
const shop = new Shop({
  seedPath: path.join(dataDir, 'seed.json'),
  statePath: persist ? path.join(dataDir, 'state.json') : null,
  photoDir: path.join(dataDir, 'photos'),
  shopName: process.env.SHOP_NAME,
});
const activity = new Activity(shop);
const auth = makeAuth(loadSecret(path.join(dataDir, '.session-secret')));
const limiter = loginLimiter();
const recordingsDir = path.join(root, 'recordings');

const HOME = { reception: '/reception', mechanic: '/mechanic', manager: '/manager' };

// ---------- HTTP ----------
const app = express();
app.set('trust proxy', true); // Cloud Run / tunnels: real https and host for cookies and QR links
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

const me = (req) => {
  const id = auth.verify(req.headers.cookie);
  return id ? shop.publicEmployee(shop.employee(id)) : null;
};
const need = (...roles) => (req, res, next) => {
  const user = me(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Please log in.' });
  if (roles.length && !roles.includes(user.role)) return res.status(403).json({ ok: false, error: 'Not allowed for your role.' });
  req.user = user;
  next();
};
const send = (res, r) => res.status(r.ok === false ? 400 : 200).json(r);

// Role pages: send people to login, or to their own home.
for (const [role, route] of Object.entries(HOME)) {
  app.get(route, (req, res) => {
    const user = me(req);
    if (!user) return res.redirect('/login');
    if (user.role !== role && user.role !== 'manager') return res.redirect(HOME[user.role]);
    res.sendFile(path.join(root, 'public', `${role}.html`));
  });
}
app.get('/activity', (req, res) => {
  const user = me(req);
  if (!user) return res.redirect('/login');
  if (user.role !== 'manager') return res.redirect(HOME[user.role]);
  res.sendFile(path.join(root, 'public', 'activity.html'));
});
app.get('/', (req, res) => { const u = me(req); res.redirect(u ? HOME[u.role] : '/login'); });
app.get('/c/:token', (_req, res) => res.sendFile(path.join(root, 'public', 'customer.html')));
app.use(express.static(path.join(root, 'public'), { extensions: ['html'], index: false }));

app.get('/api/activity', need('manager'), (_req, res) => res.json({ ok: true, ...activity.snapshot() }));
app.get('/healthz', (_req, res) => res.json({ ok: true, model: MODEL }));
// Quick-login buttons with sample PINs, for demos only (DEMO_LOGINS=1).
app.get('/api/demo-logins', (_req, res) => res.json({ ok: true, staff: process.env.DEMO_LOGINS === '1'
  ? shop.seed.employees.map(({ id, name, role, pin }) => ({ id, name, role, pin })) : [] }));

app.post('/api/login', (req, res) => {
  if (!limiter.allowed(req.ip)) return res.status(429).json({ ok: false, error: 'Too many wrong PINs. Wait a minute.' });
  const user = shop.login(req.body?.id, req.body?.pin);
  if (!user) { limiter.failed(req.ip); return res.status(401).json({ ok: false, error: 'Wrong employee ID or PIN.' }); }
  auth.issue(res, user.id, req.secure);
  shop.addLog(user, 'login', `${user.name} logged in`);
  res.json({ ok: true, user, home: HOME[user.role] });
});
app.post('/api/logout', (req, res) => { auth.clear(res); res.json({ ok: true }); });
app.get('/api/me', need(), (req, res) => res.json({ ok: true, user: req.user, home: HOME[req.user.role] }));

app.get('/api/board', need(), (_req, res) => res.json(shop.board()));
app.get('/api/jobs/:id', need(), (req, res) => {
  const job = shop.jobById(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: 'No such job.' });
  res.json({ ok: true, job: shop.jobView(job), history: shop.history(job.id) });
});
app.get('/api/vehicles/lookup', need(), (req, res) => res.json(shop.lookupVehicle(String(req.query.number || ''))));
app.post('/api/jobs', need('reception', 'manager'), (req, res) => send(res, shop.createJob(req.body || {}, req.user)));
app.post('/api/jobs/:id/photos', need(), express.raw({ type: ['image/jpeg', 'image/png'], limit: '3mb' }), (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: 'Send a JPEG or PNG body.' });
  send(res, shop.addPhoto(req.params.id, String(req.query.kind || 'intake'), req.body, req.headers['content-type'], req.user));
});
app.get('/api/photos/:job/:file', need(), (req, res) => {
  const file = path.basename(req.params.file);
  const full = path.join(dataDir, 'photos', path.basename(req.params.job), file);
  if (!/^P\d+\.(jpg|png)$/.test(file) || !fs.existsSync(full)) return res.sendStatus(404);
  res.sendFile(full);
});
app.post('/api/jobs/:id/review', need('manager'), (req, res) => send(res, shop.review(req.params.id, req.body?.decision, req.body?.note, req.user)));
app.post('/api/jobs/:id/edit', need('manager'), (req, res) => send(res, shop.edit(req.params.id, req.body || {}, req.user)));
app.post('/api/jobs/:id/notify', need('manager'), (req, res) => send(res, shop.notifyCustomer(req.params.id, req.user)));
app.post('/api/jobs/:id/payment', need('manager', 'reception'), (req, res) => send(res, shop.recordPayment(req.params.id, String(req.body?.mode || '').toLowerCase(), req.body?.ref, req.user)));
app.post('/api/jobs/:id/counter-issue', need('manager'), (req, res) => send(res, shop.counterIssue(req.params.id, req.body?.sku, req.user)));
app.post('/api/jobs/:id/notes/:nid/ask', need('mechanic', 'manager'), (req, res) => send(res, shop.askNow(req.params.id, req.params.nid, req.user)));
app.post('/api/consents/:id', need('manager'), (req, res) => send(res, shop.decideConsent(req.params.id, !!req.body?.approved, req.user)));
app.get('/api/notifications', need(), (req, res) => res.json({ ok: true, items: shop.notificationsFor(req.user) }));
app.post('/api/notifications/read', need(), (req, res) => { shop.markRead(req.user, req.body?.ids === 'all' ? 'all' : [].concat(req.body?.ids || [])); res.json({ ok: true }); });
app.post('/api/reset', need('manager'), (req, res) => {
  for (const u of users.values()) { u.live?.close(); u.live = null; u.agent = null; u.chat.length = 0; }
  shop.reset();
  res.json({ ok: true });
});

// Customer link: the token is the only key; it shows one job.
app.get('/api/c/:token', (req, res) => {
  const v = shop.customerView(req.params.token);
  return v ? res.json({ ok: true, ...v }) : res.status(404).json({ ok: false, error: 'Link not found.' });
});
app.post('/api/c/:token/respond', (req, res) => send(res, shop.customerRespond(req.params.token, req.body?.response, req.body?.note)));
app.post('/api/c/:token/consent', (req, res) => send(res, shop.customerConsent(req.params.token, req.body?.id, !!req.body?.approved)));

// LAN addresses, so phones on the same Wi-Fi/hotspot can reach the laptop without a tunnel.
const lanIps = () => Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const certDir = path.join(root, 'certs');
const hasCert = fs.existsSync(path.join(certDir, 'key.pem')) && fs.existsSync(path.join(certDir, 'cert.pem'));
// Base address for QR codes: PUBLIC_URL (tunnel / Cloud Run) wins, else the LAN HTTPS address.
app.get('/api/links', (req, res) => {
  const base = process.env.PUBLIC_URL?.replace(/\/$/, '')
    || (req.secure ? `https://${req.get('host')}` : null) // hosted (Cloud Run): this address works on phones
    || (hasCert && lanIps()[0] ? `https://${lanIps()[0]}:${HTTPS_PORT}` : null);
  res.json({ base });
});

const server = http.createServer(app);
const secure = hasCert ? https.createServer({
  key: fs.readFileSync(path.join(certDir, 'key.pem')),
  cert: fs.readFileSync(path.join(certDir, 'cert.pem')),
}, app) : null;

// ---------- WebSocket: one per open screen, authenticated by the session cookie ----------
const wss = new WebSocketServer({ noServer: true });
const upgrade = (req, socket, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
  const id = auth.verify(req.headers.cookie);
  const user = id && shop.publicEmployee(shop.employee(id));
  if (!user) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, user));
};
server.on('upgrade', upgrade);
secure?.on('upgrade', upgrade);

/** Per employee: their agent, Live session, open sockets and chat history. */
const users = new Map();
const userState = (user) => {
  if (!users.has(user.id)) users.set(user.id, { user, sockets: new Set(), agent: null, live: null, audioOwner: null, chat: [], recorder: null, idleTimer: null });
  return users.get(user.id);
};
const sendTo = (u, msg) => { const d = JSON.stringify(msg); for (const ws of u.sockets) if (ws.readyState === 1) ws.send(d); };
const sendAll = (msg) => { const d = JSON.stringify(msg); for (const ws of wss.clients) if (ws.readyState === 1) ws.send(d); };

function chatPush(u, msg) {
  const prev = u.chat.at(-1);
  if (msg.type === 'transcript' && prev?.type === 'transcript' && prev.who === msg.who && !prev.final) prev.text += msg.text;
  else u.chat.push({ ...msg, t: Date.now() });
  if (u.chat.length > 150) u.chat.shift();
  sendTo(u, msg);
}

const agentFor = (u) => {
  u.agent ??= new Agent(shop, u.user, {
    onForm: (fields) => sendTo(u, { type: 'form', fields }),
    // Front desk said yes to the read-back: the screen submits its form (photos and hand edits included).
    onSubmit: () => sendTo(u, { type: 'submit' }),
  });
  return u.agent;
};

/** One line for the chat chip: what happened, never the instructions meant for the model. */
function toolSummary(name, r = {}) {
  if (r.summary) return r.summary;
  if (r.readback) return r.readback;
  if (r.active_bike) return `${r.active_bike} ${r.model || ''}`.trim();
  if (r.status === 'ambiguous') return `Which one? ${(r.candidates || []).map((c) => c.number).join(' / ')}`;
  if (name === 'fill_job_fields') return (r.filled || []).join(', ');
  if (name === 'note_work') return r.noted ? r.noted.join(' · ') : null;
  if (name === 'remove_note') return r.removed ? `Removed: ${r.removed}` : null;
  if (name === 'finish_work') return r.ok ? 'Checked: read-back' : r.questions ? `To ask: ${r.questions.length}` : null;
  if (name === 'review_form') return r.ok ? 'Form read back' : r.missing ? `Missing: ${r.missing.join(', ')}` : null;
  if (name === 'open_job' || name === 'audit_job') return r.ok ? `${r.vehicle} · ${r.flags.length} flag${r.flags.length === 1 ? '' : 's'}` : null;
  if (name === 'lookup_vehicle') return r.status === 'match' ? `${r.number} · ${r.owner}` : r.status === 'new_vehicle' ? `New vehicle ${r.number}` : r.status;
  if (r.undone) return r.undone;
  if (r.status === 'waiting_customer') return 'Asked the customer';
  if (r.ok === false) return (r.say || r.error || r.code || 'blocked').replace(/\s*(Ask|Then|Say|Tell|Offer)\b.*$/s, '') || r.code;
  return null;
}

function liveStatus(u, extra = {}) {
  sendTo(u, { type: 'live', open: !!u.live?.open, model: MODEL, ...extra });
}

// Public demo guard: Gemini spend per day (IST) across every agent session. Resetting the demo data does not reset it.
const DAILY_BUDGET_INR = Number(process.env.DAILY_BUDGET_INR || 0); // 0 = no limit
const budget = { day: '', spent: 0, seen: new WeakMap() };
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
function spend(live) {
  const now = live.summary().costInr || 0;
  const d = today();
  if (budget.day !== d) { budget.day = d; budget.spent = 0; }
  budget.spent += Math.max(0, now - (budget.seen.get(live) ?? 0));
  budget.seen.set(live, now);
}
const overBudget = () => DAILY_BUDGET_INR > 0 && budget.day === today() && budget.spent >= DAILY_BUDGET_INR;
const BUDGET_MSG = 'Today\'s AI budget for this public demo is used up. The screens and buttons still work; the agent is back tomorrow.';

async function startLive(u, ws) {
  if (ws) u.audioOwner = ws;
  if (overBudget()) { liveStatus(u, { status: { state: 'error', error: BUDGET_MSG } }); return; }
  if (u.connecting) { await u.connecting.catch(() => {}); liveStatus(u); return; } // the first caller reports the error
  clearTimeout(u.idleTimer);
  if (u.live?.open) { liveStatus(u); return; }
  u.live?.close();
  const live = new LiveSession(agentFor(u), { apiKey: API_KEY, model: MODEL, voice: process.env.VOICE_NAME });
  u.live = live;
  live.on('status', (s) => liveStatus(u, { status: s }));
  live.on('audio', (buf) => { if (u.audioOwner?.readyState === 1) u.audioOwner.send(buf); });
  live.on('interrupted', () => sendTo(u, { type: 'interrupted' }));
  live.on('transcript', (t) => chatPush(u, { type: 'transcript', ...t }));
  live.on('tool', (t) => { t.summary = toolSummary(t.name, t.result); chatPush(u, { type: 'tool', name: t.name, args: t.args, ok: t.result?.ok !== false, code: t.result?.code, summary: t.summary, ms: t.ms }); });
  activity.track(u.user, live, agentFor(u));
  live.on('turn', (t) => {
    spend(live);
    if (overBudget()) { liveStatus(u, { status: { state: 'error', error: BUDGET_MSG } }); setTimeout(() => stopLive(u), 3000); }
    const last = u.chat.at(-1);
    if (last?.type === 'transcript') last.final = true;
    sendTo(u, { type: 'turn', ...t });
  });
  live.on('metrics', (m) => sendTo(u, { type: 'metrics', ...m }));
  live.on('error', (e) => console.error('live error', u.user.id, e));
  try {
    u.connecting = live.connect();
    await u.connecting;
  } catch (e) {
    console.error('connect failed', e.message);
    liveStatus(u, { status: { state: 'error', error: e.message } });
  } finally {
    u.connecting = null;
  }
}

function stopLive(u) {
  if (u.live) spend(u.live);
  u.live?.close();
  u.live = null;
  u.audioOwner = null;
  liveStatus(u);
}

// Agent activity feed → managers' screens (throttled stats ride along).
activity.on('item', (item) => {
  const d = JSON.stringify({ type: 'activity', item, stats: activity.stats() });
  for (const u of users.values()) if (u.user.role === 'manager') for (const ws of u.sockets) if (ws.readyState === 1) ws.send(d);
});

// Store events → screens and agents.
let boardTimer = null;
shop.on('change', () => {
  clearTimeout(boardTimer);
  boardTimer = setTimeout(() => sendAll({ type: 'board', board: shop.board() }), 80);
});
shop.on('notify', (n) => {
  for (const u of users.values()) if (n.employeeId === u.user.id || n.role === u.user.role) sendTo(u, { type: 'notify', item: { ...n, read: false } });
});
shop.on('pending', ({ employeeId, pending }) => { const u = users.get(employeeId); if (u) sendTo(u, { type: 'pending', pending }); });
shop.on('context', ({ employeeId, jobId }) => { const u = users.get(employeeId); if (u) sendTo(u, { type: 'context', jobId }); });
shop.on('agent-event', ({ employeeId, text }) => {
  const u = users.get(employeeId);
  if (!u) return;
  chatPush(u, { type: 'event', text });
  if (u.live?.open) u.live.sendEvent(`${text} Tell the mechanic in one short sentence.`);
});

wss.on('connection', (ws, _req, user) => {
  const u = userState(user);
  u.sockets.add(ws);
  clearTimeout(u.idleTimer);
  ws.send(JSON.stringify({ type: 'hello', user, model: MODEL }));
  ws.send(JSON.stringify({ type: 'board', board: shop.board() }));
  ws.send(JSON.stringify({ type: 'chat', items: u.chat }));
  ws.send(JSON.stringify({ type: 'context', jobId: u.agent?.ctx.activeJobId || null }));
  const p = u.agent && [...u.agent.ctx.pending.values()].at(-1);
  ws.send(JSON.stringify({ type: 'pending', pending: p ? { id: p.id, readback: p.readback, jobId: p.action.jobId } : null }));
  ws.send(JSON.stringify({ type: 'live', open: !!u.live?.open, model: MODEL }));

  ws.on('message', async (data, isBinary) => {
    if (isBinary) {
      if (ws === u.audioOwner && u.live?.open) { u.live.sendAudio(data); u.recorder?.stream.write(data); }
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    switch (msg.type) {
      case 'start': await startLive(u, ws); break;
      // Screen opened: connect the agent in the background so the first tap on the mic is instant.
      case 'warm': if (['mechanic', 'reception', 'manager'].includes(user.role)) startLive(u, null); break;
      // Mic off: keep the agent connected (the next tap is instant); it closes 2 min after the last screen goes away.
      case 'stop': if (ws === u.audioOwner) { u.live?.endAudio(); liveStatus(u); } break;
      case 'audio_end': if (ws === u.audioOwner) u.live?.endAudio(); break;
      case 'take_audio': u.audioOwner = ws; liveStatus(u); break;
      case 'text': {
        const text = String(msg.text || '').slice(0, 500).trim();
        if (!text) break;
        if (!u.live?.open) await startLive(u, ws);
        if (!u.audioOwner || u.audioOwner.readyState !== 1) u.audioOwner = ws; // replies are spoken on the screen that typed
        u.live?.sendText(text);
        break;
      }
      case 'set_bike': {
        // Tapping a bike in "My bikes": same rules as the voice switch, and the agent is told.
        const r = shop.setActiveBike(agentFor(u).ctx, '', String(msg.vehicleId || ''));
        if (!r.ok) { sendTo(u, { type: 'toast', kind: 'bad', text: r.say }); break; }
        chatPush(u, { type: 'tool', name: 'set_active_bike', ok: true, summary: `${r.active_bike} ${r.model}` });
        if (u.live?.open) u.live.sendEvent(`The mechanic tapped ${r.active_bike} on screen; it is now the active bike. Pending work: ${r.activities.filter((a) => a.includes('PENDING')).join('; ') || 'none'}. Say it in one short sentence.`);
        break;
      }
      // ▶ on the mechanic's bike: the agent speaks the briefing. On the manager's job: the review summary.
      case 'brief': {
        const ag = agentFor(u);
        const job = msg.jobId ? shop.jobById(String(msg.jobId)) : shop.activeJob(ag.ctx);
        if (!job) { sendTo(u, { type: 'toast', kind: 'bad', text: 'Pick a bike first.' }); break; }
        if (!u.live?.open) await startLive(u, ws);
        if (!u.audioOwner || u.audioOwner.readyState !== 1) u.audioOwner = ws;
        if (user.role === 'manager') {
          ag.ctx.activeJobId = job.id;
          u.live?.sendEvent(`The manager opened ${shop.vehicleById(job.vehicleId).number} (${job.id}) for review. Tell them this in 2-4 short sentences, then wait for questions: ${shop.managerBrief(job)}`);
        } else u.live?.sendEvent(`The mechanic pressed Play. Speak this briefing naturally in their language, 3-5 short sentences, then listen silently: ${shop.briefing(job, user.id)}`);
        chatPush(u, { type: 'event', text: user.role === 'manager' ? '▶ Review summary' : '▶ Briefing' });
        break;
      }
      // "I'm finished" button: same as saying it.
      case 'finish':
        if (!u.live?.open) await startLive(u, ws);
        if (!u.audioOwner || u.audioOwner.readyState !== 1) u.audioOwner = ws;
        u.live?.sendEvent('The mechanic tapped "I\'m finished" on this bike. Call finish_work now.');
        break;
      case 'form_state': agentFor(u).setForm(msg.fields || {}); break;
      case 'desk_result':
        if (!msg.ok && u.live?.open) u.live.sendEvent(`The job sheet was NOT created: ${String(msg.error || '').slice(0, 200)}. Tell the employee in one short sentence.`);
        break;
      case 'latency': sendTo(u, { type: 'latency', ms: Math.round(msg.ms) }); activity.perceived(u.user, Math.round(msg.ms)); break;
      case 'record': {
        if (msg.on && !u.recorder) {
          fs.mkdirSync(recordingsDir, { recursive: true });
          const file = path.join(recordingsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${user.id}_${String(msg.label || 'take').replace(/[^\w-]/g, '')}.pcm`);
          u.recorder = { file, stream: fs.createWriteStream(file) };
        } else if (!msg.on && u.recorder) { u.recorder.stream.end(); u.recorder = null; }
        sendTo(u, { type: 'recording', on: !!u.recorder });
        break;
      }
    }
  });

  ws.on('close', () => {
    u.sockets.delete(ws);
    if (ws === u.audioOwner) {
      u.audioOwner = null;
      liveStatus(u);
    }
    // Keep the agent session briefly so a screen lock or network blip keeps the conversation.
    if (!u.sockets.size) u.idleTimer = setTimeout(() => stopLive(u), 120_000);
  });
});

// A failed Gemini connection (quota, billing, network) must show as an error on screen, never stop the server.
process.on('unhandledRejection', (e) => console.error('unhandled:', e?.message || e));

server.listen(PORT, () => {
  console.log(`TorqueTalk v2 on http://localhost:${PORT}  (model ${MODEL})`);
  console.log('  pages: /login  /reception  /mechanic  /manager   customer link: /c/<token>');
});
secure?.listen(HTTPS_PORT, () => {
  for (const ip of lanIps()) console.log(`  phones on the same Wi-Fi/hotspot: https://${ip}:${HTTPS_PORT}/login  (accept the certificate warning once)`);
});
