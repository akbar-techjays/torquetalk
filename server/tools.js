// Function declarations for Gemini Live, and the dispatcher that runs them against the workshop store.
import { Type } from '@google/genai';

const S = (properties, required = []) => ({ type: Type.OBJECT, properties, required });
const str = (description) => ({ type: Type.STRING, description });
const num = (description) => ({ type: Type.NUMBER, description });
const bool = (description) => ({ type: Type.BOOLEAN, description });

export const ACTION_KINDS = ['open_job', 'register_vehicle', 'issue_part', 'return_part', 'bill_part', 'add_labour', 'apply_discount', 'order_part', 'mark_ready', 'close_job'];

export const functionDeclarations = [
  {
    name: 'find_vehicle',
    description: 'Look up a vehicle by registration number (full or last 4 digits) or owner name. Call when the mechanic mentions a vehicle. If status is "ambiguous", ask "Did you say X or Y?" and do nothing else until they pick.',
    parameters: S({ query: str('Number as heard, e.g. "TN45AB1234", "1234", or owner name'), vehicle_id: str('Vehicle id (V1, V2…) once the mechanic picked one of the candidates') }, ['query']),
  },
  {
    name: 'get_job',
    description: 'Get a job card: lines, bill total, waiting approvals, unbilled parts. Call when asked about a job status or bill.',
    parameters: S({ job: str('Job id like J101 or the vehicle number') }, ['job']),
  },
  {
    name: 'check_stock',
    description: 'Check stock, price and model fit for a part. Call only when the mechanic asks about stock or price; propose_action already checks stock.',
    parameters: S({ part: str('Part name in English, e.g. "front brake pad"'), vehicle: str('Optional job id or vehicle number to check fit') }, ['part']),
  },
  {
    name: 'propose_action',
    description: 'Prepare ANY change (open job, register vehicle, issue/return/bill part, labour, discount, order, ready, close). Nothing is written yet. Returns a read-back sentence and pending_id. Rules (stock, model fit, duplicates, discount and labour limits, leakage, payment) are checked here; if ok=false tell the mechanic the "say" reason.',
    parameters: S({
      kind: { type: Type.STRING, enum: ACTION_KINDS, description: 'What to do' },
      job_id: str('Job id like J102, or the vehicle number. Not needed for open_job/register_vehicle.'),
      vehicle: str('Vehicle number as heard, for open_job'),
      vehicle_id: str('For open_job: vehicle id (V1, V2…) after the mechanic picked between candidates'),
      complaint: str('For open_job: the complaint in short English'),
      part: str('For part actions: part name in English, e.g. "front brake pad", "disc rotor", "chain kit"'),
      qty: num('Quantity, default 1'),
      labour: str('For add_labour: labour name, e.g. "Brake pad / shoe change", "General service", "Clutch overhaul"'),
      minutes: num('For add_labour: actual minutes spent, if the mechanic said it'),
      discount_pct: num('For apply_discount: percent'),
      payment_mode: { type: Type.STRING, enum: ['cash', 'upi', 'card'], description: 'For close_job' },
      extra_work: bool('true if this part or labour was NOT in the customer\'s original complaint (needs customer consent)'),
      allow_duplicate: bool('true only after the mechanic confirmed a second identical part is needed'),
      number: str('For register_vehicle: registration number'),
      model: str('For register_vehicle: model name'),
      owner_name: str('For register_vehicle'),
      phone: str('For register_vehicle'),
      customer_language: { type: Type.STRING, enum: ['ta', 'en', 'hi'], description: 'For register_vehicle: language for customer messages' },
    }, ['kind']),
  },
  {
    name: 'confirm_action',
    description: 'Commit a pending action. Call ONLY after you read it back AND the mechanic said yes (sari, seri, ok, aama, podu, pannu, haan, yes). If they said no or corrected you, call cancel_action instead and propose again.',
    parameters: S({ pending_id: str('From propose_action') }, ['pending_id']),
  },
  {
    name: 'cancel_action',
    description: 'Drop a pending action the mechanic rejected or corrected ("illa", "venam", "no", "nahi").',
    parameters: S({ pending_id: str('From propose_action') }, ['pending_id']),
  },
  {
    name: 'undo_last',
    description: 'Undo the most recent committed change when the mechanic says undo / "maathidu" / "thappu" about something already done. Speak what was undone.',
    parameters: S({ job: str('Job id or vehicle number, optional') }),
  },
  {
    name: 'handoff_to_human',
    description: 'Hand over to a service advisor when you could not understand the mechanic after one retry, or they ask for a person.',
    parameters: S({ reason: str('Short reason') }, ['reason']),
  },
];

export function runTool(workshop, name, args = {}) {
  switch (name) {
    case 'find_vehicle': return workshop.findVehicle(args.query, args.vehicle_id);
    case 'get_job': return workshop.getJob(args.job);
    case 'check_stock': return workshop.checkStock(args.part, args.vehicle);
    case 'propose_action': return workshop.propose(args);
    case 'confirm_action': return workshop.confirm(args.pending_id);
    case 'cancel_action': return workshop.cancel(args.pending_id);
    case 'undo_last': return workshop.undo(args.job);
    case 'handoff_to_human': return workshop.handoff(args.reason);
    default: return { ok: false, error: `Unknown tool ${name}` };
  }
}
