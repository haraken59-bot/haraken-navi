// PH-04 meal photo auto-analysis: shared configuration (anko candidate v02, 2026-12-08).
// Candidate code only. Nothing here enables production DB writes by itself.
// Values marked PROVISIONAL must be re-confirmed with real-device / real-data
// checks (implementation plan v05, stages 1 and 3) before production use.
//
// v02 changes (PH-R36): a model-file manifest with measured sizes and an
// integrity-check helper. A baseline hash/size is recorded ONLY where it was
// actually measured in the earlier verification rounds; everything else is
// explicitly null (= UNKNOWN baseline) and is reported as unverifiable by
// verifyModelManifest(), never silently treated as verified.

export const MODEL_ID = 'Xenova/clip-vit-base-patch32';
// Pinned upstream revision of the ONNX conversion used by the importer.
export const MODEL_REVISION = '6b7c523703ae26e39be4b03774966f8571c7f523';
// q8 / WASM is the only permitted execution path. fp32 must never be
// fetched or selected automatically (PH-R16).
export const MODEL_DTYPE = 'q8';
export const MODEL_DEVICE = 'wasm';
export const TRANSFORMERS_VERSION = '3.8.1';
export const TRANSFORMERS_CDN_URL =
  `https://cdn.jsdelivr.net/npm/@huggingface/transformers@${TRANSFORMERS_VERSION}`;
// Approximate first-download size (model q8 153,695,702 bytes + ORT WASM
// ~21.6 MB + library). Used only for consent / defer decisions.
export const MODEL_DOWNLOAD_BYTES_ESTIMATE = 180 * 1024 * 1024;

// Classification specification version. Any change to labels, prompts or
// thresholds must bump this value; it is part of every dedup key (PH-R17).
export const SPEC_VERSION = 'ph04-spec-v1';

// Dimensions handled by this candidate and how (accuracy report v01):
//   genre, category : photo AI + rules
//   ingredients     : photo AI, top-1 only
//   staple_food     : rules first, photo AI as support
//   cooking_methods : rules only
//   volume_visual   : never estimated by photo AI (UNKNOWN)
//   vegetable_level : never estimated by photo AI (UNKNOWN)
//   drink_status    : photo-AI reflection HELD (PH-R20)
//   meal_period     : existing inferPeriod() is kept, not handled here
export const AI_DIMENSIONS = ['genre', 'category', 'ingredients', 'staple_food'];
export const RULE_DIMENSIONS = ['genre', 'category', 'staple_food', 'ingredients', 'cooking_methods'];
export const THRESHOLDS = { genre: 0.28, category: 0.28, ingredients: 0.28, staple_food: 0.28 };
// Dimensions the importer spec scores at 0.6 exist (volume_visual,
// vegetable_level, drink_status) but are intentionally not produced here.

// English zero-shot prompts per dimension, aligned with the importer's
// existing classification spec (Japanese labels in parentheses are the
// values stored in the shared meal schema).
export const LABELS = {
  genre: [
    ['a photo of ramen noodles', '麺'],
    ['a photo of sushi', '寿司'],
    ['a photo of a japanese set meal', '定食'],
    ['a photo of chinese food', '中華'],
    ['a photo of grilled meat', '肉'],
    ['a photo of a fish dish', '魚'],
    ['a photo of curry rice', 'カレー'],
    ['a photo of western food', '洋食'],
    ['a photo of a light cafe meal', '軽め'],
  ],
  category: [
    ['a photo of noodles', '麺類'],
    ['a photo of a rice bowl dish', '丼'],
    ['a photo of grilled skewers', '串'],
    ['a photo of fried food', '揚げ物'],
    ['a photo of a salad or vegetable dish', '野菜料理'],
    ['a photo of soup', '汁物'],
    ['a photo of a dessert', '甘いもの'],
  ],
  ingredients: [
    ['a photo of chicken', '鶏'],
    ['a photo of pork', '豚'],
    ['a photo of beef', '牛'],
    ['a photo of fish', '魚'],
    ['a photo of shellfish', '貝'],
    ['a photo of shrimp or crab', 'えび・かに'],
    ['a photo of egg', '卵'],
    ['a photo of tofu', '豆腐'],
    ['a photo of vegetables', '野菜'],
  ],
  staple_food: [
    ['a photo of rice', 'ご飯'],
    ['a photo of noodles', '麺'],
    ['a photo of bread', 'パン'],
    ['a meal with no staple food', 'なし'],
  ],
};

// Queue behaviour (PROVISIONAL until stage-3 real-device checks).
export const QUEUE_LIMITS = {
  maxRetries: 3,
  maxJobsPerRun: 3, // PROVISIONAL per-app-launch cap
  inferenceTimeoutMs: 60000, // PROVISIONAL per-photo timeout
  prepareTimeoutMs: 120000, // PROVISIONAL model-preparation timeout (PH-R30)
  claimTtlMs: 10 * 60 * 1000, // on-device claim TTL; the DB claim is a stage-1 item
};

// Recommendation adjustment gate candidates (PH-R27). The adopted
// PROVISIONAL candidate is MIN_VALID_MEALS = 10 (see R23_R28 response doc
// for the comparison of 5 / 10 / 20). Final value is fixed only after
// real-data confirmation.
export const RECOMMEND_GATE = {
  minRatio: 0.5,
  minValidMealsCandidates: [5, 10, 20],
  minValidMeals: 10, // PROVISIONAL
  maxAdjustment: 2, // 案a (weak): estimated-data adjustment never exceeds +/-2
};

// ---------------------------------------------------------------------------
// PH-R36: model / library file manifest.
//
// `sizeBytes` and `sha256` are TRUSTED BASELINES only where actually
// measured: the q8 model total (153,695,702 bytes) was measured via the
// Hugging Face Hub API + a real download in the feasibility round, and the
// two ORT WASM sizes were measured from the real files. Per-file baselines
// for the individual model/tokenizer files were NOT measured, so they are
// null (UNKNOWN). A null baseline never counts as verified.
// ---------------------------------------------------------------------------
export const MODEL_REPO_URL = `https://huggingface.co/${MODEL_ID}/tree/${MODEL_REVISION}`;
export const MODEL_FILES = [
  { name: 'config.json', kind: 'model-config', sizeBytes: null, sha256: null },
  { name: 'preprocessor_config.json', kind: 'model-config', sizeBytes: null, sha256: null },
  { name: 'tokenizer.json', kind: 'tokenizer', sizeBytes: null, sha256: null },
  { name: 'tokenizer_config.json', kind: 'tokenizer', sizeBytes: null, sha256: null },
  { name: 'vocab.json', kind: 'tokenizer', sizeBytes: null, sha256: null },
  { name: 'merges.txt', kind: 'tokenizer', sizeBytes: null, sha256: null },
  { name: 'special_tokens_map.json', kind: 'tokenizer', sizeBytes: null, sha256: null },
  { name: 'onnx/model_quantized.onnx', kind: 'model-q8', sizeBytes: null, sha256: null },
  { name: 'onnx/model_quantized.onnx_data', kind: 'model-q8-data', required: false, sizeBytes: null, sha256: null },
];
// Aggregate measured size of the q8 model file set (feasibility round).
export const MODEL_Q8_TOTAL_BYTES_MEASURED = 153695702;
export const RUNTIME_FILES = [
  { name: 'ort-wasm-simd-threaded.wasm', kind: 'ort-wasm', sizeBytes: 21596019, sha256: null },
  { name: 'ort-wasm-simd-threaded.jsep.wasm', kind: 'ort-wasm', required: false, sizeBytes: 11133407, sha256: null },
  { name: `@huggingface/transformers@${TRANSFORMERS_VERSION}`, kind: 'library', sizeBytes: null, sha256: null },
];

// Verify files actually present on the device against the manifest.
// presentFiles: [{ name, sizeBytes?, sha256? }]
// Returns { status, missing, sizeMismatches, hashMismatches, unverifiable }:
//  - 'failed'  : a required file is missing, or a measured baseline differs.
//                Analysis must NOT start (PH-R36).
//  - 'partial' : nothing contradicted the baselines, but at least one file
//                has no trusted baseline (or no hash was supplied), so full
//                integrity is UNVERIFIED on-device. This is not a pass.
//  - 'verified': every required file matched a trusted size AND hash
//                baseline. Not reachable with the current baselines.
export function verifyModelManifest(presentFiles, manifest = MODEL_FILES) {
  const present = new Map((presentFiles || []).map(f => [f.name, f]));
  const missing = [], sizeMismatches = [], hashMismatches = [], unverifiable = [];
  for (const entry of manifest) {
    const required = entry.required !== false;
    const got = present.get(entry.name);
    if (!got) { if (required) missing.push(entry.name); continue; }
    let verified = false, contradicted = false;
    if (entry.sizeBytes != null) {
      if (got.sizeBytes !== entry.sizeBytes) { sizeMismatches.push(entry.name); contradicted = true; }
      else verified = true;
    }
    if (entry.sha256 != null) {
      if (!got.sha256 || got.sha256 !== entry.sha256) { hashMismatches.push(entry.name); contradicted = true; }
      else verified = true;
    }
    if (!verified && !contradicted) unverifiable.push(entry.name);
  }
  const failed = missing.length > 0 || sizeMismatches.length > 0 || hashMismatches.length > 0;
  return {
    status: failed ? 'failed' : (unverifiable.length > 0 ? 'partial' : 'verified'),
    missing, sizeMismatches, hashMismatches, unverifiable,
  };
}
