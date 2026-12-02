// Business rules shared by the store. They run in code, never in the prompt, so the model cannot talk its way past them.

export const LIMITS = {
  maxDiscountPctWithoutManager: 5,
  pendingTtlMs: 3 * 60 * 1000,
  duplicateWindowMs: 30 * 60 * 1000,
};

export const PAYMENT_MODES = ['cash', 'upi', 'card'];

/** Job sheet lifecycle. Keys are statuses, values are the statuses each may move to. */
export const STATUSES = {
  received: ['in_service'],
  in_service: ['manager_review'],
  returned: ['in_service', 'manager_review'],
  manager_review: ['approved', 'returned'],
  approved: ['customer_notified', 'manager_review', 'returned'],
  customer_notified: ['customer_confirmed', 'manager_review', 'closed'],
  customer_confirmed: ['closed', 'manager_review'],
  closed: [],
};
export const STATUS_LABEL = {
  received: 'Waiting for mechanic',
  in_service: 'In service',
  returned: 'Returned to mechanic',
  manager_review: 'Manager review',
  approved: 'Approved',
  customer_notified: 'Sent to customer',
  customer_confirmed: 'Customer confirmed',
  closed: 'Closed',
};
/** Statuses where mechanics can still change the job. */
export const WORKABLE = ['received', 'in_service', 'returned'];

export function fits(part, model) {
  return part.fits === 'all' || (Array.isArray(part.fits) && part.fits.includes(model));
}

/** Bill = parts + labour of activities that were done + expenses, minus discount, plus GST. */
export function billTotals(job, gstPct) {
  const parts = job.lines.reduce((s, l) => s + l.price * l.qty, 0);
  const labour = job.activities.filter((a) => a.status === 'done').reduce((s, a) => s + (a.labourAmt || 0), 0);
  const expenses = (job.expenses || []).reduce((s, e) => s + e.amount, 0);
  const subtotal = parts + labour + expenses;
  const discount = Math.round(subtotal * (job.discountPct || 0) / 100);
  const taxable = subtotal - discount;
  const gst = Math.round(taxable * gstPct / 100);
  return { parts, labour, expenses, subtotal, discountPct: job.discountPct || 0, discount, taxable, gstPct, gst, total: taxable + gst };
}

/** Parts issued from stock to the job but not on the bill (the parts counter handed them over on paper). */
export function leakage(job, parts) {
  const billed = {};
  for (const l of job.lines) if (l.sku) billed[l.sku] = (billed[l.sku] || 0) + l.qty;
  const missing = [];
  for (const [sku, qty] of Object.entries(job.issued || {})) {
    const gap = qty - (billed[sku] || 0);
    if (gap > 0) {
      const p = parts.find((x) => x.sku === sku);
      missing.push({ sku, name: p?.name || sku, qty: gap, value: (p?.price || 0) * gap });
    }
  }
  return missing;
}

export const PLATE_RE = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}$/;
