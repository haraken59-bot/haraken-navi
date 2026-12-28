// PH-04: DB adapter boundary for analysis results.
//
// The real DB shape (meal_analysis write path, unique constraints, RLS,
// RPC availability) is UNKNOWN until the stage-1 read-only check
// (PH04_DB_READONLY_CHECK) has been run and approved. Therefore:
//  - The production adapter ships DISABLED: linkResult() refuses to write
//    until an implementation that passed stage 1 replaces `writeEnabled`.
//  - All write-time safety checks live here so any future enabling inherits
//    them: owner / meal / photo triple match, fingerprint unchanged, meal
//    not deleted, confirmed fields never overwritten.
//
// v02 (PH-R34):
//  - Adapters expose getLinkState(job) -> 'linked' | 'unlinked' | 'unknown'
//    so the queue can reconcile its local done/linked bookkeeping against
//    the DB side. 'unknown' means "could not confirm" (meal missing from
//    the local view / DB unreachable); callers must never read it as
//    "link lost".
//  - The mock's linkResult() is idempotent per photo: linking the same
//    photo twice does not duplicate the link record.
//  - An existing RULE estimate is never overwritten by a later photo-AI
//    estimate for the same field (rule outranks photo AI); a confirmed
//    value is never overwritten by either.

import { mergeField } from './meal-analysis-rules.js';

export function createDisabledAdapter() {
  const cache = new Map();
  return {
    writeEnabled: false,
    async readCachedAnalysis(reuseKey) { return cache.get(reuseKey) || null; },
    async cacheAnalysis(reuseKey, result) { cache.set(reuseKey, result); },
    async linkResult() { return false; }, // writes disabled until stage 1
    // Nothing can be confirmed while writes (and reads) are disabled.
    async getLinkState() { return 'unknown'; },
  };
}

// In-memory adapter used by tests and by any future stage-1 sandbox.
// `meals` is a Map of mealId -> { ownerId, photoIds, fingerprints,
// deleted, confirmed: {field: value}, analysis: {field: entry} }.
export function createMockAdapter(meals) {
  const cache = new Map();
  return {
    writeEnabled: true,
    async readCachedAnalysis(reuseKey) { return cache.get(reuseKey) || null; },
    async cacheAnalysis(reuseKey, result) { cache.set(reuseKey, result); },
    async getLinkState(job) {
      const meal = meals.get(job.mealId);
      if (!meal) return 'unknown'; // cannot confirm: not "unlinked"
      if (meal.ownerId !== job.ownerId) return 'unknown';
      return (meal.linkedPhotos || []).includes(job.photoId) ? 'linked' : 'unlinked';
    },
    async linkResult({ job, result }) {
      const meal = meals.get(job.mealId);
      if (!meal || meal.deleted) return false;
      if (meal.ownerId !== job.ownerId) return false;
      if (!meal.photoIds.includes(job.photoId)) return false;
      if (meal.fingerprints[job.photoId] !== job.fingerprint) return false; // photo changed
      // Idempotent per photo (PH-R34): a repeated link is a no-op success,
      // never a duplicate record.
      if ((meal.linkedPhotos || []).includes(job.photoId)) return true;
      // Merge per field under confirmed > rule > photo AI; confirmed values
      // are never overwritten by estimates, and an existing rule estimate
      // is never overwritten by a later photo-AI estimate.
      const merged = {};
      for (const field of Object.keys(result.fields || {})) {
        const incoming = result.fields[field];
        const existing = meal.analysis?.[field];
        if (existing && existing.source === 'rule' && incoming?.source === 'photo_ai') continue;
        const entry = mergeField({
          confirmed: meal.confirmed?.[field],
          rule: incoming?.source === 'rule' ? incoming.value : null,
          ai: incoming?.source === 'photo_ai' ? incoming.value : null,
        });
        if (entry && entry.source !== 'confirmed') merged[field] = entry;
      }
      meal.analysis = { ...(meal.analysis || {}), ...merged };
      meal.linkedPhotos = [...(meal.linkedPhotos || []), job.photoId];
      return true;
    },
  };
}
