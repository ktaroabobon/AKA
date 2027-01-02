// Script Properties に保存された設定値の取得。
// GAS 上では PropertiesService.getScriptProperties() を使う。

const KEY_CHANNEL_ACCESS_TOKEN = "CHANNEL_ACCESS_TOKEN";
const KEY_BOT_ID = "BOT_ID";
const KEY_AI_BASE_URL = "AI_BASE_URL";
const KEY_GEMINI_API_KEY = "GEMINI_API_KEY";
const KEY_AI_AUTH_TOKEN = "AI_AUTH_TOKEN";

// 1 件ずつ読むとそのたびに GAS の外へ問い合わせて返事が遅れるので、まとめて 1 回だけ読む。
// GAS は実行ごとにモジュールを読み込み直すので、値を変えれば次の実行から効く。
let properties: Record<string, string> | undefined;

/** テスト用。実行の切り替わりを再現する。 */
export function clearConfigCache(): void {
  properties = undefined;
}

function getProperty(key: string): string | undefined {
  properties ??= PropertiesService.getScriptProperties().getProperties();
  return properties[key];
}

function getRequired(key: string): string {
  const value = getProperty(key);
  if (!value) {
    throw new Error(`Required Script Property "${key}" is not set`);
  }
  return value;
}

export function getChannelAccessToken(): string {
  return getRequired(KEY_CHANNEL_ACCESS_TOKEN);
}

export function getBotId(): string {
  return getRequired(KEY_BOT_ID);
}

/**
 * AKA-AI(Cloud Run) のベース URL。
 * 例: https://aka-ai-api-service-225636122497.asia-northeast1.run.app
 */
export function getAiBaseUrl(): string {
  return getRequired(KEY_AI_BASE_URL);
}

/** AKA-AI と共有する合言葉。Cloud Run の AI_AUTH_TOKEN と同じ値を入れる。 */
export function getAiAuthToken(): string {
  return getRequired(KEY_AI_AUTH_TOKEN).trim();
}

/** Gemini の生 API キー（base64 化前）。 */
export function getGeminiApiKey(): string {
  return getRequired(KEY_GEMINI_API_KEY);
}
