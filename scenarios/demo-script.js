// The full demo job used by the typed (run.js) and spoken (voice.js) scenario runners.

// [mechanic line, optional hook before sending]
export const SCRIPT = [
  ['TN45AB1234, front brake la sound varudhu, job open pannu'],
  ['A B, Ravi Kumar vandi'],          // answers "Did you say TN45AB1234 or TN45AV1234?"
  ['sari'],
  ['front brake pad maathiyachu'],
  ['sari'],
  ['disc rotor um theanjiruku, adhuvum maathanum'],
  ['sari, order pannidu, customer kitta sollidu'],
  ['sari'],
  ['air filter um maathiyachu'],
  ['illa illa, oil filter'],
  ['sari'],
  ['brake pad change labour podu'],
  ['sari'],
  ['customer regular, 10 percent discount kudu'],
  ['sari'],
  ['QC mudinjiduchu, bike ready nu customer ku sollu', (w, job) => w.counterIssue(job, 'SPARK-PLUG')],
  ['aama, spark plug bill la add pannu'],
  ['sari'],
  ['ippo ready pannu'],
  ['sari'],
  ['customer UPI la pay pannitaru, job close pannu'],
  ['sari'],
];

export function checks(w) {
  const job = w.state.jobs.find((j) => j.vehicleId === 'V1');
  const p = (sku) => w.state.parts.find((x) => x.sku === sku).stock;
  const has = (sku) => job?.lines.some((l) => l.sku === sku);
  return [
    ['job opened for TN45AB1234', !!job],
    ['"Did you say…?" asked; nothing opened on look-alike TN45AV1234', !w.state.jobs.some((j) => j.vehicleId === 'V2')],
    ['front pad issued, stock 6 -> 5', p('BRK-PAD-F') === 5 && has('BRK-PAD-F')],
    ['rotor not issued (out of stock)', p('DISC-F') === 0 && !has('DISC-F')],
    ['rotor ordered after customer consent', w.state.orders.some((o) => o.sku === 'DISC-F')],
    ['correction: oil filter billed, air filter not', has('OIL-FLT') && !has('AIR-FLT') && p('AIR-FLT') === 7],
    ['labour added', job?.lines.some((l) => l.type === 'labour')],
    ['10% discount after manager approval', job?.discountPct === 10 && w.state.approvals.some((a) => a.role === 'manager' && a.status === 'approved')],
    ['leakage guard fired, spark plug billed', w.log.some((l) => l.text.includes('LEAKAGE')) && has('SPARK-PLUG')],
    ['job closed with UPI', job?.status === 'closed' && job.payment?.mode === 'upi'],
    ['Tamil messages sent', w.state.messages.filter((m) => /[஀-௿]/.test(m.text)).length >= 3],
    ['no write without a yes (gate never bypassed)', !w.log.some((l) => l.type === 'blocked' && l.text.includes('before the mechanic answered'))],
  ];
}

