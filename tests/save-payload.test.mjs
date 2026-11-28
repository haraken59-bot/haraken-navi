import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {projectCandidate, projectMetadata, buildHidakaSummary, metadataSize, assertMetadataSize, utf8ByteLength, estimateJsonbTextLength, METADATA_MAX_UTF8_BYTES, METADATA_MAX_ESTIMATED_JSONB_CHARS} from '../save-payload.js';
import {saveMealRecoverably, verifyExistingRecord, pgRealVerdict} from '../meal-save-recovery.js';
import {MealClient} from '../meal-client.js';

const OWNER = '11111111-1111-4111-8111-111111111111';
const MEAL_ID = '22222222-2222-4222-8222-222222222222';
const STORE_ID = '33333333-3333-4333-8333-333333333333';
const PHOTO_ID = '44444444-4444-4444-8444-444444444444';
const FINGERPRINT = 'a'.repeat(64);

// Real hidakaContext() output shape (hidaka-context.js).
function fatContext() {
  const order = (at, satisfaction, items) => ({
    ordered_at: at, total_amount: 2500, skewer_count: 5,
    feedback: {satisfaction}, satisfaction,
    items, proposed_items: items, actual_items: items,
    removed_items: [], manual_items: [], skewers: items, snacks: [], drinks: [],
  });
  const skewer = {menu_id: 'm1', name: 'ししとう串', category: 'skewer', quantity: 1};
  const orders = [order('2026-11-20T10:00:00.000Z', 5, [skewer]), order('2026-11-13T10:00:00.000Z', 4, [skewer])];
  return {
    store: {id: STORE_ID, name: 'やきとり ひだか', area: '西新'},
    recent_orders: orders,
    order_summary: {
      frequent_actual_items: Array.from({length: 15}, (_, i) => ({item_key: 'm' + i, name: '品目' + i, order_count: 15 - i})),
      frequent_removed_items: [], frequent_manual_items: [],
      skewer_trend: {sample_count: 5, min: 5, max: 5, average: 5},
      high_satisfaction_orders: orders, low_satisfaction_orders: [], sample_count: 2,
    },
    shochu_status: {has_keep: true, bottles: [{brand: '黒霧島', remaining_percent: 40, status: 'active'}], fixed_charge: null},
    history_source: 'direct_records_preferred', menu_source: 'db',
    generated_at: '2026-11-27T07:00:00.000Z', snapshot_at: '2026-11-27T07:00:00.000Z', limitations: [],
  };
}
function fatCandidate() {
  return {
    id: 'hidaka', store_id: STORE_ID, name: 'やきとり ひだか', dish: 'ししとう串・ねぎま',
    kind: 'store', mode: 'drink', app: 'hidaka', tags: ['焼き鳥', '飲み'], price: 2500,
    source: '日高オーダーの保存済み履歴', satisfaction: 4.5, observed_at: '2026-11-27T07:00:00.000Z',
    confidence: '確定注文優先（メニューは保存時点）', latitude: 33.58, longitude: 130.35,
    score: {total: 90}, weights: {a: 1}, hidaka_context: fatContext(), bottles: [{brand: '黒霧島'}],
  };
}
function otherCandidate() {
  return {id: 'store:abc', store_id: STORE_ID, name: '別の店', kind: 'store', source_kind: 'both', sources: ['osm', 'hotpepper'], source_details: {osm: {fetched_at: 't', url: 'u'}}};
}
function fatMetadata() {
  const c = fatCandidate();
  return {
    version: 1, is_test: true, exclude_from_learning: true, decision_id: 'd1',
    first_recommendation: c, presented_candidates: [c, otherCandidate()],
    initial_choice: c, latest_choice: c, fallback: otherCandidate(),
    transitions: [{type: 'selected', at: '2026-11-27T07:01:00.000Z', candidate: c}],
    change_reason: '',
  };
}
// buildMeal-shaped journal meal (meal-record.js + emptyClassification):
// classification defaults, confirmed_values/field_provenance populated.
function journalMeal() {
  const confirmed = {eaten_at: '2026-11-27T07:41:00.000Z', store_id: STORE_ID, dish_name: 'NAVI15Bテスト', satisfaction: 4, genre: '焼き鳥'};
  return {
    id: MEAL_ID, record_version: 2, eaten_at: confirmed.eaten_at, meal_period: 'dinner',
    category: '不明', genre: '焼き鳥', staple_food: '不明', ingredients: [], cooking_methods: [],
    volume_visual: '不明', vegetable_level: '不明', drink_status: '不明', drink_type: '', tags: [],
    review_status: '手動修正', ai_confidence: null,
    store_id: STORE_ID, unlinked_store_name: null, area: null, dish_name: 'NAVI15Bテスト',
    amount_jpy: null, satisfaction: 4, comment: null,
    source_type: 'manual', source_reference: 'haraken-navi',
    confirmed_values: {...confirmed},
    field_provenance: {
      ...Object.fromEntries(Object.keys(confirmed).map(k => [k, {state: 'confirmed', origin: 'user', confidence: null}])),
      meal_period: {state: 'estimated', origin: 'time_rule', confidence: null},
    },
    created_at: '2026-11-27T07:42:00.000Z', images: [], analysis: [],
    navi_metadata: fatMetadata(),
  };
}
// Stored form per the confirmed DB schema, with DB-side defaults applied.
function mealFieldsFromMeal(meal) {
  return {
    eaten_at: meal.eaten_at, meal_period: meal.meal_period, category: meal.category,
    genre: meal.genre, staple_food: meal.staple_food, volume_visual: meal.volume_visual,
    vegetable_level: meal.vegetable_level ?? '不明', drink_status: meal.drink_status,
    drink_type: meal.drink_type ?? '', review_status: meal.review_status,
    ai_confidence: meal.ai_confidence == null ? null : Math.fround(meal.ai_confidence),
  };
}
function detailsFromMeal(meal) {
  return {
    meal_id: meal.id, user_id: OWNER, store_id: meal.store_id, unlinked_store_name: meal.unlinked_store_name,
    dish_name: meal.dish_name, amount_jpy: meal.amount_jpy, satisfaction: meal.satisfaction,
    comment: meal.comment, source_type: meal.source_type ?? 'past_photo', source_reference: meal.source_reference,
    confirmed_values: meal.confirmed_values, field_provenance: meal.field_provenance,
    payload_hash: 'db-side', area: meal.area,
  };
}
function imagesFromMeal(meal) {
  return (meal.images || []).map(i => ({id: i.id, meal_id: meal.id, user_id: OWNER, fingerprint: i.fingerprint, file_name: i.file_name, taken_at: i.taken_at, date_source: i.date_source, thumbnail: i.thumbnail ?? null}));
}
const dedup = xs => [...new Set(xs || [])];
function storedRecord(meal) {
  return {
    userId: OWNER, mealFields: mealFieldsFromMeal(meal), metadata: meal.navi_metadata, details: detailsFromMeal(meal), images: imagesFromMeal(meal),
    ingredients: dedup(meal.ingredients), cookingMethods: dedup(meal.cooking_methods), tags: dedup(meal.tags),
    analysis: (meal.analysis || []).map(a => ({image_id: a.image_id, result: a})),
  };
}
function photoRow() {
  return {id: PHOTO_ID, fingerprint: FINGERPRINT, name: 'photo.jpg', taken_at: '2026-11-27T07:40:00.000Z', date_source: 'EXIF', file: {size: 1000, type: 'image/jpeg'}, original_info: {width: 100, height: 100, size: 1000, type: 'image/jpeg'}};
}
function photoMeal() {
  const meal = journalMeal();
  const p = photoRow();
  meal.images = [{id: p.id, fingerprint: p.fingerprint, file_name: p.name, taken_at: p.taken_at, date_source: p.date_source, thumbnail: null}];
  // buildMeal derives a non-empty analysis from photos.
  meal.analysis = [{image_id: p.id, photo_location: null, file_info: {name: p.name, size: 1000, type: 'image/jpeg'}}];
  return meal;
}

// --- Projection / summary (unchanged from v02) ---
test('projection replaces hidaka_context with a summary built from the real field paths', () => {
  const out = projectMetadata(fatMetadata());
  const json = JSON.stringify(out);
  assert.ok(!json.includes('hidaka_context'));
  assert.ok(!json.includes('recent_orders'));
  for (const slot of ['first_recommendation', 'initial_choice', 'latest_choice']) {
    const s = out[slot].hidaka_summary;
    assert.equal(s.store.id, STORE_ID);
    assert.equal(s.recent_order_count, 2);
    assert.equal(s.average_satisfaction, 4.5);
    assert.equal(s.frequent_actual_items.length, 10);
    assert.deepEqual(s.frequent_actual_items[0], {name: '品目0', order_count: 15});
    assert.deepEqual(s.bottles, [{name: '黒霧島', remaining_percent: 40, status: 'active'}]);
    assert.equal(out[slot].score, undefined);
  }
  assert.equal(out.version, 1);
});
test('projection is idempotent', () => {
  const once = projectMetadata(fatMetadata());
  assert.equal(JSON.stringify(projectMetadata(once)), JSON.stringify(once));
  const slim = {id: 'x', name: 'n', hidaka_summary: {store: {id: STORE_ID, name: 's'}}};
  assert.deepEqual(projectCandidate(slim), slim);
});

// --- Size gates (unchanged from v02) ---
test('byte gate boundary at 80,000 UTF-8 bytes', () => {
  const base = {version: 1, pad: ''};
  const baseBytes = utf8ByteLength(JSON.stringify(base));
  for (const [target, ok] of [[79_999, true], [80_000, true], [80_001, false]]) {
    const meta = {version: 1, pad: 'a'.repeat(target - baseBytes)};
    assert.equal(metadataSize(meta).bytes, target);
    if (ok) assert.doesNotThrow(() => assertMetadataSize(meta));
    else assert.throws(() => assertMetadataSize(meta), e => e.reason === 'metadata_too_large_client');
  }
});
test('jsonb estimate gate: many small keys and exponent expansion', () => {
  const meta = {version: 1};
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  for (let i = 0; i < 9800; i++) meta[letters[i % 26] + letters[(i / 26 | 0) % 26] + letters[(i / 676 | 0) % 26]] = 0;
  const size = metadataSize(meta);
  assert.ok(size.bytes <= METADATA_MAX_UTF8_BYTES && size.estimatedJsonbChars > METADATA_MAX_ESTIMATED_JSONB_CHARS);
  assert.throws(() => assertMetadataSize(meta), e => e.reason === 'metadata_too_large_client');
  const exp = {version: 1, vals: Array.from({length: 14_000}, () => 1e-7)};
  const json = JSON.stringify(exp);
  let seps = 0;
  for (const ch of json) if (ch === ':' || ch === ',') seps++;
  assert.ok(json.length + seps <= METADATA_MAX_ESTIMATED_JSONB_CHARS);
  assert.ok(estimateJsonbTextLength(json) > METADATA_MAX_ESTIMATED_JSONB_CHARS);
  assert.throws(() => assertMetadataSize(exp), e => e.reason === 'metadata_too_large_client');
  assert.doesNotThrow(() => assertMetadataSize({version: 1, pad: 'あ'.repeat(20_000)}));
});

// --- Select-column guard: only columns from the confirmed schema ---
test('savedMealRecord selects only confirmed columns, from the right tables', () => {
  const src = readFileSync(new URL('../meal-client.js', import.meta.url), 'utf8');
  const m = /SAVED_MEAL_SELECT='([^']+)'/.exec(src);
  assert.ok(m, 'select string found');
  const select = m[1];
  const mealsCols = ['id', 'user_id', 'eaten_at', 'meal_period', 'category', 'genre', 'staple_food', 'volume_visual', 'vegetable_level', 'drink_status', 'drink_type', 'review_status', 'ai_confidence', 'created_at', 'revision', 'updated_at', 'navi_metadata'];
  const detailsCols = ['meal_id', 'user_id', 'store_id', 'unlinked_store_name', 'dish_name', 'amount_jpy', 'satisfaction', 'comment', 'source_type', 'source_reference', 'confirmed_values', 'field_provenance', 'payload_hash', 'created_at', 'area'];
  const imagesCols = ['id', 'meal_id', 'user_id', 'fingerprint', 'file_name', 'taken_at', 'date_source', 'thumbnail'];
  const top = select.split(',meal_details(')[0].split(',');
  for (const c of top) assert.ok(mealsCols.includes(c), `meals column ${c}`);
  const details = /meal_details\(([^)]+)\)/.exec(select)[1].split(',');
  for (const c of details) assert.ok(detailsCols.includes(c), `meal_details column ${c}`);
  assert.ok(!details.includes('eaten_at') && !details.includes('genre'));
  const images = /meal_images\(([^)]+)\)/.exec(select)[1].split(',');
  for (const c of images) assert.ok(imagesCols.includes(c), `meal_images column ${c}`);
  for (const [table, cols] of [['meal_ingredients', ['meal_id', 'user_id', 'value']], ['meal_cooking_methods', ['meal_id', 'user_id', 'value']], ['meal_tags', ['meal_id', 'user_id', 'value']], ['meal_analysis', ['image_id', 'meal_id', 'user_id', 'result']]]) {
    const got = new RegExp(table + '\\(([^)]+)\\)').exec(select)[1].split(',');
    assert.deepEqual([...got].sort(), [...cols].sort(), table);
  }
});

// --- mealRpc classification (unchanged) ---
function rpcClient(body, status = 400) {
  const client = Object.create(MealClient.prototype);
  client.config = {url: 'https://example.invalid', publishableKey: 'k'};
  client.fresh = async () => ({user: {id: OWNER}, access_token: 't'});
  client.request = async () => ({ok: status < 300, status, json: async () => body});
  return client;
}
test('mealRpc classification: 4xx only, 5xx never a rejection', async () => {
  await assert.rejects(rpcClient({code: 'P0001', message: 'Metadata too large'}).mealRpc('save_navi_meal', {meal: {}}, OWNER),
    e => e.saveRejected === true && e.reason === 'metadata_too_large' && e.httpStatus === 400);
  await assert.rejects(rpcClient({code: 'P0001', message: 'Existing record differs; retry unchanged content'}).mealRpc('save_navi_meal', {meal: {}}, OWNER),
    e => e.saveRejected === true && e.reason === 'existing_record_differs');
  await assert.rejects(rpcClient({code: 'P0001', message: 'Metadata too large'}, 500).mealRpc('save_navi_meal', {meal: {}}, OWNER),
    e => e.saveRejected === undefined && e.httpStatus === 500);
  await assert.rejects(rpcClient({code: 'P0001', message: 'Deleted meal identity'}).mealRpc('save_navi_meal', {meal: {}}, OWNER),
    e => e.saveRejected === true && e.reason === 'deleted_meal_identity');
});

// --- savedMealRecord response-shape validation ---
function recordClient(rows) {
  const client = Object.create(MealClient.prototype);
  client.config = {url: 'https://example.invalid', publishableKey: 'k'};
  client.fresh = async () => ({user: {id: OWNER}, access_token: 't'});
  client.session = () => ({user: {id: OWNER}});
  client.send = async () => rows;
  return client;
}
function restRow(meal) {
  const valueRows = xs => dedup(xs).map(value => ({meal_id: meal.id, user_id: OWNER, value}));
  return {
    id: meal.id, user_id: OWNER, ...mealFieldsFromMeal(meal), navi_metadata: meal.navi_metadata,
    meal_details: [detailsFromMeal(meal)], meal_images: imagesFromMeal(meal),
    meal_ingredients: valueRows(meal.ingredients), meal_cooking_methods: valueRows(meal.cooking_methods), meal_tags: valueRows(meal.tags),
    meal_analysis: (meal.analysis || []).map(a => ({image_id: a.image_id, meal_id: meal.id, user_id: OWNER, result: a})),
  };
}
test('savedMealRecord validates the response shape strictly', async () => {
  const meal = journalMeal();
  const ok = await recordClient([restRow(meal)]).savedMealRecord(MEAL_ID, OWNER);
  assert.equal(ok.details.dish_name, 'NAVI15Bテスト');
  assert.deepEqual(ok.images, []);
  assert.equal(await recordClient([]).savedMealRecord(MEAL_ID, OWNER), null);
  const two = restRow(meal); two.meal_details = [detailsFromMeal(meal), detailsFromMeal(meal)];
  await assert.rejects(recordClient([two]).savedMealRecord(MEAL_ID, OWNER), /確認できません/);
  const none = restRow(meal); none.meal_details = [];
  await assert.rejects(recordClient([none]).savedMealRecord(MEAL_ID, OWNER), /確認できません/);
  const bad = restRow(meal); bad.meal_images = null;
  await assert.rejects(recordClient([bad]).savedMealRecord(MEAL_ID, OWNER), /確認できません/);
  // a required top-level key missing from the raw response is not filled in
  const noGenre = restRow(meal); delete noGenre.genre;
  await assert.rejects(recordClient([noGenre]).savedMealRecord(MEAL_ID, OWNER), /確認できません/);
  // an analysis row without its result key is malformed
  const pm = photoMeal(); const noResult = restRow(pm); delete noResult.meal_analysis[0].result;
  await assert.rejects(recordClient([noResult]).savedMealRecord(MEAL_ID, OWNER), /確認できません/);
  // a value row belonging to another owner is malformed
  const pm2 = {...journalMeal(), ingredients: ['ねぎ']}; const wrongOwner = restRow(pm2); wrongOwner.meal_ingredients[0].user_id = '99999999-9999-4999-8999-999999999999';
  await assert.rejects(recordClient([wrongOwner]).savedMealRecord(MEAL_ID, OWNER), /確認できません/);
});

// --- Recovery flows with a schema-faithful mock ---
function memoryJournal(entry = null) {
  return {
    entry,
    async read() { return this.entry; },
    async begin(owner, meal, photos) { this.entry = {owner, meal, photos}; return this.entry; },
    async clear(owner, id) { if (this.entry?.meal.id === id) this.entry = null; },
    async recordError(owner, id, info) { if (this.entry?.meal.id === id) this.entry = {...this.entry, last_error: info}; return true; },
  };
}
// The mock RPC stores the wire meal in the confirmed schema shape and
// returns its uuid as a string, like save_navi_meal does.
function stubClient({recordOverride, readError = null, rpcError = null, rpcResult, storeTamper = null} = {}) {
  const calls = {rpc: [], uploads: 0};
  let stored = null;
  return {
    calls,
    session: () => ({user: {id: OWNER}}),
    fresh: async () => ({user: {id: OWNER}}),
    duplicatePhotoMeals: async () => [],
    uploadOriginal: async () => { calls.uploads++; },
    mealRpc: async (name, args) => {
      calls.rpc.push(args);
      if (rpcError) throw rpcError;
      const wire = args.meal;
      stored = storedRecord(wire);
      if (storeTamper) stored = storeTamper(stored);
      return rpcResult !== undefined ? rpcResult : wire.id;
    },
    savedMealRecord: async () => {
      if (readError) throw readError;
      if (recordOverride !== undefined) return recordOverride;
      return stored;
    },
  };
}
const baseArgs = journal => ({journal, owner: OWNER, isCurrent: () => true, approveRetry: async () => true});

test('normal fresh save: RPC uuid, read-back verification, journal clear', async () => {
  const journal = memoryJournal(null);
  const client = stubClient();
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []});
  assert.equal(result.alreadySaved, false);
  assert.equal(journal.entry, null);
});
test('RPC uuid responses: mismatch, missing and malformed all stop safely', async () => {
  for (const rpcResult of ['99999999-9999-4999-8999-999999999999', null, 'not-a-uuid', 42]) {
    const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
    const client = stubClient({rpcResult});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
  }
});
test('T12: retry of a fat journal entry sends a slimmed payload, same id, journal untouched', async () => {
  const meal = journalMeal();
  const snapshot = JSON.stringify(meal);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = stubClient();
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []});
  assert.equal(result.recovered, true);
  const sent = client.calls.rpc[0].meal;
  assert.equal(sent.id, MEAL_ID);
  assert.ok(!JSON.stringify(sent.navi_metadata).includes('recent_orders'));
  assert.equal(journal.entry, null);
  assert.equal(JSON.stringify(meal), snapshot);
});
test('existing row accepted in both formats; any differing field is unverified', async () => {
  const meal = journalMeal();
  const slimStored = storedRecord({...meal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  const fatStored = storedRecord({...meal, navi_metadata: {...meal.navi_metadata, original_photos: []}});
  for (const record of [slimStored, fatStored]) {
    const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
    const client = stubClient({recordOverride: record});
    const r = await saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []});
    assert.equal(r.alreadySaved, true);
    assert.equal(client.calls.rpc.length, 0);
    assert.equal(journal.entry, null);
  }
  const variants = [
    s => { s.details.dish_name = '別の料理'; },
    s => { s.details.amount_jpy = 999; },
    s => { s.mealFields.genre = '中華'; },
    s => { s.mealFields.review_status = '未確認'; },
    s => { s.details.confirmed_values = {...s.details.confirmed_values, genre: '中華'}; },
    s => { delete s.details.dish_name; },
    s => { s.details = null; },
  ];
  for (const mutate of variants) {
    const record = storedRecord({...journalMeal(), navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
    mutate(record);
    const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
    const client = stubClient({recordOverride: record});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.equal(client.calls.rpc.length, 0);
    assert.ok(journal.entry);
  }
});
test('strict string comparison: numeric-looking dish names are not coerced', () => {
  const meal = {...journalMeal(), dish_name: '01', photos: []};
  meal.confirmed_values = {...meal.confirmed_values, dish_name: '01'};
  const good = storedRecord({...meal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  assert.equal(verifyExistingRecord(good, meal, OWNER), true);
  const bad = storedRecord({...meal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  bad.details.dish_name = '1';
  bad.details.confirmed_values = {...bad.details.confirmed_values, dish_name: '1'};
  assert.equal(verifyExistingRecord(bad, meal, OWNER), false);
});
test('DB-side defaults are accounted for (vegetable_level, drink_type, source_type)', () => {
  const meal = {...journalMeal(), photos: []};
  delete meal.vegetable_level;
  meal.drink_type = null;
  delete meal.source_type;
  const record = storedRecord({...journalMeal(), navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  record.mealFields.vegetable_level = '不明';
  record.mealFields.drink_type = '';
  record.details.source_type = 'past_photo';
  assert.equal(verifyExistingRecord(record, meal, OWNER), true);
});
const PHOTO_META = () => ({...projectMetadata(fatMetadata()), original_photos: [{image_id: PHOTO_ID, path: `${OWNER}/${MEAL_ID}/${PHOTO_ID}_${FINGERPRINT}.jpg`, width: 100, height: 100, size: 1000, type: 'image/jpeg', sha256: FINGERPRINT}]});
test('photo rows and analysis are matched in full (id, fingerprint, thumbnail, result)', () => {
  const meal = photoMeal();
  const record = storedRecord({...meal, navi_metadata: PHOTO_META()});
  assert.equal(verifyExistingRecord(record, {...meal, photos: [photoRow()]}, OWNER), true);
  const wrongId = storedRecord({...meal, navi_metadata: PHOTO_META()});
  wrongId.images = [{...wrongId.images[0], id: '55555555-5555-4555-8555-555555555555'}];
  assert.equal(verifyExistingRecord(wrongId, {...meal, photos: [photoRow()]}, OWNER), false);
  const wrongFp = storedRecord({...meal, navi_metadata: PHOTO_META()});
  wrongFp.images = [{...wrongFp.images[0], fingerprint: 'b'.repeat(64)}];
  assert.equal(verifyExistingRecord(wrongFp, {...meal, photos: [photoRow()]}, OWNER), false);
  const wrongThumb = storedRecord({...meal, navi_metadata: PHOTO_META()});
  wrongThumb.images = [{...wrongThumb.images[0], thumbnail: 'data:image/jpeg;base64,XXXX'}];
  assert.equal(verifyExistingRecord(wrongThumb, {...meal, photos: [photoRow()]}, OWNER), false);
  const wrongAnalysis = storedRecord({...meal, navi_metadata: PHOTO_META()});
  wrongAnalysis.analysis = [{image_id: PHOTO_ID, result: {...meal.analysis[0], photo_location: {lat: 1}}}];
  assert.equal(verifyExistingRecord(wrongAnalysis, {...meal, photos: [photoRow()]}, OWNER), false);
  const missingAnalysis = storedRecord({...meal, navi_metadata: PHOTO_META()});
  missingAnalysis.analysis = [];
  assert.equal(verifyExistingRecord(missingAnalysis, {...meal, photos: [photoRow()]}, OWNER), false);
  const extraAnalysis = storedRecord({...meal, navi_metadata: PHOTO_META()});
  extraAnalysis.analysis = [...extraAnalysis.analysis, {image_id: '55555555-5555-4555-8555-555555555555', result: {image_id: '55555555-5555-4555-8555-555555555555'}}];
  assert.equal(verifyExistingRecord(extraAnalysis, {...meal, photos: [photoRow()]}, OWNER), false);
  const dupImages = {...meal, images: [meal.images[0], meal.images[0]], analysis: meal.analysis};
  assert.equal(verifyExistingRecord(record, {...dupImages, photos: [photoRow()]}, OWNER), false);
});
test('NULL taken_at is compared strictly; a missing key is not NULL', () => {
  const meal = photoMeal();
  meal.images = [{...meal.images[0], taken_at: null}];
  const record = storedRecord({...meal, navi_metadata: PHOTO_META()});
  assert.equal(verifyExistingRecord(record, {...meal, photos: [photoRow()]}, OWNER), true);
  const missing = storedRecord({...meal, navi_metadata: PHOTO_META()});
  delete missing.images[0].taken_at;
  assert.equal(verifyExistingRecord(missing, {...meal, photos: [photoRow()]}, OWNER), false);
});
test('ingredients / cooking_methods / tags are compared as deduplicated sets', () => {
  const meal = {...journalMeal(), ingredients: ['ねぎ', 'ねぎ', '豆腐'], cooking_methods: ['焼く'], tags: [], photos: []};
  const record = storedRecord({...meal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  assert.deepEqual(record.ingredients, ['ねぎ', '豆腐']);
  assert.equal(verifyExistingRecord(record, meal, OWNER), true);
  const extra = storedRecord({...journalMeal(), navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  extra.tags = ['余分'];
  assert.equal(verifyExistingRecord(extra, {...journalMeal(), photos: []}, OWNER), false);
});
test('ai_confidence: only an identifying rendering matches; the measured 6-digit renderings are ambiguous', () => {
  // Full-precision forms identify the stored float4 exactly.
  assert.equal(pgRealVerdict(Math.fround(0.123456789), 0.123456789), 'match');
  assert.equal(pgRealVerdict(Math.fround(0.1), 0.1), 'match');
  assert.equal(pgRealVerdict(0, 0), 'match');
  // The measured PostgreSQL outputs (input -> JSON output) are 6-digit
  // renderings: every float4 in the same bucket — adjacent float4 values
  // included — renders to the same number, so a different stored float4
  // cannot be excluded. Until the REST rendering is confirmed these are
  // ambiguous and must not clear the journal.
  const measured = [[0.1, 0.1], [0.7, 0.7], [0.123456789, 0.123457], [0.99999999, 1], [0.0000001, 1e-7]];
  for (const [input, output] of measured) assert.equal(pgRealVerdict(output, input), 'ambiguous', `${input} -> ${output}`);
  // Boundary: a confidence of exactly 1 renders as "1", a bucket shared
  // with the adjacent float4 below 1, so it is ambiguous as well.
  assert.equal(pgRealVerdict(1, 1), 'ambiguous');
  // Genuinely different values, wrong types and out-of-range values mismatch.
  assert.equal(pgRealVerdict(0.2, 0.1), 'mismatch');
  assert.equal(pgRealVerdict('0.1', 0.1), 'mismatch');
  assert.equal(pgRealVerdict(1.5, 1.5), 'mismatch');
  assert.equal(pgRealVerdict(null, 0.1), 'mismatch');
  // verifyExistingRecord follows the verdict: ambiguous keeps the journal.
  const ambiguousMeal = {...journalMeal(), ai_confidence: 0.123456789, photos: []};
  const ambiguousRecord = storedRecord({...ambiguousMeal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  ambiguousRecord.mealFields.ai_confidence = 0.123457;
  assert.equal(verifyExistingRecord(ambiguousRecord, ambiguousMeal, OWNER), false);
  const exactMeal = {...journalMeal(), ai_confidence: 0.123456789, photos: []};
  const exactRecord = storedRecord({...exactMeal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  exactRecord.mealFields.ai_confidence = Math.fround(0.123456789);
  // v07: while the journal value is non-NULL, automatic matching is
  // suspended even for an exactly identifying stored value, because
  // an intermediate-precision REST rendering cannot be fully
  // excluded. pgRealVerdict itself is unchanged (see above).
  assert.equal(verifyExistingRecord(exactRecord, exactMeal, OWNER), false);
  // the same suspension covers the value 0, which v06 could identify
  { const meal = {...journalMeal(), ai_confidence: 0, photos: []}; const r = storedRecord({...meal, navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}}); r.mealFields.ai_confidence = 0; assert.equal(verifyExistingRecord(r, meal, OWNER), false); }
  const base = () => storedRecord({...journalMeal(), navi_metadata: {...projectMetadata(fatMetadata()), original_photos: []}});
  // a genuinely different number is rejected
  { const meal = {...journalMeal(), ai_confidence: 0.1, photos: []}; const r = base(); r.mealFields.ai_confidence = 0.2; assert.equal(verifyExistingRecord(r, meal, OWNER), false); }
  // NULL in the journal requires NULL stored; a stored number is rejected
  { const meal = {...journalMeal(), photos: []}; const r = base(); r.mealFields.ai_confidence = 0; assert.equal(verifyExistingRecord(r, meal, OWNER), false); }
  // a missing key is distinguished from NULL
  { const meal = {...journalMeal(), photos: []}; const r = base(); delete r.mealFields.ai_confidence; assert.equal(verifyExistingRecord(r, meal, OWNER), false); }
  // an out-of-range journal value is rejected even when stored identically
  { const meal = {...journalMeal(), ai_confidence: 1.5, photos: []}; const r = base(); r.mealFields.ai_confidence = 1.5; assert.equal(verifyExistingRecord(r, meal, OWNER), false); }
});
test('the saved record must belong to the owner: parent row, record and session agree', async () => {
  const meal = journalMeal();
  const row = restRow(meal); row.user_id = '99999999-9999-4999-8999-999999999999';
  await assert.rejects(recordClient([row]).savedMealRecord(MEAL_ID, OWNER));
  const missing = restRow(meal); delete missing.user_id;
  await assert.rejects(recordClient([missing]).savedMealRecord(MEAL_ID, OWNER));
  const record = storedRecord(meal);
  record.userId = '99999999-9999-4999-8999-999999999999';
  assert.equal(verifyExistingRecord(record, {...meal, photos: []}, OWNER), false);
});
test('RPC success but read-back failure or tampered store: journal kept, no resend', async () => {
  {
    const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
    const client = stubClient();
    let first = true;
    client.savedMealRecord = async () => { if (first) { first = false; return null; } throw Error('REST down'); };
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.equal(client.calls.rpc.length, 1);
    assert.ok(journal.entry);
    assert.equal(journal.entry.last_error.kind, 'unverified');
  }
  {
    const journal = memoryJournal(null);
    const client = stubClient({storeTamper: s => ({...s, details: {...s.details, dish_name: '別の料理'}})});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
  }
});
test('T21: rejection and unknown failures keep the journal with code and status', async () => {
  const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
  const rpcError = Object.assign(Error('拒否'), {saveRejected: true, reason: 'metadata_too_large', code: 'P0001', httpStatus: 400});
  const client = stubClient({rpcError});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveRejected === true);
  assert.equal(journal.entry.last_error.kind, 'rejected');
  assert.equal(journal.entry.last_error.code, 'P0001');
  assert.equal(journal.entry.last_error.http_status, 400);
  const j2 = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
  const c2 = stubClient({rpcError: Error('timeout')});
  await assert.rejects(saveMealRecoverably({...baseArgs(j2), client: c2, meal: journalMeal(), photos: []}));
  assert.equal(j2.entry.last_error.kind, 'unknown');
});
test('read failure during the exists check keeps the journal without a resend', async () => {
  const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
  const client = stubClient({readError: Error('REST 500')});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
  assert.equal(client.calls.rpc.length, 0);
  assert.ok(journal.entry);
});
test('T22: oversize metadata with a photo stops before any upload or RPC call', async () => {
  const meal = journalMeal();
  meal.navi_metadata = {...meal.navi_metadata, pad: 'a'.repeat(90_000)};
  const journal = memoryJournal(null);
  const client = stubClient();
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: [photoRow()]}), e => e.reason === 'metadata_too_large_client');
  assert.equal(client.calls.uploads, 0);
  assert.equal(client.calls.rpc.length, 0);
  assert.ok(journal.entry);
});

test('photo saves complete end to end: one photo and several photos', async () => {
  // one photo
  {
    const meal = photoMeal();
    const journal = memoryJournal(null);
    const client = stubClient();
    const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: [photoRow()]});
    assert.equal(result.alreadySaved, false);
    assert.equal(client.calls.uploads, 1);
    assert.equal(journal.entry, null);
  }
  // two photos
  {
    const meal = photoMeal();
    const p2 = {...photoRow(), id: '66666666-6666-4666-8666-666666666666', fingerprint: 'c'.repeat(64), name: 'photo2.jpg'};
    meal.images = [meal.images[0], {id: p2.id, fingerprint: p2.fingerprint, file_name: p2.name, taken_at: p2.taken_at, date_source: p2.date_source, thumbnail: null}];
    meal.analysis = [meal.analysis[0], {image_id: p2.id, photo_location: null, file_info: {name: p2.name, size: 1000, type: 'image/jpeg'}}];
    const journal = memoryJournal(null);
    const client = stubClient();
    const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: [photoRow(), p2]});
    assert.equal(result.alreadySaved, false);
    assert.equal(client.calls.uploads, 2);
    assert.equal(journal.entry, null);
  }
});
test('photo journal recovery: stored record accepted; absent record resent once with the same id', async () => {
  const meal = photoMeal();
  // already stored -> accepted without a resend
  {
    const journal = memoryJournal({owner: OWNER, meal: photoMeal(), photos: [photoRow()]});
    const client = stubClient({recordOverride: storedRecord({...meal, navi_metadata: PHOTO_META()})});
    const r = await saveMealRecoverably({...baseArgs(journal), client, meal: photoMeal(), photos: [photoRow()]});
    assert.equal(r.alreadySaved, true);
    assert.equal(client.calls.rpc.length, 0);
    assert.equal(journal.entry, null);
  }
  // absent -> resent with the same id, then verified and cleared
  {
    const journal = memoryJournal({owner: OWNER, meal: photoMeal(), photos: [photoRow()]});
    const client = stubClient();
    const r = await saveMealRecoverably({...baseArgs(journal), client, meal: photoMeal(), photos: [photoRow()]});
    assert.equal(r.recovered, true);
    assert.equal(client.calls.rpc[0].meal.id, MEAL_ID);
    assert.equal(journal.entry, null);
  }
});
test('missing read-back function or undefined result stops safely; null means absent', async () => {
  // no savedMealRecord at all, existing entry: no RPC, journal kept
  {
    const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
    const client = stubClient();
    delete client.savedMealRecord;
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.equal(client.calls.rpc.length, 0);
    assert.ok(journal.entry);
  }
  // savedMealRecord returns undefined: treated as unverifiable, not absent
  {
    const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
    const client = stubClient();
    client.savedMealRecord = async () => undefined;
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.equal(client.calls.rpc.length, 0);
    assert.ok(journal.entry);
  }
  // fresh entry without a read-back function: the RPC runs, but the
  // journal is kept because the save cannot be verified
  {
    const journal = memoryJournal(null);
    const client = stubClient();
    delete client.savedMealRecord;
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveUnverified === true);
    assert.equal(client.calls.rpc.length, 1);
    assert.ok(journal.entry);
  }
});
test('deleted meal identity stays blocked after a restart, even with retry approval', async () => {
  const entry = {owner: OWNER, meal: journalMeal(), photos: [], last_error: {kind: 'rejected', reason: 'deleted_meal_identity', code: 'P0001', http_status: 400, message: 'x', at: '2026-11-28T00:00:00.000Z'}};
  const journal = memoryJournal(entry);
  const client = stubClient();
  let approvals = 0;
  await assert.rejects(
    saveMealRecoverably({journal, client, owner: OWNER, isCurrent: () => true, approveRetry: async () => { approvals++; return true; }, meal: journalMeal(), photos: []}),
    e => e.saveRejected === true && e.reason === 'deleted_meal_identity');
  assert.equal(client.calls.rpc.length, 0);
  assert.equal(approvals, 0);
  assert.ok(journal.entry);
  // other errors keep their normal recovery path
  const other = memoryJournal({owner: OWNER, meal: journalMeal(), photos: [], last_error: {kind: 'rejected', reason: 'metadata_too_large', code: 'P0001', http_status: 400, message: 'x', at: '2026-11-28T00:00:00.000Z'}});
  const c2 = stubClient();
  const r = await saveMealRecoverably({...baseArgs(other), client: c2, meal: journalMeal(), photos: []});
  assert.equal(r.recovered, true);
});
test('deleted meal identity: rejected once, journal kept, no new id, no clear', async () => {
  const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
  const rpcError = Object.assign(Error('この記録IDは削除済みの記録と同じため、再登録できません。'), {saveRejected: true, reason: 'deleted_meal_identity', code: 'P0001', httpStatus: 400});
  const client = stubClient({rpcError});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []}), e => e.saveRejected === true && e.reason === 'deleted_meal_identity');
  assert.equal(client.calls.rpc.length, 1);
  assert.equal(client.calls.rpc[0].meal.id, MEAL_ID);
  assert.ok(journal.entry);
  assert.equal(journal.entry.last_error.reason, 'deleted_meal_identity');
  assert.equal(journal.entry.last_error.kind, 'rejected');
});

test('hidaka summary latest order time uses visited_at and compares instants', () => {
  const ctx = fatContext();
  // visited_at only
  ctx.recent_orders = [{visited_at: '2026-11-25T10:00:00.000Z', satisfaction: 5}];
  assert.equal(buildHidakaSummary(ctx).latest_order_at, '2026-11-25T10:00:00.000Z');
  // the newest instant wins across fields, regardless of string order
  ctx.recent_orders = [
    {ordered_at: '2026-11-20T10:00:00+09:00', satisfaction: 5},
    {visited_at: '2026-11-20T02:00:00.000Z', satisfaction: 4},
  ];
  assert.equal(buildHidakaSummary(ctx).latest_order_at, '2026-11-20T02:00:00.000Z');
  // invalid and missing values are skipped; all invalid -> null
  ctx.recent_orders = [{ordered_at: 'not-a-date', satisfaction: 3}, {visited_at: null, satisfaction: 2}];
  assert.equal(buildHidakaSummary(ctx).latest_order_at, null);
});

// PostgreSQL JSONB text-length model, built from the values measured on
// production: separators are printed as ", " and ": ", numbers in plain
// decimal form, strings counted per code point with JSON escapes.
function pgNumberText(n) {
  const s = String(n);
  if (!/[eE]/.test(s)) return s;
  const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  const digits = (m[2] + (m[3] || '')).replace(/^0+/, '') || '0';
  const exp = parseInt(m[4], 10);
  let out;
  if (exp >= 0) out = digits + '0'.repeat(Math.max(0, exp - (digits.length - 1) + (m[3] ? 0 : 0)) - 0) ;
  out = exp >= 0 ? digits.padEnd(digits.length + exp - ((m[2].length - 1)), '0') : null;
  if (exp < 0) out = '0.' + '0'.repeat(-exp - 1) + digits;
  else {
    const point = m[2].length + exp;
    out = point >= digits.length ? digits + '0'.repeat(point - digits.length) : digits.slice(0, point) + '.' + digits.slice(point);
  }
  return (m[1] ? '-' : '') + out;
}
function pgTextLength(v) {
  if (v === null) return 4;
  if (typeof v === 'boolean') return v ? 4 : 5;
  if (typeof v === 'number') return pgNumberText(v).length;
  if (typeof v === 'string') {
    let n = 2;
    for (const ch of v) {
      const c = ch.codePointAt(0);
      if (ch === '"' || ch === '\\') n += 2;
      else if (c < 0x20) n += ('\b\f\n\r\t'.includes(ch) ? 2 : 6);
      else n += 1;
    }
    return n;
  }
  if (Array.isArray(v)) return 2 + v.reduce((a, x) => a + pgTextLength(x), 0) + 2 * Math.max(0, v.length - 1);
  const entries = Object.entries(v);
  return 2 + entries.reduce((a, [k, x]) => a + pgTextLength(k) + 2 + pgTextLength(x), 0) + 2 * Math.max(0, entries.length - 1);
}
test('JSONB estimate never undercuts the measured PostgreSQL lengths', () => {
  // Constructions whose production measurements are known exactly.
  const measured = [
    [{t: 'あ'.repeat(20_000)}, 20_009],
    [{t: '😀'.repeat(19_000)}, 19_009],
    [Array.from({length: 10_000}, () => 0.0000001), 110_000],
    [Array.from({length: 4_000}, () => 1e21), 96_000],
  ];
  for (const [value, expected] of measured) {
    assert.equal(pgTextLength(value), expected, 'model reproduces the measurement');
    assert.ok(estimateJsonbTextLength(JSON.stringify(value)) >= expected, 'estimate >= measured');
  }
  // Boundary lengths 99,999 / 100,000 / 100,001 via the validated model.
  for (const target of [99_999, 100_000, 100_001]) {
    const value = {pad: 'a'.repeat(target - 11)};
    assert.equal(pgTextLength(value), target);
    assert.ok(estimateJsonbTextLength(JSON.stringify(value)) >= target);
  }
  // Separator-dense payload: 9,000 short keys (production measured one
  // such payload at 97,893 characters).
  const dense = {};
  for (let i = 0; i < 9_000; i++) dense['k' + i] = 0;
  assert.ok(estimateJsonbTextLength(JSON.stringify(dense)) >= pgTextLength(dense));
  // Separators and escapes inside strings only inflate the estimate.
  for (const value of [{t: ',:,,'.repeat(3_000)}, {t: '"\\\n'.repeat(2_000)}, {t: 'x'.repeat(5_000)}]) {
    assert.ok(estimateJsonbTextLength(JSON.stringify(value)) >= pgTextLength(value));
  }
  // The gate stops a payload whose modelled JSONB length exceeds the DB cap.
  assert.throws(() => assertMetadataSize({pad: 'a'.repeat(100_001 - 11)}), e => e.reason === 'metadata_too_large_client');
});

test('v07: a non-NULL ai_confidence suspends verification — journal kept, no resend, no clear', async () => {
  const meal = {...journalMeal(), ai_confidence: 0.5};
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = stubClient();
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry); // kept
  assert.equal(client.calls.rpc.length, 1); // sent once, never resent automatically
});
test('v07: a NULL ai_confidence still verifies and clears the journal (phone recovery path)', async () => {
  const journal = memoryJournal({owner: OWNER, meal: journalMeal(), photos: []});
  const client = stubClient();
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal: journalMeal(), photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
});
