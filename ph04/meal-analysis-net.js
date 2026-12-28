// PH-04: model download consent / network control (PH-R16 + PH-R23 + PH-R31).
// Pure decision logic plus a persistent consent store abstraction, so the
// rules are testable without a browser.
//
// PH-R23 rules added on top of the R16 decision table:
//  - A past consent is NOT a blanket licence for future re-downloads.
//    Consent is scoped: 'wifi_only' | 'any_once' | 'any_always'.
//  - 'any_once' is consumed by one download; a cache loss afterwards falls
//    back to the normal decision table (no unconditional mobile download).
//  - A decline is remembered; the user is not asked again on every meal.
//    The user can change the setting explicitly at any time.
//  - When the network type cannot be determined, decide on the safe side.
//
// PH-R31 tightening (v02):
//  - An explicit decline outranks EVERY automatic-download path, including
//    the Wi-Fi auto-download. A decline refuses NEW downloads / re-downloads
//    only; it does not disable analysis with an already-cached model
//    (decideModelFetch still returns USE_CACHE when cached).
//  - A corrupt or unreadable consent record fails safe: no download.
//  - 'wifi' alone never proves an unmetered connection: automatic download
//    requires metered === false explicitly. Unknown metered state defers.
//  - An 'any_once' consent is claimed atomically at download START via
//    claimOnce() on the store, so two tabs cannot spend the same one-time
//    consent twice. The plain consumeConsent() helper is kept for the
//    single-instance record update.

export const CONSENT_SCOPES = ['wifi_only', 'any_once', 'any_always'];

export function decideModelFetch({ cached, network, metered, consent }) {
  if (cached) return 'USE_CACHE';
  // PH-R31: corrupt consent record -> safe side, never download.
  if (consent?.corrupt) return 'DEFER';
  // PH-R31: explicit decline outranks Wi-Fi auto-download and any scope.
  if (consent?.declined) return 'DEFER';
  const scope = consent?.scope || null;
  if (scope === 'any_always') return 'DOWNLOAD_Q8';
  if (scope === 'any_once' && !consent.consumed) return 'DOWNLOAD_Q8';
  // Automatic download only on a network KNOWN to be wifi AND unmetered.
  const knownUnmeteredWifi = network === 'wifi' && metered === false;
  if (scope === 'wifi_only' && knownUnmeteredWifi) return 'DOWNLOAD_Q8';
  if (knownUnmeteredWifi) return 'DOWNLOAD_Q8';
  if (network === 'cellular' || metered === true) return 'DEFER';
  // Network / metered state unknown: ask once only if never answered.
  if (consent && consent.answered) return 'DEFER';
  return 'ASK_ONCE';
}

// Record the outcome of a download attempt against a consent record.
// An 'any_once' consent is consumed by the first completed download
// initiation, so a later cache loss cannot silently reuse it (PH-R23).
export function consumeConsent(consent, decision) {
  if (!consent) return consent;
  if (decision === 'DOWNLOAD_Q8' && consent.scope === 'any_once' && !consent.consumed) {
    return { ...consent, consumed: true, consumedAt: new Date().toISOString() };
  }
  return consent;
}

export function makeConsent({ scope, answered = true }) {
  if (scope != null && !CONSENT_SCOPES.includes(scope)) throw Error('unknown consent scope');
  return { scope, answered, consumed: false, version: 0, updatedAt: new Date().toISOString() };
}

export function declineConsent() {
  return { scope: null, answered: true, declined: true, consumed: false, version: 0, updatedAt: new Date().toISOString() };
}

function isValidConsentShape(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (v.scope != null && !CONSENT_SCOPES.includes(v.scope)) return false;
  if (typeof v.answered !== 'boolean') return false;
  return true;
}

// A backend is { get(key), set(key, value), remove(key) } and MAY provide
// atomicUpdate(key, fn) -> { applied, value } which must serialize the
// read-modify-write cycle. createMemoryBackend() below provides one via a
// promise-chain mutex (same-process tabs/workers in tests). In the browser
// the app backend should back atomicUpdate with the Web Locks API
// (navigator.locks) so the guarantee extends across real tabs; without an
// atomic backend, claimOnce() refuses rather than risking a double spend.
export function createMemoryBackend() {
  const map = new Map();
  let chain = Promise.resolve();
  return {
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async set(key, value) { map.set(key, value); },
    async remove(key) { map.delete(key); },
    atomicUpdate(key, fn) {
      const run = chain.then(async () => {
        const raw = map.has(key) ? map.get(key) : null;
        const current = raw ? JSON.parse(raw) : null;
        const { next, applied } = fn(current);
        if (applied) map.set(key, JSON.stringify(next));
        return { applied, value: applied ? next : current };
      });
      chain = run.then(() => {}, () => {});
      return run;
    },
  };
}

export function createConsentStore(backend, key = 'haraken-navi-ph04-model-consent') {
  return {
    async read() {
      let raw;
      try { raw = await backend.get(key); } catch { return { corrupt: true, scope: null, answered: true, consumed: false }; }
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw);
        // PH-R31: a damaged record is not "no consent"; it fails safe.
        if (!isValidConsentShape(parsed)) return { corrupt: true, scope: null, answered: true, consumed: false };
        return parsed;
      } catch { return { corrupt: true, scope: null, answered: true, consumed: false }; }
    },
    async write(consent) { await backend.set(key, JSON.stringify(consent)); },
    async clear() { await backend.remove(key); },
    // PH-R31: atomically claim an unused 'any_once' consent. Returns true
    // for exactly one caller across all stores sharing the backend; every
    // other caller (including a second tab) gets false and must defer.
    async claimOnce() {
      if (typeof backend.atomicUpdate !== 'function') return false;
      const { applied } = await backend.atomicUpdate(key, current => {
        if (!isValidConsentShape(current) || current.corrupt) return { applied: false };
        if (current.declined) return { applied: false };
        if (current.scope !== 'any_once' || current.consumed) return { applied: false };
        return {
          applied: true,
          next: { ...current, consumed: true, consumedAt: new Date().toISOString(), version: (current.version || 0) + 1 },
        };
      });
      return applied;
    },
  };
}
