// REVIEW ONLY. Trusted context must be supplied by the authenticated server adapter.
import {createGuardedGeoRequest} from './geoapify-guarded-request.mjs';
export function createGeoRequestFactory({reserve,dispatch,enabled,inspect,settle,transport,resolveTrustedAttempt,now=Date.now}) {
  if(typeof resolveTrustedAttempt!=='function')throw Error('geo_identity_config');
  const guarded=createGuardedGeoRequest({reserve,dispatch,enabled,inspect,settle,transport,now});
  return async ({deadline,signal})=>{
    if(signal?.aborted || !Number.isFinite(deadline) || now()>=deadline)throw Error('geo_deadline');
    const identity=await resolveTrustedAttempt();
    if(!identity?.ownerId || !identity?.attemptId)throw Error('geo_identity_missing');
    const context={ownerId:identity.ownerId,attemptId:identity.attemptId,deadline};
    let used=false;
    return async (url,options={})=>{
      if(used || signal?.aborted)throw Error('geo_request_denied');
      used=true;
      return guarded(url,options,context);
    };
  };
}
