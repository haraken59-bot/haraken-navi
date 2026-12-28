// PH-04: rule-based estimation from dish name / store genre / meal period.
// Priority is always: confirmed > rule > photo AI > unknown (PH-04 policy).
// Rule output is an ESTIMATE: it never writes into confirmed_values and is
// always tagged with its provenance so downstream code can separate it.

const GENRE_RULES = [
  [/ラーメン|らーめん|つけ麺|油そば|うどん|そば|蕎麦|パスタ|そうめん|焼きそば/, '麺'],
  [/寿司|すし|鮨|ちらし/, '寿司'],
  [/定食|御膳|膳/, '定食'],
  [/中華|麻婆|餃子|炒飯|チャーハン|やきめし|担々|青椒|回鍋|酢豚|春巻/, '中華'],
  [/焼肉|ステーキ|ハンバーグ|とんかつ|トンカツ|唐揚げ|からあげ|焼き鳥|やきとり|串焼/, '肉'],
  [/刺身|焼き魚|煮魚|海鮮|魚/, '魚'],
  [/カレー/, 'カレー'],
  [/ハンバーガー|ピザ|オムライス|グラタン|ドリア/, '洋食'],
  [/サラダ|カフェ|サンドイッチ|トースト/, '軽め'],
];
const STAPLE_RULES = [
  [/ラーメン|うどん|そば|蕎麦|パスタ|そうめん|焼きそば|つけ麺|麺/, '麺'],
  [/丼|ご飯|ごはん|ライス|寿司|すし|おにぎり|炒飯|チャーハン|やきめし|カレー|定食|御膳/, 'ご飯'],
  [/パン|サンドイッチ|トースト|ハンバーガー|ピザ/, 'パン'],
];
const INGREDIENT_RULES = [
  [/鶏|チキン|とり|鳥/, '鶏'],
  [/豚|ポーク|とんかつ|トンカツ/, '豚'],
  [/牛|ビーフ|ステーキ/, '牛'],
  [/魚|鮭|鯖|まぐろ|マグロ|刺身|海鮮/, '魚'],
  [/貝|あさり|しじみ|ほたて|ホタテ/, '貝'],
  [/えび|エビ|海老|かに|カニ|蟹/, 'えび・かに'],
  [/卵|たまご|玉子|オム/, '卵'],
  [/豆腐|とうふ/, '豆腐'],
  [/野菜|サラダ|なす|茄子|きのこ|キノコ/, '野菜'],
];
const COOKING_RULES = [
  [/焼|グリル/, '焼く'],
  [/揚|フライ|天ぷら|てんぷら|唐揚げ|からあげ|かつ|カツ/, '揚げる'],
  [/煮|シチュー|鍋/, '煮る'],
  [/炒|ソテー/, '炒める'],
  [/刺身|生|サラダ/, '生'],
  [/蒸/, '蒸す'],
  [/茹|ゆで|ボイル/, '茹でる'],
];

function firstMatch(rules, text) {
  for (const [re, value] of rules) if (re.test(text)) return value;
  return null;
}

// Estimate classification fields from free text (dish name + store name +
// store genre). Returns only fields the rules could decide; everything else
// stays absent (= unknown), never guessed.
export function estimateByRules({ dishName = '', storeName = '', storeGenre = '' } = {}) {
  const text = `${dishName} ${storeName} ${storeGenre}`;
  const out = {};
  const genre = firstMatch(GENRE_RULES, text);
  if (genre) out.genre = genre;
  const staple = firstMatch(STAPLE_RULES, text);
  if (staple) out.staple_food = staple;
  const ingredient = firstMatch(INGREDIENT_RULES, text);
  if (ingredient) out.ingredients = [ingredient];
  const cooking = firstMatch(COOKING_RULES, text);
  if (cooking) out.cooking_methods = [cooking];
  if (genre === '麺') out.category = '麺類';
  else if (/丼/.test(text)) out.category = '丼';
  else if (/串/.test(text)) out.category = '串';
  else if (out.cooking_methods?.includes('揚げる')) out.category = '揚げ物';
  else if (/サラダ/.test(text)) out.category = '野菜料理';
  return out;
}

// Merge one field from the three sources under the fixed priority.
// confirmed: value from confirmed_values / user input (never overwritten).
// rule / ai: estimates. Returns { value, source } or null when unknown.
export function mergeField({ confirmed, rule, ai }) {
  if (confirmed != null && confirmed !== '' && confirmed !== '不明') return { value: confirmed, source: 'confirmed' };
  if (rule != null) return { value: rule, source: 'rule' };
  if (ai != null) return { value: ai, source: 'photo_ai' };
  return null;
}

// Validate an analysis result before it is cached or linked (v02, §5 of
// the v02 brief). A result is rejected when any produced field carries a
// non-finite / out-of-range score, an undefined label for a dimension with
// a fixed label set, or an unknown dimension. Scores are model scores,
// never probabilities; this checks shape and range only.
// Returns { ok: true } or { ok: false, reason }.
import { LABELS as PH04_LABELS } from './meal-analysis-config.js';
export function validateAnalysisResult(result) {
  if (!result || typeof result !== 'object') return { ok: false, reason: 'not_an_object' };
  const fields = result.fields;
  if (!fields || typeof fields !== 'object') return { ok: false, reason: 'missing_fields' };
  for (const [dim, entry] of Object.entries(fields)) {
    if (!entry || typeof entry !== 'object') return { ok: false, reason: `bad_entry:${dim}` };
    if (entry.score != null) {
      const s = entry.score;
      if (typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1) {
        return { ok: false, reason: `bad_score:${dim}` };
      }
    }
    const labelSet = PH04_LABELS[dim] ? new Set(PH04_LABELS[dim].map(p => p[1])) : null;
    if (labelSet) {
      const values = Array.isArray(entry.value) ? entry.value : [entry.value];
      if (values.length === 0 || values.some(v => !labelSet.has(v))) {
        return { ok: false, reason: `unknown_label:${dim}` };
      }
    } else if (dim !== 'cooking_methods') {
      return { ok: false, reason: `unknown_dimension:${dim}` };
    }
  }
  return { ok: true };
}

// Build a provenance record compatible with the existing field_provenance
// shape (field -> source string). Confirmed fields are not included here;
// they remain owned by the existing save path.
export function provenanceOf(merged) {
  const out = {};
  for (const [field, entry] of Object.entries(merged)) {
    if (entry && entry.source !== 'confirmed') out[field] = entry.source;
  }
  return out;
}
