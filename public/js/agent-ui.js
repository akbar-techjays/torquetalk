// The agent chat panel shared by reception and mechanic screens: voice (hands-free or hold-to-talk), typed chat,
// the conversation, tool chips and the read-back bar with Sari / Illa buttons.
import { createVoice } from './voice.js';
import { esc } from './app.js';

const TOOL_LABEL = {
  set_active_bike: 'Bike', get_job_sheet: 'Job sheet', check_stock: 'Stock', propose_update: 'Read-back',
  confirm_update: 'Saved', cancel_update: 'Cancelled', undo_last: 'Undo', lookup_vehicle: 'Vehicle', fill_job_fields: 'Form',
};

export function createAgentPanel(root, conn, { placeholder = 'Type a message…', readbackButtons = true, hint = '', recordButton = false } = {}) {
  root.classList.add('agent');
  root.innerHTML = `
    <div class="agent-head">
      <span id="agState" class="pill"><span class="dot"></span>Agent off</span>
      <span id="agLat" class="muted num" title="Time from end of your speech to the agent's first sound"></span>
      <label class="switch"><input id="agPtt" type="checkbox"> Hold to talk</label>
      <label class="switch"><input id="agMute" type="checkbox"> Speaker off</label>
      ${recordButton ? '<button id="agRec" class="ghost" type="button" title="Save this mic audio to recordings/ for the voice test set">⏺ Rec</button>' : ''}
    </div>
    <div id="agLog" class="chat" aria-live="polite">${hint ? `<p class="muted hint">${esc(hint)}</p>` : ''}</div>
    <div id="agPending" class="readback" hidden>
      <div><small class="muted">Check and answer</small><div id="agPendingText"></div></div>
      ${readbackButtons ? '<div class="rb-btns"><button id="agYes" class="ok">✓ Sari</button><button id="agNo" class="bad">✗ Illa</button></div>' : ''}
    </div>
    <div class="agent-input">
      <button id="agMic" class="mic" aria-label="Start talking"><span class="ring"></span>🎤</button>
      <form id="agForm"><input id="agText" autocomplete="off" placeholder="${esc(placeholder)}"><button class="primary">Send</button></form>
    </div>`;
  const q = (id) => root.querySelector(`#${id}`);
  const log = q('agLog');
  let muted = false;
  let lastBubble = null;

  const voice = createVoice(conn, {
    onState: (s) => {
      if (s.error) { setState('bad', s.error); return; }
      q('agMic').classList.toggle('on', !!s.on);
      if (!s.on) setState('', 'Agent off');
    },
    onLevel: (lvl) => q('agMic').style.setProperty('--lvl', Math.min(1, lvl * 6).toFixed(2)),
    onLatency: (ms) => { q('agLat').textContent = `${(ms / 1000).toFixed(1)} s`; },
  });

  function setState(kind, text) {
    const el = q('agState');
    el.className = `pill ${kind}`;
    el.innerHTML = `<span class="dot"></span>${esc(text)}`;
  }
  const scroll = () => { log.scrollTop = log.scrollHeight; };

  function bubble(who, text, { append = false } = {}) {
    if (append && lastBubble?.dataset.who === who) {
      lastBubble.querySelector('.txt').textContent += text;
    } else {
      const b = document.createElement('div');
      b.className = `msg ${who}`;
      b.dataset.who = who;
      b.innerHTML = '<span class="txt"></span>';
      b.querySelector('.txt').textContent = text;
      log.append(b);
      lastBubble = b;
    }
    scroll();
  }

  function chip(t) {
    const c = document.createElement('div');
    c.className = `chip ${t.ok ? 'ok' : 'bad'}`;
    c.innerHTML = `<b>${esc(TOOL_LABEL[t.name] || t.name)}</b> ${esc(t.summary || (t.ok ? '' : t.code || 'blocked'))}`;
    log.append(c);
    lastBubble = null;
    scroll();
  }

  function event(text) {
    const e = document.createElement('div');
    e.className = 'chip event';
    e.textContent = text;
    log.append(e);
    lastBubble = null;
    scroll();
  }

  function render(item) {
    if (item.type === 'transcript') bubble(item.who === 'user' ? 'user' : 'agent', item.text, { append: !item.final });
    else if (item.type === 'tool') chip(item);
    else if (item.type === 'event') event(item.text);
  }

  q('agMic').onclick = async () => {
    if (voice.on) { voice.stop(); return; }
    setState('info', 'Connecting…');
    voice.setMode(q('agPtt').checked ? 'ptt' : 'handsfree');
    await voice.start();
  };
  // Hold-to-talk: press and hold the mic button while speaking.
  const down = (e) => { if (q('agPtt').checked && voice.on) { e.preventDefault(); voice.pttDown(); q('agMic').classList.add('held'); } };
  const up = () => { if (q('agPtt').checked && voice.on) { voice.pttUp(); q('agMic').classList.remove('held'); } };
  q('agMic').addEventListener('pointerdown', down);
  q('agMic').addEventListener('pointerup', up);
  q('agMic').addEventListener('pointerleave', up);
  q('agPtt').onchange = () => voice.setMode(q('agPtt').checked ? 'ptt' : 'handsfree');
  q('agMute').onchange = () => { muted = q('agMute').checked; if (muted) voice.onInterrupted(); };

  const sendText = (text) => {
    if (!text.trim()) return;
    conn.send({ type: 'text', text });
    setState('info', voice.on ? 'Listening' : 'Agent (text)');
  };
  q('agForm').onsubmit = (e) => { e.preventDefault(); sendText(q('agText').value); q('agText').value = ''; };
  q('agYes')?.addEventListener('click', () => sendText('sari'));
  let recording = false;
  q('agRec')?.addEventListener('click', () => {
    const label = recording ? '' : (prompt('Label for this recording (e.g. job3-tanglish-mani):', 'take') || 'take');
    conn.send({ type: 'record', on: !recording, label });
  });
  q('agNo')?.addEventListener('click', () => sendText('illa'));

  return {
    voice,
    onAudio(buf) { if (!muted) voice.onAudio(buf); },
    /** Feed every WebSocket JSON message here. */
    handle(msg) {
      switch (msg.type) {
        case 'chat':
          log.querySelectorAll('.msg,.chip').forEach((n) => n.remove());
          lastBubble = null;
          msg.items.forEach((i) => render({ ...i, final: true }));
          break;
        case 'transcript': case 'tool': case 'event': render(msg); break;
        case 'turn': lastBubble = null; break;
        case 'interrupted': voice.onInterrupted(); break;
        case 'live': {
          const st = msg.status?.state;
          if (st === 'error') setState('bad', `Agent error: ${msg.status.error || ''}`.slice(0, 80));
          else if (st === 'reconnecting') setState('warn', 'Reconnecting…');
          else if (msg.open) setState('ok', voice.on ? (q('agPtt').checked ? 'Hold mic to talk' : 'Listening') : 'Agent ready (text)');
          else if (!voice.on) setState('', 'Agent off');
          break;
        }
        case 'recording':
          recording = msg.on;
          if (q('agRec')) { q('agRec').textContent = recording ? '⏹ Stop rec' : '⏺ Rec'; q('agRec').classList.toggle('bad', recording); }
          break;
        case 'pending':
          q('agPending').hidden = !msg.pending;
          q('agPendingText').textContent = msg.pending?.readback || '';
          break;
      }
    },
  };
}
