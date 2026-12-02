import { connect, rupees, esc } from '/js/audio.js';
import { createVoice } from '/js/voice.js';

const $ = (id) => document.getElementById(id);
let view = null;
let selectedJob = null;
let prevStock = {};
let prevLines = {};
let lastWho = null;
let latencies = [];
let recording = false;

const conn = connect('dashboard', {
  onaudio: (buf) => voice.onAudio(buf),
  onmessage: (m) => handle[m.type]?.(m),
  onclose: () => setLive({ open: false, status: { state: 'server offline' } }),
});

const voice = createVoice(conn, {
  onState: (s) => {
    $('micBtn').classList.toggle('active', voice.on);
    $('micBtn').textContent = voice.on ? '🎙 Laptop mic ON' : '🎙 Laptop mic';
    if (s.error) alert(s.error);
  },
});

const handle = {
  state: (m) => { view = m.view; render(); },
  live: (m) => setLive(m),
  transcript: (m) => addBubble(m.who, m.text),
  event: (m) => { addBubble('event', m.text); lastWho = null; },
  tool: (m) => addTool(m),
  interrupted: () => { voice.onInterrupted(); addTool({ name: 'barge-in', ok: true, ms: 0, note: 'agent stopped, listening' }); },
  latency: (m) => { latencies.push(m.ms); latencies = latencies.slice(-14); renderLatency(); },
  history: (m) => {
    $('convo').innerHTML = '';
    lastWho = null;
    for (const it of m.items) {
      if (it.type === 'transcript') addBubble(it.who, it.text);
      else if (it.type === 'tool') addTool(it);
      else if (it.type === 'event') { addBubble('event', it.text); lastWho = null; }
      else if (it.type === 'interrupted') addTool({ name: 'barge-in', ok: true, ms: 0, note: 'agent stopped, listening' });
    }
  },
  turns: (m) => { latencies = m.turns.map((t) => t.ms).slice(-14); renderLatency(); },
  metrics: (m) => {
    $('tools').textContent = m.toolCalls;
    $('toolMs').textContent = `avg ${m.avgToolMs} ms per tool`;
    $('cost').textContent = `₹${m.costInr.toFixed(2)}`;
    $('costSub').textContent = `${(m.audioInMin + m.audioOutMin).toFixed(1)} audio min`;
  },
  recording: (m) => {
    recording = m.on;
    $('recBtn').classList.toggle('on', m.on);
    $('recBtn').textContent = m.on ? `⏹ Stop recording (${m.file})` : '⏺ Record voice test';
  },
};

function setLive(m) {
  const st = m.status?.state;
  const el = $('live');
  el.className = `pill ${m.open ? 'ok' : st === 'error' ? 'bad' : ''}`;
  el.innerHTML = `<span class="dot"></span>${m.open ? `agent live${m.owner ? ` · ${m.owner}` : ''}` : st === 'reconnecting' ? 'reconnecting…' : st === 'error' ? `error: ${esc(m.status.error || '')}` : 'agent off'}`;
  if (m.model) $('model').textContent = m.model;
}

// ---------- conversation ----------
function addBubble(who, text) {
  const box = $('convo');
  if (who !== lastWho || who === 'event') {
    const d = document.createElement('div');
    d.className = `msg ${who}`;
    d.innerHTML = `<span class="who">${who === 'user' ? 'Mechanic' : who === 'agent' ? 'TorqueTalk' : 'System event'}</span><span class="bubble"></span>`;
    box.appendChild(d);
    lastWho = who;
    if (who === 'user') detectLang(text);
  }
  const b = box.lastElementChild.querySelector('.bubble');
  b.textContent += text;
  if (who === 'user') detectLang(b.textContent);
  box.scrollTop = box.scrollHeight;
}

function addTool(m) {
  const box = $('convo');
  const d = document.createElement('div');
  d.className = `toolchip ${m.ok ? 'ok' : 'blocked'}`;
  const arg = m.args ? Object.entries(m.args).filter(([k]) => !['allow_duplicate'].includes(k)).map(([k, v]) => `${k}=${v}`).join(', ') : (m.note || '');
  d.innerHTML = `⚙ <b>${esc(m.name)}</b> ${esc(arg).slice(0, 90)} ${m.code ? `<b>· ${esc(m.code)}</b>` : ''} <span>${m.ms} ms</span>`;
  box.appendChild(d);
  lastWho = null;
  box.scrollTop = box.scrollHeight;
}

function detectLang(text) {
  const tamil = /[஀-௿]/.test(text);
  const hindi = /[ऀ-ॿ]/.test(text) || /\b(haan|nahi|theek|karo|hai|bhai)\b/i.test(text);
  const tanglish = /\b(sari|seri|illa|maathi|pannu|podu|venam|aama|kudu|paaru|aachu)\w*/i.test(text);
  const english = /[a-z]{3,}/i.test(text);
  const tags = [];
  if (tamil || tanglish) tags.push(tanglish && english ? 'Tanglish' : 'Tamil');
  if (hindi) tags.push('Hindi');
  if (!tags.length && english) tags.push('English');
  $('langNow').innerHTML = tags.length ? `Now hearing: <b style="color:var(--accent)">${tags.join(' + ')}</b>` : '';
}

function renderLatency() {
  if (!latencies.length) return;
  const last = latencies.at(-1);
  const sorted = [...latencies].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const cls = (ms) => (ms < 1000 ? '' : ms < 1500 ? 'warn' : 'bad');
  $('latNow').textContent = `${(last / 1000).toFixed(2)}s`;
  $('latNow').style.color = `var(--${last < 1000 ? 'ok' : last < 1500 ? 'warn' : 'bad'})`;
  const under = latencies.filter((x) => x < 1000).length;
  $('latMed').textContent = `median ${(med / 1000).toFixed(2)}s · ${under}/${latencies.length} under 1s`;
  $('latBars').innerHTML = latencies.map((ms) => `<i class="${cls(ms)}" style="height:${Math.max(3, Math.min(30, ms / 100))}px" title="${ms} ms"></i>`).join('');
}

// ---------- state ----------
function render() {
  if (!view) return;
  $('shop').textContent = view.shop.name;
  const open = view.jobs.filter((j) => j.status !== 'closed');
  // Follow the job the agent touched most recently.
  const lastJobLog = [...view.log].reverse().find((l) => l.jobId);
  if (lastJobLog && lastJobLog.t !== render.lastT) { selectedJob = lastJobLog.jobId; render.lastT = lastJobLog.t; }
  if (!view.jobs.some((j) => j.id === selectedJob)) selectedJob = open[0]?.id || view.jobs.at(-1)?.id;
  renderTabs(open);
  renderJob(view.jobs.find((j) => j.id === selectedJob));
  renderPending();
  renderStock();
  renderPeople();
  renderLog();
  renderHandoff();
  $('auto').textContent = view.automation.agentSteps + view.automation.humanSteps ? `${view.automation.rate}%` : '–';
  $('autoSub').textContent = `${view.automation.agentSteps} agent / ${view.automation.humanSteps} human steps`;
  const sel = $('ctrPart');
  if (!sel.options.length) sel.innerHTML = view.parts.map((p) => `<option value="${p.sku}">${esc(p.name)}</option>`).join('');
}

function renderTabs(open) {
  const recentClosed = view.jobs.filter((j) => j.status === 'closed').slice(-2);
  $('jobtabs').innerHTML = [...open, ...recentClosed].map((j) =>
    `<button data-id="${j.id}" class="${j.id === selectedJob ? 'sel' : ''}">${j.id} · ${esc(j.vehicle.number)} <span class="muted">${j.status.replace('_', ' ')}</span></button>`).join('');
  $('jobtabs').querySelectorAll('button').forEach((b) => { b.onclick = () => { selectedJob = b.dataset.id; render.lastT = [...view.log].reverse().find((l) => l.jobId)?.t; render(); }; });
}

const STATUS = { open: ['In service', 'info'], waiting_parts: ['Waiting for parts', 'warn'], ready: ['Ready for pickup', 'ok'], closed: ['Closed & paid', 'ok'] };

function renderJob(job) {
  const el = $('job');
  if (!job) { el.innerHTML = '<div class="empty">No job yet. Say a vehicle number to start.</div>'; return; }
  const [stLabel, stCls] = STATUS[job.status] || [job.status, ''];
  const waiting = view.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting');
  const seen = prevLines[job.id] || 0;
  const b = job.bill;
  el.innerHTML = `
    <div class="head">
      <div><span class="plate">${esc(job.vehicle.number)}</span>
        <div class="meta">${esc(job.vehicle.model)} · ${esc(job.vehicle.owner)} · ${esc(job.id)}<br>Complaint: ${esc(job.complaint)}</div></div>
      <div style="text-align:right;display:flex;flex-direction:column;gap:6px;align-items:flex-end">
        <span class="pill ${stCls}">${stLabel}</span>
        ${waiting.map((a) => `<span class="pill warn">Waiting: ${a.role}</span>`).join('')}
        ${job.payment ? `<span class="pill ok">${esc(job.payment.mode.toUpperCase())} ${rupees(job.payment.amount)}</span>` : ''}
      </div>
    </div>
    ${job.lines.length ? `<table><thead><tr><th>Item</th><th class="r">Qty</th><th class="r">Amount</th></tr></thead><tbody>
      ${job.lines.map((l, i) => `<tr class="${i >= seen ? 'new' : ''}"><td>${l.type === 'labour' ? '🔧' : '⚙'} ${esc(l.name)} ${l.extra ? '<span class="pill warn">extra work</span>' : ''}</td><td class="r num">${l.qty}</td><td class="r num">${rupees(l.price * l.qty)}</td></tr>`).join('')}
    </tbody></table>
    <div class="totals num">
      <span class="muted">Subtotal</span><span>${rupees(b.subtotal)}</span>
      ${b.discount ? `<span class="muted">Discount ${b.discountPct}%</span><span>− ${rupees(b.discount)}</span>` : ''}
      <span class="muted">GST ${b.gstPct}%</span><span>${rupees(b.gst)}</span>
      <span class="grand">Total</span><span class="grand">${rupees(b.total)}</span>
    </div>` : '<div class="empty">No parts or labour yet.</div>'}
    ${view.orders.filter((o) => o.jobId === job.id).map((o) => `<div class="order">📦 On order: ${o.qty} × ${esc(o.name)} · ETA ${o.etaDays} days</div>`).join('')}
    ${job.leakage.length ? `<div class="leak">⚠ Leakage guard: issued but not billed – ${job.leakage.map((m) => `${m.qty} × ${esc(m.name)} (${rupees(m.value)})`).join(', ')}. Job cannot close.</div>` : ''}
  `;
  prevLines[job.id] = job.lines.length;
}

function renderPending() {
  const el = $('pending');
  const p = view.pending.at(-1);
  el.hidden = !p;
  if (p) el.textContent = `Waiting for “sari”: ${p.readback}`;
}

function renderStock() {
  $('stock').innerHTML = view.parts.map((p) => {
    const changed = prevStock[p.sku] !== undefined && prevStock[p.sku] !== p.stock;
    const cls = [p.stock === 0 ? 'zero' : p.stock <= 2 ? 'low' : '', changed ? 'chg' : ''].join(' ');
    const delta = changed ? ` <span class="muted">(${prevStock[p.sku]}→)</span>` : '';
    return `<div class="${cls}"><span>${esc(p.name)}</span><b>${delta}${p.stock}</b></div>`;
  }).join('');
  for (const p of view.parts) {
    if (prevStock[p.sku] !== p.stock) setTimeout(() => { prevStock[p.sku] = p.stock; }, 2500);
    if (prevStock[p.sku] === undefined) prevStock[p.sku] = p.stock;
  }
}

function renderPeople() {
  const job = view.jobs.find((j) => j.id === selectedJob);
  const v = job?.vehicle;
  $('custName').textContent = v ? `· ${v.owner}` : '';
  $('custPhone').textContent = v ? v.phone : '';
  const msgs = view.messages.filter((m) => m.jobId === selectedJob);
  $('chat').innerHTML = msgs.length ? msgs.map((m) => {
    const a = m.approvalId && view.approvals.find((x) => x.id === m.approvalId);
    const reply = a && a.status !== 'waiting' ? `<div class="reply">${a.status === 'approved' ? (m.lang === 'hi' ? 'हाँ ✅' : m.lang === 'en' ? 'OK ✅' : 'சரி ✅') : 'No ❌'}</div>` : '';
    const acts = a && a.status === 'waiting' ? `<div class="acts"><button class="ok" data-a="${a.id}" data-v="1">Customer: Approve</button><button class="bad" data-a="${a.id}" data-v="0">Decline</button></div>` : '';
    return `<div class="m ${m.lang === 'ta' ? 'ta' : ''}"><span class="k">${m.kind} · ${m.lang.toUpperCase()}</span>${esc(m.text)}</div>${acts}${reply}`;
  }).join('') : '<div class="muted" style="font-size:13px">Messages to the customer appear here.</div>';

  const mgr = view.approvals.filter((a) => a.role === 'manager').slice(-4).reverse();
  $('mgr').innerHTML = mgr.length ? mgr.map((a) => `<div class="a"><div>${esc(a.readback)}</div>${a.status === 'waiting'
    ? `<div class="acts"><button class="ok" data-a="${a.id}" data-v="1">Manager: Approve</button><button class="bad" data-a="${a.id}" data-v="0">Reject</button></div>`
    : `<span class="pill ${a.status === 'approved' ? 'ok' : 'bad'}">${a.status}</span>`}</div>`).join('') : '<div class="muted" style="font-size:13px">Discounts over 5% and labour over 120% come here.</div>';

  document.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => conn.send({ type: 'approve', id: b.dataset.a, approved: b.dataset.v === '1', by: 'dashboard' }); });
}

function renderLog() {
  const el = $('log');
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
  el.innerHTML = view.log.slice(-80).map((l) => `<div><span class="t">${new Date(l.t).toLocaleTimeString('en-IN', { hour12: false })}</span><span class="a ${l.actor}">${esc(l.actor)}</span><span>${esc(l.text)}</span></div>`).join('');
  if (atBottom) el.scrollTop = el.scrollHeight;
}

function renderHandoff() {
  const el = $('handoff');
  el.hidden = !view.handoff;
  if (view.handoff) {
    el.innerHTML = `<span>🙋 Hand-off to service advisor: ${esc(view.handoff.reason)}</span><button>Clear</button>`;
    el.querySelector('button').onclick = () => conn.send({ type: 'clear_handoff' });
  }
}

// ---------- controls ----------
$('typed').onsubmit = (e) => {
  e.preventDefault();
  const t = $('typedIn').value.trim();
  if (!t) return;
  conn.send({ type: 'text', text: t });
  $('typedIn').value = '';
};
$('micBtn').onclick = () => (voice.on ? voice.stop() : voice.start());
$('ctrBtn').onclick = () => { if (selectedJob) conn.send({ type: 'counter_issue', jobId: selectedJob, sku: $('ctrPart').value }); };
$('resetBtn').onclick = () => {
  if (!confirm('Reset all jobs, stock and messages to the demo data?')) return;
  conn.send({ type: 'reset' });
  $('convo').innerHTML = '';
  prevStock = {}; prevLines = {}; latencies = []; lastWho = null;
  $('latBars').innerHTML = ''; $('latNow').textContent = '–'; $('latMed').textContent = 'median –';
};
$('recBtn').onclick = () => {
  const label = recording ? '' : prompt('Label for this recording (e.g. job3-tanglish-mani):', 'take') || 'take';
  conn.send({ type: 'record', on: !recording, label });
};
$('phoneBtn').onclick = async () => {
  // On the laptop (localhost) the QR must point at an address the phone can reach.
  let base = location.origin;
  if (['localhost', '127.0.0.1'].includes(location.hostname)) {
    try { base = (await (await fetch('/api/links')).json()).base || base; } catch {}
  }
  const links = { Mic: `${base}/mic`, Cust: `${base}/approve?role=customer`, Mgr: `${base}/approve?role=manager` };
  for (const [k, url] of Object.entries(links)) {
    $(`url${k}`).textContent = url;
    const box = $(`qr${k}`);
    box.innerHTML = '';
    if (window.QRCode) new window.QRCode(box, { text: url, width: 150, height: 150 });
  }
  $('phoneDlg').showModal();
};
