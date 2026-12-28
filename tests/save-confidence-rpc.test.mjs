import test from 'node:test';
import assert from 'node:assert/strict';
import {saveMealRecoverably, verifyExistingRecord, float32BitsHex} from '../meal-save-recovery.js';

// Candidate tests for the ai_confidence bits-RPC design
// (20261130_NAVI_SAVE_CONFIDENCE_RPC_DESIGN_ANKO_v01.md).
// v04 adaptation (G01, method A abolished): the unit tests below
// (float32BitsHex, verifyExistingRecord with an aiBits argument)
// are unchanged — aiBits remains the comparator interface, now
// supplied by the snapshot RPC. The integration tests originally
// drove verifyStored through a bits-only stub client; their stub
// now also offers savedMealSnapshot, composed from the same record
// and bits fixtures (a 'not_found' bits result maps to a null
// snapshot reply, as the real client behaves), and the assertions
// count snapshot calls instead of bits calls. The verification
// purposes — exact-bits match, adjacent-bits hold, failure holds,
// no resend — are unchanged.
// The bit patterns below were confirmed against PostgreSQL 17.12
// (encode(float4send(x), 'hex')) in an isolated local instance:
//   0.1 -> 3dcccccd, next float32 -> 3dccccce, prev -> 3dcccccc,
//   0 -> 00000000, 1 -> 3f800000, 0.5 -> 3f000000, 0.7 -> 3f333333,
//   1e-07 -> 33d6bf95, 0.123456789 -> 3dfcd6ea, 0.99999999 -> 3f800000,
//   smallest subnormal -> 00000001.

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
// bits: undefined = default (echoes the stored record's bits via
// float32BitsHex), {result} / {error} overrides steer both the bits
// stub and the composed snapshot. snapshot: null = the client has
// no savedMealSnapshot method. The bits stub remains on the client
// so the tests can prove verifyStored never consults it (v04).
function stubClient({recordOverride, bits, bitsError, snapshot} = {}) {
  const calls = {rpc: [], bits: 0, snapshot: 0};
  let stored = null;
  const bitsResult = () => {
    if (bits !== undefined) return bits;
    const rec = recordOverride !== undefined ? recordOverride : stored;
    const ai = rec?.mealFields?.ai_confidence;
    return ai == null ? {status: 'null_value', bits: null} : {status: 'found', bits: float32BitsHex(ai)};
  };
  const client = {
    calls,
    session: () => ({user: {id: OWNER}}),
    fresh: async () => ({user: {id: OWNER}}),
    duplicatePhotoMeals: async () => [],
    uploadOriginal: async () => {},
    mealRpc: async (name, args) => { calls.rpc.push(args); stored = storedRecord(args.meal); return args.meal.id; },
    savedMealRecord: async () => recordOverride !== undefined ? recordOverride : stored,
    savedMealAiBits: async () => { calls.bits++; if (bitsError) throw bitsError; return bitsResult(); },
  };
  if (snapshot !== null) {
    client.savedMealSnapshot = async () => {
      calls.snapshot++;
      if (bitsError) throw bitsError;
      const b = bitsResult();
      if (b?.status === 'not_found') return null;
      return {record: recordOverride !== undefined ? recordOverride : stored, aiBits: b};
    };
  }
  return client;
}
const baseArgs = journal => ({journal, owner: OWNER, isCurrent: () => true, approveRetry: async () => true});

// --- float32BitsHex: bit conversion unit tests ---
test('float32BitsHex matches the PostgreSQL float4send vectors', () => {
  const vectors = [
    [0.1, '3dcccccd'],
    [0.10000000894069671631, '3dccccce'], // adjacent float32 above 0.1
    [0.099999994039535522461, '3dcccccc'], // adjacent float32 below 0.1
    [0, '00000000'],
    [1, '3f800000'],
    [0.5, '3f000000'],
    [0.7, '3f333333'],
    [1e-07, '33d6bf95'],
    [0.123456789, '3dfcd6ea'],
    [0.99999999, '3f800000'], // rounds to exactly 1.0 in float4
    [Math.fround(1.4e-45), '00000001'], // smallest subnormal
  ];
  for (const [value, expected] of vectors) assert.equal(float32BitsHex(value), expected, String(value));
});
test('float32BitsHex rejects non-finite and non-number input', () => {
  for (const bad of [NaN, Infinity, -Infinity, '0.1', null, undefined, {}]) assert.equal(float32BitsHex(bad), null);
  assert.equal(float32BitsHex(-0), '80000000'); // sign bit is preserved; range guard lives in verify
});

// --- verifyExistingRecord with a bits result ---
test('verify: non-NULL ai matches only on exact bits', () => {
  const meal = journalMeal(0.1);
  const record = storedRecord(meal);
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3dcccccd'}), true);
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3dccccce'}), false); // adjacent
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3dcccccc'}), false); // adjacent below
  assert.equal(verifyExistingRecord(record, meal, OWNER), false); // no bits result: v07 suspension
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'null_value', bits: null}), false);
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'not_found', bits: null}), false);
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3DCCCCCD'}), false); // case-sensitive
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3dccccc'}), false); // malformed length
});
test('verify: boundary values 0 and 1 match on their bits', () => {
  const zero = journalMeal(0);
  assert.equal(verifyExistingRecord(storedRecord(zero), zero, OWNER, {status: 'found', bits: '00000000'}), true);
  assert.equal(verifyExistingRecord(storedRecord(zero), zero, OWNER), false); // suspended without bits (v07 kept 0 unverified too)
  const one = journalMeal(1);
  assert.equal(verifyExistingRecord(storedRecord(one), one, OWNER, {status: 'found', bits: '3f800000'}), true);
  const sub = journalMeal(Math.fround(1.4e-45));
  assert.equal(verifyExistingRecord(storedRecord(sub), sub, OWNER, {status: 'found', bits: '00000001'}), true);
});
test('verify: stored NULL with a non-NULL journal value never matches', () => {
  const meal = journalMeal(0.5);
  const record = storedRecord({...meal, ai_confidence: null});
  record.mealFields.ai_confidence = null;
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3f000000'}), false);
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'null_value', bits: null}), false);
});
test('verify: NULL path is unchanged and ignores the bits result', () => {
  const meal = journalMeal(null);
  const record = storedRecord(meal);
  assert.equal(verifyExistingRecord(record, meal, OWNER), true);
  assert.equal(verifyExistingRecord(record, meal, OWNER, {status: 'found', bits: '3dcccccd'}), true); // ignored
  const tampered = storedRecord(meal);
  tampered.mealFields.ai_confidence = 0.5;
  assert.equal(verifyExistingRecord(tampered, meal, OWNER, {status: 'found', bits: '3f000000'}), false);
});

// --- saveMealRecoverably integration (v04: via the snapshot RPC) ---
test('save: non-NULL ai verifies via the snapshot and clears the journal (one extra request)', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal(null);
  const client = stubClient();
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.alreadySaved, false);
  assert.equal(journal.entry, null);
  assert.equal(client.calls.rpc.length, 1);
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0); // the bits RPC is never consulted (v04)
});
test('save: adjacent bits keep the journal, no resend', async () => {
  const meal = journalMeal(0.1);
  const journal = memoryJournal(null);
  const client = stubClient({bits: {status: 'found', bits: '3dccccce'}});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.rpc.length, 1);
});
test('save: snapshot null_value / not visible keep the journal', async () => {
  for (const bits of [{status: 'null_value', bits: null}, {status: 'not_found', bits: null}]) {
    const meal = journalMeal(0.5);
    const journal = memoryJournal(null);
    const client = stubClient({bits});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
    assert.equal(client.calls.rpc.length, 1);
  }
});
test('save: snapshot RPC failure (network / permission) keeps the journal, no resend', async () => {
  for (const bitsError of [Object.assign(Error('ログインまたは参照権限を確認してください。'), {status: 403}), Error('network down')]) {
    const meal = journalMeal(0.5);
    const journal = memoryJournal(null);
    const client = stubClient({bitsError});
    await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
    assert.ok(journal.entry);
    assert.equal(client.calls.rpc.length, 1);
    assert.equal(client.calls.snapshot, 1);
    assert.equal(client.calls.bits, 0);
  }
});
test('save: client without the snapshot method keeps the journal', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal(null);
  const client = stubClient({snapshot: null});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
  assert.equal(client.calls.rpc.length, 1);
  assert.equal(client.calls.bits, 0); // a bits-only client can no longer verify (v04)
});
test('recovery: a lost save response is recovered via the snapshot without resending', async () => {
  const meal = journalMeal(0.7);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = stubClient({recordOverride: storedRecord(meal), bits: {status: 'found', bits: '3f333333'}}); // 0.7
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
  assert.equal(client.calls.rpc.length, 0); // never resent
  assert.equal(client.calls.snapshot, 1);
  assert.equal(client.calls.bits, 0);
});
test('recovery: NULL ai never calls the snapshot RPC (no extra traffic)', async () => {
  const meal = journalMeal(null);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = stubClient({recordOverride: storedRecord(meal)});
  const result = await saveMealRecoverably({...baseArgs(journal), client, meal, photos: []});
  assert.equal(result.recovered, true);
  assert.equal(journal.entry, null);
  assert.equal(client.calls.snapshot, 0);
  assert.equal(client.calls.bits, 0);
});
test('recovery: a record owned by someone else is unverifiable even with matching bits', async () => {
  const meal = journalMeal(0.5);
  const journal = memoryJournal({owner: OWNER, meal, photos: []});
  const client = stubClient({recordOverride: storedRecord(meal, OTHER), bits: {status: 'found', bits: '3f000000'}});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveUnverified === true);
  assert.ok(journal.entry);
});
test('deleted identity: the snapshot path never runs for a deleted meal id', async () => {
  const meal = journalMeal(0.5);
  const entry = {owner: OWNER, meal, photos: [], last_error: {reason: 'deleted_meal_identity', code: 'P0001', http_status: 400}};
  const journal = memoryJournal(entry);
  const client = stubClient({recordOverride: storedRecord(meal)});
  await assert.rejects(saveMealRecoverably({...baseArgs(journal), client, meal, photos: []}), e => e.saveRejected === true && e.reason === 'deleted_meal_identity');
  assert.equal(client.calls.snapshot, 0);
  assert.equal(client.calls.bits, 0);
  assert.equal(client.calls.rpc.length, 0);
});
