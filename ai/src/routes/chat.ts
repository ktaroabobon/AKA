import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { chatRequestSchema } from "../schemas/chat.js";
import { ApiKeyDecodeError } from "../lib/decode.js";
import { GenaiServiceError } from "../services/genai.js";
import { SessionStoreError } from "../services/session.js";
import { MessageStoreError } from "../services/messageStore.js";
import type { ChatService } from "../services/chat.js";
import type { Logger } from "../lib/logger.js";

export interface ChatRouteDeps {
  chatService: ChatService;
  logger: Logger;
}

export function createChatRoute({ chatService, logger }: ChatRouteDeps) {
  const app = new Hono();

  app.post(
    "/chat/genai",
    zValidator("json", chatRequestSchema, (result, c) => {
      if (!result.success) {
        return c.json(
          { error: "invalid_request", detail: z.flattenError(result.error) },
          400,
        );
      }
    }),
    async (c) => {
      const { encrypted_api_key, ...input } = c.req.valid("json");

      try {
        const result = await chatService.reply({
          ...input,
          encryptedApiKey: encrypted_api_key,
        });
        // 本文が空で返信先も無いなら、話すことが無い
        if (result === null) {
          return c.json(
            { error: "invalid_request", message: "prompt must not be empty" },
            400,
          );
        }
        await result.commit();
        return c.json({ reply: result.reply });
      } catch (err) {
        if (err instanceof ApiKeyDecodeError) {
          logger.warn({ err }, "failed to decode api key");
          return c.json({ error: "invalid_api_key" }, 400);
        }
        if (err instanceof MessageStoreError) {
          logger.error({ err }, "message store failed");
          return c.json({ error: "internal_error" }, 500);
        }
        if (err instanceof SessionStoreError) {
          // Req 8.3: Firestore I/O 失敗は 500 internal_error
          logger.error({ err }, "session store failed");
          return c.json({ error: "internal_error" }, 500);
        }
        if (err instanceof GenaiServiceError) {
          // SAFETY 以外の Gemini 失敗 → 502 (SAFETY は ChatService がセリフに変える)
          logger.error({ err }, "genai service failed");
          return c.json({ error: "genai_failed" }, 502);
        }
        logger.error({ err }, "unexpected error in /chat/genai");
        return c.json({ error: "internal_error" }, 500);
      }
    },
  );

  return app;
}
