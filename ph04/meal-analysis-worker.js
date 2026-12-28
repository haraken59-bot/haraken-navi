// PH-04: photo-AI Web Worker candidate (anko v02, 2026-12-08).
//
// Runs CLIP zero-shot classification entirely on-device:
//   model  Xenova/clip-vit-base-patch32 @ 6b7c523703ae26e39be4b03774966f8571c7f523
//   lib    Transformers.js 3.8.1 (pinned), ONNX Runtime Web, q8 / WASM only.
// fp32 is never requested: dtype is fixed to 'q8' and device to 'wasm', so
// no automatic fallback can start a ~606 MB download (PH-R16).
//
// v02 hardening (PH-R29 / PH-R30):
//  - The worker NEVER starts a model load on its own. classify() does not
//    call load(): a classification request that arrives before an explicit,
//    host-authorized 'load' has COMPLETED is rejected with
//    'model_not_ready'. The only load path is the 'load' message, which the
//    host sends solely after the consent gate (meal-analysis-net.js) has
//    allowed a download or a cache use. Creating the worker still fetches
//    this module and the pinned library from the CDN; that fetch is also
//    gated host-side because the host creates the worker only inside
//    prepareModel() after the same gate passes.
//  - 'load' carries { cacheOnly }: with cacheOnly the hub is not contacted
//    at all (env.allowRemoteModels = false), so a partially evicted cache
//    can never trigger a silent top-up download (PH-R29).
//  - Load state is explicit: 'unloaded' | 'loading' | 'ready' | 'failed'.
//    'ready' is posted only after the pipeline actually exists.
//  - Scores are validated before anything is posted: non-finite or
//    out-of-range scores and unknown labels drop the dimension, so a
//    corrupt inference can never reach the host (additional checks §5).
//
// Protocol (host -> worker):
//   { type:'load', cacheOnly }               -> { type:'ready', state:'ready', modelVersion, specVersion }
//                                               | { type:'load_error', message }
//   { type:'classify', id, blob }            -> { type:'result', id, fields, modelVersion, specVersion }
//                                               | { type:'error', id, message }
//   { type:'dispose' }                       -> releases the pipeline

import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
import { MODEL_ID, MODEL_REVISION, MODEL_DTYPE, SPEC_VERSION, LABELS, THRESHOLDS, AI_DIMENSIONS } from './meal-analysis-config.js';

let classifier = null;
let loading = null;
let loadState = 'unloaded'; // 'unloaded' | 'loading' | 'ready' | 'failed'

async function load(cacheOnly) {
  if (classifier) return classifier;
  if (!loading) {
    loadState = 'loading';
    // Cache-only mode must not touch the network: missing files then fail
    // the load instead of downloading (PH-R29).
    env.allowRemoteModels = !cacheOnly;
    env.allowLocalModels = false;
    loading = pipeline('zero-shot-image-classification', MODEL_ID, {
      revision: MODEL_REVISION,
      dtype: MODEL_DTYPE, // 'q8' only; never fp32
      device: 'wasm',
    }).then(p => { classifier = p; loadState = 'ready'; return p; })
      .catch(err => { loading = null; loadState = 'failed'; throw err; });
  }
  return loading;
}

function validScore(s) { return typeof s === 'number' && Number.isFinite(s) && s >= 0 && s <= 1; }

function topAboveThreshold(scores, dim) {
  const best = scores?.[0];
  if (!best || !validScore(best.score) || best.score < THRESHOLDS[dim]) return null;
  return { value: best.label, score: best.score };
}

async function classify(blob) {
  // PH-R29: no implicit load. Ever.
  if (loadState !== 'ready' || !classifier) throw Error('model_not_ready');
  const pipe = classifier;
  const url = URL.createObjectURL(blob);
  try {
    const fields = {};
    for (const dim of AI_DIMENSIONS) {
      const pairs = LABELS[dim];
      const prompts = pairs.map(p => p[0]);
      const out = await pipe(url, prompts);
      const mapped = (Array.isArray(out) ? out : [out]).map(o => ({
        label: pairs.find(p => p[0] === o.label)?.[1] ?? null,
        score: o.score,
      })).filter(o => o.label != null && validScore(o.score)).sort((a, b) => b.score - a.score);
      const top = topAboveThreshold(mapped, dim);
      if (!top) continue;
      // ingredients keeps only the single top estimate (accuracy report v01).
      fields[dim] = dim === 'ingredients'
        ? { value: [top.value], score: top.score, source: 'photo_ai' }
        : { value: top.value, score: top.score, source: 'photo_ai' };
    }
    // Intentionally NOT produced: cooking_methods (rules only),
    // volume_visual / vegetable_level (never estimated), drink_status
    // (reflection held, PH-R20), meal_period (existing inferPeriod).
    return fields;
  } finally {
    URL.revokeObjectURL(url);
  }
}

self.onmessage = async e => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') {
      await load(msg.cacheOnly === true);
      self.postMessage({ type: 'ready', state: loadState, modelVersion: `${MODEL_ID}@${MODEL_REVISION}`, specVersion: SPEC_VERSION });
    } else if (msg.type === 'classify') {
      const fields = await classify(msg.blob);
      self.postMessage({ type: 'result', id: msg.id, fields, modelVersion: `${MODEL_ID}@${MODEL_REVISION}`, specVersion: SPEC_VERSION });
    } else if (msg.type === 'dispose') {
      if (classifier?.dispose) await classifier.dispose();
      classifier = null; loading = null; loadState = 'unloaded';
      self.postMessage({ type: 'disposed' });
    }
  } catch (err) {
    self.postMessage({
      type: msg.type === 'load' ? 'load_error' : 'error',
      id: msg.id || null, state: loadState,
      message: String(err?.message || err),
    });
  }
};
