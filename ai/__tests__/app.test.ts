import { createHmac } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";

const AUTH_TOKEN = "t".repeat(32);

function post(body: string, token: string | null = AUTH_TOKEN) {
  return new Request("http://localhost/chat/genai", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { "x-aka-token": token }),
    },
    body,
  });
}

describe("createApp", () => {
  let app: ReturnType<typeof createApp>["app"];

  beforeAll(() => {
    vi.stubEnv("GCP_PROJECT_ID", "test-project");
    vi.stubEnv("AI_AUTH_TOKEN", AUTH_TOKEN);
    vi.stubEnv("LINE_CHANNEL_SECRET", "channel-secret");
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "access-token");
    vi.stubEnv("GEMINI_API_KEY", "gemini-key");
    vi.stubEnv("SERVICE_URL", "https://ai.example.com");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("LOG_LEVEL", "silent");
    app = createApp(loadEnv()).app;
  });

  it.each([null, "", "wrong", "u".repeat(32)])(
    "returns 401 unauthorized when the token is %j",
    async (token) => {
      const res = await app.fetch(post("{", token));

      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toEqual({ error: "unauthorized" });
    },
  );

  it("requires the token for /messages too", async () => {
    const save = await app.request("/messages", { method: "POST" });
    const find = await app.request("/messages/1?sessionKey=group:C1");

    expect([save.status, find.status]).toEqual([401, 401]);
  });

  it("checks the LINE signature, not the token, for /line", async () => {
    const res = await app.request("/line/webhook", {
      method: "POST",
      headers: { "x-aka-token": AUTH_TOKEN },
      body: '{"events":[]}',
    });

    expect(res.status).toBe(401);
  });

  it("accepts a signed LINE webhook without the token", async () => {
    const body = '{"events":[]}';
    const signature = createHmac("sha256", "channel-secret")
      .update(body)
      .digest("base64");
    const res = await app.request("/line/webhook", {
      method: "POST",
      headers: { "x-line-signature": signature },
      body,
    });

    expect(res.status).toBe(200);
  });

  it.each(["abc\ndef", "abc def"])(
    "refuses to start with an access token that cannot be a header (%j)",
    (token) => {
      vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", token);
      expect(() => loadEnv()).toThrow("LINE_CHANNEL_ACCESS_TOKEN");
      vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "access-token");
    },
  );

  it("serves /health without the token", async () => {
    expect((await app.request("/health")).status).toBe(200);
  });

  it("refuses to start with a missing or short token", () => {
    vi.stubEnv("AI_AUTH_TOKEN", "short");
    expect(() => loadEnv()).toThrow("AI_AUTH_TOKEN");
    vi.stubEnv("AI_AUTH_TOKEN", undefined);
    expect(() => loadEnv()).toThrow("AI_AUTH_TOKEN");
    vi.stubEnv("AI_AUTH_TOKEN", AUTH_TOKEN);
  });

  it("ignores whitespace around the configured token", () => {
    vi.stubEnv("AI_AUTH_TOKEN", ` ${AUTH_TOKEN}\n`);
    expect(loadEnv().AI_AUTH_TOKEN).toBe(AUTH_TOKEN);
    vi.stubEnv("AI_AUTH_TOKEN", AUTH_TOKEN);
  });

  it("returns 413 invalid_request for a body over the limit", async () => {
    const res = await app.fetch(post("a".repeat(8 * 1024 * 1024 + 1)));

    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({ error: "invalid_request" });
  });

  it("returns 400 invalid_request for malformed JSON", async () => {
    const res = await app.fetch(post("{"));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: "invalid_request" });
  });
});
