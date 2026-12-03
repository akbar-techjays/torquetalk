// Fuzzy matching for vehicle numbers and part names spoken in noisy, mixed-language speech.

const DIGIT_WORDS = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  onnu: '1', rendu: '2', moonu: '3', naalu: '4', anju: '5', aaru: '6', ezhu: '7', ettu: '8', ombodhu: '9', ombathu: '9',
  ek: '1', do: '2', teen: '3', char: '4', paanch: '5', chhe: '6', saat: '7', aath: '8', nau: '9', shunya: '0',
};

export function normalizePlate(input = '') {
  const words = String(input).toLowerCase().replace(/[-_.,]/g, ' ').split(/\s+/).filter(Boolean);
  return words.map((w) => DIGIT_WORDS[w] ?? w).join('').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

/**
 * Find a vehicle by full number, last 4 digits, or owner name.
 * Returns { status: 'match' | 'ambiguous' | 'none', vehicle?, candidates[] }.
 * 'ambiguous' means the agent must ask "Did you say X or Y?" before doing anything.
 */
export function findVehicle(vehicles, query) {
  const q = normalizePlate(query);
  const qName = String(query || '').trim().toLowerCase();
  if (!q && !qName) return { status: 'none', candidates: [] };

  const scored = vehicles.map((v) => {
    let score = 0;
    let byPlate = true;
    let fuzzy = false;
    if (q && v.number === q) score = 1;
    else if (q && /^\d{4}$/.test(q) && v.number.endsWith(q)) score = 0.9;
    // Partial plate without state/district ("AB 1234").
    else if (q.length >= 5 && /^[A-Z]{1,3}\d{1,4}$/.test(q) && v.number.endsWith(q)) score = 0.95;
    else if (q.length >= 6) {
      const d = levenshtein(q, v.number);
      score = Math.max(0, 1 - d / Math.max(q.length, v.number.length)) * 0.95;
      fuzzy = score > 0;
    }
    const owner = v.owner.toLowerCase();
    if (qName.length >= 3 && (owner === qName || owner.split(' ').includes(qName)) && score < 0.85) { score = 0.85; byPlate = false; fuzzy = false; }
    return { vehicle: v, score: Number(score.toFixed(3)), byPlate, fuzzy };
  }).filter((s) => s.score >= 0.6).sort((a, b) => b.score - a.score);

  if (!scored.length) return { status: 'none', candidates: [] };
  const [top, second] = scored;
  const candidates = scored.slice(0, 2).map((s) => ({ ...s.vehicle, score: s.score }));
  // Last-4 or name lookups that hit more than one vehicle are ambiguous.
  if (second && top.score - second.score < 0.08) return { status: 'ambiguous', candidates };
  // Even an exact hit is unsafe if another registered plate is one character away (B/V, D/T, 8/B under noise).
  if (top.score >= 0.95 && top.byPlate) {
    const twin = vehicles.find((v) => v !== top.vehicle && levenshtein(v.number, top.vehicle.number) === 1);
    if (twin) return { status: 'ambiguous', reason: 'similar_plate', candidates: [{ ...top.vehicle, score: 1 }, { ...twin, score: 0.9 }] };
  }
  if (top.score >= 0.85) return { status: 'match', vehicle: top.vehicle, candidates, fuzzy: top.fuzzy };
  return { status: 'ambiguous', candidates };
}

/** Find a part by SKU, name or spoken alias. Returns best match or null. */
const TYPE_WORDS = /\b(cable|belt|shoe|pad|plate|kit|filter|plug|bulb|mirror|tyre|tire|tube|battery|horn|lever|rotor|fluid|chain|seat|grip|light|indicator|bearing|rubber|switch|lock|mudguard|visor)s?\b/g;
export function findPart(parts, query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return null;
  const exact = parts.find((p) => p.sku.toLowerCase() === q);
  if (exact) return exact;
  let best = null;
  let bestScore = 0;
  // "Clutch cable" is not the clutch plate set: a part-type word in the request that the part doesn't have rules it out.
  const types = (q.match(TYPE_WORDS) || []).map((w) => w.replace(/s$/, ''));
  // Grades and sizes ("10w30", "100 ml") must decide between parts that share a name like "engine oil".
  const specs = q.match(/[a-z]*\d+[a-z0-9]*/g) || [];
  for (const p of parts) {
    const all = [p.name, ...(p.aliases || [])].join(' ').toLowerCase();
    if (types.some((w) => !all.includes(w))) continue;
    const specHit = specs.length && specs.some((t) => all.includes(t)) ? 0.2 : 0;
    for (const name of [p.name, ...(p.aliases || [])]) {
      const n = name.toLowerCase();
      let score = 0;
      if (n === q) score = 1;
      else if (q.includes(n)) score = 0.6 + n.length / 100;
      else if (n.includes(q)) score = 0.5 + q.length / 100;
      if (score) score += specHit;
      if (score > bestScore) { bestScore = score; best = p; }
    }
  }
  return bestScore >= 0.5 ? best : null;
}

export function findLabour(labour, query) {
  const q = String(query || '').toLowerCase().trim();
  return labour.find((l) => l.code.toLowerCase() === q)
    || labour.find((l) => l.name.toLowerCase() === q)
    || labour.find((l) => l.name.toLowerCase().includes(q) || q.includes(l.name.toLowerCase()))
    || null;
}
