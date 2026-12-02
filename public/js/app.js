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
  bar.innerHTML = `
    <div class="brand"><span class="logo">TT</span><b>${esc(title)}</b></div>
    <div class="who">
      <button id="bell" class="bell" aria-label="Notifications">🔔<span id="bellCount" class="count" hidden></span></button>
      <span class="name">${esc(user.name)} <span class="muted">· ${esc(user.role)}</span></span>
      ${user.role === 'manager' ? '<nav class="mgr-nav"><a href="/reception">Reception</a><a href="/mechanic">Mechanic</a><a href="/manager">Manager</a></nav>' : ''}
      <button id="logout" class="ghost">Log out</button>
    </div>
    <div id="notes" class="notes" hidden></div>`;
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
  $('bell').onclick = async () => {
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
  document.addEventListener('click', (e) => { if (!bar.contains(e.target)) $('notes').hidden = true; });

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
