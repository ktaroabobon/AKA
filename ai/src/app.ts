import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { createHealthRoute } from "./routes/health.js";
import { createChatRoute } from "./routes/chat.js";
import { createMessagesRoute } from "./routes/messages.js";
import { createGenaiService } from "./services/genai.js";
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

  // smoke test が叩く /health だけは認証なしで返す。以降のルートはすべて合言葉が要る
  app.route("/", createHealthRoute());
  app.use("*", requireToken(env.AI_AUTH_TOKEN));

  app.use(
    "*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "invalid_request" }, 413),
    }),
  );

  app.onError((err, c) => {
    // JSON として読めない body など、hono が投げるリクエスト側の誤り
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: "invalid_request" }, err.status);
    }
    logger.error({ err }, "unhandled error");
    return c.json({ error: "internal_error" }, 500);
  });

  app.route(
    "/",
    createChatRoute({
      moderation: mask,
      sessionService,
      messageStore,
      genaiService,
      modelLimitStore,
      logger,
    }),
  );
  app.route(
    "/",
    createMessagesRoute({ moderation: mask, messageStore, logger }),
  );

  return { app, logger };
}
