import { vi, beforeEach } from "vitest";
import { clearConfigCache } from "../src/config.js";

const TEST_BOT_ID = "test-bot-id";
const TEST_TOKEN = "test-token";
const TEST_AI_BASE_URL = "https://aka-ai.test.example.com";
const TEST_GEMINI_API_KEY = "test-gemini-key";
const TEST_AI_AUTH_TOKEN = "test-ai-auth-token";

const propertyStore: Record<string, string | null> = {
  BOT_ID: TEST_BOT_ID,
  CHANNEL_ACCESS_TOKEN: TEST_TOKEN,
  AI_BASE_URL: TEST_AI_BASE_URL,
  GEMINI_API_KEY: TEST_GEMINI_API_KEY,
  AI_AUTH_TOKEN: TEST_AI_AUTH_TOKEN,
};

export function setProperty(key: string, value: string | null): void {
  propertyStore[key] = value;
}

export function resetProperties(): void {
  for (const key of Object.keys(propertyStore)) delete propertyStore[key];
  propertyStore.BOT_ID = TEST_BOT_ID;
  propertyStore.CHANNEL_ACCESS_TOKEN = TEST_TOKEN;
  propertyStore.AI_BASE_URL = TEST_AI_BASE_URL;
  propertyStore.GEMINI_API_KEY = TEST_GEMINI_API_KEY;
  propertyStore.AI_AUTH_TOKEN = TEST_AI_AUTH_TOKEN;
}

/** 実物と同じく、値の無いキーは含めない。 */
export const getProperties = vi.fn(() =>
  Object.fromEntries(
    Object.entries(propertyStore).filter(([, value]) => value !== null),
  ),
);

vi.stubGlobal("PropertiesService", {
  getScriptProperties: () => ({
    getProperties,
    setProperty: (key: string, value: string) => {
      propertyStore[key] = value;
    },
  }),
});

vi.stubGlobal("UrlFetchApp", {
  fetch: vi.fn(() => ({
    getResponseCode: () => 200,
    getContentText: () => "{}",
  })),
});

vi.stubGlobal("Utilities", {
  base64Encode: (input: string) =>
    Buffer.from(input, "utf-8").toString("base64"),
  Charset: { UTF_8: "utf-8" },
});

beforeEach(() => {
  resetProperties();
  // GAS は実行ごとにモジュールを読み込み直すので、テストごとに読み直させる
  clearConfigCache();
  getProperties.mockClear();
});

export const TestConstants = {
  BOT_ID: TEST_BOT_ID,
  TOKEN: TEST_TOKEN,
  AI_BASE_URL: TEST_AI_BASE_URL,
  GEMINI_API_KEY: TEST_GEMINI_API_KEY,
  AI_AUTH_TOKEN: TEST_AI_AUTH_TOKEN,
};
