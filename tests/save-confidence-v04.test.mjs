import test from 'node:test';
import assert from 'node:assert/strict';
import {saveMealRecoverably} from '../meal-save-recovery.js';

// Additional candidate tests for app candidate v04 (G01: method A
// fallback abolished). See the v04 report
// (20261201_NAVI_SAVE_CONFIDENCE_V04_ANKO_v01.md).
// Focus: the failure modes the specification names for the snapshot
// path — RPC not applied, 403/404, network failure, timeout,
// authentication change, malformed replies — all keep the journal,
// never resend, never clear, and never consult the bits RPC; and
// the journal entry records the 'unverified' outcome.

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
// Recovery-path client (a journal entry already exists). The bits
// stub would verify if consulted; snapshot steers the v04 path.
function v04Client({snapshot, snapshotError} = {}) {
  const calls = {record: 0, bits: 0, snapshot: 0, rpc: 0};
  const meal = journalMeal(0.5);
  return {
    calls,
    session: () => ({user: {id: OWNER}}),
    fresh: async () => ({user: {id: OWNER}}),
    duplicatePhotoMeals: async () => [],
    uploadOriginal: async () => {},
    mealRpc: async () => { calls.rpc++; throw Error('must not be called'); },
    savedMealRecord: async () => { calls.record++; return storedRecord(meal); },
    savedMealAiBits: async () => { calls.bits++; return {status: 'found', bits: '3f000000'}; },
    savedMealSnapshot: async () => { calls.snapshot++; if (snapshotError) throw snapshotError; return snapshot; },
  };
}
const baseArgs = journal => ({journal, owner: OWNER, isCurrent: () => true, approveRetry: async () => true});
const BITS_05 = {status: 'found', bits: '3f000000'}; // 0.5

// 1. Timeout: the snapshot request aborts (AbortSignal.timeout in
// the real client surfaces as a throw) — journal kept, error noted.
test('v04: a snapshot timeout keeps the journal and records unverified', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const timeout = Object.assign(Error('The operation timed out.'), {name: 'TimeoutError'});
  const client = v04Client({snapshotError: timeout});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(journal.entry.last_error?.kind, 'unverified');
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.rpc, 0);
});

// 2. Authentication change inside the snapshot call: the real client
// throws when the session owner differs before/after the request.
test('v04: an authentication change during the snapshot call keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = v04Client({snapshotError: Error('ログイン状態が変わりました。')});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.rpc, 0);
});

// 3. Malformed snapshot replies beyond the v03 list: undefined, a
// non-object, and an object whose record is null.
test('v04: malformed snapshot shapes keep the journal', async () => {
  const meal = journalMeal(0.5);
  for (const snapshot of [undefined, 'found', 42, {record: null, aiBits: BITS_05}, {aiBits: BITS_05}]) {
    const journal = memoryJournal({owner: OWNER, meal, photos: []});
    const client = v04Client({snapshot});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
    assert.equal(client.calls.rpc, 0);
  }
});

// 4. Fresh save flow: the save RPC succeeds but the snapshot check
// afterwards fails — no resend (exactly one save RPC call), the
// journal is kept for the next launch's recovery.
test('v04: a failed snapshot check after a successful save does not resend', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal(null);
  const calls = {rpc: 0, bits: 0, snapshot: 0};
  let stored = null;
  const client = {
    calls,
    session: () => ({user: {id: OWNER}}),
    fresh: async () => ({user: {id: OWNER}}),
    duplicatePhotoMeals: async () => [],
    uploadOriginal: async () => {},
    mealRpc: async (name, args) => { calls.rpc++; stored = storedRecord(args.meal); return args.meal.id; },
    savedMealRecord: async () => stored,
    savedMealAiBits: async () => { calls.bits++; return BITS_05; },
    savedMealSnapshot: async () => { calls.snapshot++; throw Object.assign(Error('保存結果を確認できません。'), {status: 404}); },
  };
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry); // kept, not cleared
  assert.equal(calls.rpc, 1); // the save itself happened exactly once
  assert.equal(calls.snapshot, 1);
  assert.equal(calls.bits, 0);
});

// 5. The one verified route still works end to end in the fresh
// save flow (guard against an over-broad hold): save + snapshot
// verify clears the journal.
test('v04: a verified snapshot after save clears the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal(null);
  const calls = {rpc: 0, bits: 0, snapshot: 0};
  let stored = null;
  const client = {
    calls,
    session: () => ({user: {id: OWNER}}),
    fresh: async () => ({user: {id: OWNER}}),
    duplicatePhotoMeals: async () => [],
    uploadOriginal: async () => {},
    mealRpc: async (name, args) => { calls.rpc++; stored = storedRecord(args.meal); return args.meal.id; },
    savedMealRecord: async () => stored,
    savedMealAiBits: async () => { calls.bits++; return BITS_05; },
    savedMealSnapshot: async () => { calls.snapshot++; return {record: stored, aiBits: BITS_05}; },
  };
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.alreadySaved, false);
  assert.equal(journal.entry, null);
  assert.equal(calls.rpc, 1);
  assert.equal(calls.snapshot, 1);
  assert.equal(calls.bits, 0);
});
