// Customer link page (/c/<token>): bike status, extra-work approvals, and the final bill once the manager releases it.
const token = location.pathname.split('/').filter(Boolean).pop();
const app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const rupees = (n) => `₹${Math.round(n || 0).toLocaleString('en-IN')}`;

const L = {
  en: { yes: 'Approve', no: "Don't do it", extra: 'Your approval is needed', confirm: 'Confirm', ask: 'I have a question', send: 'Send question', qph: 'Type your question', confirmed: 'Thank you, you confirmed the bill.', asked: 'Your question was sent. The shop will call you.', pay: 'Pay by UPI', scan: 'Scan with any UPI app', total: 'Total to pay' },
  ta: { yes: 'சரி, செய்யுங்கள்', no: 'வேண்டாம்', extra: 'உங்கள் ஒப்புதல் தேவை', confirm: 'உறுதிசெய்', ask: 'கேள்வி உள்ளது', send: 'கேள்வியை அனுப்பு', qph: 'உங்கள் கேள்வியை எழுதுங்கள்', confirmed: 'நன்றி, பில்லை உறுதிசெய்தீர்கள்.', asked: 'உங்கள் கேள்வி அனுப்பப்பட்டது. கடை உங்களை அழைக்கும்.', pay: 'UPI மூலம் செலுத்து', scan: 'எந்த UPI ஆப்பிலும் ஸ்கேன் செய்யவும்', total: 'செலுத்த வேண்டிய தொகை' },
  hi: { yes: 'हाँ', no: 'नहीं', extra: 'आपकी मंज़ूरी चाहिए', confirm: 'पुष्टि करें', ask: 'मेरा एक सवाल है', send: 'सवाल भेजें', qph: 'अपना सवाल लिखें', confirmed: 'धन्यवाद, आपने बिल की पुष्टि की।', asked: 'आपका सवाल भेज दिया गया। दुकान आपको कॉल करेगी।', pay: 'UPI से भुगतान करें', scan: 'किसी भी UPI ऐप से स्कैन करें', total: 'कुल भुगतान' },
};

let last = '';
let asking = false;
let busy = false;

async function load() {
  if (busy) return;
  let data;
  try {
    const res = await fetch(`/api/c/${encodeURIComponent(token)}`);
    if (res.status === 404) { app.innerHTML = '<div class="card center"><h2>This link is not valid</h2><p class="muted">Please ask the workshop for a new link.</p></div>'; return; }
    data = await res.json();
  } catch { return; } // offline for a moment: keep what is on screen
  const key = JSON.stringify(data);
  if (key === last) return;
  // Don't wipe a question the customer is typing.
  if (asking && document.activeElement?.id === 'qNote') return;
  last = key;
  render(data);
}

function stepIndex(status) {
  if (status === 'closed') return 4;
  if (['customer_notified', 'customer_confirmed'].includes(status)) return 2;
  if (status === 'received') return 0;
  return 1;
}

function render(d) {
  const lang = L[d.vehicle.lang] ? d.vehicle.lang : 'en';
  const t = L[lang];
  const lc = `lang-${lang}`;
  const si = stepIndex(d.job.status);
  const steps = ['Received', 'Being serviced', 'Ready', 'Paid'];
  const waiting = d.consents.filter((c) => c.status === 'waiting');
  const answered = d.consents.filter((c) => c.status !== 'waiting');
  const f = d.final;

  app.innerHTML = `
    <div class="shop"><span class="logo">TT</span>${esc(d.shop.name)}</div>

    <div class="card bike">
      <h1>${esc(d.vehicle.number)}</h1>
      <p class="muted">${esc(d.vehicle.model)} · ${esc(d.vehicle.owner)} · Job ${esc(d.job.id)}</p>
      <div class="steps">${steps.map((s, i) => `<div class="step ${i < si ? 'done' : i === si ? 'now' : ''}"><div class="bar"></div>${s}</div>`).join('')}</div>
      <p style="margin-top:12px"><b>${esc(d.job.statusLabel)}</b>${d.job.promisedAt && si < 2 ? ` <span class="muted">· Expected: ${esc(d.job.promisedAt)}</span>` : ''}</p>
    </div>

    ${waiting.map((c) => `
      <div class="card consent">
        <h2 class="${lc}">${esc(t.extra)}</h2>
        <p class="msg ${lc}">${esc(c.message)}</p>
        <div class="amount">${rupees(c.amount)}</div>
        <div class="btns ${lc}">
          <button class="ok" data-consent="${esc(c.id)}" data-yes="1">${esc(t.yes)}</button>
          <button class="bad" data-consent="${esc(c.id)}" data-yes="0">${esc(t.no)}</button>
        </div>
      </div>`).join('')}

    <div class="card">
      <h2>What you asked for</h2>
      <ul class="plain">${d.job.complaints.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      ${answered.length ? `<h3 style="margin-top:14px">Extra work</h3>${answered.map((c) => `
        <div class="answered"><span>${esc(c.readback.replace(/^[A-Z0-9]+:\s*/, '').replace(/^extra work\s*/i, '').replace(/\.\s*(Extra work, )?customer approval.*$/i, '').replace(/^"(.*)"/, '$1'))}</span><span class="pill ${c.status === 'approved' ? 'ok' : 'bad'}">${c.status === 'approved' ? 'Approved' : 'Declined'}</span></div>`).join('')}` : ''}
    </div>

    ${f ? finalHtml(f, t, lc) : `<p class="muted center small">The bill appears here once your bike is ready and checked by the manager.</p>`}`;

  if (f?.upi && !f.paid) {
    const box = document.getElementById('upiQr');
    if (box) import('/js/app.js').then(({ drawQr }) => drawQr(box, f.upi, 180));
  }
}

function finalHtml(f, t, lc) {
  const b = f.bill;
  const rows = (title, items) => items.length ? `<tr class="sec"><td colspan="2">${title}</td></tr>${items.map((i) => `<tr><td>${esc(i.label)}</td><td class="r">${rupees(i.amount)}</td></tr>`).join('')}` : '';
  const responded = f.response === 'confirmed' ? `<p class="${lc}"><span class="pill ok"><span class="dot"></span>✓</span> ${esc(t.confirmed)}</p>`
    : f.response === 'query' ? `<p class="${lc}">${esc(t.asked)}</p>${f.note ? `<p class="muted small">“${esc(f.note)}”</p>` : ''}` : '';
  return `
    <div class="card ${f.paid ? 'done-box' : ''}">
      ${f.message ? `<p class="${lc}" style="font-size:17px;line-height:1.5;margin-top:0">${esc(f.message)}</p>` : ''}
      <table class="bill"><tbody>
        ${rows('Work done', f.work.map((w) => ({ label: w.name, amount: w.labour })))}
        ${rows('Parts', f.parts.map((p) => ({ label: `${p.qty} × ${p.name}`, amount: p.amount })))}
        ${rows('Other', f.expenses.map((e) => ({ label: e.name, amount: e.amount })))}
        <tr class="sec"><td colspan="2">Bill</td></tr>
        <tr><td>Subtotal</td><td class="r">${rupees(b.subtotal)}</td></tr>
        ${b.discount ? `<tr><td>Discount ${b.discountPct}%</td><td class="r">− ${rupees(b.discount)}</td></tr>` : ''}
        <tr><td>GST ${b.gstPct}%</td><td class="r">${rupees(b.gst)}</td></tr>
        <tr class="total"><td class="${lc}">${esc(t.total)}</td><td class="r">${rupees(b.total)}</td></tr>
      </tbody></table>
    </div>

    ${f.paid ? `<div class="card done-box"><h2>Paid ${rupees(f.paid.amount)} by ${esc(String(f.paid.mode).toUpperCase())}</h2>${f.thanks ? `<p class="${lc}" style="font-size:16px;line-height:1.5">${esc(f.thanks)}</p>` : ''}</div>` : `
      ${f.upi ? `<div class="card pay"><div class="qrbox" id="upiQr"></div><span class="muted small ${lc}">${esc(t.scan)}</span><a class="paylink ${lc}" href="${esc(f.upi)}">${esc(t.pay)} · ${rupees(b.total)}</a></div>` : ''}
      ${f.offer ? `<div class="card done-box"><b>🎁 ${f.offer.pct}% offer applied – you save ${rupees(f.offer.saved)}</b></div>` : ''}
      <div class="card">
        ${responded || `<div class="btns ${lc}"><button class="ok" id="cConfirm">${esc(t.confirm)}</button><button id="cAsk">${esc(t.ask)}</button>${f.offer ? '' : '<button id="cOffer">🎁 Any offer?</button>'}</div>`}
        <div id="askBox" ${asking && !f.response ? '' : 'hidden'} style="margin-top:10px;display:grid;gap:8px">
          <textarea id="qNote" rows="3" class="${lc}" placeholder="${esc(t.qph)}"></textarea>
          <button class="primary ${lc}" id="cSend">${esc(t.send)}</button>
        </div>
      </div>`}`;
}

async function post(path, body) {
  busy = true;
  try {
    const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const r = await res.json().catch(() => ({}));
    if (!r.ok) alert(r.error || 'Something went wrong. Please try again.');
  } catch { alert('No connection. Please try again.'); }
  busy = false;
  last = '';
  await load();
}

app.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.consent) { b.disabled = true; post(`/api/c/${encodeURIComponent(token)}/consent`, { id: b.dataset.consent, approved: b.dataset.yes === '1' }); }
  else if (b.id === 'cConfirm') { b.disabled = true; post(`/api/c/${encodeURIComponent(token)}/respond`, { response: 'confirmed' }); }
  else if (b.id === 'cOffer') { b.disabled = true; post(`/api/c/${encodeURIComponent(token)}/respond`, { response: 'query', note: 'Any offer on this bill?' }); }
  else if (b.id === 'cAsk') { asking = true; document.getElementById('askBox').hidden = false; document.getElementById('qNote').focus(); }
  else if (b.id === 'cSend') {
    const note = document.getElementById('qNote').value.trim();
    if (!note) { document.getElementById('qNote').focus(); return; }
    asking = false;
    b.disabled = true;
    post(`/api/c/${encodeURIComponent(token)}/respond`, { response: 'query', note });
  }
});

load();
setInterval(load, 5000);
