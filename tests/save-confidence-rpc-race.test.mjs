import test from 'node:test';
import assert from 'node:assert/strict';
import {saveMealRecoverably, verifyExistingRecord, float32BitsHex} from '../meal-save-recovery.js';

// Additional candidate tests for the ai_confidence bits-RPC design:
// cross-instant consistency (another device editing or deleting the
// record between the REST read-back and the bits RPC) and signed zero.
// See 20261130_NAVI_SAVE_CONFIDENCE_RPC_ADDITIONAL_ANKO_v01.md.
// v04 adaptation (G01, method A abolished): the cross-instant window
// these tests exercised no longer exists — verifyStored reads the
// REST record once and then decides by the single snapshot reply
// alone. The scenarios are re-expressed at that boundary: the
// snapshot shows the other device's edit / deletion / new ai value,
// or the snapshot call itself fails. The signed-zero unit tests are
// unchanged. The stub keeps savedMealAiBits so the tests can prove
// it is never consulted.
// PostgreSQL 17.12 facts relied on here (isolated local instance):
//   float4send('-0'::real) = 80000000 (text parse and storage keep the
//   sign), but ((-0.0)::float8)::real = 00000000 and the JSON save path
//   (JSON.stringify(-0) === "0", jsonb numeric has no -0) likewise
//   stores +0.0. So a journal value is compared as transmitted.

const OWNER = '11111111-1111-4111-8111-111111111111';
const MEAL_ID = '22222222-2222-4222-8222-222222222222';
const STORE_ID = '33333333-3333-4333-8333-333333333333';

function journalMeal(ai = null) {
  const confirmed = {eaten_at: '2026-11-27T07:41:00.000Z', store_id: STORE_ID, dish_name: 'NAVI15Bテスト', satisfaction: 4, genre: '焼き鳥'};
  return {
    id: MEAL_ID, record_version: 2, eaten_at: confirmed.eaten_at, meal_period: 'dinner',
    category: '不明', genre: '焼き鳥', staple_food: '不明', ingredients: [], cooking_methods: [],
    volume_visual: '不明', vegetable_level: '不明', drink_status: '不明', drink_type: '', tags: [],
    review_status: '手動修正', ai_confidence: ai,
    store_id: STORE_ID, unlinked_store_name: null, area: null, dish_name: 'NAVI15Bテスト',
    amount_jpy: null, satisfaction: 4, comment: null,
    source_type: 'manual', source_reference: 'haraken-navi',
    confirmed_values: {...confirmed},
    field_provenance: {...Object.fromEntries(Object.keys(confirmed).map(k => [k, {state: 'confirmed', origin: 'user', confidence: null}]))},
    created_at: '2026-11-27T07:42:00.000Z', images: [], analysis: [],
    navi_metadata: {version: 1, is_test: true},
  };
}
function storedRecord(meal, userId = OWNER) {
  const wire = {...meal, navi_metadata: {...meal.navi_metadata, original_photos: []}};
  return {
    userId,
    mealFields: {
      eaten_at: meal.eaten_at, meal_period: meal.meal_period, category: meal.category,
      genre: meal.genre, staple_food: meal.staple_food, volume_visual: meal.volume_visual,
      vegetable_level: meal.vegetable_level ?? '不明', drink_status: meal.drink_status,
      drink_type: meal.drink_type ?? '', review_status: meal.review_status,
      ai_confidence: meal.ai_confidence == null ? null : Math.fround(meal.ai_confidence),
    },
    metadata: wire.navi_metadata,
    details: {
      meal_id: meal.id, user_id: userId, store_id: meal.store_id, unlinked_store_name: meal.unlinked_store_name,
      dish_name: meal.dish_name, amount_jpy: meal.amount_jpy, satisfaction: meal.satisfaction,
      comment: meal.comment, source_type: meal.source_type ?? 'past_photo', source_reference: meal.source_reference,
      confirmed_values: meal.confirmed_values, field_provenance: meal.field_provenance, area: meal.area,
    },
    images: [], ingredients: [], cookingMethods: [], tags: [], analysis: [],
  };
}
function memoryJournal(entry = null) {
  return {
    entry,
    async read() { return this.entry; },
    async begin(owner, meal, photos) { this.entry = {owner, meal, photos}; return this.entry; },
    async clear(owner, id) { if (this.entry?.meal.id === id) this.entry = null; },
    async recordError(owner, id, info) { if (this.entry?.meal.id === id) this.entry = {...this.entry, last_error: info}; return true; },
  };
}
// savedMealRecord returns the given sequence (an entry may be 'throw');
// the last entry repeats. snapshot / snapshotError steer
// savedMealSnapshot; bits / bitsError steer the (never consulted)
// savedMealAiBits stub.
function sequenceClient({records, bits, bitsError, snapshot, snapshotError} = {}) {
  const calls = {record: 0, bits: 0, snapshot: 0, rpc: 0};
  return {
    calls,
    session: () => ({user: {id: OWNER}}),
    fresh: async () => ({user: {id: OWNER}}),
    duplicatePhotoMeals: async () => [],
    uploadOriginal: async () => {},
    mealRpc: async (name, args) => { calls.rpc++; return args.meal.id; },
    savedMealRecord: async () => {
      const r = records[Math.min(calls.record++, records.length - 1)];
      if (r === 'throw') throw Error('network down');
      return r;
    },
    savedMealAiBits: async () => { calls.bits++; if (bitsError) throw bitsError; return bits; },
    savedMealSnapshot: async () => { calls.snapshot++; if (snapshotError) throw snapshotError; return snapshot; },
  };
}
const baseArgs = journal => ({journal, owner: OWNER, isCurrent: () => true, approveRetry: async () => true});
const BITS_05 = {status: 'found', bits: '3f000000'}; // 0.5

// --- Cross-instant consistency at the snapshot boundary (v04) ---
test('race: an edit by another device seen by the snapshot keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const edited = {...meal, comment: '他端末で編集'};
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  // The REST read-back still shows the journal content, but the
  // snapshot — the only verdict input — shows the other device's
  // edit, so nothing can compose into a verified verdict.
  const client = sequenceClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(edited), aiBits: BITS_05}, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.rpc, 0); // never resent
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.record, 1); // no recheck fetch exists in v04
});
test('race: deletion seen by the snapshot (null reply) keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = sequenceClient({records: [storedRecord(meal)], snapshot: null, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.rpc, 0);
});
test('race: a failing snapshot call keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = sequenceClient({records: [storedRecord(meal)], snapshotError: Error('network down'), bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.bits, 0); // no fallback (v04)
});
test('race: an unchanged record verifies via the snapshot with no recheck fetch', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = sequenceClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(meal), aiBits: BITS_05}, bits: BITS_05});
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
  assert.equal(client.calls.record, 1); // exactly one REST fetch, no recheck
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.rpc, 0);
});
test('race: ai_confidence changed on another device fails on the snapshot bits', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  // The snapshot's bits reflect the other device's new value (0.7),
  // not the journal's 0.5.
  const changed = {...meal, ai_confidence: 0.7};
  const client = sequenceClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(changed), aiBits: {status: 'found', bits: '3f333333'}}, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.record, 1);
  assert.equal(client.calls.snapshot, 1);
});
test('race: content identical to the journal at the snapshot instant verifies', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  // The snapshot observes exactly the journal content (any earlier
  // edit was reverted to exactly the journal values before the
  // snapshot was taken): verified. Verification is a statement
  // about the snapshot instant; this is the documented boundary of
  // any read-back verification, unchanged from v02/v03.
  const client = sequenceClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(meal), aiBits: BITS_05}, bits: BITS_05});
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
});

// --- Signed zero: the journal value is compared as transmitted ---
test('signed zero: float32BitsHex itself stays bit-faithful', () => {
  assert.equal(float32BitsHex(-0), '80000000');
  assert.equal(float32BitsHex(0), '00000000');
});
test('signed zero: a -0 journal value matches the stored +0 bits', () => {
  const meal = journalMeal(-0);
  const record = storedRecord({...meal, ai_confidence: 0});
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '00000000'}), true);
});
test('signed zero: a -0 journal value does not match stored -0 bits (not producible by the save path)', () => {
  const meal = journalMeal(-0);
  const record = storedRecord({...meal, ai_confidence: 0});
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '80000000'}), false);
  const positive = journalMeal(0);
  assert.equal(verifyExistingRecord(storedRecord(positive), positive, OWNER, {status: 'found', bits: '80000000'}), false);
  assert.equal(verifyExistingRecord(storedRecord(positive), positive, OWNER, {status: 'found', bits: '00000000'}), true);
});

// --- RPC not applied: PostgREST 404 from the snapshot RPC ---
test('not applied: a 404 from the snapshot RPC keeps the journal, no resend', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const notFound = Object.assign(Error('保存結果を確認できません。'), {status: 404});
  const client = sequenceClient({records: [storedRecord(meal)], snapshotError: notFound, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0); // no fallback to the bits RPC (v04)
  assert.equal(client.calls.rpc, 0);
});
