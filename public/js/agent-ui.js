// The agent conversation shared by reception and mechanic screens: big mic button, typed chat, the conversation,
// action chips, and the read-back card with large Sari / Illa buttons. Voice options live in a settings sheet.
import { createVoice } from './voice.js';
import { esc } from './app.js';

const TOOL_LABEL = {
  set_active_bike: '🏍', get_job_sheet: '📋', check_stock: '📦', propose_update: '❓', confirm_update: '✓ Saved',
  cancel_update: '✗ Cancelled', undo_last: '↩ Undone', lookup_vehicle: '🔎', fill_job_fields: '✎ Filled',
  note_work: '✎ Noted', remove_note: '✗ Removed', finish_work: '🏁', review_form: '📋', open_job: '📂', audit_job: '🔍', decide: '❓',
};
const SETTINGS_KEY = 'tt-voice-settings';
const loadSettings = () => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch { return {}; } };
const saveSettings = (s) => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* private mode */ } };

export function createAgentPanel(root, conn, { placeholder = 'Type a message…', readbackButtons = true, hint = '', recordButton = false, onPending } = {}) {
  const settings = { ptt: false, speakerOff: false, ...loadSettings() };
  root.classList.add('agent-panel');
  root.innerHTML = `
    <div class="agent-status">
      <span id="agState" class="pill"><span class="dot"></span>Tap 🎤 to talk</span>
      <span style="display:flex;align-items:center;gap:6px">
        <span id="agLat" class="muted num"></span>
        <button id="agOpts" class="ghost sm" type="button" aria-label="Voice settings">⚙︎</button>
      </span>
    </div>
    <div id="agLog" class="chat" aria-live="polite">${hint ? `<p class="hint">${hint}</p>` : ''}</div>
    <div id="agPending" class="readback" hidden>
      <div class="q">Is this right?</div>
      <div id="agPendingText" class="t"></div>
      ${readbackButtons ? '<div class="rb-btns"><button id="agNo" class="bad" type="button">✗ Illa</button><button id="agYes" class="ok" type="button">✓ Sari</button></div>' : ''}
    </div>
    <div class="composer">
      <button id="agMic" class="mic" type="button" aria-label="Start talking"><span class="ring"></span>🎤</button>
      <form id="agForm"><input id="agText" autocomplete="off" enterkeyhint="send" placeholder="${esc(placeholder)}"><button class="primary" aria-label="Send">➤</button></form>
    </div>`;
  const q = (id) => root.querySelector(`#${id}`);
  const log = q('agLog');
  let lastBubble = null;
  let recording = false;
  let levelFrame = 0;
  let level = 0;

  const voice = createVoice(conn, {
    onState: (s) => {
      if (s.error) { setState('bad', s.error); q('agMic').classList.remove('on'); return; }
      q('agMic').classList.toggle('on', !!s.on);
      q('agMic').setAttribute('aria-label', s.on ? 'Stop talking' : 'Start talking');
      if (!s.on) setState('', 'Tap 🎤 to talk');
    },
    // Mic level arrives every 40 ms; paint it at most once per frame.
    onLevel: (d) => {
      level = Math.min(1, (d?.rms || 0) * 8);
      if (!levelFrame) levelFrame = requestAnimationFrame(() => { levelFrame = 0; q('agMic').style.setProperty('--lvl', level.toFixed(2)); });
    },
    onLatency: (ms) => { q('agLat').textContent = `⚡ ${(ms / 1000).toFixed(1)} s`; },
  });
  voice.setMode(settings.ptt ? 'ptt' : 'handsfree');

  function setState(kind, text) {
    const el = q('agState');
    el.className = `pill ${kind}`;
    el.innerHTML = `<span class="dot"></span>${esc(text)}`;
  }
  const scroll = () => { log.scrollTop = log.scrollHeight; };
  const clearHint = () => log.querySelector('.hint')?.remove();

  function bubble(who, text, { append = false } = {}) {
    clearHint();
    if (append && lastBubble?.dataset.who === who) {
      lastBubble.textContent += text;
    } else {
      const b = document.createElement('div');
      b.className = `msg ${who}`;
      b.dataset.who = who;
      b.textContent = text;
      log.append(b);
      lastBubble = b;
    }
    scroll();
  }

  function chip(t) {
    if (['get_job_sheet', 'check_stock', 'audit_job'].includes(t.name) || (['propose_update', 'decide'].includes(t.name) && t.ok)) return; // the read-back card shows proposals
    clearHint();
    const c = document.createElement('div');
    c.className = `chip ${t.ok ? 'ok' : 'bad'}`;
    c.innerHTML = `<b>${esc(t.ok ? (TOOL_LABEL[t.name] || '•') : '⚠')}</b>${esc(t.summary || (t.ok ? '' : t.code || 'blocked'))}`;
    log.append(c);
    lastBubble = null;
    scroll();
  }

  function event(text) {
    clearHint();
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

  // Tap to start / stop. With "hold to talk", hold the button while speaking.
  q('agMic').addEventListener('click', async () => {
    if (settings.ptt && voice.on) return;
    if (voice.on) { voice.stop(); return; }
    setState('info', 'Connecting…');
    await voice.start();
  });
  const down = (e) => { if (settings.ptt && voice.on) { e.preventDefault(); voice.pttDown(); q('agMic').classList.add('held'); setState('ok', 'Listening… release to send'); } };
  const up = () => { if (settings.ptt && voice.on && q('agMic').classList.contains('held')) { voice.pttUp(); q('agMic').classList.remove('held'); setState('ok', 'Hold 🎤 to talk'); } };
  q('agMic').addEventListener('pointerdown', down);
  q('agMic').addEventListener('pointerup', up);
  q('agMic').addEventListener('pointercancel', up);
  q('agMic').addEventListener('contextmenu', (e) => e.preventDefault());

  // Settings sheet: hold-to-talk, speaker off, stop agent, recording.
  q('agOpts').onclick = () => {
    const bg = document.createElement('div');
    bg.className = 'bsheet-bg';
    bg.innerHTML = `<div class="bsheet" role="dialog" aria-label="Voice settings">
      <h3>Voice settings</h3>
      <label><span>Hold to talk<small>For a very noisy bay: hold 🎤 while speaking</small></span><input type="checkbox" id="sPtt" ${settings.ptt ? 'checked' : ''}></label>
      <label><span>Speaker off<small>Read the replies instead of hearing them</small></span><input type="checkbox" id="sMute" ${settings.speakerOff ? 'checked' : ''}></label>
      ${recordButton ? `<button type="button" id="sRec" class="${recording ? 'bad' : ''}">${recording ? '⏹ Stop recording' : '⏺ Record voice test'}</button>` : ''}
      <button type="button" class="primary" id="sDone">Done</button>
    </div>`;
    document.body.append(bg);
    const close = () => bg.remove();
    bg.onclick = (e) => { if (e.target === bg) close(); };
    bg.querySelector('#sDone').onclick = close;
    bg.querySelector('#sPtt').onchange = (e) => { settings.ptt = e.target.checked; voice.setMode(settings.ptt ? 'ptt' : 'handsfree'); saveSettings(settings); if (voice.on) setState('ok', settings.ptt ? 'Hold 🎤 to talk' : 'Listening'); };
    bg.querySelector('#sMute').onchange = (e) => { settings.speakerOff = e.target.checked; if (settings.speakerOff) voice.onInterrupted(); saveSettings(settings); };
    bg.querySelector('#sRec')?.addEventListener('click', () => {
      const label = recording ? '' : (prompt('Label for this recording (e.g. job3-mani):', 'take') || 'take');
      conn.send({ type: 'record', on: !recording, label });
      close();
    });
  };

  const sendText = (text) => {
    if (!text.trim()) return;
    conn.send({ type: 'text', text });
    if (!voice.on) setState('info', 'Thinking…');
  };
  q('agForm').onsubmit = (e) => { e.preventDefault(); sendText(q('agText').value); q('agText').value = ''; };
  q('agYes')?.addEventListener('click', () => { sendText('sari'); q('agPending').hidden = true; });
  q('agNo')?.addEventListener('click', () => { sendText('illa'); q('agPending').hidden = true; });

  // Connect the agent as soon as the screen is open, so the first tap on the mic doesn't wait for it.
  const warm = () => conn.send({ type: 'warm' });
  setTimeout(warm, 300);

  return {
    voice,
    onAudio(buf) { if (!settings.speakerOff) voice.onAudio(buf); },
    /** Feed every WebSocket JSON message here. */
    handle(msg) {
      switch (msg.type) {
        case 'hello': setTimeout(warm, 100); break;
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
          if (st === 'error' && /quota|billing|credits|prepay|429|RESOURCE_EXHAUSTED/i.test(msg.status?.error || '')) setState('bad', 'Gemini credits or quota used up – check AI Studio billing');
          else if (st === 'error') setState('bad', `Agent error – tap 🎤 again`);
          else if (st === 'reconnecting') setState('warn', 'Reconnecting…');
          else if (msg.open) setState('ok', voice.on ? (settings.ptt ? 'Hold 🎤 to talk' : 'Listening') : 'Ready');
          else if (!voice.on) setState('', 'Tap 🎤 to talk');
          break;
        }
        case 'pending':
          q('agPending').hidden = !msg.pending;
          q('agPendingText').textContent = msg.pending?.readback || '';
          onPending?.(msg.pending);
          if (msg.pending) scroll();
          break;
        case 'recording':
          recording = msg.on;
          setState(recording ? 'bad' : 'ok', recording ? '⏺ Recording' : 'Recording saved');
          break;
      }
    },
  };
}
