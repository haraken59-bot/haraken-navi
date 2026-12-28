// PH-04: on-device persistent analysis queue (candidate implementation v02).
//
// Design anchors (safety design v02 + PH-R17/R18/R24/R25):
//  - Jobs are enqueued ONLY after the meal save is confirmed. Meals whose
//    save result is unknown or that sit in the G save-recovery journal are
//    never enqueued and never re-detected (PH-R25). This module never reads
//    or writes the save journal itself; the caller passes the journal's
//    pending meal ids in as an exclusion set.
//  - "Analyzed" and "linked" are separate states (PH-R24). An analysis
//    result cached under the reuse key does not complete a job; the job
//    completes only when the result has been linked to its own meal.
//  - The queue is not the source of truth (PH-R18). reconcile() rebuilds
//    missing jobs from the registered-photo list minus the analyzed/linked
//    index, so a lost queue is recoverable.
//  - Concurrency is 1. Normal UI work and meal saving always win: the
//    runner only starts when the caller says the app is idle.
//  - DB writes go through an injected adapter and stay disabled until the
//    stage-1 DB check has approved them (see meal-analysis-adapter.js).
//
// v02 hardening:
//  - PH-R33 (multi-tab): enqueue and claim go through ATOMIC store
//    operations (putIfAbsent / claimJob / updateIfClaim). A job is claimed
//    with a unique claim id and an expiry; get+transition is one atomic
//    store operation, so two queue instances (two tabs) sharing one store
//    can never run the same job twice. recover() returns ONLY jobs whose
//    claim has expired (or legacy claim-less running jobs); a job another
//    tab is actively running is untouched. Completion writes go through
//    updateIfClaim, so a stale claim can neither complete nor resurrect a
//    job. held jobs are never executed without an explicit release
//    (setHeld(key, false)). Deferrals (network wait / UI priority) do NOT
//    consume the retry budget. NOTE: this protects ONE device. Cross-device
//    races cannot be prevented by on-device IndexedDB; they need the DB
//    side claim / idempotent write, which is a stage-1 item and is NOT
//    implemented here.
//  - PH-R32 (account / deletion races): the queue carries an account
//    generation counter, incremented on every account change. A run
//    captures (ownerId, generation) and re-checks both after every await;
//    A->B->A therefore invalidates A's old run even though the owner id
//    matches again. All post-analysis writes go through updateIfClaim, so
//    a job deleted mid-run (account change, photo invalidation) is never
//    resurrected by a success or an error path. invalidateStale() treats a
//    null/undefined fingerprint in the current-photo list as "fetch
//    failed, unknown" and does NOT mistake it for a deletion.
//  - PH-R34 (analyzed vs linked): a job's linkState is tracked separately
//    from its run state. runOnce() first asks the adapter for the DB-side
//    link state when the adapter can report it: 'linked' completes the job
//    without re-analysis, 'unknown' (DB unreachable) defers WITHOUT
//    consuming retries and never counts as "link lost". When the adapter
//    has writes disabled, the job is parked in 'held' with retries
//    untouched instead of failing. reconcileLinkStates() repairs local
//    done/linked mismatches against the DB-side answer. Analysis results
//    are validated (validateAnalysisResult) before caching or linking.

import { MODEL_ID, MODEL_REVISION, SPEC_VERSION, QUEUE_LIMITS } from './meal-analysis-config.js';
import { validateAnalysisResult } from './meal-analysis-rules.js';

export const JOB_STATES = ['pending', 'running', 'done', 'failed', 'held'];

export const reuseKeyOf = ({ ownerId, fingerprint }) =>
  [ownerId, fingerprint, `${MODEL_ID}@${MODEL_REVISION}`, SPEC_VERSION].join('|');
export const jobKeyOf = ({ ownerId, mealId, photoId, fingerprint }) =>
  [ownerId, mealId, photoId, fingerprint, `${MODEL_ID}@${MODEL_REVISION}`, SPEC_VERSION].join('|');

let claimSeq = 0;
function newClaimId() {
  claimSeq += 1;
  return `claim-${Date.now().toString(36)}-${claimSeq}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

// ---------------------------------------------------------------------------
// Stores. Both implementations provide the atomic operations the queue
// relies on. For the memory store the check-and-set sequences contain no
// await, which makes them atomic under JavaScript's run-to-completion
// semantics. For IndexedDB each atomic op is a single readwrite
// transaction, which IndexedDB serializes against other transactions.
// ---------------------------------------------------------------------------
export function createMemoryStore() {
  const jobs = new Map();
  return {
    async get(key) { const j = jobs.get(key); return j ? { ...j } : null; },
    async put(job) { jobs.set(job.key, { ...job }); },
    async delete(key) { jobs.delete(key); },
    async all() { return [...jobs.values()].map(j => ({ ...j })); },
    async clear() { jobs.clear(); },
    // Atomic: insert only when absent.
    async putIfAbsent(job) {
      if (jobs.has(job.key)) return false;
      jobs.set(job.key, { ...job });
      return true;
    },
    // Atomic: transition pending -> running, or take over an EXPIRED
    // running claim. held / done / failed jobs are never claimed.
    async claimJob(key, { claimId, expiresAt }) {
      const job = jobs.get(key);
      if (!job) return null;
      if (job.state === 'pending') { /* claimable */ }
      else if (job.state === 'running' && (job.claimExpiresAt == null || job.claimExpiresAt <= Date.now())) { /* expired */ }
      else return null;
      const claimed = { ...job, state: 'running', claimId, claimExpiresAt: expiresAt, updatedAt: Date.now() };
      jobs.set(key, claimed);
      return { ...claimed };
    },
    // Atomic: apply a patch only when the caller still owns the claim.
    // A deleted job is NOT recreated (returns false).
    async updateIfClaim(key, claimId, patch) {
      const job = jobs.get(key);
      if (!job || job.claimId !== claimId) return false;
      jobs.set(key, { ...job, ...patch, claimId: null, claimExpiresAt: null, updatedAt: Date.now() });
      return true;
    },
    // Atomic: release a claim back to pending (deferral path).
    async releaseClaim(key, claimId, patch = {}) {
      const job = jobs.get(key);
      if (!job || job.claimId !== claimId) return false;
      jobs.set(key, { ...job, ...patch, state: 'pending', claimId: null, claimExpiresAt: null, updatedAt: Date.now() });
      return true;
    },
  };
}

// IndexedDB-backed store for the browser. Kept deliberately parallel to the
// existing save journal (separate database, separate store) so the two
// mechanisms can never interfere.
export function createIndexedDbStore(factory = globalThis.indexedDB) {
  const unavailable = () => Error('解析キューを端末に保持できません。');
  let opening;
  function open() {
    if (!factory) return Promise.reject(unavailable());
    if (!opening) opening = new Promise((resolve, reject) => {
      const r = factory.open('haraken-navi-analysis-queue', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('jobs', { keyPath: 'key' });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(unavailable());
      r.onblocked = () => reject(unavailable());
    }).catch(e => { opening = null; throw e; });
    return opening;
  }
  async function tx(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('jobs', mode), store = t.objectStore('jobs');
      let result;
      Promise.resolve(fn(store, v => { result = v; })).catch(() => t.abort());
      t.oncomplete = () => resolve(result);
      t.onerror = t.onabort = () => reject(unavailable());
    });
  }
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(unavailable()); });
  return {
    get: key => tx('readonly', async (s, set) => set(await req(s.get(key)) || null)),
    put: job => tx('readwrite', async s => { s.put(job); }),
    delete: key => tx('readwrite', async s => { s.delete(key); }),
    all: () => tx('readonly', async (s, set) => set(await req(s.getAll()))),
    clear: () => tx('readwrite', async s => { s.clear(); }),
    putIfAbsent: job => tx('readwrite', async (s, set) => {
      const existing = await req(s.get(job.key));
      if (existing) { set(false); return; }
      s.put(job); set(true);
    }),
    // One readwrite transaction: the get and the transition are atomic
    // against every other tab's transactions on the same store.
    claimJob: (key, { claimId, expiresAt }) => tx('readwrite', async (s, set) => {
      const job = await req(s.get(key));
      if (!job) { set(null); return; }
      const expired = job.claimExpiresAt == null || job.claimExpiresAt <= Date.now();
      if (!(job.state === 'pending' || (job.state === 'running' && expired))) { set(null); return; }
      const claimed = { ...job, state: 'running', claimId, claimExpiresAt: expiresAt, updatedAt: Date.now() };
      s.put(claimed); set(claimed);
    }),
    updateIfClaim: (key, claimId, patch) => tx('readwrite', async (s, set) => {
      const job = await req(s.get(key));
      if (!job || job.claimId !== claimId) { set(false); return; }
      s.put({ ...job, ...patch, claimId: null, claimExpiresAt: null, updatedAt: Date.now() }); set(true);
    }),
    releaseClaim: (key, claimId, patch = {}) => tx('readwrite', async (s, set) => {
      const job = await req(s.get(key));
      if (!job || job.claimId !== claimId) { set(false); return; }
      s.put({ ...job, ...patch, state: 'pending', claimId: null, claimExpiresAt: null, updatedAt: Date.now() }); set(true);
    }),
  };
}

// Fallback wrappers for a plain {get,put,delete,all} store without atomic
// operations. These are best-effort only (a check-then-write race remains);
// the limitation is recorded in the v02 review response.
function withAtomicFallback(store) {
  if (typeof store.claimJob === 'function' && typeof store.updateIfClaim === 'function') return store;
  return {
    ...store,
    async putIfAbsent(job) {
      if (await store.get(job.key)) return false;
      await store.put(job); return true;
    },
    async claimJob(key, { claimId, expiresAt }) {
      const job = await store.get(key);
      if (!job) return null;
      const expired = job.claimExpiresAt == null || job.claimExpiresAt <= Date.now();
      if (!(job.state === 'pending' || (job.state === 'running' && expired))) return null;
      const claimed = { ...job, state: 'running', claimId, claimExpiresAt: expiresAt, updatedAt: Date.now() };
      await store.put(claimed);
      return claimed;
    },
    async updateIfClaim(key, claimId, patch) {
      const job = await store.get(key);
      if (!job || job.claimId !== claimId) return false;
      await store.put({ ...job, ...patch, claimId: null, claimExpiresAt: null, updatedAt: Date.now() });
      return true;
    },
    async releaseClaim(key, claimId, patch = {}) {
      const job = await store.get(key);
      if (!job || job.claimId !== claimId) return false;
      await store.put({ ...job, ...patch, state: 'pending', claimId: null, claimExpiresAt: null, updatedAt: Date.now() });
      return true;
    },
  };
}

export function createAnalysisQueue({ store, adapter, now = () => Date.now() }) {
  if (!store) throw Error('store is required');
  if (!adapter) throw Error('adapter is required');
  store = withAtomicFallback(store);
  // PH-R32: account generation. Incremented on EVERY account change, so a
  // run started under generation N can never write under generation N+2
  // even when the account cycles A -> B -> A.
  let generation = 0;

  async function enqueue({ ownerId, mealId, photoId, fingerprint, saveState }) {
    // PH-R25 / design §1: only a confirmed save may be enqueued.
    if (saveState !== 'confirmed') return { enqueued: false, reason: 'save_not_confirmed' };
    if (!ownerId || !mealId || !photoId || !/^[a-f0-9]{64}$/.test(fingerprint || '')) {
      return { enqueued: false, reason: 'invalid_job' };
    }
    const key = jobKeyOf({ ownerId, mealId, photoId, fingerprint });
    const job = {
      key, ownerId, mealId, photoId, fingerprint,
      reuseKey: reuseKeyOf({ ownerId, fingerprint }),
      modelVersion: `${MODEL_ID}@${MODEL_REVISION}`, specVersion: SPEC_VERSION,
      state: 'pending', retries: 0, deferrals: 0, linked: false, linkState: 'unlinked',
      generation, claimId: null, claimExpiresAt: null,
      createdAt: now(), updatedAt: now(),
    };
    // PH-R33: registration itself is atomic; a second tab registering the
    // same job gets 'duplicate', never a second record.
    const inserted = await store.putIfAbsent(job);
    if (!inserted) return { enqueued: false, reason: 'duplicate' };
    return { enqueued: true, job };
  }

  // PH-R18 + PH-R24 + PH-R25: rebuild jobs for registered photos that are
  // neither linked nor already queued. `analyzedReuseKeys` alone does NOT
  // suppress a job (a cached analysis still needs linking); only
  // `linkedJobKeys` does. Meals in `excludedMealIds` (save result unknown /
  // in the save-recovery journal) are never re-detected.
  async function reconcile({ ownerId, registered, linkedJobKeys, excludedMealIds = new Set() }) {
    const added = [];
    for (const p of registered) {
      if (p.deleted || p.mealDeleted) continue;
      if (excludedMealIds.has(p.mealId)) continue;
      const key = jobKeyOf({ ownerId, mealId: p.mealId, photoId: p.photoId, fingerprint: p.fingerprint });
      if (linkedJobKeys.has(key)) continue;
      const r = await enqueue({ ownerId, mealId: p.mealId, photoId: p.photoId, fingerprint: p.fingerprint, saveState: 'confirmed' });
      if (r.enqueued) added.push(r.job);
    }
    return added;
  }

  // Invalidate jobs whose photo changed or disappeared. PH-R32: an entry
  // whose fingerprint could not be fetched (null/undefined) is UNKNOWN,
  // not a deletion, and its jobs are kept. A photo absent from a COMPLETE
  // current list, an explicitly deleted entry, or a different fingerprint
  // invalidates the job.
  async function invalidateStale(currentPhotos) {
    const current = new Map(currentPhotos.map(p => [`${p.mealId}|${p.photoId}`, p]));
    let n = 0;
    for (const job of await store.all()) {
      if (job.state === 'done') continue;
      const entry = current.get(`${job.mealId}|${job.photoId}`);
      if (entry && entry.fingerprint == null && !entry.deleted) continue; // fetch failed: unknown
      const fp = entry?.fingerprint;
      if ((entry && entry.deleted) || fp === undefined || fp !== job.fingerprint) {
        await store.delete(job.key); n++;
      }
    }
    return n;
  }

  async function onAccountChange(newOwnerId) {
    generation += 1; // PH-R32: invalidate every in-flight run, A->B->A included
    let n = 0;
    for (const job of await store.all()) {
      if (job.ownerId !== newOwnerId) { await store.delete(job.key); n++; }
    }
    return n;
  }

  // Process pending jobs one at a time. `analyze(job)` is injected (rules
  // and/or the photo-AI worker in the app; a stub in tests). `canRun()`
  // lets the caller yield to UI work / saving at any point.
  // `excludedMealIds` carries the G save-recovery journal's pending meals:
  // those are never analyzed or linked (PH-R25/R32).
  async function runOnce({ ownerId, analyze, canRun = () => true, getCurrentOwner, excludedMealIds = new Set() }) {
    const runGeneration = generation;
    const isStale = () => generation !== runGeneration || (getCurrentOwner && getCurrentOwner() !== ownerId);
    let processed = 0;
    const candidates = (await store.all())
      .filter(j => j.ownerId === ownerId && j.state === 'pending') // held is never auto-run (PH-R33)
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const candidate of candidates) {
      if (processed >= QUEUE_LIMITS.maxJobsPerRun) break;
      if (!canRun()) break;
      if (isStale()) break; // account changed mid-run
      if (excludedMealIds.has(candidate.mealId)) continue; // save not settled: skip, no penalty
      // PH-R33: claim atomically. Losing the claim means another instance
      // (tab) owns the job now; skip it silently.
      const claimId = newClaimId();
      const job = await store.claimJob(candidate.key, { claimId, expiresAt: now() + QUEUE_LIMITS.claimTtlMs });
      if (!job) continue;
      processed++;
      try {
        // PH-R34: consult the DB-side link state first when available.
        // (Skipped while writes are disabled: nothing can be linked, and
        // the disabled adapter can only answer 'unknown'; the job is
        // parked as held after analysis instead of deferring forever.)
        if (adapter.writeEnabled !== false && typeof adapter.getLinkState === 'function') {
          const linkState = await adapter.getLinkState(job);
          if (linkState === 'linked') {
            await store.updateIfClaim(job.key, claimId, { state: 'done', linked: true, linkState: 'linked' });
            continue;
          }
          if (linkState === 'unknown') {
            // DB unreachable: NOT "link lost". Defer without retry cost.
            await store.releaseClaim(job.key, claimId, { deferrals: (job.deferrals || 0) + 1, lastDeferReason: 'link_state_unknown' });
            continue;
          }
        }
        let result = await adapter.readCachedAnalysis(job.reuseKey);
        if (!result) {
          result = await analyze(job);
          const v = validateAnalysisResult(result);
          if (!result || !v.ok) throw Error(result ? `invalid_result:${v.reason}` : 'no_result');
          if (isStale()) { await store.releaseClaim(job.key, claimId, {}); continue; }
          await adapter.cacheAnalysis(job.reuseKey, result);
        }
        if (isStale()) { await store.releaseClaim(job.key, claimId, {}); continue; }
        // PH-R34: writes disabled -> park as held, retry budget untouched.
        if (adapter.writeEnabled === false) {
          await store.updateIfClaim(job.key, claimId, { state: 'held', holdReason: 'db_write_disabled', linkState: 'unlinked' });
          continue;
        }
        const linked = await adapter.linkResult({ job, result });
        if (isStale()) { await store.releaseClaim(job.key, claimId, {}); continue; }
        if (!linked) throw Error('link_rejected');
        // If the job was deleted while linking, updateIfClaim returns
        // false and nothing is resurrected (PH-R32).
        await store.updateIfClaim(job.key, claimId, { state: 'done', linked: true, linkState: 'linked' });
      } catch (e) {
        if (e && e.code === 'defer') {
          // PH-R33: deferral (network wait / UI priority) is not a failure.
          await store.releaseClaim(job.key, claimId, { deferrals: (job.deferrals || 0) + 1, lastDeferReason: String(e.message || 'deferred') });
          continue;
        }
        const retries = (job.retries || 0) + 1;
        const state = retries >= QUEUE_LIMITS.maxRetries ? 'failed' : 'pending';
        // updateIfClaim: a deleted job stays deleted on the error path too.
        await store.updateIfClaim(job.key, claimId, { state, retries, lastError: String(e?.message || e) });
      }
    }
    return { processed };
  }

  // Crash recovery (PH-R33): ONLY an expired claim (or a legacy claim-less
  // running job) returns to pending. A job another tab is actively running
  // (claim still valid) is left alone.
  async function recover() {
    let n = 0;
    for (const job of await store.all()) {
      if (job.state !== 'running') continue;
      const expired = job.claimExpiresAt == null || job.claimExpiresAt <= now();
      if (!expired) continue;
      await store.put({ ...job, state: 'pending', claimId: null, claimExpiresAt: null, updatedAt: now() });
      n++;
    }
    return n;
  }

  // PH-R34: repair local done/linked mismatches against the DB-side link
  // state. 'linked' confirms; 'unlinked' re-queues the job (its cached
  // analysis is reused, linking is redone); 'unknown' changes nothing.
  async function reconcileLinkStates({ ownerId }) {
    if (typeof adapter.getLinkState !== 'function') return { checked: 0, repaired: 0, unknown: 0 };
    let checked = 0, repaired = 0, unknown = 0;
    for (const job of await store.all()) {
      if (job.ownerId !== ownerId || job.state !== 'done') continue;
      checked++;
      const linkState = await adapter.getLinkState(job);
      if (linkState === 'linked') {
        if (!job.linked) await store.put({ ...job, linked: true, linkState: 'linked', updatedAt: now() });
      } else if (linkState === 'unlinked') {
        await store.put({ ...job, state: 'pending', linked: false, linkState: 'unlinked', updatedAt: now() });
        repaired++;
      } else {
        unknown++; // DB unreachable: never conclude a lost link from this
      }
    }
    return { checked, repaired, unknown };
  }

  async function setHeld(key, held) {
    const job = await store.get(key);
    if (!job) return false;
    if (job.state !== 'pending' && job.state !== 'held') return false;
    await store.put({ ...job, state: held ? 'held' : 'pending', updatedAt: now() });
    return true;
  }

  return {
    enqueue, reconcile, invalidateStale, onAccountChange, runOnce, recover,
    reconcileLinkStates, setHeld, store,
    get generation() { return generation; },
  };
}
