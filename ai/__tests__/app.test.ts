import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadEnv } from "../src/config/env.js";

function post(body: string) {
  return new Request("http://localhost/chat/genai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("createApp: 壊れた・大きすぎるリクエスト", () => {
  let app: ReturnType<typeof createApp>["app"];

  beforeAll(() => {
    vi.stubEnv("GCP_PROJECT_ID", "test-project");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("LOG_LEVEL", "silent");
    app = createApp(loadEnv()).app;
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
