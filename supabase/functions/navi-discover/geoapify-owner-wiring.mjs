// REVIEW ONLY. Call only after existing Auth server and owner check.
import {createGeoDbAdapter} from './geoapify-db-adapter.mjs';
import {createGeoRequestFactory} from './geoapify-request-factory.mjs';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function createOwnerGeoWiring({database,ownerId,readEnv,transport}) {
  const adapter=createGeoDbAdapter(database);
  return async ({deadline,signal,identity}) => {
    if(!UUID.test(ownerId||'') || identity?.user_id!==ownerId) throw Error('geo_owner_denied');
    // Default manual. Auto requires separate approval and both server and DB flags.
    const auto=readEnv('NAVI_GEO_AUTO_ISSUE')==='true';
    const attemptId=auto?crypto.randomUUID():readEnv('NAVI_GEO_APPROVED_ATTEMPT_ID');
    if(!UUID.test(attemptId||'')) throw Error('geo_attempt_missing');
    return createGeoRequestFactory({...adapter,enabled:()=>readEnv('GEOAPIFY_SUPPLEMENT_ENABLED')==='true' && (readEnv('NAVI_GEO_AUTO_ISSUE')==='true')===auto,reserve:auto?adapter.issueAndReserve:adapter.reserve,transport,resolveTrustedAttempt:async()=>({ownerId,attemptId})})({deadline,signal});
  };
}
