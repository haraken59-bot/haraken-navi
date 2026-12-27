// REVIEW ONLY: existing lazy database connection; no direct table writes.
export function createGeoDbAdapter(database) {
  async function one(sql, args) {
    let result;
    await database.withConnection(async client => {
      const r = await client.query(sql, args);
      if (r.rows.length !== 1) throw Error('geo_db_result');
      result = r.rows[0].value;
    });
    return result;
  }
  return {
    dispatch: ({attemptId,ownerId}) => one('SELECT public.dispatch_navi_geoapify_request($1::uuid,$2::uuid) AS value',[attemptId,ownerId]),
    inspect: ({attemptId,ownerId}) => one('SELECT public.inspect_navi_geoapify_request($1::uuid,$2::uuid) AS value',[attemptId,ownerId]),
    issueAndReserve: ({attemptId,ownerId}) => one('SELECT public.issue_navi_geoapify_request($1::uuid,$2::uuid) AS value',[attemptId,ownerId]),
    reserve: ({attemptId,ownerId}) => one('SELECT public.acquire_navi_geoapify_request($1::uuid,$2::uuid) AS value',[attemptId,ownerId]),
    settle: ({attemptId,ownerId,outcome}) => one('SELECT public.settle_navi_geoapify_request($1::uuid,$2::uuid,$3::text) AS value',[attemptId,ownerId,outcome]),
  };
}
