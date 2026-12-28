// PH-04: host-side controller for the photo-AI worker (candidate v02).
// Owns the parts the worker cannot: model-fetch consent gating, per-photo
// timeout, downscaling before transfer, and discarding stale results
// (account changed / job superseded while inference was running).
//
// v02 hardening:
//  - PH-R29 (no gate bypass): classify() NEVER creates a worker and NEVER
//    triggers a load. It rejects with 'model_not_ready' unless a
//    prepareModel() call has completed the full handshake. The worker is
//    created only inside prepareModel(), AFTER the consent decision, so
//    even the CDN fetch of the worker module + pinned library stays inside
//    the communication-control boundary.
//  - PH-R30 (strict readiness): prepareModel() resolves only when the
//    worker posts its real 'ready' message, and only after the reported
//    modelVersion / specVersion match the pinned config. States are
//    distinguished: 'idle' | 'preparing' | 'ready' | 'failed'. Preparation
//    has its own timeout; a worker error, a timeout, a dispose or an
//    account change settles every waiter. Concurrent prepareModel() calls
//    share one in-flight preparation (no duplicate downloads). Messages
//    from a superseded worker instance are ignored by identity check.
//  - PH-R31: when the allowed decision rests on an 'any_once' consent, the
//    consent is claimed atomically at download start (consentStore
//    .claimOnce()); losing the claim defers instead of downloading twice.
//    An explicit decline makes prepareModel() return 'denied' (analysis
//    with an already-cached model is a separate path and is not blocked
//    by a decline; see meal-analysis-net.js).
//  - PH-R36: an optional integrityCheck (async () => manifestResult) runs
//    before a cache-based preparation completes; status 'failed' blocks
//    readiness. 'partial' is recorded on the host (integrityStatus) and
//    does not count as verified.
//  - §5 checks: inference results are validated (finite in-range scores,
//    defined labels) before being returned; a downscale failure aborts
//    the classification instead of sending the full-size image.

import { QUEUE_LIMITS, MODEL_ID, MODEL_REVISION, SPEC_VERSION } from './meal-analysis-config.js';
import { decideModelFetch } from './meal-analysis-net.js';
import { validateAnalysisResult } from './meal-analysis-rules.js';

const EXPECTED_MODEL_VERSION = `${MODEL_ID}@${MODEL_REVISION}`;

export async function downscaleForInference(blob, maxEdge = 384) {
  if (typeof createImageBitmap !== 'function') return blob;
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    // §5: a downscale failure aborts safely; the original is never sent.
    throw Error('image_downscale_failed');
  }
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  if (scale >= 1) { bmp.close?.(); return blob; }
  const canvas = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close?.();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}

export function createPhotoAiHost({
  workerFactory, consentStore, networkProbe,
  timeoutMs = QUEUE_LIMITS.inferenceTimeoutMs,
  prepareTimeoutMs = QUEUE_LIMITS.prepareTimeoutMs,
  integrityCheck = null,
}) {
  let worker = null;
  let state = 'idle'; // 'idle' | 'preparing' | 'ready' | 'failed'
  let seq = 0;
  const pending = new Map(); // id -> { resolve, reject, worker }
  let prepareInFlight = null; // { promise, worker }
  let integrityStatus = null; // PH-R36: last manifest status ('partial' etc.)

  function rejectAllPending(err) {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  }

  function dropWorker() {
    const w = worker;
    worker = null;
    try { w?.terminate?.(); } catch { /* noop */ }
  }

  function ensureWorker() {
    if (!worker) {
      const w = workerFactory();
      worker = w;
      w.onmessage = e => {
        if (worker !== w) return; // PH-R30: stale worker, ignore everything
        const msg = e.data || {};
        if (msg.type === 'result' || msg.type === 'error') {
          const entry = pending.get(msg.id);
          if (!entry || entry.worker !== w) return; // stale
          pending.delete(msg.id);
          if (msg.type === 'error') { entry.reject(Error(msg.message || 'inference_failed')); return; }
          if (msg.modelVersion !== EXPECTED_MODEL_VERSION || msg.specVersion !== SPEC_VERSION) {
            entry.reject(Error('version_mismatch')); return;
          }
          const v = validateAnalysisResult({ fields: msg.fields });
          if (!v.ok) { entry.reject(Error(`invalid_result:${v.reason}`)); return; }
          entry.resolve(msg.fields);
        }
      };
      w.onerror = () => {
        if (worker !== w) return;
        // Worker died: settle everything it owned and reset readiness.
        for (const [id, entry] of [...pending]) {
          if (entry.worker === w) { pending.delete(id); entry.reject(Error('worker_failed')); }
        }
        if (state === 'ready' || state === 'preparing') state = 'failed';
        dropWorker();
      };
    }
    return worker;
  }

  // Returns 'ready' | 'deferred' | 'ask' | 'denied' | 'failed'.
  // 'ready' is returned ONLY after the worker's real ready message with
  // matching versions (PH-R30). Never downloads on a metered, unknown or
  // declined network/consent state (PH-R16/R23/R31).
  async function prepareModel() {
    if (state === 'ready' && worker) return 'ready';
    if (prepareInFlight) return prepareInFlight.promise;
    const consent = await consentStore.read();
    if (state === 'ready' && worker) return 'ready';
    if (prepareInFlight) return prepareInFlight.promise;
    const net = networkProbe ? networkProbe() : { network: 'unknown', metered: undefined, cached: false };
    const decision = decideModelFetch({ ...net, consent });
    if (decision !== 'USE_CACHE' && decision !== 'DOWNLOAD_Q8') {
      if (consent?.declined) return 'denied';
      return decision === 'ASK_ONCE' ? 'ask' : 'deferred';
    }
    // PH-R31: a one-time consent is spent exactly once, at download start,
    // atomically across tabs. Losing the claim means another tab is using
    // it: defer rather than download a second copy.
    const restsOnOnce = decision === 'DOWNLOAD_Q8' && consent?.scope === 'any_once' && !consent?.consumed;
    if (restsOnOnce) {
      const claimed = typeof consentStore.claimOnce === 'function' ? await consentStore.claimOnce() : false;
      if (!claimed) return 'deferred';
    }
    // PH-R36: cache integrity gate. A 'failed' manifest blocks readiness;
    // 'partial' is recorded as unverified, never as a pass.
    if (decision === 'USE_CACHE' && integrityCheck) {
      const manifest = await integrityCheck();
      integrityStatus = manifest?.status || null;
      if (integrityStatus === 'failed') { state = 'failed'; return 'failed'; }
    }
    state = 'preparing';
    const w = ensureWorker();
    let settlePrepare = null, prepareTimer = null;
    const promise = new Promise(resolve => { settlePrepare = resolve; });
    prepareTimer = setTimeout(() => {
      if (prepareInFlight?.worker === w) {
        prepareInFlight = null;
        state = 'failed';
        dropWorker(); // a stuck preparation can never complete later
        settlePrepare('failed');
      }
    }, prepareTimeoutMs);
    {
      const resolve = v => { clearTimeout(prepareTimer); settlePrepare(v); };
      const prevOnMessage = w.onmessage;
      w.onmessage = e => {
        if (worker !== w) return; // stale worker: its ready is void (PH-R30)
        const msg = e.data || {};
        if (msg.type === 'ready' || msg.type === 'load_error') {
          if (prepareInFlight?.worker === w) prepareInFlight = null;
          w.onmessage = prevOnMessage;
          if (msg.type === 'ready'
            && msg.modelVersion === EXPECTED_MODEL_VERSION
            && msg.specVersion === SPEC_VERSION) {
            state = 'ready';
            resolve('ready');
          } else {
            state = 'failed';
            dropWorker();
            resolve('failed');
          }
          return;
        }
        prevOnMessage(e);
      };
      try {
        w.postMessage({ type: 'load', cacheOnly: decision === 'USE_CACHE' });
      } catch {
        prepareInFlight = null;
        state = 'failed';
        resolve('failed');
      }
    }
    prepareInFlight = {
      promise, worker: w,
      settle: v => { clearTimeout(prepareTimer); settlePrepare(v); },
    };
    return promise;
  }

  async function classify(blob, { isCurrent = () => true } = {}) {
    // PH-R29: no worker creation, no implicit load, no bypass.
    if (state !== 'ready' || !worker) throw Error('model_not_ready');
    const w = worker;
    const id = ++seq;
    const small = await downscaleForInference(blob); // throws image_downscale_failed
    if (state !== 'ready' || worker !== w) throw Error('model_not_ready');
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        // Timeout recovery: terminate the worker so a stuck inference can
        // never block the queue; readiness is lost and must be re-earned.
        if (worker === w) { state = 'idle'; dropWorker(); }
        reject(Error('inference_timeout'));
      }, timeoutMs);
      pending.set(id, {
        worker: w,
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      w.postMessage({ type: 'classify', id, blob: small });
    });
    // Results for a stale owner/job are discarded, never returned.
    if (!isCurrent()) return null;
    return result;
  }

  function dispose() {
    try { worker?.postMessage({ type: 'dispose' }); } catch { /* noop */ }
    dropWorker();
    state = 'idle';
    // §5: disposing releases EVERY waiter: a pending preparation settles
    // as 'failed' and every in-flight classification rejects.
    if (prepareInFlight) { const p = prepareInFlight; prepareInFlight = null; p.settle('failed'); }
    rejectAllPending(Error('disposed'));
  }

  return {
    prepareModel, classify, dispose,
    get state() { return state; },
    get integrityStatus() { return integrityStatus; },
  };
}
