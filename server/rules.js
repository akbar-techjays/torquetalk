// Business rules. They run in code, never in the prompt, so the model cannot talk its way past them.

export const LIMITS = {
  maxDiscountPctWithoutManager: 5,
  maxLabourOverrunRatio: 1.2,
  pendingTtlMs: 3 * 60 * 1000,
};

export const PAYMENT_MODES = ['cash', 'upi', 'card'];

export function fits(part, model) {
  return part.fits === 'all' || (Array.isArray(part.fits) && part.fits.includes(model));
}

export function billTotals(job, gstPct) {
  const subtotal = job.lines.reduce((s, l) => s + l.price * l.qty, 0);
  const discount = Math.round(subtotal * (job.discountPct || 0) / 100);
  const taxable = subtotal - discount;
  const gst = Math.round(taxable * gstPct / 100);
  return { subtotal, discountPct: job.discountPct || 0, discount, taxable, gstPct, gst, total: taxable + gst };
}

/** Parts issued from stock to the job but not on the bill. */
export function leakage(job, parts) {
  const billed = {};
  for (const l of job.lines) if (l.type === 'part') billed[l.sku] = (billed[l.sku] || 0) + l.qty;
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

/**
 * Validate a proposed action against the rules.
 * Returns { ok: true, approvals: [...] } or { ok: false, code, say } where `say` is what the agent should tell the mechanic.
 */
export function validate(action, ctx) {
  const { job, vehicle, part, labour, state } = ctx;
  const approvals = [];

  switch (action.kind) {
    case 'open_job': {
      const open = state.jobs.find((j) => j.vehicleId === vehicle.id && j.status !== 'closed');
      if (open) return { ok: false, code: 'DUPLICATE_JOB', say: `Job ${open.id} is already open for ${vehicle.number}. Use that job.`, jobId: open.id };
      break;
    }
    case 'issue_part': {
      if (!fits(part, vehicle.model)) return { ok: false, code: 'WRONG_MODEL', say: `${part.name} does not fit ${vehicle.model}.` };
      if (part.stock < action.qty) {
        return { ok: false, code: 'OUT_OF_STOCK', say: `${part.name} stock is ${part.stock}. Offer to order it (order_part) and inform the customer.` };
      }
      if ((job.issued[part.sku] || 0) > 0 && !action.allowDuplicate) {
        return { ok: false, code: 'DUPLICATE_PART', say: `${part.name} was already issued to this job. Ask if a second one is really needed; if yes, propose again with allow_duplicate=true.` };
      }
      if (action.extraWork) approvals.push('customer');
      break;
    }
    case 'return_part': {
      if ((job.issued[part.sku] || 0) < action.qty) return { ok: false, code: 'NOT_ISSUED', say: `${part.name} was not issued to this job.` };
      break;
    }
    case 'bill_part': {
      const gap = leakage(job, state.parts).find((m) => m.sku === part.sku);
      if (!gap) return { ok: false, code: 'NOTHING_TO_BILL', say: `${part.name} is not issued-and-unbilled on this job.` };
      break;
    }
    case 'add_labour': {
      if (action.minutes && action.minutes > labour.minutes * LIMITS.maxLabourOverrunRatio) approvals.push('manager');
      if (action.extraWork) approvals.unshift('customer');
      break;
    }
    case 'apply_discount': {
      if (action.pct < 0 || action.pct > 50) return { ok: false, code: 'BAD_DISCOUNT', say: 'Discount must be between 0 and 50 percent.' };
      if (action.pct > LIMITS.maxDiscountPctWithoutManager) approvals.push('manager');
      break;
    }
    case 'order_part': {
      if (action.extraWork) approvals.push('customer');
      break;
    }
    case 'mark_ready':
    case 'close_job': {
      const waiting = state.approvals.filter((a) => a.jobId === job.id && a.status === 'waiting');
      if (waiting.length) return { ok: false, code: 'APPROVAL_PENDING', say: `Waiting for ${waiting.map((a) => a.role).join(' and ')} approval first.` };
      const missing = leakage(job, state.parts);
      if (missing.length) {
        return {
          ok: false, code: 'LEAKAGE',
          say: `Cannot ${action.kind === 'close_job' ? 'close' : 'mark ready'}: issued but not billed: ${missing.map((m) => `${m.qty} x ${m.name} (₹${m.value})`).join(', ')}. Offer to add it to the bill (bill_part) or return it (return_part).`,
          missing,
        };
      }
      if (!job.lines.length) return { ok: false, code: 'EMPTY_BILL', say: 'The bill has no lines yet.' };
      if (action.kind === 'close_job') {
        if (!PAYMENT_MODES.includes(action.paymentMode)) return { ok: false, code: 'PAYMENT_REQUIRED', say: 'Ask how the customer paid: cash, UPI or card. Payment comes before closing.' };
      }
      break;
    }
    case 'register_vehicle':
      if (!/^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}$/.test(action.number)) return { ok: false, code: 'BAD_NUMBER', say: `${action.number} does not look like a valid registration number. Ask again.` };
      if (state.vehicles.some((v) => v.number === action.number)) return { ok: false, code: 'DUPLICATE_VEHICLE', say: `${action.number} is already registered.` };
      if (!state.models.includes(action.model)) return { ok: false, code: 'UNKNOWN_MODEL', say: `Model must be one of: ${state.models.join(', ')}.` };
      break;
    default:
      return { ok: false, code: 'UNKNOWN_ACTION', say: `Unknown action ${action.kind}.` };
  }
  return { ok: true, approvals };
}
