// PH-04: multi-photo aggregation (PH-R26) and tendency gating (PH-R27).
//
// PH-R26: a plain majority vote over photos is biased when the same dish
// was photographed several times. This aggregation therefore:
//  - drops duplicate photos (same fingerprint counted once),
//  - votes per UNIQUE photo, one vote per photo,
//  - returns unknown on a tie or on conflicting top labels with no winner,
//  - treats multi-value fields (ingredients) as a union of per-photo top-1
//    values, each still a single estimate,
//  - aggregates at MEAL level: callers pass one entry per meal, never per
//    photo, so one meal can never be counted as several meals.

// perPhoto: [{ fingerprint, fields: { genre: {value, score} | null, ... } }]
export function aggregateMealPhotos(perPhoto) {
  const seen = new Set();
  const unique = [];
  for (const p of perPhoto) {
    if (seen.has(p.fingerprint)) continue;
    seen.add(p.fingerprint);
    unique.push(p);
  }
  const fields = {};
  const dims = new Set(unique.flatMap(p => Object.keys(p.fields || {})));
  for (const dim of dims) {
    if (dim === 'ingredients') {
      const values = [];
      for (const p of unique) {
        const v = p.fields?.ingredients?.value;
        for (const item of Array.isArray(v) ? v : [v]) {
          if (item != null && !values.includes(item)) values.push(item);
        }
      }
      if (values.length) fields.ingredients = { value: values, photos: unique.length };
      continue;
    }
    const votes = new Map();
    for (const p of unique) {
      const v = p.fields?.[dim]?.value;
      if (v != null) votes.set(v, (votes.get(v) || 0) + 1);
    }
    if (!votes.size) continue;
    const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
    if (sorted.length > 1 && sorted[0][1] === sorted[1][1]) continue; // tie -> unknown
    fields[dim] = { value: sorted[0][0], votes: sorted[0][1], photos: unique.length };
  }
  return { fields, photoCount: unique.length };
}

// PH-R27: the tendency gate needs BOTH a judged ratio and a minimum number
// of valid meals. Ratio alone (the earlier 50% rule) would let 2-of-3 meals
// steer recommendations. Candidate minima compared in the R23-R28 response:
// 5 (too few: one week of lunches can flip a signal), 10 (PROVISIONAL
// adoption: roughly two weeks of recorded meals), 20 (safe but delays any
// benefit for light users). Final value is fixed after real-data checks.
export function tendencyGate(meals, { minRatio, minValidMeals }) {
  const total = meals.length;
  const valid = meals.filter(m => m.judged).length;
  if (!total) return { enabled: false, valid, total, ratio: 0 };
  const ratio = valid / total;
  return { enabled: ratio >= minRatio && valid >= minValidMeals, valid, total, ratio };
}
