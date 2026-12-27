// Review candidate only. No default transport or authorization fallback.
// reserve must atomically consume a one-shot grant and persist unresolved state.
// settle must durably record outcome for that same grant. Unknown remains blocked.
export function createGuardedGeoRequest({reserve, dispatch, enabled, inspect, mono=()=>performance.now(), settle, transport, now=Date.now}) {
  if (![reserve,dispatch,enabled,inspect,settle,transport].every(x=>typeof x==='function')) throw Error('geo_guard_config');
  return async (url, options={}, context={}) => {
    const target=new URL(url);
    if(target.origin!=='https://api.geoapify.com'||target.pathname!=='/v2/places'||target.username||target.password||target.hash) throw Error('geo_guard_target');
    if(target.searchParams.get('limit')!=='20'||target.searchParams.get('categories')!=='catering'||
       [...target.searchParams.keys()].sort().join(',')!=='apiKey,categories,filter,lang,limit'||
       !target.searchParams.get('apiKey'))throw Error('geo_parameters');
    if(options.signal?.aborted || !Number.isFinite(context.deadline) || now()>=context.deadline) throw Error('geo_guard_deadline');
    if(!context.attemptId || !context.ownerId) throw Error('geo_guard_identity');
    const id={ownerId:context.ownerId,attemptId:context.attemptId};
    const started=now(), mark=mono();
    let grant;
    try {grant=await reserve(id)} catch {throw Error('geo_reservation_unknown')}
    if(grant?.allowed!==true || grant.attemptId!==id.attemptId || !Number.isInteger(grant.validMs) || grant.validMs<1 || grant.validMs>5000)throw Error('geo_guard_denied');
    function live(){
      const wall=now(),elapsed=mono()-mark;
      return enabled()===true && !options.signal?.aborted && wall>=started && wall<context.deadline &&
        elapsed>=0 && Math.max(elapsed,wall-started)<Math.min(grant.validMs,context.deadline-started);
    }
    if(!live())throw Error('geo_pre_send_stop');
    let accepted;
    try{accepted=await dispatch(id)}catch{throw Error('geo_dispatch_unknown')}
    if(accepted!==true||!live())throw Error('geo_dispatch_denied');
    let response;
    try { response=await transport(target.href,{method:'GET',signal:options.signal,credentials:'omit',redirect:'error'}); }
    catch { throw Error('geo_guard_unresolved'); }
    if(!response || !Number.isInteger(response.status)||response.status<200||response.status>599||response.redirected) throw Error('geo_guard_unresolved');
    let data;
    if(response.status===200){
      try{data=await response.json()}catch{throw Error('geo_guard_unresolved')}
      if(!Array.isArray(data?.features)||data.features.length>20||options.signal?.aborted||now()>=context.deadline)throw Error('geo_guard_unresolved');
    }else if(response.status!==429){throw Error('geo_guard_unresolved')}
    const outcome=response.status===429?'rate_limited':'http_complete';
    let ok=false;
    try {ok=await settle({...id,outcome})===true} catch {ok=false}
    if(!ok){
      let state;
      try {state=await inspect(id)} catch {throw Error('geo_guard_unresolved')}
      if(state?.attempt!==id.attemptId || state.owner!==id.ownerId || state.outcome!==outcome || state.dispatched!==true)throw Error('geo_guard_unresolved');
    }
    return {ok:response.status===200,status:response.status,json:async()=>data};
  };
}
