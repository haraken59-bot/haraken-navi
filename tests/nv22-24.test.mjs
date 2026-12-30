import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {prepareNow,localAction} from '../now-context.js';
import {discoveryParams,scopeKey} from '../discovery.js';
import {DEFAULT_CONTEXT} from '../domain.js';
import {parseSearch} from '../supabase/functions/navi-discover/search-service.mjs';

const main=readFileSync(new URL('../main.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const meal=readFileSync(new URL('../meal-ui.js',import.meta.url),'utf8');
const startNow=main.slice(main.indexOf('async function startNow()'),main.indexOf("$('now').onclick="));
const resetHandler=meal.slice(meal.indexOf(" $('meal-reset').onclick="),meal.indexOf(" $('meal-save-recovery').onclick="));

test('NV22 explicit area and conditions survive actual startNow orchestration',async()=>{
 const wanted={...DEFAULT_CONTEXT,area:'基山町',budget:2500,minutes:30,mode:'drink',desire:'焼き鳥',category:'肉',portion:'軽め'};
 const elements=new Map(),$=id=>{if(!elements.has(id))elements.set(id,{disabled:false,textContent:'',focus(){}});return elements.get(id)};
 let gps=0,used=null,resetArg=null;
 const env={$,isMember:()=>false,guestActive:true,owner:'guest',ctx:{...wanted},fields(){return {...env.ctx}},beginDecision(arg){resetArg=arg;env.ctx.location=null;env.decision=null},calculation:0,decision:null,gpsAttempted:false,client:null,prepareNow:input=>prepareNow(input,{locate:async()=>{gps++;return {latitude:33,longitude:130}}}),historyReusable,calculate:async()=>{used={...env.ctx}}};
 const invoke=runInNewContext(startNow+'\nstartNow;',env);await invoke();assert.equal(resetArg,false);for(const k of ['area','budget','minutes','mode','desire','category','portion'])assert.equal(used[k],wanted[k]);assert.equal(gps,0);assert.equal($('now').disabled,false);
});
function historyReusable(){return false}
test('NV22 blank area GPS success, failure, and local action',async()=>{
 const base={...DEFAULT_CONTEXT,area:''};let calls=0;const gps=async()=>{calls++;return {latitude:33,longitude:130}};
 assert.equal((await prepareNow(base,{locate:gps})).needsLocation,false);assert.equal(calls,1);
 assert.equal((await prepareNow(base,{locate:async()=>{throw Error('denied')}})).needsLocation,true);
 const local={...base,desire:'家で食べる'};assert.equal(localAction(local),true);assert.equal((await prepareNow(local,{locate:gps})).needsLocation,false);assert.equal(calls,1);
});
test('NV24 single field and compatible region-empty contract for outside Fukuoka',()=>{
 assert.doesNotMatch(html,/id="region"/);assert.doesNotMatch(main,/\$\('region'\)/);assert.equal(DEFAULT_CONTEXT.region,'');
 for(const area of ['基山町','鳥栖駅','福岡市高取']){const ctx={...DEFAULT_CONTEXT,area,placeIndex:1};const p=discoveryParams(ctx),d=parseSearch(p);assert.equal(d.area,area);assert.equal(d.region,'');assert.equal(d.placeIndex,1);assert.match(scopeKey(ctx),/:1$/);}
 assert.match(main,/if\(ctx\.area\?\.trim\(\)\)ctx\.location=null;/);
});

function resetEnv({confirm=true,stored=null,readError=false,busy=false,photoBusy=false,checkingDeletion=false,deletionHidden=true,ownerChanges=false}={}){
 const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,{value:'draft',disabled:false,hidden:true,textContent:''});return nodes.get(id)};
 $('meal-delete-retry').hidden=deletionHidden;
 const events=[],photos=[{id:'photo'}],owner='owner';let who=owner;
 const env={$,guard:fn=>async()=>{try{await fn()}catch(e){events.push('error')}},busy,photoBusy,checkingDeletion,deletionCheckedOwner:owner,getOwner:()=>who,getClient:()=>({session:()=>({})}),formEpoch:1,storeSearchSeq:5,photos,current:{latitude:1},pending:{id:'pending'},pendingOriginalReplace:photos[0],storeLinkEditKey:'old',lastSaveError:{message:'old'},journal:{read:async()=>{events.push('read');if(ownerChanges)who='other';if(readError)throw Error('read');return stored}},window:{confirm:()=>{events.push('confirm');return confirm}},form:{reset(){events.push('reset')}},nowInput:()=> '2026-12-30T12:00',onReset:()=>events.push('onReset'),showPhotos:()=>events.push('showPhotos'),status:()=>events.push('status')};
 runInNewContext(resetHandler,env);return {env,events,$,run:()=> $('meal-reset').onclick()};
}
test('NV23 actual reset handler clears only draft and invalidates old epoch',async()=>{const x=resetEnv();await x.run();assert.equal(x.env.photos.length,0);for(const k of ['current','pending','pendingOriginalReplace','storeLinkEditKey','lastSaveError'])assert.equal(x.env[k],null);assert.equal(x.env.formEpoch,2);assert.equal(x.env.storeSearchSeq,6);assert.equal(x.$('meal-date').value,'2026-12-30T12:00');assert.deepEqual(x.events,['read','confirm','reset','onReset','showPhotos','status']);assert.equal(x.env.busy,false);assert.match(meal,/epoch!==formEpoch\|\|busy\)return/);});
for(const [label,opts] of [['cancel',{confirm:false}],['journal pending',{stored:{meal:{id:'pending'}}}],['journal read failure',{readError:true}],['save busy',{busy:true}],['photo busy',{photoBusy:true}],['deletion checking',{checkingDeletion:true}],['deletion pending',{deletionHidden:false}],['owner changed',{ownerChanges:true}]])test('NV23 preserves draft: '+label,async()=>{const x=resetEnv(opts);await x.run();assert.equal(x.env.photos.length,1);assert.equal(x.env.formEpoch,1);assert.equal(x.env.current.latitude,1);assert.ok(!x.events.includes('reset'));assert.ok(!x.events.includes('onReset'));});
