import test from 'node:test';
import assert from 'node:assert/strict';
import {saveMealRecoverably} from '../meal-save-recovery.js';

// Candidate tests for the single-snapshot verification RPC
// (get_navi_meal_verification_snapshot), app candidate v04.
// See 20261130_NAVI_SAVE_CONFIDENCE_SNAPSHOT_ANKO_v01.md, section 6.3.
// The snapshot RPC returns the stored record and the exact float4
// bits of ai_confidence from one statement, hence one database
// snapshot: verifyStored decides by that reply alone (no bits RPC,
// no sandwich recheck). A null reply (record not visible; the reason
// is not distinguished) is final. v04 change (G01, fallback
// abolished): a throw — RPC not applied (404), permission error
// (403), a failed request — no longer falls back to method A; it
// keeps the journal, as does a client without savedMealSnapshot.
// Tests 6 and 7 below were rewritten for this specification change;
// every other test is unchanged from v03. Bit patterns confirmed
// against PostgreSQL 17.12:
// 0.5 -> 3f000000, 0.7 -> 3f333333, +0 -> 00000000, -0 -> 80000000
// (a journal -0 is compared as transmitted, i.e. as +0: see the
// signed-zero tests in save-confidence-rpc-race.test.mjs).

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '99999999-9999-4999-8999-999999999999';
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
// Stub client in the v01/race style, extended with savedMealSnapshot.
// records is a sequence for savedMealRecord (the last entry repeats);
// snapshot / snapshotError steer savedMealSnapshot; withSnapshot=false
// removes the method entirely (a pre-v03 client).
function snapshotClient({records, snapshot, snapshotError, bits, bitsError, withSnapshot = true} = {}) {
  const calls = {record: 0, bits: 0, snapshot: 0, rpc: 0};
  const client = {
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
  };
  if (withSnapshot) {
    client.savedMealSnapshot = async () => { calls.snapshot++; if (snapshotError) throw snapshotError; return snapshot; };
  }
  return client;
}
const baseArgs = journal => ({journal, owner: OWNER, isCurrent: () => true, approveRetry: async () => true});
const BITS_05 = {status: 'found', bits: '3f000000'}; // 0.5

// 1. Verified by the snapshot alone: REST once + snapshot once, and
// neither the bits RPC nor a recheck fetch is used.
test('snapshot: verified by REST + snapshot only; journal cleared', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(meal), aiBits: BITS_05}, bits: BITS_05});
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
  assert.equal(client.calls.record, 1);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.rpc, 0); // never resent
});

// 2. Concurrent edit: the snapshot shows another device's edit, so the
// verdict is made on the edited content — the earlier REST read-back
// cannot compose with the bits into a verified verdict.
test('snapshot: a concurrent edit seen by the snapshot keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const edited = {...meal, comment: '他端末で編集'};
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(edited), aiBits: BITS_05}, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0); // no fallback once a reply was received
  assert.equal(client.calls.record, 1); // no sandwich recheck either
  assert.equal(client.calls.rpc, 0);
});

// 3. Concurrent deletion: a null snapshot reply is final — the record
// is not visible, and method A is not tried.
test('snapshot: a null reply (deleted or invisible) keeps the journal, no fallback', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal)], snapshot: null, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.record, 1);
  assert.equal(client.calls.rpc, 0); // never resent
});

// 4. Concurrent ai change: the snapshot's bits are the other device's
// value, not the journal's — mismatch keeps the journal.
test('snapshot: ai_confidence changed concurrently (bits differ) keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const changed = {...meal, ai_confidence: 0.7};
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(changed), aiBits: {status: 'found', bits: '3f333333'}}, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.rpc, 0);
});

// 5. Signed zero: the journal value is compared as transmitted (+0).
// Snapshot bits 00000000 verify a -0 journal; bits 80000000 (a stored
// -0.0, not producible by the save path) keep the journal.
test('snapshot: signed zero follows the v02 transmitted-value rule', async () => {
  const meal = journalMeal(-0);
  const stored = storedRecord({...meal, ai_confidence: 0});
  const journalOk = memoryJournal({owner: OWNER, meal, photos: []});
  const clientOk = snapshotClient({records: [stored], snapshot: {record: stored, aiBits: {status: 'found', bits: '00000000'}}});
  const result = await saveMealRecoverably({...baseArgs(journalOk), client: clientOk, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journalOk.entry, null);
  const journalNg = memoryJournal({owner: OWNER, meal, photos: []});
  const clientNg = snapshotClient({records: [stored], snapshot: {record: stored, aiBits: {status: 'found', bits: '80000000'}}});
  await assert.rejects(saveMealRecoverably({...baseArgs(journalNg), client: clientNg, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journalNg.entry);
  assert.equal(clientNg.calls.rpc, 0);
});

// 6. v04 (G01): a throwing snapshot call (RPC not applied /
// permission / network) keeps the journal. Method A is abolished:
// the bits stub below would verify if it were consulted, and the
// assertions prove it never is. (v03 expected a fallback to method
// A here; the specification change is the reason for the rewrite.)
test('snapshot: a throw keeps the journal, no fallback to method A', async () => {
  const meal = journalMeal(0.5);
  for (const snapshotError of [
    Object.assign(Error('保存結果を確認できません。'), {status: 404}),
    Object.assign(Error('保存結果を確認できません。'), {status: 403}),
    Error('network down'),
  ]) {
    const journal = memoryJournal({owner: OWNER, meal, photos: []});
    const client = snapshotClient({records: [storedRecord(meal), storedRecord(meal)], snapshotError, bits: BITS_05});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
    assert.equal(journal.entry.last_error?.kind, 'unverified');
    assert.equal(client.calls.snapshot, 1);
    assert.equal(client.calls.bits, 0); // method A is never consulted
    assert.equal(client.calls.record, 1); // no sandwich recheck either
    assert.equal(client.calls.rpc, 0); // never resent
  }
});

// 7. v04 (G01): a client without savedMealSnapshot cannot verify a
// non-NULL ai_confidence at all and keeps the journal, even though
// its bits stub would verify under the abolished method A. (v03
// expected v02 behaviour here; rewritten for the same reason.)
test('snapshot: a client without the method keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal), storedRecord(meal)], bits: BITS_05, withSnapshot: false});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.record, 1);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.rpc, 0);
});

// 8. Malformed snapshot replies keep the journal: bits of an invalid
// form, an ai_confidence/aiBits pair that disagrees, and a snapshot
// record with a required key missing. (The real client also throws
// on malformed wire replies; at this interface every malformed shape
// simply cannot produce a verified verdict.)
test('snapshot: malformed replies keep the journal', async () => {
  const meal = journalMeal(0.5);
  const missingKey = storedRecord(meal);
  delete missingKey.mealFields.ai_confidence;
  const variants = [
    {record: storedRecord(meal), aiBits: {status: 'found', bits: '3F000000'}}, // not lowercase hex
    {record: storedRecord(meal), aiBits: {status: 'found', bits: '3f00000'}}, // not 8 digits
    {record: storedRecord({...meal, ai_confidence: null}), aiBits: BITS_05}, // stored NULL vs found bits
    {record: storedRecord(meal), aiBits: {status: 'null_value', bits: null}}, // stored value vs null marker
    {record: missingKey, aiBits: BITS_05}, // required key missing
  ];
  for (const snapshot of variants) {
    const journal = memoryJournal({owner: OWNER, meal, photos: []});
    const client = snapshotClient({records: [storedRecord(meal)], snapshot, bits: BITS_05});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
    assert.equal(client.calls.rpc, 0);
  }
});

// 9. A NULL-ai record never calls the snapshot RPC (no extra request,
// exactly as v02): the plain REST verdict decides.
test('snapshot: NULL ai_confidence does not call the snapshot RPC', async () => {
  const meal = journalMeal(null);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(meal), aiBits: {status: 'null_value', bits: null}}});
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
  assert.equal(client.calls.record, 1);
  assert.equal(client.calls.snapshot, 0);
  assert.equal(client.calls.bits, 0);
});

// 10. Another owner's snapshot record is not the caller's record:
// the owner check in the strict verification keeps the journal.
test('snapshot: a snapshot of another owner keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = snapshotClient({records: [storedRecord(meal)], snapshot: {record: storedRecord(meal, OTHER), aiBits: BITS_05}, bits: BITS_05});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.rpc, 0);
});
