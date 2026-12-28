// PH-04 local-asset worker wrapper (integration candidate, not frozen v02).
// The frozen v02 worker in ./ph04/ is byte-unchanged. This wrapper only:
//  1. pre-loads the pinned Transformers.js 3.8.1 bundle from same-origin
//     ./ph04-assets/ and points ONNX Runtime Web at the same-origin WASM,
//  2. rewrites the frozen worker's CDN library import (and its relative
//     config import) to same-origin URLs in memory, then imports it,
//  3. guards fetch(): library/WASM CDN URLs are mapped to same-origin
//     assets, model files are mapped to same-origin assets in
//     ?model=local mode, remote model fetch is allowed only for a
//     host-authorized non-cacheOnly load of the pinned revision (consent
//     gate stays in the frozen host), and every other external request
//     is rejected,
//  4. buffers host messages until the frozen worker module has actually
//     been imported, then posts {type:'worker_ready'} and replays them.
//     No fixed-time wait is involved: a 'load' posted immediately after
//     Worker construction can no longer be lost during the async import
//     (public-precheck C2 race).
// Model weights are NOT bundled (154 MB exceeds static-host file limits):
// in production they are fetched once from Hugging Face after consent and
// kept in the Cache API by Transformers.js; ?model=local serves them from
// ./ph04-assets/model/ for self-hosted / isolated verification.
import { env } from './ph04-assets/transformers.min.js';

const ASSETS = new URL('./ph04-assets/', import.meta.url);
const LOCAL_MODEL = new URL(import.meta.url).searchParams.get('model') === 'local';
let remoteModelAllowed = false; // set only by a host 'load' with cacheOnly=false

try {
  // Cache-only loads must be able to read the browser cache / same-origin
  // local assets: with both remote and local models disabled Transformers.js
  // fails with a configuration error before consulting the cache (C2).
  // The frozen worker sets allowLocalModels=false on every load; the
  // in-memory rewrite below corrects that one assignment. Remote access
  // stays governed by cacheOnly + the fetch guard.
  env.useBrowserCache = true;
  env.localModelPath = new URL('model/', ASSETS).href;
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = ASSETS.href;
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.proxy = false;
  }
} catch { /* frozen worker defaults remain; fetch guard still maps CDN */ }

let workerReady = false;
const bufferedMessages = [];
self.addEventListener('message', e => {
  if (e.data?.type === 'load') remoteModelAllowed = e.data.cacheOnly !== true;
  // Until the frozen module is imported it has no message handler, so
  // queue everything here and replay it after initialization instead of
  // relying on the host to wait an arbitrary fixed time.
  if (!workerReady) bufferedMessages.push(e.data);
});

const nativeFetch = self.fetch.bind(self);
self.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, self.location.href);
  if (url.origin === self.location.origin || url.protocol === 'blob:' || url.protocol === 'data:') {
    return nativeFetch(input, init);
  }
  const path = url.pathname;
  if (/transformers@3\.8\.1/.test(path) && /transformers(\.web)?(\.min)?\.js$/.test(path)) {
    return nativeFetch(new URL('transformers.min.js', ASSETS), init);
  }
  const ort = path.match(/(ort-wasm[\w.-]*\.(?:wasm|mjs))$/);
  if (ort) return nativeFetch(new URL(ort[1], ASSETS), init);
  const model = path.match(/\/Xenova\/clip-vit-base-patch32\/resolve\/6b7c523703ae26e39be4b03774966f8571c7f523\/(.+)$/);
  if (model) {
    if (LOCAL_MODEL) return nativeFetch(new URL('model/Xenova/clip-vit-base-patch32/' + model[1], ASSETS), init);
    if (remoteModelAllowed && url.hostname === 'huggingface.co') return nativeFetch(input, init);
    return Promise.reject(Error('ph04_external_blocked: model fetch not authorized'));
  }
  return Promise.reject(Error('ph04_external_blocked: ' + url.hostname));
};

try {
  const frozenUrl = new URL('./ph04/meal-analysis-worker.js', import.meta.url);
  const source = await (await nativeFetch(frozenUrl)).text();
  const rewritten = source
    .replace('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1',
      new URL('transformers.min.js', ASSETS).href)
    .replace("'./meal-analysis-config.js'",
      `'${new URL('./ph04/meal-analysis-config.js', import.meta.url).href}'`)
    // Cache-only contradiction fix (see env setup above): the frozen file
    // itself stays byte-unchanged; only this in-memory copy differs.
    .replace('env.allowLocalModels = false;', 'env.allowLocalModels = true;');
  if (rewritten === source || rewritten.includes('cdn.jsdelivr.net')
      || rewritten.includes('env.allowLocalModels = false;')) {
    throw Error('ph04_frozen_worker_rewrite_failed');
  }
  const moduleUrl = URL.createObjectURL(new Blob([rewritten], { type: 'text/javascript' }));
  try { await import(moduleUrl); } finally { URL.revokeObjectURL(moduleUrl); }
  workerReady = true;
  self.postMessage({ type: 'worker_ready' });
  for (const data of bufferedMessages.splice(0)) {
    if (typeof self.onmessage === 'function') self.onmessage({ data });
  }
} catch (err) {
  bufferedMessages.length = 0;
  self.postMessage({
    type: 'load_error', id: null, state: 'failed',
    message: 'ph04_worker_init_failed: ' + String(err?.message || err),
  });
}
