/**
 * あかが使う Gemini のモデル。上にあるものほど優先して使う。
 *
 * 回数の上限 (429) に達したモデルは、上限が戻る時刻まで試さずに飛ばす。
 * 上限はモデルごとなので、転送先が同じモデル (例: gemini-3.5-flash は
 * gemini-3.6-flash に転送される) を並べても枠は増えない。
 * モデルの一覧: https://ai.google.dev/gemini-api/docs/models
 */
export const GEMINI_MODELS: readonly string[] = [
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-2.5-flash",
];
