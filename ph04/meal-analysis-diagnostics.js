// PH-04: diagnostics collector for the Android real-device test plan.
// NOT a user-facing feature and NOT a permanent screen: the host app only
// wires this up during the stage-3 device check, and the log is exported
// by the tester (console / share sheet) and then discarded.
//
// v02 (§5): log entries are redacted before storage. Keys that could carry
// a photo, credentials or personal data (photo/image/blob/token/auth/
// owner/user/meal/photo ids, urls, data URIs) are dropped, and long
// base64-like strings are dropped wherever they appear, so a diagnostics
// export can never leak photo bytes or authentication material.

const SENSITIVE_KEY = /photo|image|blob|token|auth|password|secret|owner|user|meal|url|uri|data/i;
const BASE64_LIKE = /^[A-Za-z0-9+/=_-]{64,}$/;

export function redactDiagnosticData(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (SENSITIVE_KEY.test(k)) continue;
    if (typeof v === 'string' && (BASE64_LIKE.test(v) || v.startsWith('data:'))) continue;
    if (typeof v === 'number' || typeof v === 'boolean' || v == null) out[k] = v;
    else if (typeof v === 'string' && v.length <= 64) out[k] = v;
    // objects / arrays / long strings are dropped rather than risk leakage
  }
  return out;
}

export function createDiagnostics() {
  const events = [];
  const t0 = Date.now();
  return {
    log(kind, data = {}) {
      events.push({ at_ms: Date.now() - t0, kind, ...redactDiagnosticData(data) });
    },
    // One-line-per-event text the tester can paste into the test record.
    exportText() {
      return events.map(e => JSON.stringify(e)).join('\n');
    },
    summary() {
      const by = {};
      for (const e of events) by[e.kind] = (by[e.kind] || 0) + 1;
      const inferences = events.filter(e => e.kind === 'inference');
      return {
        counts: by,
        inference_ms: inferences.map(e => e.duration_ms ?? null),
        model_fetch: events.find(e => e.kind === 'model_fetch') || null,
      };
    },
    clear() { events.length = 0; },
  };
}
