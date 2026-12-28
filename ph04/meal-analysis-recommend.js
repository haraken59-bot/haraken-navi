// PH-04: recommendation adjustment, strictly separated from the existing
// recommendation (PH-R28). The existing domain.js recommend() is NOT
// modified by this candidate. This module computes only an optional,
// bounded add-on score from ESTIMATED (rule / photo-AI) tendency data:
//
//  - With no estimated data, or when the tendency RPC failed, the
//    adjustment is 0 for every candidate: the result is identical to the
//    conventional recommendation.
//  - Estimates never enter the favorite-category addition and never weaken
//    the effect of confirmed information.
//  - Estimates never exclude a candidate (no -Infinity, no filtering);
//    the only effect is a small demerit for very recent duplication,
//    bounded by RECOMMEND_GATE.maxAdjustment (案a, weak).
//  - The gate (PH-R27) requires both a judged ratio and a minimum number
//    of valid meals before any adjustment is produced at all.
// If the stage-1 check finds the RPC results cannot be separated this way,
// this module stays unused and the integration is held (per instructions).

import { RECOMMEND_GATE } from './meal-analysis-config.js';
import { tendencyGate } from './meal-analysis-aggregate.js';

// recentEstimatedMeals: [{ judged: bool, genres: [..], categories: [..] }]
//   in recency order (newest first), ESTIMATED data only.
// candidate: { tags: [..] }
// rpcFailed: true when the tendency/profile fetch failed.
export function aiAdjustment({ recentEstimatedMeals = [], candidate, rpcFailed = false }) {
  if (rpcFailed) return 0;
  const gate = tendencyGate(recentEstimatedMeals, RECOMMEND_GATE);
  if (!gate.enabled) return 0;
  const tags = candidate?.tags || [];
  const recent3 = recentEstimatedMeals.filter(m => m.judged).slice(0, 3);
  const dup = recent3.filter(m =>
    (m.genres || []).some(g => tags.includes(g)) || (m.categories || []).some(c => tags.includes(c))).length;
  if (!dup) return 0;
  // Weak, bounded demerit only: -1 per duplicated recent meal, capped.
  return -Math.min(RECOMMEND_GATE.maxAdjustment, dup);
}
