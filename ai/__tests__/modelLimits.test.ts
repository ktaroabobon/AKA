import { describe, expect, it, vi } from "vitest";
import { type Firestore, Timestamp } from "@google-cloud/firestore";

import type { Logger } from "../src/lib/logger.js";
import {
  createModelLimitStore,
  limitedUntil,
} from "../src/services/modelLimits.js";

const NOW = new Date("2027-01-02T05:30:00Z");

function quotaError(quotaId: string, retryDelay: string): string {
  return JSON.stringify({
    error: {
      code: 429,
      status: "RESOURCE_EXHAUSTED",
      details: [{ violations: [{ quotaId }] }, { retryDelay }],
    },
  });
}

describe("limitedUntil", () => {
  it("1 日の上限は retryDelay が短くても次の太平洋時間 0 時まで", () => {
    const message = quotaError(
      "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
      "1s",
    );
    expect(limitedUntil(429, message, NOW)).toEqual(
      new Date("2027-01-02T08:00:00Z"),
    );
    // 夏時間
    expect(
      limitedUntil(429, message, new Date("2027-07-01T07:00:00Z")),
    ).toEqual(new Date("2027-07-02T07:00:00Z"));
  });

  it("1 分の上限は retryDelay の間だけ", () => {
    const message = quotaError(
      "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
      "34.5s",
    );
    expect(limitedUntil(429, message, NOW)).toEqual(
      new Date(NOW.getTime() + 34_500),
    );
  });

  it("詳細の無い 429 は 10 分", () => {
    expect(limitedUntil(429, "", NOW)).toEqual(
      new Date("2027-01-02T05:40:00Z"),
    );
  });

  it("存在しないモデル (404) は次の太平洋時間 0 時まで", () => {
    expect(limitedUntil(404, "", NOW)).toEqual(
      new Date("2027-01-02T08:00:00Z"),
    );
  });

  it("一時的な障害や不正なリクエストは覚えない", () => {
    for (const status of [undefined, 400, 500, 503]) {
      expect(limitedUntil(status, "", NOW)).toBeNull();
    }
  });
});

describe("createModelLimitStore", () => {
  function setup(get: () => Promise<unknown>) {
    const set = vi.fn(async () => undefined);
    const firestore = {
      collection: () => ({ doc: () => ({ get, set }) }),
    } as unknown as Firestore;
    const warn = vi.fn();
    const store = createModelLimitStore(firestore, {
      warn,
    } as unknown as Logger);
    return { store, set, warn };
  }

  it("まだ戻っていないモデルだけを返す", async () => {
    const later = new Date("2027-01-02T08:00:00Z");
    const { store } = setup(async () => ({
      data: () => ({
        "gemini-3.6-flash": Timestamp.fromDate(later),
        "gemini-old": Timestamp.fromDate(NOW),
      }),
    }));
    expect(await store.getActive(NOW)).toEqual(
      new Map([["gemini-3.6-flash", later]]),
    );
  });

  it("読み書きに失敗しても応答は止めない", async () => {
    const { store, set, warn } = setup(async () => {
      throw new Error("unavailable");
    });
    set.mockRejectedValueOnce(new Error("unavailable"));
    expect(await store.getActive(NOW)).toEqual(new Map());
    await store.save("gemini-3.6-flash", NOW);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("ほかのモデルの記録を残したまま書く", async () => {
    const { store, set } = setup(async () => ({ data: () => undefined }));
    await store.save("gemini-3.6-flash", NOW);
    expect(set).toHaveBeenCalledWith(
      { "gemini-3.6-flash": Timestamp.fromDate(NOW) },
      { merge: true },
    );
  });
});
