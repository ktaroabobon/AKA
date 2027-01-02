import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "@google-cloud/firestore";

// ------------------------------------------------------------------
// @google/genai のモック
// `chats.create({...})` が返す chat オブジェクトの `sendMessage` を制御する。
// vi.mock の factory は hoist されるため、内部で全モックを生成する。
// ------------------------------------------------------------------

vi.mock("@google/genai", () => {
  const sendMessage = vi.fn();
  const create = vi.fn(() => ({ sendMessage }));
  class GoogleGenAI {
    public chats = { create };
    constructor(public init: { apiKey: string }) {}
  }
  return {
    GoogleGenAI,
    HarmCategory: {
      HARM_CATEGORY_HARASSMENT: "HARM_CATEGORY_HARASSMENT",
      HARM_CATEGORY_HATE_SPEECH: "HARM_CATEGORY_HATE_SPEECH",
      HARM_CATEGORY_SEXUALLY_EXPLICIT: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
      HARM_CATEGORY_DANGEROUS_CONTENT: "HARM_CATEGORY_DANGEROUS_CONTENT",
    },
    HarmBlockThreshold: {
      BLOCK_MEDIUM_AND_ABOVE: "BLOCK_MEDIUM_AND_ABOVE",
      BLOCK_ONLY_HIGH: "BLOCK_ONLY_HIGH",
    },
    FinishReason: {
      SAFETY: "SAFETY",
      STOP: "STOP",
    },
    // テストから参照するためにモックも export しておく
    __mocks__: { sendMessage, create },
  };
});

// 上記モックから sendMessage / create を取り出すためのアクセサ
async function getMocks(): Promise<{
  sendMessage: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
}> {
  const mod = (await import("@google/genai")) as unknown as {
    __mocks__: {
      sendMessage: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
  };
  return mod.__mocks__;
}

import {
  createGenaiService,
  GenaiSafetyBlockedError,
  GenaiServiceError,
  type GenaiGenerateInput,
  type GenaiImage,
} from "../src/services/genai.js";
import { akaSystemInstruction } from "../src/prompts/aka.js";
import type { ConversationMessage } from "../src/services/session.js";
import type { Logger } from "../src/lib/logger.js";

function makeLimitStore() {
  return {
    getActive: vi.fn(async () => new Map<string, Date>()),
    save: vi.fn(async () => undefined),
  };
}

function makeService(
  models: string[] = ["gemini-test-model"],
  logger?: Logger,
  limitStore = makeLimitStore(),
) {
  return createGenaiService(models, limitStore, logger);
}

function makeLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
  } as unknown as Logger;
}

// base64("test-api-key") = "dGVzdC1hcGkta2V5"
const ENCRYPTED_API_KEY = Buffer.from("test-api-key", "utf-8").toString(
  "base64",
);

function makeInput(
  overrides: Partial<GenaiGenerateInput> = {},
): GenaiGenerateInput {
  return {
    history: [],
    userText: "こんにちは",
    encryptedApiKey: ENCRYPTED_API_KEY,
    modelLimits: new Map(),
    ...overrides,
  };
}

beforeEach(async () => {
  const { sendMessage, create } = await getMocks();
  sendMessage.mockReset();
  create.mockClear();
  // create の戻り値はリセットすると undefined になるので再設定
  create.mockImplementation(() => ({ sendMessage }));
});

describe("GenaiService.generate", () => {
  it("正常応答: sendMessage が text を返したらそれを返す", async () => {
    const { sendMessage } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "あかはねー、元気だよ！",
      candidates: [{ finishReason: "STOP" }],
    });

    const service = makeService();
    const reply = await service.generate(makeInput({ userText: "やっほー" }));

    expect(reply).toBe("あかはねー、元気だよ！");
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({ message: "やっほー" });
  });

  it("画像があれば、発話のテキストと画像 (inlineData) を一緒に sendMessage に渡す (#76)", async () => {
    const { sendMessage } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "うさぎの写真だね！",
      candidates: [{ finishReason: "STOP" }],
    });
    const image = { mimeType: "image/jpeg" as const, data: "aW1n" };

    const service = makeService();
    await service.generate(makeInput({ userText: "これ何？", image }));

    expect(sendMessage).toHaveBeenCalledWith({
      message: [{ inlineData: image }, { text: "これ何？" }],
    });
  });

  it("正常応答を model / attempt / status / fallbackUsed / durationMs 付きで構造化ログに出す", async () => {
    const { sendMessage } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "あかはねー、元気だよ！",
      candidates: [{ finishReason: "STOP" }],
    });
    const logger = makeLogger();

    const service = makeService(undefined, logger);
    await service.generate(makeInput());

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-test-model",
        attempt: 1,
        status: "success",
        fallbackUsed: false,
        durationMs: expect.any(Number),
        finishReason: "STOP",
      }),
      "genai attempt completed",
    );
  });

  it("chats.create に systemInstruction と safetySettings 4 カテゴリ (HARASSMENT だけ BLOCK_ONLY_HIGH) が渡される (Req 4.1, 4.2)", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "ok",
      candidates: [{ finishReason: "STOP" }],
    });

    const service = makeService();
    await service.generate(makeInput());

    expect(create).toHaveBeenCalledTimes(1);
    const arg = create.mock.calls[0]?.[0] as {
      model: string;
      history: unknown;
      config: {
        systemInstruction: string;
        safetySettings: { category: string; threshold: string }[];
      };
    };
    expect(arg.model).toBe("gemini-test-model");
    expect(arg.config.systemInstruction).toBe(akaSystemInstruction);

    const settings = arg.config.safetySettings;
    expect(settings).toHaveLength(4);
    const categories = settings.map((s) => s.category).sort();
    expect(categories).toEqual(
      [
        "HARM_CATEGORY_DANGEROUS_CONTENT",
        "HARM_CATEGORY_HARASSMENT",
        "HARM_CATEGORY_HATE_SPEECH",
        "HARM_CATEGORY_SEXUALLY_EXPLICIT",
      ].sort(),
    );
    for (const s of settings) {
      expect(s.threshold).toBe(
        s.category === "HARM_CATEGORY_HARASSMENT"
          ? "BLOCK_ONLY_HIGH"
          : "BLOCK_MEDIUM_AND_ABOVE",
      );
    }
  });

  it("ConversationMessage[] history を Content[] に変換して chats.create に渡す (Req 4.1)", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "ok",
      candidates: [{ finishReason: "STOP" }],
    });

    const ts = Timestamp.fromMillis(0);
    const history: ConversationMessage[] = [
      { role: "user", text: "おはよう", ts },
      { role: "model", text: "おはよ〜", ts },
    ];

    const service = makeService();
    await service.generate(makeInput({ history }));

    const arg = create.mock.calls[0]?.[0] as {
      history: { role: string; parts: { text: string }[] }[];
    };
    expect(arg.history).toEqual([
      { role: "user", parts: [{ text: "おはよう" }] },
      { role: "model", parts: [{ text: "おはよ〜" }] },
    ]);
  });

  it("SAFETY ブロック: finishReason === SAFETY の場合は GenaiSafetyBlockedError (Req 4.3)", async () => {
    const { sendMessage } = await getMocks();
    sendMessage.mockResolvedValue({
      text: "",
      candidates: [{ finishReason: "SAFETY" }],
    });

    const service = makeService();

    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiSafetyBlockedError,
    );
    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiServiceError,
    );
  });

  it("空 text (undefined): GenaiSafetyBlockedError として扱う (Req 4.3)", async () => {
    const { sendMessage } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: undefined,
      candidates: [{ finishReason: "STOP" }],
    });

    const service = makeService();
    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiSafetyBlockedError,
    );
  });

  it("空 candidates: GenaiSafetyBlockedError として扱う (Req 4.3)", async () => {
    const { sendMessage } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "",
      candidates: [],
    });

    const service = makeService();
    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiSafetyBlockedError,
    );
  });

  it("ネットワーク等の一般エラー: GenaiServiceError で包む (SAFETY 系ではない)", async () => {
    const cause = new Error("network down");
    const { sendMessage } = await getMocks();
    sendMessage.mockRejectedValue(cause);

    const service = makeService();

    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiServiceError,
    );
    await expect(service.generate(makeInput())).rejects.not.toBeInstanceOf(
      GenaiSafetyBlockedError,
    );
    await expect(service.generate(makeInput())).rejects.toMatchObject({
      cause,
    });
  });

  it("Gemini 呼び出し失敗を statusCode 付きで構造化ログに出す", async () => {
    const cause = { status: 503, message: "high demand" };
    const { sendMessage } = await getMocks();
    sendMessage.mockRejectedValueOnce(cause);
    const logger = makeLogger();

    const service = makeService(undefined, logger);

    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiServiceError,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-test-model",
        attempt: 1,
        status: "error",
        fallbackUsed: false,
        durationMs: expect.any(Number),
        upstreamStatusCode: 503,
      }),
      "genai attempt failed",
    );
  });

  it("retryable error の場合は モデルの一覧を上から順番に試す", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage
      .mockRejectedValueOnce({ status: 503, message: "high demand" })
      .mockResolvedValueOnce({
        text: "fallback reply",
        candidates: [{ finishReason: "STOP" }],
      });
    const logger = makeLogger();

    const service = makeService(
      ["gemini-test-model", "gemini-next-model"],
      logger,
    );
    const reply = await service.generate(makeInput());

    expect(reply).toBe("fallback reply");
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: "gemini-test-model",
    });
    expect(create.mock.calls[1]?.[0]).toMatchObject({
      model: "gemini-next-model",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-test-model",
        attempt: 1,
        status: "error",
        fallbackUsed: false,
        upstreamStatusCode: 503,
      }),
      "genai attempt failed",
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-next-model",
        attempt: 2,
        status: "success",
        fallbackUsed: true,
      }),
      "genai attempt completed",
    );
  });

  it("non-retryable error の場合は後続 model を試さない", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage.mockRejectedValueOnce({ status: 400, message: "bad request" });

    const service = makeService(["gemini-test-model", "gemini-next-model"]);

    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiServiceError,
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: "gemini-test-model",
    });
  });

  it("SAFETY ブロックの場合は後続 model を試さない", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "",
      candidates: [{ finishReason: "SAFETY" }],
    });

    const service = makeService(["gemini-test-model", "gemini-next-model"]);

    await expect(service.generate(makeInput())).rejects.toBeInstanceOf(
      GenaiSafetyBlockedError,
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("上限に達しているモデルは試さずに飛ばす", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage.mockResolvedValueOnce({
      text: "ok",
      candidates: [{ finishReason: "STOP" }],
    });

    await makeService(["model-a", "model-b"]).generate(
      makeInput({ modelLimits: new Map([["model-a", new Date()]]) }),
    );

    expect(create.mock.calls.map(([arg]) => arg.model)).toEqual(["model-b"]);
  });

  it("全モデルが上限に達していたら、最も早く戻るものだけを試す", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage.mockRejectedValue({ status: 429 });

    await expect(
      makeService(["model-a", "model-b"]).generate(
        makeInput({
          modelLimits: new Map([
            ["model-a", new Date("2027-01-02T08:00:00Z")],
            ["model-b", new Date("2027-01-02T06:00:00Z")],
          ]),
        }),
      ),
    ).rejects.toBeInstanceOf(GenaiServiceError);

    expect(create.mock.calls.map(([arg]) => arg.model)).toEqual(["model-b"]);
  });

  describe("返事が来ないモデルの打ち切り", () => {
    beforeEach(async () => {
      vi.useFakeTimers();
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), ms);
        return controller.signal;
      });
      const { create } = await getMocks();
      // slow- で始まるモデルは返事をせず、実物の SDK と同じく code: 20 の DOMException で失敗する
      create.mockImplementation((({
        model,
        config,
      }: {
        model: string;
        config: { abortSignal?: AbortSignal };
      }) => ({
        sendMessage: () =>
          model.startsWith("slow-")
            ? new Promise((_, reject) => {
                config.abortSignal?.addEventListener("abort", () =>
                  reject(new DOMException("aborted", "AbortError")),
                );
              })
            : Promise.resolve({
                candidates: [{ finishReason: "STOP" }],
                text: "次のモデルの返事",
              }),
      })) as never);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    /** 打ち切りまで待たされた時間 (ms) と結果を返す。 */
    async function run(models: string[], image?: GenaiImage) {
      const limitStore = makeLimitStore();
      const startedAt = Date.now();
      const result = makeService(models, undefined, limitStore)
        .generate(makeInput({ image }))
        .then(
          (reply) => ({ reply, waited: Date.now() - startedAt }),
          (error: unknown) => ({ error, waited: Date.now() - startedAt }),
        );
      await vi.advanceTimersByTimeAsync(60_000);
      return { ...(await result), limitStore };
    }

    it("8 秒で次のモデルに進み、上限に達したとは覚えない", async () => {
      const { limitStore, ...result } = await run(["slow-1", "next"]);
      expect(result).toEqual({ reply: "次のモデルの返事", waited: 8_000 });
      expect(limitStore.save).not.toHaveBeenCalled();
    });

    it("進む先の無い最後の試行は 20 秒待つ", async () => {
      expect((await run(["slow-1"])).waited).toBe(20_000);
      // 2 回失敗すると諦めるので、後ろにモデルが残っていても 2 回目が最後
      expect((await run(["slow-1", "slow-2", "next"])).waited).toBe(28_000);
    });

    it("画像つきは 20 秒待つ", async () => {
      const image: GenaiImage = { mimeType: "image/png", data: "AAAA" };
      expect((await run(["slow-1", "next"], image)).waited).toBe(20_000);
    });
  });

  it("429 のモデルを覚えて次のモデルで応答する。503 は覚えない", async () => {
    const { sendMessage } = await getMocks();
    sendMessage
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({
        text: "ok",
        candidates: [{ finishReason: "STOP" }],
      });
    const limitStore = makeLimitStore();

    const reply = await makeService(
      ["model-a", "model-b", "model-c"],
      undefined,
      limitStore,
    ).generate(makeInput());

    expect(reply).toBe("ok");
    expect(limitStore.save.mock.calls).toEqual([["model-a", expect.any(Date)]]);
  });

  it("混雑などの失敗が 2 回続いたら、残りのモデルを試して待たせずに諦める", async () => {
    const { sendMessage, create } = await getMocks();
    sendMessage
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValue({ status: 503 });

    await expect(
      makeService(["model-a", "model-b", "model-c", "model-d"]).generate(
        makeInput(),
      ),
    ).rejects.toBeInstanceOf(GenaiServiceError);

    // すぐ返る 429 は数えない
    expect(create.mock.calls.map(([arg]) => arg.model)).toEqual([
      "model-a",
      "model-b",
      "model-c",
    ]);
  });
});
