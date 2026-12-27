// Temporary stage diagnostics. Only these literal strings may reach the
// stage logger. Geoapify supplement branches reach it as branch literals
// only; the measured values are emitted separately, through the
// fixed-format supplement diagnostic line at the bottom of this file
// (formatSupplementDiag), never as free text.
const ALLOWED = new Set([
  'discover_entered','discover_params_ok','discover_complete','discover_failed',
  'geocode_cache_check','geocode_cache_hit','hotpepper_cache_check','hotpepper_cache_hit',
  'nominatim_lease_acquired','hotpepper_lease_acquired',
  'nominatim_request_started','nominatim_request_ok','nominatim_request_failed',
  'hotpepper_request_started','hotpepper_request_ok','hotpepper_request_failed',
  'nominatim_fetch_network_failed','nominatim_fetch_timeout','nominatim_http_non_ok',
  'nominatim_http_400','nominatim_http_401','nominatim_http_403','nominatim_http_404','nominatim_http_other_4xx',
  'nominatim_http_4xx','nominatim_http_429','nominatim_http_5xx',
  'nominatim_user_agent_header_set','nominatim_accept_header_set',
  'nominatim_response_content_type_json','nominatim_response_content_type_text','nominatim_response_has_retry_after',
  'nominatim_response_parse_failed','nominatim_response_empty','nominatim_response_ok',
  'db_state_failed','cache_failed','lease_failed','config_missing',
  'geoapify_disabled','geoapify_no_key','geoapify_limit_reached','geoapify_no_budget',
  'geoapify_not_needed','geoapify_failed','geoapify_error','geoapify_ok',
]);
export function stageLogger(log = value => console.warn(value)) {
  return value => { if (ALLOWED.has(value)) { try { log(value); } catch { /* No logger error exposure. */ } } };
}

// Supplement diagnostic record (improvement candidate v02, 2026-11-30).
// Unlike the stage logger above (branch literals only), this channel
// emits ONE fixed-format line carrying the supplement branch and the
// measured values:
//   geoapify_diag status=<branch> hp_elapsed_ms=<n> budget_ms=<n>
//     timeout_ms=<n> hint_match_count=<n|-> calls=<n|->
// The line is built exclusively from validated fields: the status must
// be one of the eight known branches (anything else drops the whole
// record), and every numeric field must be a finite, non-negative
// number (anything else renders as '-'). No other input property is
// ever read, so the API key, credentials, coordinates, the hint text
// or owner data cannot reach the log through this channel even if the
// caller passes extra properties.
const SUPPLEMENT_BRANCHES = new Set([
  'disabled','no_key','limit_reached','no_budget','not_needed','failed','error','ok',
]);
const diagNumber = (value) =>
  (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? String(Math.round(value)) : '-';
const diagCount = (value) =>
  (value === null || value === undefined) ? '-' : diagNumber(value);
export function formatSupplementDiag(diag) {
  if (!diag || !SUPPLEMENT_BRANCHES.has(diag.status)) return null;
  return 'geoapify_diag' +
    ' status=' + diag.status +
    ' hp_elapsed_ms=' + diagNumber(diag.hp_elapsed_ms) +
    ' budget_ms=' + diagNumber(diag.budget_ms) +
    ' timeout_ms=' + diagNumber(diag.timeout_ms) +
    ' hint_match_count=' + diagCount(diag.hint_match_count) +
    ' calls=' + diagCount(diag.calls);
}
export function supplementDiagLogger(log = value => console.warn(value)) {
  return diag => {
    const line = formatSupplementDiag(diag);
    if (line === null) return;
    try { log(line); } catch { /* No logger error exposure. */ }
  };
}
