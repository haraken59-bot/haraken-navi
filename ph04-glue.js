// PH-04 glue (stage1 candidate, based on v02r2):
// Stage 1 scope: classification + accumulation only. Recommendation
// supply code below is preserved but disabled until a later stage.
// Connects frozen v02 modules to
// the current app. Frozen modules in ./ph04/ are byte-unchanged; the
// worker runs through ./ph04-local-worker.js (same-origin library/WASM).
// All failures are isolated: photo save / recommendation keep working
// when analysis, consent, storage or supply loading fails.
import { jobKeyOf, createAnalysisQueue, createIndexedDbStore, createMemoryStore } from './ph04/meal-analysis-queue.js';
import { createPhotoAiHost } from './ph04/meal-analysis-host.js';
import { createConsentStore, makeConsent, declineConsent } from './ph04/meal-analysis-net.js';
import { estimateByRules, mergeField } from './ph04/meal-analysis-rules.js';
import { aggregateMealPhotos } from './ph04/meal-analysis-aggregate.js';
import { MODEL_ID, MODEL_REVISION, QUEUE_LIMITS } from './ph04/meal-analysis-config.js';

export const PH04_RECOMMENDATION_ENABLED = false;

// Consent backend: raw-string storage matching meal-analysis-net.js, with
// atomicUpdate serialized by Web Locks when available (claimOnce contract:
// fn(current) -> { next, applied }).
export const consentBackend = {
  async get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  async set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  async remove(k) { try { localStorage.removeItem(k); } catch {} },
  async atomicUpdate(k, fn) {
    const run = async () => {
      let current = null;
      try { const raw = localStorage.getItem(k); current = raw ? JSON.parse(raw) : null; } catch { current = null; }
      const { next, applied } = fn(current);
      if (applied) { try { localStorage.setItem(k, JSON.stringify(next)); } catch { return { applied: false, value: current }; } }
      return { applied: !!applied, value: applied ? next : current };
    };
    if (globalThis.navigator?.locks?.request) {
      return navigator.locks.request('ph04-consent', run);
    }
    return run();
  },
};
export const ph04ConsentStore = () => createConsentStore(consentBackend);

// Decline means stop, with or without a cached model (public-precheck C2).
// The frozen decision table returns USE_CACHE before checking a decline,
// so the glue enforces the refusal before any worker is created or any
// stored result is supplied to recommendations. A corrupt consent record
// also fails safe. Normal photo saving is never affected.
export async function ph04AnalysisAllowed() {
  try {
    const c = await ph04ConsentStore().read();
    return !(c?.declined || c?.corrupt);
  } catch { return false; }
}

// Worker facade: queues outbound messages until the wrapper posts its
// initialization-complete notification ({type:'worker_ready'}), then
// flushes them in order. This replaces any fixed-time wait for the
// wrapper's async import of the frozen worker module.
export function createPh04WorkerFacade(realWorker) {
  let ready = false;
  let onmessage = null;
  let onerror = null;
  const queued = [];
  realWorker.onmessage = e => {
    if (!ready && e.data?.type === 'worker_ready') {
      ready = true;
      for (const msg of queued.splice(0)) realWorker.postMessage(msg);
      return; // initialization notice is consumed by the facade
    }
    if (!ready && e.data?.type === 'load_error') queued.length = 0;
    onmessage?.(e);
  };
  realWorker.onerror = e => onerror?.(e);
  return {
    get onmessage() { return onmessage; },
    set onmessage(fn) { onmessage = fn; },
    get onerror() { return onerror; },
    set onerror(fn) { onerror = fn; },
    postMessage(msg) { if (ready) realWorker.postMessage(msg); else queued.push(msg); },
    terminate() { queued.length = 0; realWorker.onmessage = realWorker.onerror = onmessage = onerror = null; realWorker.terminate(); },
  };
}

// Runtime 3.8.1 uses tokenizer.json, not the three legacy tokenizer files.
export const MODEL_REQUIRED_FILES = ['config.json','preprocessor_config.json',
  'tokenizer_config.json','tokenizer.json','onnx/model_quantized.onnx'];
const remoteRoot = 'https://huggingface.co/' + MODEL_ID + '/resolve/' + MODEL_REVISION + '/';
const localRoot = new URL('./ph04-assets/model/' + MODEL_ID + '/', import.meta.url).href;
export function isPinnedModelCacheKey(url) {
  try {
    const u = new URL(url);
    const local = new URL('/ph04-assets/model/' + MODEL_ID + '/',u).href;
    const bases = [remoteRoot, localRoot];
    if (u.hostname === '127.0.0.1' && u.protocol === 'http:') bases.push(local);
    return MODEL_REQUIRED_FILES.find(name => bases.some(base=>url === base + name)) || null;
  } catch { return null; }
}
export async function detectModelCached(cacheStorage = globalThis.caches, requiredRoot) {
  try {
    const keys = await (await cacheStorage.open('transformers-cache')).keys();
    const groups = new Map();
    for (const {url} of keys) {
      const name = isPinnedModelCacheKey(url);
      if (!name) continue;
      const root = url.slice(0,-name.length);
      if (requiredRoot && root !== requiredRoot) continue;
      if (!groups.has(root)) groups.set(root,new Set());
      groups.get(root).add(name);
    }
    return [...groups.values()].some(g=>MODEL_REQUIRED_FILES.every(f=>g.has(f)));
  } catch { return false; }
}
let modelCached = false;
async function refreshModelCached() {
  modelCached = await detectModelCached(globalThis.caches, localModelAssets() ? localRoot : remoteRoot);
  return modelCached;
}
function networkProbe() {
  const c = globalThis.navigator?.connection || {};
  return {
    network: globalThis.navigator?.onLine ? (c.type === 'wifi' || c.effectiveType === '4g' ? 'wifi' : 'unknown') : 'offline',
    metered: c.saveData === true ? true : undefined,
    cached: modelCached,
  };
}
const localModelAssets = () => {
  try { return localStorage.getItem('haraken-navi-ph04-local-model') === '1'; } catch { return false; }
};

// Adapter: first registration only into meal_analysis.result.ph04 via the
// owner-limited atomic RPC register_ph04_analysis (SQL candidate v02,
// separate approval for application). There is NO direct-PATCH fallback:
// authenticated has no column UPDATE on meal_analysis, and a non-atomic
// merge could erase concurrent updates (public-precheck C1). If the RPC
// is absent, denied or unconfirmed, registration simply stays unlinked
// and is retried by the queue; saving is never affected. A missing
// meal_analysis row is created by the RPC itself after it verifies the
// meal_images ownership triple, so getLinkState reports 'unlinked' (not
// 'unknown') for a confirmed-absent row.
const validPh04 = v => !!v && typeof v === 'object' && !Array.isArray(v)
  && !!v.fields && typeof v.fields === 'object' && !Array.isArray(v.fields);
export function createMealAnalysisAdapter({ client, getOwner }) {
  const rows = async (job) => {
    const s = await client.fresh();
    if (s.user?.id !== job.ownerId || getOwner() !== job.ownerId) throw Error('owner_changed');
    const q = '/rest/v1/meal_analysis?select=image_id,meal_id,user_id,result'
      + '&image_id=eq.' + encodeURIComponent(job.photoId)
      + '&meal_id=eq.' + encodeURIComponent(job.mealId)
      + '&user_id=eq.' + encodeURIComponent(job.ownerId);
    const r = await client.send(q, undefined, s.access_token, 'GET');
    if (!Array.isArray(r) || r.length > 1) throw Error('analysis_row_unconfirmed');
    return r[0] || null;
  };
  return {
    writeEnabled: true,
    async readCachedAnalysis() { return null; },
    async cacheAnalysis() {},
    async getLinkState(job) {
      try {
        const row = await rows(job);
        if (!row) return 'unlinked'; // RPC creates the row after ownership check
        return validPh04(row.result?.ph04) ? 'linked' : 'unlinked';
      } catch { return 'unknown'; }
    },
    async linkResult({ job, result }) {
      const row = await rows(job);
      if (validPh04(row?.result?.ph04)) return true; // already registered
      const s = await client.fresh();
      if (s.user?.id !== job.ownerId || getOwner() !== job.ownerId) return false;
      const ph04 = { fields: result.fields, modelVersion: result.modelVersion || null, specVersion: result.specVersion || null };
      let outcome;
      try {
        outcome = await client.send('/rest/v1/rpc/register_ph04_analysis',
          { p_image_id: job.photoId, p_meal_id: job.mealId, p_ph04: ph04 }, s.access_token, 'POST');
      } catch { return false; } // RPC absent/denied: stay unlinked, no PATCH
      const status = outcome?.status;
      if (status !== 'registered' && status !== 'already_registered') return false;
      return validPh04((await rows(job))?.result?.ph04);
    },
  };
}

// Supply path for the weak recommendation adjustment: recent meals (newest
// first) joined with their stored ph04 fields, aggregated per meal.
// Confirmed user information is not read or overridden here; the domain
// layer applies the adjustment only without explicit conditions and caps
// it at -2. Any failure throws -> caller marks ai_tendency_failed.
export async function loadAiRecentEstimated({ client, getOwner, limit = 30 }) {
  const owner = getOwner();
  const s = await client.fresh();
  if (s.user?.id !== owner) throw Error('owner_changed');
  const meals = await client.send(
    '/rest/v1/meals?select=id,eaten_at,meal_details(confirmed_values)&user_id=eq.' + encodeURIComponent(owner)
    + '&order=eaten_at.desc&limit=' + limit, undefined, s.access_token, 'GET');
  if (!Array.isArray(meals)) throw Error('ai_supply_unconfirmed');
  if (!meals.length) return { meals: [], failed: false };
  const ids = meals.map(m => m.id).filter(Boolean);
  const s2 = await client.fresh();
  if (s2.user?.id !== owner || getOwner() !== owner) throw Error('owner_changed');
  const rows = await client.send(
    '/rest/v1/meal_analysis?select=image_id,meal_id,result&user_id=eq.' + encodeURIComponent(owner)
    + '&meal_id=in.(' + ids.map(encodeURIComponent).join(',') + ')',
    undefined, s2.access_token, 'GET');
  if (!Array.isArray(rows)) throw Error('ai_supply_unconfirmed');
  const byMeal = new Map();
  for (const r of rows) {
    const fields = r?.result?.ph04?.fields;
    if (!fields) continue;
    if (!byMeal.has(r.meal_id)) byMeal.set(r.meal_id, []);
    byMeal.get(r.meal_id).push({ fingerprint: r.image_id, fields });
  }
  const out = meals.map(m => {
    const per = byMeal.get(m.id) || [];
    if (!per.length) return { judged: false, genres: [], categories: [] };
    const { fields } = aggregateMealPhotos(per);
    // User-confirmed values outrank AI estimates: a dimension the user
    // already confirmed for this meal is excluded from the AI tendency
    // aggregation entirely (it must not count as an estimated duplicate).
    const details = Array.isArray(m.meal_details) ? m.meal_details[0] : m.meal_details;
    const confirmed = details?.confirmed_values || {};
    const isConfirmed = dim => confirmed[dim] != null && confirmed[dim] !== '' && confirmed[dim] !== '不明';
    const genres = !isConfirmed('genre') && fields.genre?.value ? [fields.genre.value] : [];
    const categories = !isConfirmed('category') && fields.category?.value ? [fields.category.value] : [];
    return { judged: genres.length + categories.length > 0, genres, categories };
  });
  return { meals: out, failed: false };
}

let supplyCache = { owner: null, at: 0, value: null };
export async function aiSupplyForRecommend({ client, getOwner }) {
  if (!PH04_RECOMMENDATION_ENABLED) return { ai_recent_estimated: [], ai_tendency_failed: false };
  if (!(await ph04AnalysisAllowed())) {
    return { ai_recent_estimated: [], ai_tendency_failed: false };
  }
  const owner = getOwner();
  if (supplyCache.owner === owner && Date.now() - supplyCache.at < 5 * 60 * 1000 && supplyCache.value) {
    return supplyCache.value;
  }
  try {
    const { meals } = await loadAiRecentEstimated({ client, getOwner });
    supplyCache = { owner, at: Date.now(), value: { ai_recent_estimated: meals, ai_tendency_failed: false } };
  } catch {
    supplyCache = { owner, at: Date.now(), value: { ai_recent_estimated: [], ai_tendency_failed: true } };
  }
  return supplyCache.value;
}

// Minimal consent UI inside the existing meal screen (no new screen).
// Consent covers the one-time ~160 MB pinned-model download; analysis itself is
// on-device and photos are never sent out. Declining or ignoring it never
// blocks photo saving.
export async function mountPh04Consent(el) {
  if (!el) return;
  const store = ph04ConsentStore();
  const render = async () => {
    const c = await store.read().catch(() => null);
    const state = c?.declined ? '写真AI解析：使わない設定です（キャッシュがあっても解析・おすすめ反映は停止します）。'
      : c?.scope ? '写真AI解析：同意済みです（端末内解析・写真は外部送信しません）。'
      : '写真AI解析（任意）：保存後に端末内で分類し、分類結果を食事記録に保存します。分類のために写真を外部AIへ送りません。同意後にモデル（約160MB）を取得します。端末のキャッシュが消えた場合は再同意が必要です。';
    el.innerHTML = '';
    const p = document.createElement('p'); p.className = 'muted'; p.textContent = state; el.append(p);
    const row = document.createElement('div'); row.className = 'chips';
    const yes = document.createElement('button'); yes.type = 'button'; yes.className = 'secondary';
    yes.textContent = c?.scope ? '同意を更新する' : '同意して写真AIを使う';
    yes.onclick = async () => { try { await store.write(makeConsent({ scope: 'any_once' })); } catch {} render(); };
    const no = document.createElement('button'); no.type = 'button'; no.className = 'quiet';
    no.textContent = '使わない';
    no.onclick = async () => { try { await store.write(declineConsent()); } catch {} render(); };
    row.append(yes, no); el.append(row);
  };
  await render();
}

// Build the stored fields from worker classification output. The worker
// returns per-dimension entries { value, score, source:'photo_ai' } and
// estimateByRules returns plain values; mergeField merges plain values and
// returns { value, source }. Passing the entry objects themselves into
// mergeField double-wrapped them ({ value: { value, score, source } }),
// which validateAnalysisResult then rejected as unknown_label (v02r1 final
// check). Pass values only, and keep the selected estimate's score/source
// at the correct level: { value, score, source }.
export function buildPh04Fields(aiFields, rule = {}, confirmed = {}) {
  const fields = {};
  for (const dim of ['genre', 'category', 'ingredients', 'staple_food']) {
    const ai = aiFields?.[dim];
    const m = mergeField({
      confirmed: confirmed?.[dim],
      rule: rule?.[dim] ?? undefined,
      ai: ai?.value ?? undefined,
    });
    if (!m || m.value === undefined) continue;
    if (m.source === 'photo_ai') fields[dim] = { value: m.value, score: ai.score, source: 'photo_ai' };
    else if (m.source === 'rule') fields[dim] = { value: m.value, score: 1, source: 'rule' };
    else fields[dim] = { value: m.value, source: m.source };
  }
  return fields;
}

let tail = Promise.resolve();
let sharedStore;
function jobs() {
  if (!sharedStore) {
    try { sharedStore = createIndexedDbStore(); } catch { sharedStore = createMemoryStore(); }
  }
  return sharedStore;
}
async function checkedBlob(job, file, client, getOwner) {
  if (!file) {
    const row = await client.savedMealRecord(job.mealId, job.ownerId);
    const originals = row?.metadata?.original_photos?.filter(p => p.image_id === job.photoId);
    if (row?.userId !== job.ownerId || originals?.length !== 1 ||
        !row.images?.some(x => x.id === job.photoId) || originals[0].sha256 !== job.fingerprint ||
        getOwner() !== job.ownerId) return null;
    const { downloadMealPhoto } = await import('./meal-photo.js');
    const found = await downloadMealPhoto(client, {id:job.mealId,navi_metadata:row.metadata}, {id:job.photoId});
    if (!found.original) return null;
    file = found.blob;
  }
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
  return hex === job.fingerprint ? file : null;
}
export function createPh04({ client, getOwner }) {
  async function drain(ownerId, inputs) {
    const allowed = async () => await ph04AnalysisAllowed() && getOwner() === ownerId;
    if (!await allowed()) return;
    const store = jobs();
    const adapter = createMealAnalysisAdapter({ client, getOwner });
    const link = adapter.linkResult;
    adapter.linkResult = async args => await allowed() && link(args);
    const queue = createAnalysisQueue({ store, adapter });
    for (const {job} of inputs.values()) await queue.enqueue(job);
    // The store atomically rechecks expired claims. Never reset a live claim.
    const eligible = async () => (await store.all())
      .filter(j => j.ownerId === ownerId && j.key === jobKeyOf(j))
      .map(j => j.state === 'running' && j.claimExpiresAt <= Date.now()
        ? {...j,state:'pending'} : j);
    const pending = (await eligible()).filter(j=>j.state==='pending')
      .sort((a,b)=>a.updatedAt-b.updatedAt);
    // Never charge a retry to another save. Revisit at most one older job per save.
    const older = pending.find(j => !inputs.has(j.key));
    if (older) inputs.set(older.key, {job:older});
    const keys = [...inputs.keys()];
    const host = createPhotoAiHost({
      workerFactory: () => createPh04WorkerFacade(new Worker(
        new URL('./ph04-local-worker.js' + (localModelAssets() ? '?model=local' : ''), import.meta.url),
        { type: 'module' })),
      consentStore: ph04ConsentStore(),
      networkProbe,
    });

    async function analyze(job) {
      const defer = () => Object.assign(Error('photo_or_consent_unavailable'), {code:'defer'});
      if (!await allowed()) throw defer();
      let blob;
      try { blob = await checkedBlob(job, inputs.get(job.key)?.file, client, getOwner); }
      catch { throw defer(); }
      if (!blob || !await allowed()) throw defer();
      await refreshModelCached();
      const ready = await host.prepareModel();
      if (ready !== 'ready' || !await allowed()) throw defer();
      const fields = await host.classify(blob, {isCurrent:()=>getOwner()===ownerId});
      if (!fields || !await allowed()) throw defer();
      return {fields:buildPh04Fields(fields, estimateByRules({}))};
    }
    try {
      while (keys.length && await allowed()) {
        const selected = new Set(keys.splice(0,QUEUE_LIMITS.maxJobsPerRun));
        const scoped = {...store, all:async()=> (await eligible()).filter(j=>selected.has(j.key))};
        await createAnalysisQueue({store:scoped,adapter}).runOnce({ownerId,analyze,getCurrentOwner:getOwner});
      }
    } finally { host.dispose(); }
  }
  return {
    async onMealSaved(saved, ownerId, files) {
      if (!saved?.id || !ownerId || getOwner() !== ownerId) return;
      const inputs = new Map();
      for (const img of saved.images || []) {
        const job = {ownerId,mealId:saved.id,photoId:img.id,fingerprint:img.fingerprint,saveState:'confirmed'};
        inputs.set(jobKeyOf(job), {job,file:files?.get(img.id)});
      }
      if (!inputs.size) return;
      tail = tail.then(()=>drain(ownerId,inputs)).catch(()=>{}).finally(()=>inputs.clear());
      return tail;
    },
  };
}
