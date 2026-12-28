import {searchPhotoOsm,mergePhotoStores} from './photo-osm-search.js?v=20261027-five-core';
import {ReadOnlyClient} from './api.js';
import {validPoint,distanceKm} from './places.js';
import {PHOTO_BUCKET} from './meal-photo.js?v=20261128-save-payload';
import {filterNearbyPhotoStores,rankPhotoStores} from './photo-store-candidates.js?v=20261022-photo500m';
import {registrationMatch} from './store-link-ui.js?v=20261027-five-core';
export const canRestoreMealLearning=row=>row?.navi_metadata?.is_test===true&&row?.navi_metadata?.exclude_from_learning===true;
// The exact column set savedMealRecord reads back, exported so the
// isolated read-only verification tool reads the same shape.
export const SAVED_MEAL_SELECT='id,user_id,eaten_at,meal_period,category,genre,staple_food,volume_visual,vegetable_level,drink_status,drink_type,review_status,ai_confidence,navi_metadata,meal_details(meal_id,user_id,store_id,unlinked_store_name,dish_name,amount_jpy,satisfaction,comment,source_type,source_reference,confirmed_values,field_provenance,area),meal_images(id,meal_id,user_id,fingerprint,file_name,taken_at,date_source,thumbnail),meal_ingredients(meal_id,user_id,value),meal_cooking_methods(meal_id,user_id,value),meal_tags(meal_id,user_id,value),meal_analysis(image_id,meal_id,user_id,result)';

// Shared "row -> snapshot" normalization for one saved meal, used by
// savedMealRecord (REST read-back) and savedMealSnapshot (single-
// statement snapshot RPC) so both paths judge exactly the same shape.
// Required keys are validated on the raw row before anything is
// derived from it: a missing key must stay missing, never be filled
// in. Any inconsistency throws, and the callers keep the journal.
function savedMealSnapshotFromRow(row,id,owner){
 const REQUIRED=['id','user_id','eaten_at','meal_period','category','genre','staple_food','volume_visual','vegetable_level','drink_status','drink_type','review_status','ai_confidence','navi_metadata','meal_details','meal_images','meal_ingredients','meal_cooking_methods','meal_tags','meal_analysis'];
 const hasKey=(o,k)=>!!o&&Object.prototype.hasOwnProperty.call(o,k);
 if(REQUIRED.some(k=>!hasKey(row,k)))throw Error('保存結果を確認できません。');
 if(row.user_id!==owner)throw Error('保存結果を確認できません。');
 const d=Array.isArray(row.meal_details)?(row.meal_details.length===1?row.meal_details[0]:undefined):row.meal_details;
 if(!d||typeof d!=='object'||d.meal_id!==id||d.user_id!==owner)throw Error('保存結果を確認できません。');
 for(const embed of ['meal_images','meal_ingredients','meal_cooking_methods','meal_tags','meal_analysis'])if(!Array.isArray(row[embed]))throw Error('保存結果を確認できません。');
 for(const img of row.meal_images)if(!img||typeof img!=='object'||img.meal_id!==id||img.user_id!==owner)throw Error('保存結果を確認できません。');
 for(const embed of ['meal_ingredients','meal_cooking_methods','meal_tags'])for(const r of row[embed])if(!r||typeof r!=='object'||r.meal_id!==id||r.user_id!==owner||!hasKey(r,'value'))throw Error('保存結果を確認できません。');
 for(const r of row.meal_analysis)if(!r||typeof r!=='object'||r.meal_id!==id||r.user_id!==owner||!hasKey(r,'image_id')||!hasKey(r,'result'))throw Error('保存結果を確認できません。');
 const mealFields={};for(const k of ['eaten_at','meal_period','category','genre','staple_food','volume_visual','vegetable_level','drink_status','drink_type','review_status','ai_confidence'])mealFields[k]=row[k];
 return {userId:row.user_id,mealFields,metadata:row.navi_metadata,details:d,images:row.meal_images,ingredients:row.meal_ingredients.map(r=>r.value),cookingMethods:row.meal_cooking_methods.map(r=>r.value),tags:row.meal_tags.map(r=>r.value),analysis:row.meal_analysis.map(r=>({image_id:r.image_id,result:r.result}))};
}

export class MealClient extends ReadOnlyClient{
 async mealDeleteRequest(action,row){
  const s=await this.fresh();
  const body={action};
  if(row){if(!/^[a-f0-9-]{36}$/i.test(row.id)||!Number.isInteger(row.revision))throw Error('履歴を再取得してください。');body.meal_id=row.id;body.revision=row.revision;}
  try{
   const r=await this.request(this.config.url+'/functions/v1/navi-meal-delete',{method:'POST',headers:{Authorization:'Bearer '+s.access_token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(45000)});
   if(!r.ok)throw Error('unconfirmed');
   const result=await r.json();if(this.session()?.user?.id!==s.user.id)throw Error('changed');return result;
  }catch{throw Error('削除の完了を確認できませんでした。履歴を再取得してください。写真削除が未完了の場合は再試行できます。');}
 }
 deleteMeal(row){return this.mealDeleteRequest('delete',row);}
 resumeMealDeletions(){return this.mealDeleteRequest('resume');}
 async restoreMealLearning(row){
  if(!canRestoreMealLearning(row)||!/^[a-f0-9-]{36}$/i.test(row.id)||!Number.isInteger(row.revision))throw Error('履歴を再取得してから操作してください。');
  try{const session=await this.fresh();return await this.send('/rest/v1/rpc/restore_navi_meal_learning',{mid:row.id,expected_revision:row.revision},session.access_token);}
  catch{throw Error('学習対象への変更を確認できませんでした。履歴を再取得してください。');}
 }
 async originalExists(path){
  const s=await this.fresh();
  if(!path.startsWith(s.user.id+'/')||path.includes('..'))throw Error('写真の所有者不正');
  const split=path.lastIndexOf('/'),name=path.slice(split+1);
  const rows=await this.send('/storage/v1/object/list/'+PHOTO_BUCKET,{prefix:path.slice(0,split),search:name,limit:100,offset:0},s.access_token);
  if(!Array.isArray(rows)||rows.some(r=>typeof r.name!=='string'))throw Error('Storage一覧を確認できません');
  return rows.some(r=>r.name===name);
 }
 async removePendingOriginals(paths){const s=await this.fresh();if(paths.some(p=>!p.startsWith(s.user.id+'/')||p.includes('..')))throw Error('写真の所有者不正');return this.send('/storage/v1/object/'+PHOTO_BUCKET,{prefixes:paths},s.access_token,'DELETE');}
 async readOriginal(path){const s=await this.fresh();if(!path.startsWith(s.user.id+'/')||path.includes('..'))throw Error('写真の所有者不正');const r=await this.request(this.config.url+'/storage/v1/object/authenticated/'+PHOTO_BUCKET+'/'+path,{cache:'no-store',headers:{apikey:this.config.publishableKey,Authorization:'Bearer '+s.access_token},signal:AbortSignal.timeout(60000)});if(!r.ok){const body=await r.json().catch(()=>({}));const e=Error('原画を取得できません（HTTP '+r.status+'）');e.status=r.status;e.notFound=r.status===404||body.error==='not_found'||body.code==='NoSuchKey'||body.message==='Object not found';throw e;}return r.blob();}
 async uploadOriginal(path,file,sha){const s=await this.fresh();if(!path.startsWith(s.user.id+'/')||path.includes('..'))throw Error('写真の所有者不正');const r=await this.request(this.config.url+'/storage/v1/object/'+PHOTO_BUCKET+'/'+path,{method:'POST',headers:{apikey:this.config.publishableKey,Authorization:'Bearer '+s.access_token,'Content-Type':file.type,'x-upsert':'false'},body:file,signal:AbortSignal.timeout(120000)});if(!r.ok){const error=await r.json().catch(()=>({}));if(r.status===409||error.error==='Duplicate'||String(error.message).includes('already exists')){const old=await this.readOriginal(path);const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',await old.arrayBuffer()))].map(x=>x.toString(16).padStart(2,'0')).join('');if(hash===sha)return;}throw Error('原画保存に失敗しました（HTTP '+r.status+'）。入力を変えずに再試行してください。');}}
 async mealRpc(name,args,expectedOwner=null){
  if(!['save_navi_meal','exclude_navi_meal'].includes(name))throw Error('未対応の食事操作です。');
  const s=await this.fresh();
  if(expectedOwner&&s.user?.id!==expectedOwner)throw Error('ログイン状態が変わりました。');
  const r=await this.request(this.config.url+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:this.config.publishableKey,Authorization:'Bearer '+s.access_token,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(25000)});
  if(!r.ok){const e=await r.json().catch(()=>({}));const code=e.code||'',pgMessage=String(e.message||'');const clientError=r.status>=400&&r.status<500;if(!clientError)throw Object.assign(Error('保存を確認できませんでした。入力を変えずに再試行してください（HTTP '+r.status+'）。'),{httpStatus:r.status});if(code==='PGRST202'||code==='42703')throw Object.assign(Error('食事統合用のDB更新が未適用です。入力を残して停止しました。'),{saveRejected:true,reason:'schema_unapplied',code,httpStatus:r.status});if(code==='23505'||pgMessage.includes('NAVI_DUPLICATE'))throw Object.assign(Error('同じ写真または同じ時間帯・店舗の記録があります。保存済み履歴を確認してください。'),{saveRejected:true,reason:'duplicate',code:code||'23505',httpStatus:r.status});if(code==='P0001'){const reason=pgMessage.includes('Deleted meal identity')?'deleted_meal_identity':pgMessage==='Metadata too large'?'metadata_too_large':pgMessage.startsWith('Existing record differs')?'existing_record_differs':'server_validation';const text=reason==='deleted_meal_identity'?'この記録IDは削除済みの記録と同じため、再登録できません。自動では再送も新しいIDでの保存もしません。':reason==='metadata_too_large'?'保存データが大きすぎるため、サーバーが保存を拒否しました。':reason==='existing_record_differs'?'同じ記録IDの保存済み記録と内容が異なります。保存済み履歴を確認してください。':'サーバー側の確認で保存が拒否されました（'+pgMessage+'）。';throw Object.assign(Error(text),{saveRejected:true,reason,code,pgMessage,httpStatus:r.status});}if(code==='23514'||code==='22001')throw Object.assign(Error('保存内容がデータの条件を満たさないため、サーバーが保存を拒否しました。'),{saveRejected:true,reason:'constraint',code,httpStatus:r.status});throw Object.assign(Error('保存を確認できませんでした。入力を変えずに再試行してください（HTTP '+r.status+'）。'),{httpStatus:r.status});}
  return r.status===204?null:r.json();
 }
 async editMeal(row,patch){
  if(!/^[a-f0-9-]{36}$/i.test(row.id)||!Number.isInteger(row.revision))throw Error('履歴を再取得してから編集してください。');
  const allowed=['eaten_at','store_id','unlinked_store_name','dish_name','comment','amount_jpy','satisfaction'];
  if(Object.keys(patch).some(k=>!allowed.includes(k)))throw Error('未対応の編集項目です。');
  for(const [key,min,max] of [['amount_jpy',0,2147483647],['satisfaction',1,5]]){
   if(key in patch && patch[key]!==null && (!Number.isInteger(patch[key]) || patch[key]<min || patch[key]>max))throw Error('金額または満足度が正しくありません。');
  }
  const session=await this.fresh();
  try{return await this.send('/rest/v1/rpc/edit_meal_details',{meal_id:row.id,expected_revision:row.revision,patch},session.access_token);}catch{throw Error('編集を保存できませんでした。履歴を再取得して確認してください。');}
 }
 async duplicatePhotoMeals(meal,owner){
  const fingerprints=[...new Set((meal.images||[]).map(i=>i.fingerprint))];if(!fingerprints.length)return [];
  if(!fingerprints.every(f=>typeof f==='string'&&/^[a-f0-9]{64}$/.test(f))||!/^[a-f0-9-]{36}$/i.test(meal.id))throw Error('写真指紋または記録IDが不正です。');
  const session=await this.fresh();if(session.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  const rows=await this.send('/rest/v1/meal_images?select=meal_id&user_id=eq.'+encodeURIComponent(owner)+'&meal_id=neq.'+meal.id+'&fingerprint=in.('+fingerprints.join(',')+')&limit=5',undefined,session.access_token,'GET');
  if(this.session()?.user?.id!==owner||!Array.isArray(rows))throw Error('写真の重複確認ができません。');return rows;
 }
 async savedMealExists(id,owner){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw Error('保存待ちIDが不正です。');
  const s=await this.fresh();if(s.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  const rows=await this.send('/rest/v1/meals?select=id&id=eq.'+encodeURIComponent(id)+'&user_id=eq.'+encodeURIComponent(owner),undefined,s.access_token,'GET');
  if(this.session()?.user?.id!==owner||!Array.isArray(rows)||rows.some(r=>r.id!==id))throw Error('保存結果を確認できません。');
  return rows.length===1;
 }
 async savedMealRecord(id,owner){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw Error('保存待ちIDが不正です。');
  const s=await this.fresh();if(s.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  const select=SAVED_MEAL_SELECT;
  const rows=await this.send('/rest/v1/meals?select='+select+'&id=eq.'+encodeURIComponent(id)+'&user_id=eq.'+encodeURIComponent(owner),undefined,s.access_token,'GET');
  if(this.session()?.user?.id!==owner||!Array.isArray(rows)||rows.length>1||rows.some(r=>r.id!==id))throw Error('保存結果を確認できません。');
  if(!rows.length)return null;
  return savedMealSnapshotFromRow(rows[0],id,owner);
 }
 async savedMealAiBits(id,owner){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw Error('保存待ちIDが不正です。');
  const s=await this.fresh();if(s.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  // Read-only RPC (get_navi_meal_ai_confidence_bits): returns the stored
  // ai_confidence as exact float4 bits, a null_value marker, or SQL NULL
  // (PostgREST: JSON null) when the record is not visible to the caller.
  // HTTP errors — including 403/404 while the RPC is not applied — throw
  // from send(), and the caller treats any throw as unverifiable.
  const data=await this.send('/rest/v1/rpc/get_navi_meal_ai_confidence_bits',{p_meal_id:id},s.access_token);
  if(this.session()?.user?.id!==owner)throw Error('保存結果を確認できません。');
  if(data===null)return {status:'not_found',bits:null};
  if(!data||typeof data!=='object'||Array.isArray(data))throw Error('保存結果を確認できません。');
  if(data.status==='null_value'){if(data.ai_bits!==null)throw Error('保存結果を確認できません。');return {status:'null_value',bits:null};}
  if(data.status==='found'){if(typeof data.ai_bits!=='string'||!/^[0-9a-f]{8}$/.test(data.ai_bits))throw Error('保存結果を確認できません。');return {status:'found',bits:data.ai_bits};}
  throw Error('保存結果を確認できません。');
 }
 async savedMealSnapshot(id,owner){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw Error('保存待ちIDが不正です。');
  const s=await this.fresh();if(s.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  // Read-only RPC (get_navi_meal_verification_snapshot): returns the
  // whole stored record in the SAVED_MEAL_SELECT shape plus ai_bits,
  // all read by a single statement, so the record and the bits always
  // describe one database snapshot — no cross-instant composition.
  // SQL NULL (PostgREST: JSON null) means the record is not visible
  // to the caller; the reason (deleted, another owner's, never
  // existed) is not distinguished. HTTP errors — including 403/404
  // while the RPC is not applied — throw from send(), and the caller
  // keeps the journal on any throw (v04: no fallback to method A).
  const data=await this.send('/rest/v1/rpc/get_navi_meal_verification_snapshot',{p_meal_id:id},s.access_token);
  if(this.session()?.user?.id!==owner)throw Error('保存結果を確認できません。');
  if(data===null)return null;
  if(!data||typeof data!=='object'||Array.isArray(data))throw Error('保存結果を確認できません。');
  if(data.id!==id||!Object.prototype.hasOwnProperty.call(data,'ai_bits'))throw Error('保存結果を確認できません。');
  const record=savedMealSnapshotFromRow(data,id,owner);
  // ai_bits must agree with ai_confidence: null exactly when the
  // stored value is NULL, otherwise the exact float4 bits as 8
  // lowercase hex digits. An inconsistent pair is malformed input,
  // never a match: it throws, like any other malformed reply.
  if(record.mealFields.ai_confidence===null){
   if(data.ai_bits!==null)throw Error('保存結果を確認できません。');
   return {record,aiBits:{status:'null_value',bits:null}};
  }
  // G-R05 (v05): a non-NULL stored ai_confidence must itself be a
  // finite number inside the specified range [0, 1], and its own
  // float32 bit pattern must agree with the ai_bits supplied in the
  // same reply. Any disagreement is a malformed reply: it throws,
  // the caller keeps the journal, and nothing is treated as saved.
  // No other field's agreement can excuse an ai_confidence mismatch.
  const storedAi=record.mealFields.ai_confidence;
  if(typeof storedAi!=='number'||!Number.isFinite(storedAi)||storedAi<0||storedAi>1)throw Error('保存結果を確認できません。');
  const aiView=new DataView(new ArrayBuffer(4));
  aiView.setFloat32(0,storedAi===0?0:storedAi);
  const storedBits=aiView.getUint32(0).toString(16).padStart(8,'0');
  if(storedBits!==data.ai_bits)throw Error('保存結果を確認できません。');
  if(typeof data.ai_bits!=='string'||!/^[0-9a-f]{8}$/.test(data.ai_bits))throw Error('保存結果を確認できません。');
  return {record,aiBits:{status:'found',bits:data.ai_bits}};
 }
 async mealRows(offset=0){const s=await this.fresh();return this.send('/rest/v1/meals?select=id,navi_metadata&order=id&limit=100&offset='+offset,undefined,s.access_token,'GET');}
 async historyPage(offset=0){
  const history=await this.rpc('get_meal_history',{page_size:100,page_offset:offset});
  const ids=history.records.map(r=>r.id);if(!ids.length)return history.records;
  const s=await this.fresh();const extras=await this.send('/rest/v1/meals?select=id,navi_metadata&id=in.('+ids.join(',')+')',undefined,s.access_token,'GET');
  const byId=new Map(extras.map(r=>[r.id,r.navi_metadata||{}]));
  return history.records.map(r=>({...r,navi_metadata:byId.get(r.id)||{},is_test:byId.get(r.id)?.is_test===true,exclude_from_learning:byId.get(r.id)?.exclude_from_learning===true}));
 }
 async mealPhotos(id){if(!/^[a-f0-9-]{36}$/i.test(id))throw Error('記録ID不正');const s=await this.fresh();return this.send('/rest/v1/meal_images?select=id,thumbnail,file_name,taken_at&meal_id=eq.'+id,undefined,s.access_token,'GET');}
 async photoStoreSearch(point,name=''){
  await this.verifyNaviOwner();
  const owner=this.session()?.user?.id;if(!owner)throw Error('ログイン状態を確認してください。');
  const registered=await this.stores();
  if(this.session()?.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  const external=await searchPhotoOsm(point);
  if(this.session()?.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  return {...external,candidates:rankPhotoStores(mergePhotoStores(registered,external.candidates,point),name)};
 }
 async nearbyPhotoStores(point){
  if(!validPoint(point)||(point.latitude===0&&point.longitude===0))throw Error('写真GPSが正しくありません。');
  const owner=this.session()?.user?.id;if(!owner)throw Error('ログイン状態を確認してください。');
  const rows=await this.stores();
  if(this.session()?.user?.id!==owner)throw Error('ログイン状態が変わりました。');
  return filterNearbyPhotoStores(rows,point);
 }
 async confirmStore(candidate){
  await this.verifyNaviOwner();const session=await this.fresh();
  const existing=registrationMatch(await this.stores(),candidate);
  if(this.session()?.user?.id!==session.user.id)throw Error('ログイン状態が変わりました。');
  if(existing)return existing;
  const id=await this.send('/rest/v1/rpc/confirm_navi_store',{p_name:candidate.name,p_latitude:candidate.latitude,p_longitude:candidate.longitude,p_confirmed:true},session.access_token);
  if(this.session()?.user?.id!==session.user.id)throw Error('ログイン状態が変わりました。');return id;
 }
 async stores(){const s=await this.fresh();const rows=await this.send('/rest/v1/stores?select=id,name,area,latitude,longitude&is_test=eq.false&order=name&limit=1000',undefined,s.access_token,'GET');if(this.session()?.user?.id!==s.user.id)throw Error('ログイン状態が変わりました。');if(!Array.isArray(rows)||rows.length>=1000)throw Error('店舗一覧を完全に確認できません。登録を中止しました。');return rows;}
 async context(){const value=await super.context();try{value.history={ok:true,data:{schema_version:1,records:(await this.historyPage()).filter(r=>!(value.stores?.data||[]).some(s=>s.is_test&&s.id===r.store_id))}};}catch{value.history={ok:false,error:'共通履歴の追加情報を取得できません。DB更新または接続を確認してください。'};}return value;}
}
