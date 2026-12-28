import {saveMealWithPhotos,MAX_MEAL_BYTES,MAX_PHOTO_BYTES,originalPath} from './meal-photo.js?v=20261128-save-payload';
import {projectMetadata,deepEqualJson} from './save-payload.js?v=20261128-save-payload';

const norm=v=>JSON.parse(JSON.stringify(v));
const has=(o,k)=>!!o&&Object.prototype.hasOwnProperty.call(o,k);

function instantEqual(a,b){
 const ta=Date.parse(a),tb=Date.parse(b);
 return Number.isFinite(ta)&&Number.isFinite(tb)?ta===tb:a===b;
}
function sameValue(a,b){
 if(a===b)return true;
 try{return deepEqualJson(norm(a),norm(b));}catch{return false;}
}
// DB-side completion confirmed for the save functions: a missing or NULL
// client value is stored as the default below. Any other field the
// journal does not carry is stored as NULL, and is expected as NULL.
const DB_DEFAULTS={vegetable_level:'不明',drink_type:'',source_type:'past_photo'};
// Journal-carried fields stored on meals / meal_details (real schema:
// eaten_at and genre live on meals, the rest of the detail fields on
// meal_details). Comparison is strict: strings are never coerced to
// numbers ('01' !== '1'), and a key missing from the response is not the
// same as a stored NULL.
const MEAL_FIELDS=['meal_period','category','genre','staple_food','volume_visual','vegetable_level','drink_status','drink_type','review_status'];
const DETAIL_FIELDS=['store_id','unlinked_store_name','dish_name','amount_jpy','satisfaction','comment','source_type','source_reference','area'];

function fieldMatches(stored,meal,field){
 if(!has(stored,field))return false;
 let expected=meal[field];
 if(expected===undefined||expected===null){
  if(has(DB_DEFAULTS,field))expected=DB_DEFAULTS[field];
  else if(expected===undefined)expected=null;
 }
 return stored[field]===expected;
}
// import_meals deduplicates ingredients / cooking_methods / tags into a
// value column, so they are compared as sets, in both directions.
// ai_confidence is a PostgreSQL real (float4). Measured on production:
// 0.1 -> 0.1, 0.7 -> 0.7, 0.123456789 -> 0.123457, 0.99999999 -> 1,
// 0.0000001 -> 1e-07. Until the REST layer's actual rendering is
// confirmed, the comparison below does not treat the 6-digit rendering
// as identifying: see pgRealVerdict.
const f32bits=new DataView(new ArrayBuffer(4));
function nextFloat32(x,dir){
 f32bits.setFloat32(0,x);
 f32bits.setUint32(0,f32bits.getUint32(0)+dir);
 return f32bits.getFloat32(0);
}
function sixDigitRendering(x){return Number(Math.fround(x).toPrecision(6));}
// The REST rendering of a real (float4) value is not yet confirmed. Two
// renderings are plausible: a full-precision form that identifies the
// stored float4 exactly, and PostgreSQL's up-to-6-significant-digit form,
// whose value is shared by every float4 in the same rounding bucket
// (adjacent float4 values included). A stored number is therefore only a
// MATCH when every float4 that could have produced it is the journal
// value's own float4. When a different float4 could have produced the
// same number, the value cannot be distinguished at this precision and
// the verdict is AMBIGUOUS, which the caller treats as unverifiable (the
// journal is kept) — never as a match, and never excused by other fields.
// A number no rendering of the journal float4 could produce is a
// MISMATCH. NULL, a missing key, a wrong type and an out-of-range journal
// value are distinguished by the caller and by the guards here.
export function pgRealVerdict(stored,journal){
 if(typeof stored!=='number'||typeof journal!=='number')return 'mismatch';
 if(!Number.isFinite(stored)||!Number.isFinite(journal))return 'mismatch';
 if(journal<0||journal>1||stored<0||stored>1)return 'mismatch';
 const target=Math.fround(journal);
 const possible=new Set([Math.fround(stored)]);
 if(Number(stored.toPrecision(6))===stored){
  // The number has at most 6 significant digits, so it may be the
  // 6-digit rendering of any float4 in its bucket. Enumerate the bucket.
  let v=Math.fround(stored);
  for(let i=0;i<200000&&v>=0;i++){if(sixDigitRendering(v)!==stored)break;possible.add(v);if(v===0)break;v=nextFloat32(v,-1);}
  v=nextFloat32(Math.fround(stored),1);
  for(let i=0;i<200000;i++){if(sixDigitRendering(v)!==stored)break;possible.add(v);v=nextFloat32(v,1);}
 }
 if(!possible.has(target))return 'mismatch';
 return possible.size===1?'match':'ambiguous';
}

// Exact IEEE 754 binary32 bits of a journal value, as 8 lowercase hex
// digits (big-endian, matching pg_catalog.encode(pg_catalog.float4send(x),
// 'hex') on the database side). Returns null for anything that is not a
// finite number, so an unusable journal value can never "match".
const bitsView=new DataView(new ArrayBuffer(4));
export function float32BitsHex(value){
 if(typeof value!=='number'||!Number.isFinite(value))return null;
 bitsView.setFloat32(0,value);
 return bitsView.getUint32(0).toString(16).padStart(8,'0');
}
function setMatches(storedValues,journalValues){
 if(!Array.isArray(storedValues)||!Array.isArray(journalValues))return false;
 const a=new Set(storedValues),b=new Set(journalValues);
 return a.size===b.size&&[...b].every(v=>a.has(v));
}
// An existing row is only treated as "already saved" when its content is
// verified against the journal entry:
// - the stored navi_metadata must equal the journal metadata (pre-fix
//   format) or its projected form (post-fix format), in both cases with
//   the original_photos the save attaches (the database itself compares
//   the whole JSONB metadata and answers 'Existing record differs');
// - every journal-carried field on meals and on meal_details must match
//   under the strict rules above, with DB-side defaults accounted for,
//   and ai_confidence handled exactly (NULL must match NULL exactly;
//   a non-NULL value must match the stored float4 bit-for-bit through
//   the aiBits supplied with the read-only snapshot RPC reply — the
//   REST number itself is never treated as identifying, and without
//   a bits result the v07 suspension applies);
// - confirmed_values and field_provenance are stored without DB-side
//   transformation, so they must be fully equal;
// - ingredients / cooking_methods / tags must equal the journal's values
//   as deduplicated sets, with no extra stored values;
// - each analysis element must be stored whole in meal_analysis under
//   its image_id, with no missing or extra rows;
// - the stored photo rows must match the journal's images by id,
//   fingerprint, file name, taken_at (NULL included), date_source and
//   thumbnail, with no duplicate ids.
// A client-side JSON.stringify digest is NOT equivalent to the payload
// hash the database computes from its JSONB text form, so equality is
// decided on the parsed values returned by the API. Missing, malformed
// or unverifiable data returns false: the journal is kept and neither an
// automatic resend nor a clear is performed.
export function verifyExistingRecord(record,meal,owner,aiBits){
 if(!record||!record.metadata||!record.details||!record.mealFields)return false;
 if(record.userId!==owner)return false;
 let attached;
 try{attached=(meal.photos||[]).map(p=>({image_id:p.id,path:originalPath(owner,meal.id,p),...p.original_info,sha256:p.fingerprint}));}
 catch{return false;}
 const expectedForms=[meal.navi_metadata,projectMetadata(meal.navi_metadata)].map(m=>norm({...m,original_photos:attached}));
 if(!expectedForms.some(m=>deepEqualJson(norm(record.metadata),m)))return false;
 if(!has(record.mealFields,'eaten_at')||!instantEqual(record.mealFields.eaten_at,meal.eaten_at))return false;
 for(const field of MEAL_FIELDS)if(!fieldMatches(record.mealFields,meal,field))return false;
 if(!has(record.mealFields,'ai_confidence'))return false;
 const jac=meal.ai_confidence;
 if(jac==null){if(record.mealFields.ai_confidence!==null)return false;}
 // A non-NULL ai_confidence is matched only through the exact float4
 // bits obtained from the read-only snapshot RPC: the REST number itself
 // is never treated as identifying, because its rendering is still
 // undetermined. Without a bits result (aiBits undefined — the RPC is
 // not applied, unavailable, or its call failed) the v07 suspension
 // is unchanged: no match, the journal is kept, and nothing is resent
 // or cleared automatically. pgRealVerdict is retained for the
 // future rendering determination.
 else{
  if(record.mealFields.ai_confidence===null)return false;
  if(!aiBits||aiBits.status!=='found')return false;
  if(typeof jac!=='number'||jac<0||jac>1)return false;
  // The journal value is compared as transmitted: the save RPC takes
  // the meal as JSON and JSON.stringify(-0) is "0", so a -0 journal
  // value was stored as +0.0 (the DB-side numeric/float8 -> real
  // conversions likewise normalize -0.0 to +0.0; both verified
  // against PostgreSQL 17.12, where only a text-parsed '-0'::real
  // keeps 80000000 — a state the app's save path cannot produce).
  // float32BitsHex itself stays bit-faithful.
  const expected=float32BitsHex(jac===0?0:jac);
  if(expected===null||aiBits.bits!==expected)return false;
 }
 for(const field of DETAIL_FIELDS)if(!fieldMatches(record.details,meal,field))return false;
 for(const group of ['confirmed_values','field_provenance']){
  if(!has(meal,group))continue;
  if(!has(record.details,group))return false;
  if(!deepEqualJson(norm(record.details[group]),norm(meal[group])))return false;
 }
 if(!setMatches(record.ingredients,meal.ingredients))return false;
 if(!setMatches(record.cookingMethods,meal.cooking_methods))return false;
 if(!setMatches(record.tags,meal.tags))return false;
 const ja=meal.analysis??[];
 if(!Array.isArray(ja)||!Array.isArray(record.analysis)||record.analysis.length!==ja.length)return false;
 if(new Set(record.analysis.map(r=>r?.image_id)).size!==record.analysis.length)return false;
 if(new Set(ja.map(e=>e?.image_id)).size!==ja.length)return false;
 for(const el of ja){
  if(!el||typeof el!=='object'||!el.image_id)return false;
  const row=record.analysis.find(r=>r&&r.image_id===el.image_id);
  if(!row||!deepEqualJson(norm(row.result),norm(el)))return false;
 }
 const expectedImages=Array.isArray(meal.images)?meal.images:(meal.photos||[]).map(p=>({id:p.id,fingerprint:p.fingerprint,file_name:p.name??null,taken_at:p.taken_at??null,date_source:p.date_source??null,thumbnail:p.thumbnail??null}));
 if(!Array.isArray(record.images)||record.images.length!==expectedImages.length)return false;
 if(new Set(record.images.map(r=>r?.id)).size!==record.images.length)return false;
 if(new Set(expectedImages.map(i=>i?.id)).size!==expectedImages.length)return false;
 for(const img of expectedImages){
  const stored=record.images.find(r=>r&&r.id===img.id);
  if(!stored)return false;
  if(!has(stored,'fingerprint')||stored.fingerprint!==img.fingerprint)return false;
  if(!has(stored,'file_name')||stored.file_name!==(img.file_name??null))return false;
  if(!has(stored,'taken_at'))return false;
  if(img.taken_at==null){if(stored.taken_at!==null)return false;}
  else if(!instantEqual(stored.taken_at,img.taken_at))return false;
  if(!has(stored,'date_source')||stored.date_source!==(img.date_source??null))return false;
  if(!has(stored,'thumbnail')||!sameValue(stored.thumbnail,img.thumbnail??null))return false;
 }
 return true;
}

export async function saveMealRecoverably({client,journal,owner,meal,photos,isCurrent,approveRetry=()=>false}){
 const check=()=>{if(!isCurrent()||client.session()?.user?.id!==owner)throw Error('アカウントが変わりました。前の本人で保存結果を確認してください。');};
 const noteError=async(entry,error,kind)=>{if(typeof journal.recordError!=='function')return;try{await journal.recordError(owner,entry.meal.id,{kind,reason:error?.reason||null,code:error?.code||null,http_status:error?.httpStatus??null,message:String(error?.message||error||''),at:new Date().toISOString()});}catch{}};
 const unverifiedError=message=>Object.assign(Error(message),{saveUnverified:true});
 check();const old=await journal.read(owner);check();
 if(!old){if(!Array.isArray(photos)||photos.length>5||photos.some(p=>!p.file||!Number.isFinite(p.file.size)||p.file.size>MAX_PHOTO_BYTES)||photos.reduce((n,p)=>n+p.file.size,0)>MAX_MEAL_BYTES)throw Error('写真の枚数または容量が上限を超えています。送信していません。');for(const p of photos)originalPath(owner,meal.id,p);}
 const entry=old||await journal.begin(owner,meal,photos);check();
 if(entry.last_error?.reason==='deleted_meal_identity'){
  // A deleted meal identity is never resent: not on the next launch, not
  // when a retry is approved, and never under a newly generated id. The
  // journal entry is kept as-is for manual resolution, and other errors'
  // recovery paths are unaffected.
  throw Object.assign(Error('この記録IDは削除済みの記録と同じため、再登録できません。自動では再送も新しいIDでの保存もしません。'),{saveRejected:true,reason:'deleted_meal_identity',code:entry.last_error.code||'P0001',httpStatus:entry.last_error.http_status??400});
 }
 // Tri-state read-back: 'verified' only when the stored content was read
 // and verifyExistingRecord returned strictly true. A missing read-back
 // function, a failed read, a malformed result (including undefined) and
 // a content mismatch are all 'unverifiable'; only an explicit null from
 // the read-back means 'absent'. The journal is cleared solely on
 // 'verified' — never for compatibility with older clients.
 const verifyStored=async()=>{
  if(typeof client.savedMealRecord!=='function')return 'unverifiable';
  let record;
  try{record=await client.savedMealRecord(entry.meal.id,owner);}catch{return 'unverifiable';}
  if(record===null)return 'absent';
  if(!record||typeof record!=='object')return 'unverifiable';
  const mealForCheck={...entry.meal,photos:entry.photos};
  if(verifyExistingRecord(record,mealForCheck,owner)===true)return 'verified';
  // Bits path: only a non-NULL journal ai_confidence needs an extra
  // read-only RPC. The NULL path above never reaches this branch, so
  // it costs no extra request. Every failure below keeps the v07
  // outcome: 'unverifiable', the journal is kept, nothing is resent.
  if(entry.meal.ai_confidence==null)return 'unverifiable';
  // Snapshot path (v04, the only route for a non-NULL journal
  // ai_confidence): the snapshot RPC returns the record and the exact
  // float4 bits from a single statement, hence a single database
  // snapshot, and the verdict is decided by that reply alone.
  // Method A (the bits RPC plus the sandwich recheck, v02/v03) is
  // abolished: there is no automatic fallback. A missing snapshot
  // method (an older client), the RPC not applied (404), a permission
  // error (403), a failed or timed-out request, an authentication
  // change, a null reply (the record is not visible; the reason is
  // not distinguished), a malformed reply and a content mismatch are
  // all 'unverifiable': the journal is kept and nothing is resent,
  // cleared or registered twice.
  if(typeof client.savedMealSnapshot!=='function')return 'unverifiable';
  let snap;
  try{snap=await client.savedMealSnapshot(entry.meal.id,owner);}catch{return 'unverifiable';}
  if(snap===null)return 'unverifiable';
  if(!snap||typeof snap!=='object'||!snap.record||typeof snap.record!=='object')return 'unverifiable';
  return verifyExistingRecord(snap.record,mealForCheck,owner,snap.aiBits)===true?'verified':'unverifiable';
 };
 if(old||entry.meal.id!==meal.id){
  const st=await verifyStored();check();
  if(st==='verified'){await journal.clear(owner,entry.meal.id);check();return {meal:entry.meal,alreadySaved:true,recovered:true};}
  if(st==='unverifiable'){
   const error=unverifiedError('同じ記録IDの保存済み記録を確認しましたが、内容の一致を確認できません。自動では再送も消去もしていません。保存済み履歴と合わせて確認してください。');
   await noteError(entry,error,'unverified');check();throw error;
  }
  // 'absent': a missing row is not proof the previous request failed. Replay the exact identity only.
  if(!await approveRetry()){check();throw Error('未確認の保存を保持しています。新しい記録は送信していません。');}check();
 }
 try{await saveMealWithPhotos(client,entry.meal,entry.photos,owner);}
 catch(error){await noteError(entry,error,error?.saveRejected?'rejected':error?.saveUnverified?'unverified':'unknown');throw error;}
 check();
 // The RPC answered, but the journal is cleared only after the stored
 // content is read back and verified against the journal entry.
 const st2=await verifyStored();check();
 if(st2!=='verified'){
  const error=unverifiedError('保存の応答はありましたが、保存内容の確認ができませんでした。再送はしていません。保存済み履歴を確認してください。');
  await noteError(entry,error,'unverified');throw error;
 }
 await journal.clear(owner,entry.meal.id);check();return {meal:entry.meal,alreadySaved:false,recovered:!!old||entry.meal.id!==meal.id};
}
