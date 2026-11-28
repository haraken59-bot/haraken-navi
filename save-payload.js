// Persistence projection and size gate for meal saves.
//
// The recommendation flow attaches bulky working data to candidates (above
// all hidaka_context: the full Hidaka order history). That data is needed to
// build the recommendation, but it must not be persisted: save_navi_meal
// rejects navi_metadata whose JSONB text form exceeds 100,000 characters.
// This module projects candidate snapshots down to the fields every read
// path actually uses, replaces hidaka_context with a compact summary, and
// checks the projected metadata size before any photo upload or RPC call.
//
// The projection is idempotent: applying it to already projected data
// returns the same content, so a journal entry written by any version can
// be retried safely by a fixed client.

export const METADATA_MAX_UTF8_BYTES = 80_000;
export const METADATA_MAX_ESTIMATED_JSONB_CHARS = 90_000;

// Identity, display, provenance and recommendation context of a candidate.
// Anything not listed here (score internals, fetch-time bulk, order
// details) is recommendation-time working data and is not persisted.
const CANDIDATE_KEYS = [
  'id', 'base_candidate_id', 'store_id',
  'name', 'dish', 'kind', 'mode', 'app', 'visit_mode',
  'tags', 'price',
  'source', 'source_kind', 'sources', 'source_details', 'aliases', 'osm_id',
  'confidence', 'observed_at', 'satisfaction',
  'visited', 'is_new',
  'latitude', 'longitude',
];

export function buildHidakaSummary(context) {
  // Field paths follow hidakaContext() in hidaka-context.js: aggregates
  // live under order_summary, bottles under shochu_status, and each
  // order's satisfaction is already lifted from its feedback.
  if (!context || typeof context !== 'object') return null;
  const orders = Array.isArray(context.recent_orders) ? context.recent_orders : [];
  let latest = null, latestTime = -Infinity;
  for (const order of orders) {
    // Compare as instants, not as strings; visited_at is a further
    // candidate field for the order time. Invalid or missing values are
    // skipped safely.
    const at = [order?.ordered_at, order?.eaten_at, order?.visited_at].find(v => v != null && Number.isFinite(Date.parse(v)));
    if (at != null && Date.parse(at) > latestTime) { latestTime = Date.parse(at); latest = new Date(latestTime).toISOString(); }
  }
  const ratings = orders.map(o => o?.satisfaction).filter(Number.isFinite);
  const summary = context.order_summary || {};
  return {
    store: context.store ? { id: context.store.id ?? null, name: context.store.name ?? null } : null,
    recent_order_count: orders.length,
    latest_order_at: latest,
    average_satisfaction: ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null,
    frequent_actual_items: (Array.isArray(summary.frequent_actual_items) ? summary.frequent_actual_items : [])
      .slice(0, 10).map(item => ({ name: item?.name ?? null, order_count: item?.order_count ?? null })),
    skewer_trend: summary.skewer_trend ?? null,
    bottles: (Array.isArray(context.shochu_status?.bottles) ? context.shochu_status.bottles : [])
      .slice(0, 20).map(b => ({
        name: b?.name ?? b?.brand ?? null,
        remaining_percent: b?.remaining_percent ?? null,
        status: b?.status ?? null,
      })),
    history_source: context.history_source ?? null,
    snapshot_at: context.snapshot_at ?? context.generated_at ?? null,
  };
}

export function projectCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return candidate;
  const out = {};
  for (const key of CANDIDATE_KEYS) if (key in candidate) out[key] = candidate[key];
  if (candidate.hidaka_context) out.hidaka_summary = buildHidakaSummary(candidate.hidaka_context);
  else if (candidate.hidaka_summary) out.hidaka_summary = candidate.hidaka_summary;
  return out;
}

const CANDIDATE_FIELDS = ['first_recommendation', 'initial_choice', 'latest_choice', 'fallback'];

export function projectMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return metadata;
  const out = { ...metadata };
  for (const key of CANDIDATE_FIELDS) if (out[key]) out[key] = projectCandidate(out[key]);
  if (Array.isArray(out.presented_candidates)) out.presented_candidates = out.presented_candidates.map(projectCandidate);
  if (Array.isArray(out.transitions)) {
    out.transitions = out.transitions.map(event => {
      if (!event || typeof event !== 'object') return event;
      const next = { ...event };
      if (next.candidate) next.candidate = projectCandidate(next.candidate);
      if (next.from) next.from = projectCandidate(next.from);
      return next;
    });
  }
  return out;
}

export function utf8ByteLength(text) {
  return new TextEncoder().encode(text).length;
}

// Conservative estimate of PostgreSQL's length(meta::text) for a JSONB
// value, from its compact JSON.stringify form. JSONB text output inserts a
// space after every ':' and ',' separator; occurrences inside string
// literals are counted too, which only inflates the estimate. JS string
// length counts UTF-16 code units, which is >= the code point count
// PostgreSQL uses, so astral characters also inflate the estimate. Number
// reformatting by JSONB is bounded and absorbed by the headroom between
// METADATA_MAX_ESTIMATED_JSONB_CHARS and the server limit of 100,000.
function expandedNumberLength(token) {
  const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(token);
  if (!m) return token.length;
  const digits = (m[2] + (m[3] || '')).replace(/^0+/, '') || '0';
  const exp = parseInt(m[4], 10);
  const len = exp >= 0 ? digits.length + exp : 2 + (-exp - 1) + digits.length;
  return len + (m[1] ? 1 : 0);
}

export function estimateJsonbTextLength(json) {
  // JSONB prints object/array separators with a following space
  // ({"a": 1, "b": 2}), so each separator in the compact text can grow by
  // one character; counting two per separator keeps the estimate an upper
  // bound even for separator-dense payloads (occurrences inside string
  // literals only inflate it further, which is the safe direction).
  let separators = 0;
  for (const ch of json) if (ch === ':' || ch === ',') separators += 2;
  // JSONB prints numeric values in plain decimal form, expanding exponent
  // notation (1e-7 becomes 0.0000001). Allow for that expansion per number
  // token; matches inside string literals only inflate the estimate.
  let expansion = 0;
  const re = /-?\d+(?:\.\d+)?[eE][+-]?\d+/g;
  let m;
  while ((m = re.exec(json)) !== null) expansion += Math.max(0, expandedNumberLength(m[0]) - m[0].length);
  return json.length + separators + expansion;
}

export function metadataSize(metadata) {
  const json = JSON.stringify(metadata);
  return { bytes: utf8ByteLength(json), estimatedJsonbChars: estimateJsonbTextLength(json) };
}

export function assertMetadataSize(metadata) {
  const size = metadataSize(metadata);
  if (size.bytes > METADATA_MAX_UTF8_BYTES || size.estimatedJsonbChars > METADATA_MAX_ESTIMATED_JSONB_CHARS) {
    throw Object.assign(
      Error('保存データ（メタデータ）が大きすぎるため、送信を停止しました。入力は保持されています。'),
      { saveRejected: true, reason: 'metadata_too_large_client', metadataBytes: size.bytes, metadataEstimatedJsonbChars: size.estimatedJsonbChars },
    );
  }
  return size;
}

// Key-order-insensitive deep equality for JSON values (arrays stay
// order-sensitive). Used to compare a stored record against the journal
// entry without depending on PostgreSQL's text representation; a plain
// JSON.stringify MD5 is NOT equivalent to the payload_hash the database
// computes from its JSONB text form, so equality is decided on the parsed
// values returned by the API instead.
export function deepEqualJson(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqualJson(v, b[i]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
  }
  return false;
}
