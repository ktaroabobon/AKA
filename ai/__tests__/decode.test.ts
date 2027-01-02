import { describe, expect, it } from "vitest";
import { ApiKeyDecodeError, decodeApiKey } from "../src/lib/decode.js";

describe("decodeApiKey", () => {
  it("decodes base64-encoded api key", () => {
    const encoded = Buffer.from("my-secret-key", "utf-8").toString("base64");
    expect(decodeApiKey(encoded)).toBe("my-secret-key");
  });

  it("throws ApiKeyDecodeError for empty input", () => {
    expect(() => decodeApiKey("")).toThrow(ApiKeyDecodeError);
  });

  it("ignores surrounding whitespace in the key", () => {
    const encoded = Buffer.from("my-secret-key\n", "utf-8").toString("base64");
    expect(decodeApiKey(encoded)).toBe("my-secret-key");
  });

  // ヘッダーに入れられない値は、fetch の例外文にキーがそのまま入ってログに出るため手前で弾く
  it.each(["my-secret\nkey", "my-secret key", "秘密のキー"])(
    "throws without the value when the key cannot be a header value: %j",
    (key) => {
      const encoded = Buffer.from(key, "utf-8").toString("base64");
      expect(() => decodeApiKey(encoded)).toThrow(ApiKeyDecodeError);
      expect(() => decodeApiKey(encoded)).not.toThrow(key);
    },
  );
});
