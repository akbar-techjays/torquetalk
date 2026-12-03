// Manager screen: queue of jobs by stage, and the review of one job sheet (approve, return, send to customer, payment).
import { topbar, api, connect, $, esc, rupees, toast, statusPill, ago, time, drawQr as qrInto } from '/js/app.js';
import { createAgentPanel } from '/js/agent-ui.js';

let board = null;
let openId = new URLSearchParams(location.search).get('job');
let openData = null; // { job, history }
let returnOpen = false;
let linkBase = null;

const tb = await topbar({ title: 'Manager', onOpenJob: (id) => openJob(id) });

const SECTIONS = [
  { key: 'review', title: 'Needs review', hot: true, test: (j) => j.status === 'manager_review' },
  { key: 'consent', title: 'Customer approval waiting', hot: true, test: (j) => j.approvals.some((a) => a.status === 'waiting') },
  { key: 'service', title: 'In service', test: (j) => ['received', 'in_service', 'returned'].includes(j.status) && !j.approvals.some((a) => a.status === 'waiting') },
  { key: 'approved', title: 'Approved – send to customer', hot: true, test: (j) => j.status === 'approved' },
  { key: 'customer', title: 'With customer', test: (j) => ['customer_notified', 'customer_confirmed'].includes(j.status) },
  { key: 'closed', title: 'Closed today', test: (j) => j.status === 'closed' && new Date(j.closedAt || j.createdAt).toDateString() === new Date().toDateString() },
];

function renderQueue() {
  if (!board) return;
  const jobs = [...board.jobs].sort((a, b) => b.createdAt - a.createdAt);
  $('queue').innerHTML = SECTIONS.map((s) => {
    const list = jobs.filter(s.test);
    return `<div class="qsec"><h3>${esc(s.title)} <span class="cnt ${s.hot && list.length ? 'hot' : ''}">${list.length}</span></h3>
      ${list.length ? list.map(row).join('') : '<p class="empty">None</p>'}</div>`;
  }).join('');
}

function row(j) {
  const query = j.status === 'manager_review' && j.customer?.response === 'query';
  const mechs = j.mechanicList.map((m) => m.name).join(', ');
  return `<button class="qrow ${j.id === openId ? 'active' : ''} ${query ? 'query' : ''}" data-job="${esc(j.id)}">
    <div class="top"><span class="plate">${esc(j.vehicle.number)}</span>${statusPill(j)}</div>
    <div class="sub"><span>${esc(j.vehicle.model)} · ${esc(j.vehicle.owner)}</span><b class="num">${rupees(j.bill.total)}</b></div>
    <div class="sub"><span>${mechs ? `🔧 ${esc(mechs)}` : 'No mechanic yet'}</span><span>${ago(j.createdAt)}</span></div>
    ${query ? `<div class="qnote">Customer asks: ${esc(j.customer.note || '(no note)')}</div>` : ''}
  </button>`;
}

$('queue').onclick = (e) => {
  const b = e.target.closest('.qrow');
  if (b) openJob(b.dataset.job);
};

async function openJob(id, { quiet = false } = {}) {
  if (id !== openId) returnOpen = false;
  openId = id;
  history.replaceState(null, '', `?job=${encodeURIComponent(id)}`);
  const r = await api(`/api/jobs/${encodeURIComponent(id)}`);
  if (!r.ok) { if (!quiet) toast(r.error || 'Could not load job', 'bad'); return; }
  openData = r;
  document.body.classList.add('detail');
  renderQueue();
  renderReview();
  if (!quiet) window.scrollTo(0, 0);
}

/** Phones: back from the review to the list. */
function closeJob() {
  document.body.classList.remove('detail');
  openId = null;
  openData = null;
  history.replaceState(null, '', location.pathname);
  renderQueue();
  window.scrollTo(0, 0);
}
window.addEventListener('popstate', closeJob);

const editable = (j) => ['manager_review', 'approved'].includes(j.status);

function renderReview() {
  if (!openData) return;
  const { job: j, history: hist } = openData;
  const v = j.vehicle;
  const ed = editable(j);
  const b = j.bill;
  const doneCount = (id) => j.activities.filter((a) => a.doneBy === id).length + j.lines.filter((l) => l.addedBy === id).length + j.expenses.filter((e) => e.addedBy === id).length;

  const actStatus = (a) => a.status === 'done' ? `<span class="st-done">✓ Done</span>`
    : a.status === 'not_needed' ? `<span class="st-nn">Not needed</span>` : `<span class="st-pending">PENDING</span>`;

  $('review').innerHTML = `
    <button class="back ghost" id="backBtn" type="button">‹ All bikes</button>
    <div class="card">
      <div class="jhead">
        <div><h2>${esc(v.number)}</h2><div class="muted">${esc(v.model)} · ${esc(v.owner)} · <a href="tel:${esc(v.phone)}">${esc(v.phone)}</a> · Job ${esc(j.id)}</div></div>
        ${statusPill(j)}
      </div>
      <div class="meta">
        <div><small>Created by</small>${esc(j.createdByName)} · ${ago(j.createdAt)}</div>
        <div><small>Odometer</small>${j.odometer ? `${j.odometer.toLocaleString('en-IN')} km` : '–'}</div>
        <div><small>Fuel</small>${esc(j.fuel || '–')}</div>
        <div><small>Promised</small>${esc(j.promisedAt || '–')}</div>
        ${j.estimate ? `<div><small>Estimate told</small>${rupees(j.estimate)}</div>` : ''}
      </div>
    </div>

    ${j.status === 'manager_review' && j.customer?.response === 'query' ? `<div class="querybox"><b>Customer question:</b> ${esc(j.customer.note || '(no note)')}<div class="muted" style="font-size:13px">Call ${esc(v.owner)} on <a href="tel:${esc(v.phone)}">${esc(v.phone)}</a>, fix the job if needed, then approve and send again.</div></div>` : ''}
    ${j.status === 'returned' && j.reviews.length ? `<div class="querybox"><b>Returned to mechanic:</b> ${esc(j.reviews.at(-1).note)}</div>` : ''}
    ${j.leakage.length ? `<div class="warnbox"><b>⚠ Parts issued but not on the bill:</b> ${j.leakage.map((m) => `${m.qty} × ${esc(m.name)} (${rupees(m.value)})`).join(', ')}</div>` : ''}

    <div class="card">
      <h3>Complaints vs work</h3>
      <ul class="complaints">${j.complaints.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      <table class="t"><tbody>
        ${j.activities.map((a) => `<tr>
          <td>${esc(a.name)}${a.source === 'found' ? '<span class="badge extra">extra work</span>' : ''}
            <div class="who">${actStatus(a)}${a.doneByName ? ` · ${esc(a.doneByName)}` : ''}${a.doneAt ? ` · ${time(a.doneAt)}` : ''}${a.note ? ` · ${esc(a.note)}` : ''}</div></td>
          <td class="amt">${ed && a.status === 'done'
            ? `₹ <input class="lab" type="number" min="0" step="10" value="${a.labourAmt}" data-act="${esc(a.id)}" aria-label="Labour for ${esc(a.name)}">`
            : a.status === 'done' ? rupees(a.labourAmt) : '<span class="muted">–</span>'}</td>
        </tr>`).join('') || '<tr><td class="muted">No work listed.</td></tr>'}
      </tbody></table>
    </div>

    <div class="card">
      <h3>Parts</h3>
      <table class="t"><tbody>
        ${j.lines.map((l) => `<tr>
          <td>${l.qty} × ${esc(l.name)}<span class="badge ${l.source === 'outside' ? 'outside' : ''}">${l.source === 'outside' ? 'bought outside' : 'stock'}</span>${l.extra ? '<span class="badge extra">extra</span>' : ''}
            <div class="who">${esc(l.addedByName)}${l.at ? ` · ${time(l.at)}` : ''}</div></td>
          <td class="amt">${rupees(l.price * l.qty)}</td>
          ${ed ? `<td class="act"><button class="sm bad" data-rmline="${esc(l.id)}">Remove</button></td>` : ''}
        </tr>`).join('') || '<tr><td class="muted">No parts.</td></tr>'}
      </tbody></table>
    </div>

    <div class="card">
      <h3>Expenses</h3>
      <table class="t"><tbody>
        ${j.expenses.map((e) => `<tr>
          <td>${esc(e.description)}<div class="who">${esc(e.addedByName)}${e.at ? ` · ${time(e.at)}` : ''}</div></td>
          <td class="amt">${rupees(e.amount)}</td>
          ${ed ? `<td class="act"><button class="sm bad" data-rmexp="${esc(e.id)}">Remove</button></td>` : ''}
        </tr>`).join('') || '<tr><td class="muted">No expenses.</td></tr>'}
      </tbody></table>
    </div>

    ${j.approvals.length ? `<div class="card">
      <h3>Customer approvals</h3>
      <table class="t"><tbody>
        ${j.approvals.map((a) => `<tr>
          <td>${esc(a.readback)}<div class="who">${a.status === 'waiting' ? '<span class="st-pending">Waiting for customer</span>' : a.status === 'approved' ? '<span class="st-done">Approved</span>' : '<span class="st-nn">Declined</span>'}</div>
            ${a.status === 'waiting' ? `<div class="actions" style="margin-top:6px"><button class="sm ok" data-consent="${esc(a.id)}" data-yes="1">Customer said yes on phone</button><button class="sm bad" data-consent="${esc(a.id)}" data-yes="0">Customer said no</button></div>` : ''}</td>
          <td class="amt">${rupees(a.amount)}</td>
        </tr>`).join('')}
      </tbody></table>
    </div>` : ''}

    ${j.photos.length ? `<div class="card"><h3>Photos</h3><div class="photos">
      ${j.photos.map((p) => `<img src="/api/photos/${encodeURIComponent(j.id)}/${encodeURIComponent(p.file)}" alt="${esc(p.kind)} photo" loading="lazy" data-photo>`).join('')}
    </div></div>` : ''}

    <div class="card">
      <h3>Mechanics</h3>
      <div class="mech">${j.mechanicList.length ? j.mechanicList.map((m) => `<span class="pill">🔧 ${esc(m.name)} · ${doneCount(m.id)} updates</span>`).join('') : '<span class="muted">No mechanic has picked this bike yet.</span>'}</div>
    </div>

    <div class="card">
      <h3>Bill</h3>
      <div class="totals">
        <span>Parts</span><span class="r">${rupees(b.parts)}</span>
        <span>Labour</span><span class="r">${rupees(b.labour)}</span>
        <span>Expenses</span><span class="r">${rupees(b.expenses)}</span>
        <span>Subtotal</span><span class="r">${rupees(b.subtotal)}</span>
        <span>Discount ${ed ? `<input class="disc" type="number" min="0" max="50" step="1" value="${b.discountPct}" id="disc" aria-label="Discount percent"> %` : `${b.discountPct}%`}</span><span class="r">− ${rupees(b.discount)}</span>
        <span>GST ${b.gstPct}%</span><span class="r">${rupees(b.gst)}</span>
        <span class="grand">Total</span><span class="r grand">${rupees(b.total)}</span>
      </div>
    </div>

    <div class="card" id="actions">${actionsHtml(j)}<div class="actions" style="margin-top:8px"><button id="voiceBrief" type="button">▶ Talk it through with TorqueTalk</button></div></div>

    <details class="card hist"><summary>History (${hist.length})</summary>
      <ol>${hist.slice().reverse().map((h) => `<li><span class="t">${time(h.t)}</span><span><b>${esc(h.byName)}</b> ${esc(h.text)}</span></li>`).join('')}</ol>
    </details>`;

  if (['approved', 'customer_notified', 'customer_confirmed'].includes(j.status) && j.status !== 'approved') drawQr(j);
}

function actionsHtml(j) {
  switch (j.status) {
    case 'manager_review':
      return `<h3>Decision</h3>
        <div class="actions">
          <button class="ok" id="approve">✓ Approve</button>
          <button class="bad" id="retBtn">↩ Return to mechanic</button>
        </div>
        <div id="retBox" ${returnOpen ? '' : 'hidden'} style="margin-top:10px;display:grid;gap:8px">
          <label class="field">What needs fixing? <textarea id="retNote" rows="2" placeholder="e.g. Check rear brake also"></textarea></label>
          <div class="actions"><button class="primary" id="retSend">Send back</button></div>
        </div>`;
    case 'approved':
      return `<h3>Approved</h3><p class="muted" style="margin-top:0">The customer has not seen the bill yet.</p>
        <div class="actions"><button class="primary" id="notify">Send to customer</button></div>`;
    case 'customer_notified':
    case 'customer_confirmed': {
      const resp = j.customer?.response === 'confirmed' ? `<p><span class="pill ok"><span class="dot"></span>Customer confirmed</span>${j.customer.respondedAt ? ` <span class="muted">${ago(j.customer.respondedAt)}</span>` : ''}</p>`
        : `<p class="muted">Waiting for the customer to confirm${j.customer?.openedAt ? ' (link opened)' : ''}.</p>`;
      return `<h3>Customer link</h3>${qrHtml()}${resp}
        <h3 style="margin-top:12px">Payment received</h3>
        <div class="actions">
          <button data-pay="cash">Cash</button><button data-pay="upi">UPI</button><button data-pay="card">Card</button>
        </div>`;
    }
    case 'closed':
      return `<h3>Closed</h3><p>${j.payment ? `${rupees(j.payment.amount)} received by ${esc(j.payment.mode.toUpperCase())}${j.payment.t ? ` at ${time(j.payment.t)}` : ''}.` : 'Closed.'}</p>`;
    default: {
      const parts = board?.parts || [];
      return `<h3>In service</h3><p class="muted" style="margin-top:0">Mechanics update this job by voice. It comes back here when they finish.</p>
        <div class="counter"><span>Parts counter: issue without bill</span>
          <select id="ciPart">${parts.map((p) => `<option value="${esc(p.sku)}" ${p.stock < 1 ? 'disabled' : ''}>${esc(p.name)} (stock ${p.stock})</option>`).join('')}</select>
          <button id="ciBtn" class="sm">Issue</button></div>`;
    }
  }
}

const qrHtml = () => `<div class="qrwrap"><div class="qrbox" id="qr"></div>
  <div style="display:grid;gap:6px;min-width:0"><b>Show this to the customer</b><code id="qrUrl"></code><div><button class="sm" id="copyLink">Copy link</button></div></div></div>`;

async function drawQr(j) {
  linkBase ??= (await api('/api/links')).base || location.origin;
  const url = `${linkBase}/c/${j.token}`;
  const box = $('qr');
  if (!box) return;
  qrInto(box, url, 160);
  $('qrUrl').textContent = url;
}

async function act(path, body, okText) {
  const r = await api(path, { method: 'POST', body });
  if (!r.ok) { toast(r.error || 'Failed', 'bad'); return null; }
  if (okText) toast(okText, 'ok');
  if (r.job) { openData = { ...openData, job: r.job }; renderReview(); }
  openJob(openId, { quiet: true });
  return r;
}

$('review').addEventListener('click', async (e) => {
  if (e.target.closest('#backBtn')) { closeJob(); return; }
  const t = e.target.closest('button, img[data-photo]');
  if (!t || !openData) return;
  const id = openData.job.id;
  const base = `/api/jobs/${encodeURIComponent(id)}`;
  if (t.matches('img[data-photo]')) { $('photoBig').src = t.src; $('photoDlg').showModal(); return; }
  if (t.id === 'approve') act(`${base}/review`, { decision: 'approve' }, 'Approved');
  else if (t.id === 'retBtn') { returnOpen = !returnOpen; $('retBox').hidden = !returnOpen; if (returnOpen) $('retNote').focus(); }
  else if (t.id === 'retSend') {
    const note = $('retNote').value.trim();
    if (!note) { toast('Write what needs fixing.', 'bad'); $('retNote').focus(); return; }
    returnOpen = false;
    act(`${base}/review`, { decision: 'return', note }, 'Returned to mechanic');
  } else if (t.id === 'notify') {
    const r = await act(`${base}/notify`, null, 'Sent to customer');
    if (r) setTimeout(() => $('qr')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 300);
  } else if (t.dataset.pay) {
    if (confirm(`Record ${rupees(openData.job.bill.total)} received by ${t.dataset.pay.toUpperCase()} and close the job?`)) act(`${base}/payment`, { mode: t.dataset.pay }, 'Payment recorded, job closed');
  } else if (t.dataset.rmline) act(`${base}/edit`, { removeLine: t.dataset.rmline }, 'Part removed');
  else if (t.dataset.rmexp) act(`${base}/edit`, { removeExpense: t.dataset.rmexp }, 'Expense removed');
  else if (t.dataset.consent) act(`/api/consents/${encodeURIComponent(t.dataset.consent)}`, { approved: t.dataset.yes === '1' }, t.dataset.yes === '1' ? 'Recorded: customer approved' : 'Recorded: customer declined');
  else if (t.id === 'ciBtn') act(`${base}/counter-issue`, { sku: $('ciPart').value }, 'Issued at the counter (not billed)');
  else if (t.id === 'copyLink') {
    try { await navigator.clipboard.writeText($('qrUrl').textContent); toast('Link copied', 'ok'); } catch { toast('Copy failed – select the link text', 'bad'); }
  }
});

$('review').addEventListener('change', (e) => {
  if (!openData) return;
  const base = `/api/jobs/${encodeURIComponent(openData.job.id)}`;
  if (e.target.matches('input.lab')) act(`${base}/edit`, { activityId: e.target.dataset.act, labourAmt: Number(e.target.value) }, 'Labour updated');
  else if (e.target.id === 'disc') act(`${base}/edit`, { discountPct: Number(e.target.value) }, 'Discount updated');
});

$('reset').onclick = async () => {
  if (!confirm('Reset all demo data? Jobs, stock and notifications go back to the sample data.')) return;
  const r = await api('/api/reset', { method: 'POST' });
  if (r.ok) location.href = '/manager'; else toast(r.error || 'Reset failed', 'bad');
};

// Voice review: opened on demand (no Gemini session until the manager asks for it).
let panel = null;
function openDock() {
  $('mgrDock').hidden = false;
  if (!panel) panel = createAgentPanel($('mgrPanel'), conn, {
    placeholder: 'Ask about this job…',
    hint: 'Ask anything about the job: <b>"chain kit yaar pottaa?"</b> · <b>"estimate-ai vida evvalavu adhigam?"</b> · <b>"counter-la edutha parts ellam bill-la irukka?"</b><br>Then <b>"approve pannu"</b>, <b>"Mani-kku thirumba anuppu: rear brake check"</b> or <b>"customer offer kettaa 5% varaikkum kudu"</b>.',
  });
}
document.addEventListener('click', (e) => {
  if (e.target.id === 'mgrTalk') { if ($('mgrDock').hidden) openDock(); else $('mgrDock').hidden = true; }
  if (e.target.id === 'voiceBrief' && openId) { openDock(); conn.send({ type: 'brief', jobId: openId }); }
});

const conn = connect('manager', {
  onaudio: (b) => panel?.onAudio(b),
  onmessage(msg) {
    panel?.handle(msg);
    if (msg.type === 'context' && msg.jobId && msg.jobId !== openId) openJob(msg.jobId, { quiet: true });
    if (msg.type === 'board') {
      board = msg.board;
      renderQueue();
      if (openId) {
        const j = board.jobs.find((x) => x.id === openId);
        // Don't re-render while the manager is typing in a field.
        const typing = document.activeElement?.matches?.('#review input, #review textarea');
        if (j && (!openData || j.version !== openData.job.version) && !typing) openJob(openId, { quiet: true });
      }
    } else if (msg.type === 'notify') tb.notify(msg.item);
  },
});

if (openId) openJob(openId, { quiet: true });
