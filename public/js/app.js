// Shared helpers for the role pages: API calls, the top bar (user, notifications, logout), status pills.
import { connect, esc, rupees } from './audio.js';

export { connect, esc, rupees };
export const $ = (id) => document.getElementById(id);

export async function api(path, { method = 'GET', body, raw, type } = {}) {
  const res = await fetch(path, {
    method,
    headers: raw ? { 'Content-Type': type || 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {},
    body: raw || (body ? JSON.stringify(body) : undefined),
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('Please log in.'); }
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok && data.ok !== false) data.ok = false;
  return data;
}

export const STATUS_CLASS = {
  received: 'info', in_service: 'warn', returned: 'bad', manager_review: 'info',
  approved: 'ok', customer_notified: 'ok', customer_confirmed: 'ok', closed: '',
};
export const statusPill = (job) => `<span class="pill ${STATUS_CLASS[job.status] || ''}"><span class="dot"></span>${esc(job.statusLabel || job.status)}</span>`;
export const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
};
export const time = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });

/** Small toast at the bottom of the screen. */
export function toast(text, kind = '') {
  let box = document.querySelector('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; document.body.append(box); }
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = text;
  box.append(t);
  setTimeout(() => t.remove(), 4500);
}

/**
 * Renders the top bar into #topbar and wires notifications. Returns { user, onNotify(fn) }.
 * The bell lists this user's notifications; tapping one calls onOpenJob(jobId) if given.
 */
export async function topbar({ title, onOpenJob } = {}) {
  const me = await api('/api/me');
  const user = me.user;
  const bar = $('topbar');
  const initial = (user.name || '?').trim()[0].toUpperCase();
  bar.innerHTML = `
    <div class="brand"><span class="logo">TT</span><span>${esc(title)}</span></div>
    <div class="who">
      <button id="bell" class="bell ghost" aria-label="Notifications">🔔<span id="bellCount" class="count" hidden></span></button>
      <button id="avatar" class="avatar" aria-label="Account menu">${esc(initial)}</button>
    </div>
    <div id="notes" class="notes" hidden></div>
    <div id="menu" class="menu" hidden>
      <div class="me"><b>${esc(user.name)}</b><div class="muted" style="font-size:14px">${esc(user.id)} · ${esc(user.role)}</div></div>
      ${user.role === 'manager' ? '<a href="/manager">📋 Manager</a><a href="/activity">⚡ Agent activity</a><a href="/reception">🧾 Reception</a><a href="/mechanic">🔧 Mechanic</a>' : ''}
      <button id="logout">↪ Log out</button>
    </div>`;
  $('avatar').onclick = (e) => { e.stopPropagation(); $('notes').hidden = true; $('menu').hidden = !$('menu').hidden; };
  $('logout').onclick = async () => { await api('/api/logout', { method: 'POST' }); location.href = '/login'; };

  let items = (await api('/api/notifications')).items || [];
  const listeners = [];
  const render = () => {
    const unread = items.filter((n) => !n.read).length;
    $('bellCount').hidden = !unread;
    $('bellCount').textContent = unread;
    $('notes').innerHTML = items.length ? items.map((n) => `
      <button class="note ${n.read ? '' : 'unread'}" data-job="${esc(n.jobId || '')}">
        <span>${esc(n.text)}</span><small class="muted">${ago(n.t)}</small>
      </button>`).join('') : '<p class="muted">No notifications.</p>';
  };
  render();
  $('bell').onclick = async (e) => {
    e.stopPropagation();
    $('menu').hidden = true;
    const open = $('notes').hidden;
    $('notes').hidden = !open;
    if (open && items.some((n) => !n.read)) {
      await api('/api/notifications/read', { method: 'POST', body: { ids: 'all' } });
      items = items.map((n) => ({ ...n, read: true }));
      setTimeout(render, 1500);
    }
  };
  $('notes').onclick = (e) => {
    const b = e.target.closest('.note');
    if (b?.dataset.job && onOpenJob) { $('notes').hidden = true; onOpenJob(b.dataset.job); }
  };
  document.addEventListener('click', (e) => { if (!$('notes').contains(e.target)) $('notes').hidden = true; if (!$('menu').contains(e.target)) $('menu').hidden = true; });

  return {
    user,
    /** Call with each 'notify' WebSocket message. */
    notify(item) {
      items = [item, ...items].slice(0, 50);
      render();
      toast(item.text, 'info');
      listeners.forEach((fn) => fn(item));
    },
    onNotify(fn) { listeners.push(fn); },
  };
}

/** Loads the QR library only when a QR code is actually shown (keeps first page load fast). */
let qrLib = null;
export function drawQr(el, text, size = 180) {
  qrLib ??= new Promise((res, rej) => {
    if (window.QRCode) return res();
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
    s.onload = res; s.onerror = rej;
    document.head.append(s);
  });
  return qrLib.then(() => { el.innerHTML = ''; new window.QRCode(el, { text, width: size, height: size }); })
    .catch(() => { el.textContent = 'QR unavailable offline – share the link below.'; });
}
