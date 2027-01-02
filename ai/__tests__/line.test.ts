import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ERROR_MESSAGE,
  GREETING_MESSAGE,
  HELLO_MESSAGE,
  RANDOM_MESSAGES,
} from "../src/config/line.js";
import type { Logger } from "../src/lib/logger.js";
import { createLineRoute } from "../src/routes/line.js";
import type { ChatInput, ChatService } from "../src/services/chat.js";
import { createLineBot } from "../src/services/lineBot.js";
import { createLineClient } from "../src/services/lineClient.js";
import { createLineQueue, LineQueueError } from "../src/services/lineQueue.js";

const SECRET = "channel-secret";

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

function sign(body: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(body).digest("base64");
}

function textEvent(
  text: string,
  message: Record<string, unknown> = {},
  event: Record<string, unknown> = {},
) {
  return {
    type: "message",
    mode: "active",
    webhookEventId: "01HEVENT",
    replyToken: "rt",
    timestamp: Date.now(),
    source: { type: "group", groupId: "C1", userId: "U1" },
    message: { type: "text", id: "100", text, ...message },
    ...event,
  };
}

const MENTION = { mention: { mentionees: [{ type: "user", isSelf: true }] } };

function setup() {
  const order: string[] = [];
  const commit = vi.fn(async () => void order.push("commit"));
  const chatReply = vi.fn<ChatService["reply"]>(async () => ({
    reply: "やっほー",
    commit,
  }));
  const lineReply = vi.fn(async () => {
    order.push("reply");
    return "200" as string | null;
  });
  const fetchImage = vi.fn(async () => null);
  const save = vi.fn(async () => undefined);
  const enqueue = vi.fn(async () => undefined);
  const app = createLineRoute({
    channelSecret: SECRET,
    lineQueue: { enqueue },
    lineBot: createLineBot({
      chatService: { reply: chatReply },
      lineClient: { reply: lineReply, fetchImage },
      messageStore: { save, get: vi.fn(async () => null) },
      moderation: (text) => ({
        masked: `[m]${text}`,
        redactionCount: { pii: 0, profanity: 0 },
      }),
      geminiApiKey: "gemini-key",
      logger,
    }),
    logger,
  });
  const post = (path: string, body: string, signature = sign(body)) =>
    app.request(path, {
      method: "POST",
      headers: { "x-line-signature": signature },
      body,
    });
  const send = (...events: unknown[]) =>
    post("/line/events", JSON.stringify({ events }));
  return {
    order,
    commit,
    chatReply,
    lineReply,
    fetchImage,
    save,
    enqueue,
    post,
    send,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LINE の署名", () => {
  const body = JSON.stringify({ events: [textEvent("あか、やあ")] });

  it.each(["/line/webhook", "/line/events"])(
    "%s は署名が無い・違うリクエストを 401 で弾き、何もしない",
    async (path) => {
      const t = setup();
      for (const signature of ["", "xxx", sign(body, "other"), sign("{}")]) {
        expect((await t.post(path, body, signature)).status).toBe(401);
      }
      expect(t.enqueue).not.toHaveBeenCalled();
      expect(t.lineReply).not.toHaveBeenCalled();
      expect(t.save).not.toHaveBeenCalled();
    },
  );

  it("署名が正しくても、読めない body は 400", async () => {
    const t = setup();
    expect((await t.post("/line/webhook", "{")).status).toBe(400);
    expect((await t.post("/line/webhook", "{}")).status).toBe(400);
  });

  it("大きすぎる body は 413", async () => {
    const t = setup();
    const res = await t.post("/line/webhook", "a".repeat(512 * 1024 + 1));
    expect(res.status).toBe(413);
  });
});

describe("/line/webhook", () => {
  it("受け取ったままの body と署名を預け、応答は作らずに 200 を返す", async () => {
    const t = setup();
    const body = JSON.stringify({ events: [textEvent("あか、やあ 🐰")] });

    expect((await t.post("/line/webhook", body)).status).toBe(200);

    expect(t.enqueue).toHaveBeenCalledExactlyOnceWith(
      "01HEVENT",
      Buffer.from(body),
      sign(body),
    );
    expect(t.chatReply).not.toHaveBeenCalled();
  });

  it("接続確認 (events が空) と、扱わないイベントは預けない", async () => {
    const t = setup();
    const ignored = [
      textEvent("あか、やあ", {}, { mode: "standby", replyToken: undefined }),
      { type: "unfollow" },
    ];
    for (const events of [[], ignored]) {
      const res = await t.post("/line/webhook", JSON.stringify({ events }));
      expect(res.status).toBe(200);
    }
    expect(t.enqueue).not.toHaveBeenCalled();
  });

  it("預けられなければ、その場で応答する", async () => {
    const t = setup();
    t.enqueue.mockRejectedValueOnce(new LineQueueError("down"));
    const body = JSON.stringify({ events: [textEvent("あか、やあ")] });

    expect((await t.post("/line/webhook", body)).status).toBe(200);
    expect(t.lineReply).toHaveBeenCalledExactlyOnceWith("rt", "やっほー");
  });
});

describe("/line/events", () => {
  it("呼びかけを除いて返事を作り、返信してから履歴と両方の発言を保存する", async () => {
    const t = setup();

    expect((await t.send(textEvent("あか、 元気？"))).status).toBe(200);

    expect(t.chatReply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionKey: "group:C1",
        prompt: "元気？",
        encryptedApiKey: Buffer.from("gemini-key").toString("base64"),
      }),
    );
    expect(t.lineReply).toHaveBeenCalledExactlyOnceWith("rt", "やっほー");
    expect(t.order).toEqual(["reply", "commit"]);
    expect(t.save.mock.calls.map(([input]: unknown[]) => input)).toEqual([
      {
        sessionKey: "group:C1",
        messageId: "100",
        sender: "user",
        text: "[m]あか、 元気？",
      },
      {
        sessionKey: "group:C1",
        messageId: "200",
        sender: "bot",
        text: "[m]やっほー",
      },
    ]);
  });

  it("紅へのメンションには、本文をそのまま渡して応答する", async () => {
    const t = setup();
    await t.send(textEvent("@紅 元気？", MENTION));
    expect(t.chatReply.mock.calls[0][0].prompt).toBe("@紅 元気？");
  });

  it("グループの自分宛でない発言は、保存だけする", async () => {
    const t = setup();
    await t.send(
      textEvent("@母 元気？", {
        mention: { mentionees: [{ type: "user", isSelf: false }] },
      }),
    );
    expect(t.lineReply).not.toHaveBeenCalled();
    expect(t.save).toHaveBeenCalledOnce();
  });

  it("個チャは呼びかけが無くても応答する", async () => {
    const t = setup();
    await t.send(
      textEvent("元気？", {}, { source: { type: "user", userId: "U1" } }),
    );
    expect(t.chatReply.mock.calls[0][0]).toMatchObject({
      sessionKey: "user:U1",
      prompt: "元気？",
    });
  });

  it("決まったセリフは Gemini を呼ばずに返す", async () => {
    const t = setup();
    const join = { ...textEvent(""), type: "join", message: undefined };
    await t.send(join);
    await t.send(textEvent("こんにちは"));
    await t.send(textEvent("あか、こんにちは"));
    await t.send(textEvent("あか、自己紹介して"));
    expect(t.lineReply.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      GREETING_MESSAGE,
      HELLO_MESSAGE,
      HELLO_MESSAGE,
      GREETING_MESSAGE,
    ]);
    expect(t.chatReply).not.toHaveBeenCalled();
  });

  it("話すことが無ければランダムなセリフ、失敗したら障害のセリフを返す", async () => {
    const t = setup();
    t.chatReply.mockResolvedValueOnce(null);
    await t.send(textEvent("あか、"));
    expect(RANDOM_MESSAGES).toContain(
      (t.lineReply.mock.calls[0] as unknown[])[1],
    );

    t.chatReply.mockRejectedValueOnce(new Error("gemini down"));
    await t.send(textEvent("あか、やあ"));
    expect(t.lineReply).toHaveBeenLastCalledWith("rt", ERROR_MESSAGE);
  });

  it("返信に失敗したら、紅の発言と履歴は保存しない。やり直しもさせない", async () => {
    const t = setup();
    t.lineReply.mockRejectedValueOnce(new Error("invalid reply token"));
    expect((await t.send(textEvent("あか、やあ"))).status).toBe(200);
    expect(t.commit).not.toHaveBeenCalled();
    expect(t.save).toHaveBeenCalledOnce();
  });

  it("保存に失敗しても返信する", async () => {
    const t = setup();
    t.save.mockRejectedValue(new Error("firestore down"));
    t.commit.mockRejectedValueOnce(new Error("firestore down"));
    expect((await t.send(textEvent("あか、やあ"))).status).toBe(200);
    expect(t.lineReply).toHaveBeenCalledOnce();
  });

  it("返信先の ID を渡し、画像の取得に失敗しても画像なしで続ける", async () => {
    const t = setup();
    t.fetchImage.mockRejectedValueOnce(new Error("timeout"));
    await t.send(textEvent("あか、これ何？", { quotedMessageId: "99" }));
    const input = t.chatReply.mock.calls[0][0] as ChatInput;
    expect(input.quotedMessageId).toBe("99");
    await expect(input.loadQuotedImage?.("99")).resolves.toBeNull();
  });

  it("スタンプなどには、個チャでだけランダムなセリフを返す", async () => {
    const t = setup();
    const sticker = { message: { type: "sticker", id: "100" } };
    await t.send(textEvent("", {}, sticker));
    expect(t.lineReply).not.toHaveBeenCalled();

    await t.send(
      textEvent("", {}, { ...sticker, source: { type: "user", userId: "U1" } }),
    );
    expect(RANDOM_MESSAGES).toContain(
      (t.lineReply.mock.calls[0] as unknown[])[1],
    );
    expect(t.chatReply).not.toHaveBeenCalled();
  });

  it("1 回の Webhook に入ったイベントを、前の会話を保存してから順に扱う", async () => {
    const t = setup();
    await t.send(
      textEvent("あか、1"),
      { type: "unknown" },
      textEvent("あか、2"),
    );
    expect(t.order).toEqual(["reply", "commit", "reply", "commit"]);
    expect(t.chatReply.mock.calls.map(([input]) => input.prompt)).toEqual([
      "1",
      "2",
    ]);
  });
});

describe("createLineClient", () => {
  function stubFetch(...responses: Response[]) {
    const fetchMock = vi.fn<typeof fetch>();
    for (const r of responses) fetchMock.mockResolvedValueOnce(r);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("返信して、送ったメッセージの ID を返す", async () => {
    const fetchMock = stubFetch(Response.json({ sentMessages: [{ id: "7" }] }));
    await expect(createLineClient("tok").reply("rt", "やあ")).resolves.toBe(
      "7",
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.line.me/v2/bot/message/reply");
    expect(init?.headers).toMatchObject({ authorization: "Bearer tok" });
    expect(JSON.parse(init?.body as string)).toEqual({
      replyToken: "rt",
      messages: [{ type: "text", text: "やあ" }],
    });
  });

  it("LINE の上限の 5000 文字に切り詰めて送る", async () => {
    const fetchMock = stubFetch(Response.json({}));
    await createLineClient("tok").reply("rt", "あ".repeat(5001));
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(body.messages[0].text).toHaveLength(5000);
  });

  it("返信が 4xx なら失敗にする", async () => {
    stubFetch(
      Response.json({ message: "Invalid reply token" }, { status: 400 }),
    );
    await expect(createLineClient("tok").reply("rt", "やあ")).rejects.toThrow(
      "LINE reply returned 400",
    );
  });

  it("対応する形式で 5 MB 以下の画像だけを返す", async () => {
    const image = (
      body: string | Uint8Array<ArrayBuffer>,
      type: string,
      status = 200,
    ) => new Response(body, { status, headers: { "content-type": type } });
    stubFetch(
      image("abc", "image/jpeg; x=1"),
      image("abc", "video/mp4"),
      image("abc", "image/jpeg", 404),
      image("", "image/jpeg"),
      image(new Uint8Array(5 * 1024 * 1024 + 1), "image/png"),
    );
    const client = createLineClient("tok");
    await expect(client.fetchImage("1")).resolves.toEqual({
      mimeType: "image/jpeg",
      data: Buffer.from("abc").toString("base64"),
    });
    for (let i = 0; i < 4; i += 1) {
      await expect(client.fetchImage("1")).resolves.toBeNull();
    }
  });
});

describe("createLineQueue", () => {
  const queue = createLineQueue({
    projectId: "p",
    serviceUrl: "https://ai.example.com",
    getAccessToken: async () => "gcp-token",
  });

  it("イベントの ID を名前にして、body と署名を /line/events 宛に預ける", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);

    await queue.enqueue("01H", Buffer.from("{}"), "sig");

    const [url, init] = fetchMock.mock.calls[0];
    const parent =
      "projects/p/locations/asia-northeast1/queues/line-events/tasks";
    expect(url).toBe(`https://cloudtasks.googleapis.com/v2/${parent}`);
    expect(JSON.parse(init?.body as string)).toEqual({
      task: {
        name: `${parent}/01H`,
        httpRequest: {
          url: "https://ai.example.com/line/events",
          httpMethod: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Line-Signature": "sig",
          },
          body: Buffer.from("{}").toString("base64"),
        },
      },
    });
  });

  it("GCP のトークンが取れないときも、1.5 秒で諦める", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const stuck = createLineQueue({
      projectId: "p",
      serviceUrl: "https://ai.example.com",
      getAccessToken: () => new Promise(() => undefined),
    });
    await expect(
      stuck.enqueue("01H", Buffer.from("{}"), "sig"),
    ).rejects.toThrow(LineQueueError);
  }, 3_000);

  it("預け済み (409) は成功、それ以外の失敗は LineQueueError", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 409 }))
      .mockResolvedValueOnce(new Response("denied", { status: 403 }))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    const enqueue = () => queue.enqueue("01H", Buffer.from("{}"), "sig");

    await expect(enqueue()).resolves.toBeUndefined();
    await expect(enqueue()).rejects.toThrow(LineQueueError);
    await expect(enqueue()).rejects.toThrow(LineQueueError);
  });
});
