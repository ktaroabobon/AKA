/**
 * あかが使う Gemini のモデル。上にあるものほど優先して使う。
 *
 * 回数の上限 (429) に達したモデルは、上限が戻る時刻まで試さずに飛ばす。
 * 上限はモデルごとなので、別のモデルに転送されるものを並べても枠は増えない
 * (gemini-3.5-flash → gemini-3.6-flash、gemini-3.7-flash → gemini-3.8-flash)。
 * モデルの一覧: https://ai.google.dev/gemini-api/docs/models
 */
export const GEMINI_MODELS: readonly string[] = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.1-flash-lite", // 早ければ 2027-05-07 に提供終了
  "gemini-3-flash-preview",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];
