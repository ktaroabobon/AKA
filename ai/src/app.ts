import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { createHealthRoute } from "./routes/health.js";
import { createChatRoute } from "./routes/chat.js";
import { createLineRoute } from "./routes/line.js";
import { createMessagesRoute } from "./routes/messages.js";
import { createChatService } from "./services/chat.js";
import { createGenaiService } from "./services/genai.js";
import { createLineBot } from "./services/lineBot.js";
import { createLineClient } from "./services/lineClient.js";
import { createLineQueue } from "./services/lineQueue.js";
import { createModelLimitStore } from "./services/modelLimits.js";
import { createSessionService } from "./services/session.js";
import { createMessageStore } from "./services/messageStore.js";
import { mask } from "./services/moderation.js";
import { requireToken } from "./lib/auth.js";
import { GEMINI_MODELS } from "./config/models.js";
import { getFirestore } from "./lib/firestore.js";
import { createLogger } from "./lib/logger.js";
import type { Env } from "./config/env.js";

// 5 MB の画像の base64 (約 7 MB) と本文が収まる大きさ
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function createApp(env: Env) {
  const logger = createLogger(env);
  const modelLimitStore = createModelLimitStore(getFirestore(), logger);
  const genaiService = createGenaiService(
    GEMINI_MODELS,
    modelLimitStore,
    logger,
  );
  const sessionService = createSessionService(getFirestore());
  const messageStore = createMessageStore(getFirestore());
  const chatService = createChatService({
    moderation: mask,
    sessionService,
    messageStore,
    genaiService,
    modelLimitStore,
    logger,
  });
  const lineBot = createLineBot({
    chatService,
    lineClient: createLineClient(env.LINE_CHANNEL_ACCESS_TOKEN),
    messageStore,
    moderation: mask,
    geminiApiKey: env.GEMINI_API_KEY,
    logger,
  });

  const app = new Hono();

  app.use("*", async (c, next) => {
    const start = Date.now();
    await next();
    logger.info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        durationMs: Date.now() - start,
      },
      "request",
    );
  });

  app.onError((err, c) => {
    // JSON として読めない body など、hono が投げるリクエスト側の誤り
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: "invalid_request" }, err.status);
    }
    logger.error({ err }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  // /health は認証なし、/line/* は LINE の署名で確かめる。以降のルートはすべて合言葉が要る
  app.route("/", createHealthRoute());
  app.route(
    "/",
    createLineRoute({
      channelSecret: env.LINE_CHANNEL_SECRET,
      lineQueue: createLineQueue({
        projectId: env.GCP_PROJECT_ID,
        serviceUrl: env.SERVICE_URL,
      }),
      lineBot,
      logger,
    }),
  );
  app.use("*", requireToken(env.AI_AUTH_TOKEN));
  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request" }, 413),
    }),
  );

  app.route("/", createChatRoute({ chatService, logger }));
  app.route(
    "/",
    createMessagesRoute({ moderation: mask, messageStore, logger }),
  );

  return { app, logger };
}
