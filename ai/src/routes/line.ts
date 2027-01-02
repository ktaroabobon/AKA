import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isValidLineSignature } from "../lib/lineSignature.js";
import type { Logger } from "../lib/logger.js";
import {
  lineEventSchema,
  lineWebhookSchema,
  type LineEvent,
} from "../schemas/line.js";
import type { LineBot } from "../services/lineBot.js";
import type { LineQueue } from "../services/lineQueue.js";

// Webhook に画像の中身は入らないので、署名を確かめる前に読む量を小さく抑える
const MAX_BODY_BYTES = 512 * 1024;

export interface LineRouteDeps {
  channelSecret: string;
  lineQueue: LineQueue;
  lineBot: LineBot;
  logger: Logger;
}

/**
 * - `/line/webhook`: LINE が呼ぶ。Cloud Tasks に預けてすぐ 200 を返す
 * - `/line/events`: Cloud Tasks が呼ぶ。返信と保存を終えてから 200 を返す
 *
 * どちらも LINE の署名を確かめる。預けるときに body と署名をそのまま渡すので、
 * 後者のための鍵は要らない。
 */
export function createLineRoute({
  channelSecret,
  lineQueue,
  lineBot,
  logger,
}: LineRouteDeps) {
  const app = new Hono();

  app.use(
    "/line/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request" }, 413),
    }),
  );

  /** 署名が正しければ、body とあかが扱うイベントを返す。 */
  async function readEvents(
    c: Context,
  ): Promise<
    { body: Buffer; signature: string; events: LineEvent[] } | Response
  > {
    const body = Buffer.from(await c.req.arrayBuffer());
    const signature = c.req.header("X-Line-Signature") ?? "";
    if (!isValidLineSignature(body, signature, channelSecret)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    let json: unknown;
    try {
      json = JSON.parse(body.toString("utf-8"));
    } catch {
      return c.json({ error: "invalid_request" }, 400);
    }
    const webhook = lineWebhookSchema.safeParse(json);
    if (!webhook.success) return c.json({ error: "invalid_request" }, 400);
    const events = webhook.data.events.flatMap((event) => {
      const parsed = lineEventSchema.safeParse(event);
      return parsed.success ? [parsed.data] : [];
    });
    return { body, signature, events };
  }

  async function handleAll(events: LineEvent[]): Promise<void> {
    // 並行させると、同じ会話の発言が互いの履歴を上書きして消してしまう
    for (const event of events) await lineBot.handle(event);
  }

  app.post("/line/webhook", async (c) => {
    const input = await readEvents(c);
    if (input instanceof Response) return input;
    const { body, signature, events } = input;
    if (events.length > 0) {
      try {
        await lineQueue.enqueue(events[0].webhookEventId, body, signature);
      } catch (err) {
        // 預けられなくても黙り込まないよう、このリクエストの中で応答する
        logger.error({ err }, "failed to enqueue line events");
        await handleAll(events);
      }
    }
    return c.json({});
  });

  app.post("/line/events", async (c) => {
    const input = await readEvents(c);
    if (input instanceof Response) return input;
    await handleAll(input.events);
    return c.json({});
  });

  return app;
}
