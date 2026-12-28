import test from 'node:test';
import assert from 'node:assert/strict';
import { createMealAnalysisAdapter, createPh04WorkerFacade, ph04AnalysisAllowed, aiSupplyForRecommend } from '../ph04-glue.js';
import { recommend, DEFAULT_CONTEXT } from '../domain.js';

const job = { ownerId: 'owner1', mealId: 'meal1', photoId: 'photo1' };
function mockClient(row) {
  const calls = [];
  return { calls, row,
    async fresh() { return { user: { id: 'owner1' }, access_token: 'x' }; },
    async send(path, body, token, method) {
      calls.push({ path, body, method });
      if (method === 'GET') return this.row ? [structuredClone(this.row)] : [];
      if (path.includes('/rpc/register_ph04_analysis')) {
        if (this.row?.result?.ph04) return { status: 'already_registered' };
        if (!this.row) this.row = { image_id: body.p_image_id, meal_id: body.p_meal_id, user_id: 'owner1', result: {} };
        this.row.result = { ...this.row.result, ph04: body.p_ph04 };
        return { status: 'registered' };
      }
      throw Error('unexpected ' + method + ' ' + path);
    } };
}

test('first registration preserves existing result keys', async () => {
  const client = mockClient({ image_id: 'photo1', meal_id: 'meal1', user_id: 'owner1', result: { photo_location: { lat: 1 } } });
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'owner1' });
  assert.equal(await a.getLinkState(job), 'unlinked');
  assert.equal(await a.linkResult({ job, result: { fields: { genre: { value: '麺', score: 0.7, source: 'photo_ai' } } } }), true);
  assert.deepEqual(client.row.result.photo_location, { lat: 1 });
  assert.equal(client.row.result.ph04.fields.genre.value, '麺');
});

test('existing ph04 result is never overwritten', async () => {
  const client = mockClient({ image_id: 'photo1', meal_id: 'meal1', user_id: 'owner1', result: { ph04: { fields: { genre: { value: '旧' } } } } });
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'owner1' });
  assert.equal(await a.getLinkState(job), 'linked');
  assert.equal(await a.linkResult({ job, result: { fields: { genre: { value: '新' } } } }), true);
  assert.equal(client.calls.filter(c => c.method === 'PATCH').length, 0);
  assert.equal(client.row.result.ph04.fields.genre.value, '旧');
});

test('owner mismatch stops registration', async () => {
  const client = mockClient({ image_id: 'photo1', meal_id: 'meal1', user_id: 'owner1', result: {} });
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'other' });
  assert.equal(await a.getLinkState(job), 'unknown');
  await assert.rejects(() => a.linkResult({ job, result: { fields: {} } }));
  assert.equal(client.calls.filter(c => c.method === 'PATCH').length, 0);
});

test('missing row is unlinked and RPC creates it after ownership check', async () => {
  const client = mockClient(null);
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'owner1' });
  assert.equal(await a.getLinkState(job), 'unlinked');
  assert.equal(await a.linkResult({ job, result: { fields: { genre: { value: '麺' } } } }), true);
  assert.equal(client.row.result.ph04.fields.genre.value, '麺');
  assert.equal(client.calls.filter(c => c.method === 'PATCH').length, 0);
});

test('RPC failure never falls back to PATCH', async () => {
  const client = mockClient({ image_id: 'photo1', meal_id: 'meal1', user_id: 'owner1', result: { photo_location: { lat: 1 } } });
  const orig = client.send.bind(client);
  client.send = async (path, body, token, method) => {
    if (path.includes('/rpc/')) { client.calls.push({ path, body, method }); throw Error('rpc_absent'); }
    return orig(path, body, token, method);
  };
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'owner1' });
  assert.equal(await a.linkResult({ job, result: { fields: { genre: { value: '麺' } } } }), false);
  assert.equal(client.calls.filter(c => c.method === 'PATCH').length, 0);
  assert.deepEqual(client.row.result, { photo_location: { lat: 1 } });
});

test('worker facade queues until worker_ready, no fixed wait', () => {
  const sent = [];
  const real = { postMessage: m => sent.push(m), terminate() {} };
  const facade = createPh04WorkerFacade(real);
  const received = [];
  facade.onmessage = e => received.push(e.data);
  facade.postMessage({ type: 'load', cacheOnly: true });
  assert.deepEqual(sent, []); // held until initialization completes
  real.onmessage({ data: { type: 'worker_ready' } });
  assert.deepEqual(sent, [{ type: 'load', cacheOnly: true }]);
  assert.deepEqual(received, []); // init notice consumed by facade
  facade.postMessage({ type: 'classify', id: 1 });
  assert.equal(sent.length, 2);
  real.onmessage({ data: { type: 'ready' } });
  assert.deepEqual(received, [{ type: 'ready' }]);
});

test('declined consent stops analysis and supply even with cache', async () => {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: k => mem.has(k) ? mem.get(k) : null,
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: k => mem.delete(k),
  };
  const { declineConsent } = await import('../ph04/meal-analysis-net.js');
  await ph04ConsentStore().write(declineConsent());
  assert.equal(await ph04AnalysisAllowed(), false);
  const supply = await aiSupplyForRecommend({ client: { async fresh() { throw Error('must not be called'); } }, getOwner: () => 'owner1' });
  assert.deepEqual(supply, { ai_recent_estimated: [], ai_tendency_failed: false });
});

const cand = [{ id: 's1', kind: 'store', mode: 'eat', name: '麺処', dish: 'ラーメン', tags: ['麺'], area: '福岡市' }];
const aiFood = { ai_recent_estimated: Array.from({ length: 10 }, () => ({ judged: true, genres: ['麺'], categories: [] })) };

test('stage1 recommendation reflection is disabled (preserved code, no score change)', () => {
  const base = recommend(cand, { ...DEFAULT_CONTEXT }, [], {}, [], new Date('2026-12-28T12:00:00+09:00'));
  const weak = recommend(cand, { ...DEFAULT_CONTEXT }, [], aiFood, [], new Date('2026-12-28T12:00:00+09:00'));
  const explicit = recommend(cand, { ...DEFAULT_CONTEXT, desire: 'ラーメン' }, [], aiFood, [], new Date('2026-12-28T12:00:00+09:00'));
  const explicitBase = recommend(cand, { ...DEFAULT_CONTEXT, desire: 'ラーメン' }, [], {}, [], new Date('2026-12-28T12:00:00+09:00'));
  assert.equal(weak.top[0].score, base.top[0].score);
  assert.equal(explicit.top[0].score, explicitBase.top[0].score);
});

test('no AI data means identical recommendation', () => {
  const a = recommend(cand, { ...DEFAULT_CONTEXT }, [], {}, [], new Date('2026-12-28T12:00:00+09:00'));
  const b = recommend(cand, { ...DEFAULT_CONTEXT }, [], { ai_recent_estimated: [], ai_tendency_failed: true }, [], new Date('2026-12-28T12:00:00+09:00'));
  assert.equal(a.top[0].score, b.top[0].score);
});

import { loadAiRecentEstimated, consentBackend, ph04ConsentStore } from '../ph04-glue.js';
import { makeConsent } from '../ph04/meal-analysis-net.js';
import { readFileSync } from 'node:fs';

test('RPC registration preserves existing keys', async () => {
  const client = mockClient({ image_id: 'photo1', meal_id: 'meal1', user_id: 'owner1', result: { photo_location: { lat: 1 } } });
  const orig = client.send.bind(client);
  client.send = async (path, body, token, method) => {
    if (path.includes('/rpc/register_ph04_analysis')) {
      client.calls.push({ path, body, method });
      if (!client.row.result.ph04) client.row.result = { ...client.row.result, ph04: body.p_ph04 };
      return { status: 'registered' };
    }
    return orig(path, body, token, method);
  };
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'owner1' });
  assert.equal(await a.linkResult({ job, result: { fields: { genre: { value: '麺' } } } }), true);
  assert.equal(client.calls.filter(c => c.method === 'PATCH').length, 0);
  assert.deepEqual(client.row.result.photo_location, { lat: 1 });
});

test('supply loader aggregates per meal and marks unjudged meals', async () => {
  const client = {
    async fresh() { return { user: { id: 'owner1' }, access_token: 'x' }; },
    async send(path) {
      if (path.startsWith('/rest/v1/meals?')) return [{ id: 'm1', eaten_at: '2026-12-28' }, { id: 'm2', eaten_at: '2026-12-27' }];
      if (path.startsWith('/rest/v1/meal_analysis?')) return [
        { image_id: 'i1', meal_id: 'm1', result: { ph04: { fields: { genre: { value: '麺' }, category: { value: '麺類' } } } } },
        { image_id: 'i2', meal_id: 'm1', result: { photo_location: {} } },
      ];
      throw Error('unexpected ' + path);
    },
  };
  const { meals } = await loadAiRecentEstimated({ client, getOwner: () => 'owner1' });
  assert.deepEqual(meals[0], { judged: true, genres: ['麺'], categories: ['麺類'] });
  assert.deepEqual(meals[1], { judged: false, genres: [], categories: [] });
});

test('consent backend round-trips and claimOnce spends any_once once', async () => {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: k => mem.has(k) ? mem.get(k) : null,
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: k => mem.delete(k),
  };
  const store = ph04ConsentStore();
  await store.write(makeConsent({ scope: 'any_once' }));
  assert.equal((await store.read()).scope, 'any_once');
  assert.equal(await store.claimOnce(), true);
  assert.equal(await store.claimOnce(), false);
  assert.equal((await store.read()).consumed, true);
});

test('local worker maps CDN/WASM/model and rejects other external fetch', () => {
  const src = readFileSync(new URL('../ph04-local-worker.js', import.meta.url), 'utf8');
  assert.match(src, /ph04-assets\/transformers\.min\.js/);
  assert.match(src, /wasmPaths = ASSETS\.href/);
  assert.match(src, /model\/Xenova\/clip-vit-base-patch32\//);
  assert.match(src, /ph04_external_blocked/);
  assert.match(src, /cacheOnly !== true/);
  assert.match(src, /worker_ready/);
  assert.match(src, /bufferedMessages/);
  assert.match(src, /allowLocalModels = true/);
  assert.match(src, /localModelPath/);
  assert.match(src, /6b7c523703ae26e39be4b03774966f8571c7f523/);
  assert.doesNotMatch(src, /setTimeout/);
  // frozen worker source itself is not edited by the wrapper file
  const frozen = readFileSync(new URL('../ph04/meal-analysis-worker.js', import.meta.url), 'utf8');
  assert.match(frozen, /cdn\.jsdelivr\.net\/npm\/@huggingface\/transformers@3\.8\.1/);
});

// --- v02r2 final fixes (run by name pattern; existing tests not rerun) ---
import { buildPh04Fields, detectModelCached, isPinnedModelCacheKey, MODEL_REQUIRED_FILES } from '../ph04-glue.js';
import { validateAnalysisResult } from '../ph04/meal-analysis-rules.js';
import { aiAdjustment } from '../ph04/meal-analysis-recommend.js';

test('v02r2 measured classification connects validate-register-recommend', async () => {
  // Measured stage-2 / final-check labels and scores.
  const ai = {
    genre: { value: '麺', score: 0.7489, source: 'photo_ai' },
    category: { value: '麺類', score: 0.4305, source: 'photo_ai' },
    ingredients: { value: ['野菜'], score: 0.5111, source: 'photo_ai' },
    staple_food: { value: '麺', score: 0.7531, source: 'photo_ai' },
  };
  const fields = buildPh04Fields(ai, {});
  assert.deepEqual(fields.genre, { value: '麺', score: 0.7489, source: 'photo_ai' });
  assert.deepEqual(fields.ingredients, { value: ['野菜'], score: 0.5111, source: 'photo_ai' });
  assert.deepEqual(validateAnalysisResult({ fields }), { ok: true });
  const client = mockClient({ image_id: 'photo1', meal_id: 'meal1', user_id: 'owner1', result: { photo_location: { lat: 1 } } });
  const a = createMealAnalysisAdapter({ client, getOwner: () => 'owner1' });
  assert.equal(await a.linkResult({ job, result: { fields } }), true);
  assert.equal(client.row.result.ph04.fields.genre.value, '麺');
  const meals = Array.from({ length: 10 }, () => ({ judged: true, genres: ['麺'], categories: ['麺類'] }));
  assert.equal(aiAdjustment({ recentEstimatedMeals: meals, candidate: { tags: ['麺'] } }), -2);
});

test('v02r2 cache detection matches actual local and remote keys, all files required', async () => {
  const rev = '6b7c523703ae26e39be4b03774966f8571c7f523';
  const localKeys = MODEL_REQUIRED_FILES.map(f => ({ url: `http://127.0.0.1:8080/ph04-assets/model/Xenova/clip-vit-base-patch32/${f}` }));
  const remoteKeys = MODEL_REQUIRED_FILES.map(f => ({ url: `https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/${rev}/${f}` }));
  const storage = keys => ({ async open(name) { assert.equal(name, 'transformers-cache'); return { async keys() { return keys; } }; } });
  assert.equal(await detectModelCached(storage(localKeys)), true);
  assert.equal(await detectModelCached(storage(remoteKeys)), true);
  assert.equal(await detectModelCached(storage(localKeys.slice(1))), false); // partial: no silent refetch signal
  assert.equal(isPinnedModelCacheKey(`https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/model_quantized.onnx`), null);
});

test('v02r2 confirmed dimension excluded from AI supply aggregation', async () => {
  const client = {
    async fresh() { return { user: { id: 'owner1' }, access_token: 'x' }; },
    async send(path) {
      if (path.startsWith('/rest/v1/meals?')) return [
        { id: 'm1', eaten_at: '2026-12-28', meal_details: [{ confirmed_values: { genre: '米' } }] },
        { id: 'm2', eaten_at: '2026-12-27', meal_details: [{ confirmed_values: { genre: '米', category: '丼' } }] },
      ];
      if (path.startsWith('/rest/v1/meal_analysis?')) return [
        { image_id: 'i1', meal_id: 'm1', result: { ph04: { fields: { genre: { value: '麺' }, category: { value: '麺類' } } } } },
        { image_id: 'i2', meal_id: 'm2', result: { ph04: { fields: { genre: { value: '麺' }, category: { value: '麺類' } } } } },
      ];
      throw Error('unexpected ' + path);
    },
  };
  const { meals } = await loadAiRecentEstimated({ client, getOwner: () => 'owner1' });
  assert.deepEqual(meals[0], { judged: true, genres: [], categories: ['麺類'] });
  assert.deepEqual(meals[1], { judged: false, genres: [], categories: [] });
});

test('v02r2 RPC candidate ownership-first and uniform refusal (static)', () => {
  const sql = readFileSync(new URL('../../out/20261228_PH04_REGISTER_RPC_CANDIDATE_ANKO_v03.sql', import.meta.url), 'utf8');
  assert.ok(sql.indexOf('from public.meal_images') < sql.indexOf('from public.meal_analysis'));
  assert.doesNotMatch(sql, /'row_conflict'/);
  assert.match(sql, /set search_path = pg_catalog, public, pg_temp/);
  assert.match(sql, /revoke all on function public\.register_ph04_analysis/);
});


test('stage1 supply is disabled without any client or consent access', async () => {
  const supply = await aiSupplyForRecommend({ client: { async fresh() { throw Error('must not be called'); } }, getOwner: () => { throw Error('must not be called'); } });
  assert.deepEqual(supply, { ai_recent_estimated: [], ai_tendency_failed: false });
});
