/**
 * GenaiService — `@google/genai` の chats API (multi-turn) を使った Gemini 呼び出し。
 *
 * - `ai.chats.create({ model, config: { systemInstruction, safetySettings }, history })`
 *   でセッションを毎リクエスト生成し、`chat.sendMessage({ message: userText })` で応答取得
 * - `safetySettings` は 4 カテゴリ (HARASSMENT / HATE_SPEECH / SEXUALLY_EXPLICIT /
 *   DANGEROUS_CONTENT) を `BLOCK_MEDIUM_AND_ABOVE` で固定し、HARASSMENT だけ
 *   `BLOCK_ONLY_HIGH` にする (Req 4.2)
 * - `config/models.ts` の一覧を優先順に使う。上限に達したと分かっているモデルは
 *   試さずに飛ばし (`services/modelLimits.ts`)、429/404/5xx/ネットワーク系の失敗と、待っても返事が無いときだけ
 *   次のモデルへ進む。
 * - SAFETY ブロック (`finishReason === SAFETY`)・空 candidates・空 text は
 *   `GenaiSafetyBlockedError` を投げる。route 層が捕捉して履歴に保存せず、
 *   中立メッセージを返す (Req 4.3)
 * - それ以外の Gemini エラーは `GenaiServiceError` で包む (cause 保持)
 * - `decodeApiKey` から伝播する `ApiKeyDecodeError` は包まず再 throw
 *   (route 層が 400 invalid_api_key として直接処理する)
 */
import {
  type Content,
  FinishReason,
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
} from "@google/genai";

import type { ChatRequest } from "../schemas/chat.js";
import { ApiKeyDecodeError, decodeApiKey } from "../lib/decode.js";
import type { Logger } from "../lib/logger.js";
import { akaSystemInstruction } from "../prompts/aka.js";
import {
  limitedUntil,
  type ModelLimits,
  type ModelLimitStore,
} from "./modelLimits.js";
import type { ConversationMessage } from "./session.js";

export class GenaiServiceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GenaiServiceError";
  }
}

/**
 * Gemini `safetySettings` でブロックされた / 空応答だったケース。
 * `GenaiServiceError` を継承するため、`err instanceof GenaiServiceError` も真。
 * route 層は instanceof で先に `GenaiSafetyBlockedError` をハンドルすること。
 */
export class GenaiSafetyBlockedError extends GenaiServiceError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GenaiSafetyBlockedError";
  }
}

/** 返信先の画像 (#76)。その 1 回の sendMessage にだけ渡し、どこにも保存しない。 */
export type GenaiImage = NonNullable<ChatRequest["quotedImage"]>;

export interface GenaiGenerateInput {
  history: ConversationMessage[];
  userText: string;
  encryptedApiKey: string;
  image?: GenaiImage;
  /** 上限に達していて、まだ戻っていないモデル。 */
  modelLimits: ModelLimits;
}

export interface GenaiService {
  generate(input: GenaiGenerateInput): Promise<string>;
}

const SAFETY_SETTINGS = [
  {
    // 相手の話を流して遊びに誘うあかの口調が MEDIUM と誤判定され、普通の会話でも
    // 返事が空になるため、HARASSMENT だけは HIGH のときに限って止める
    category: HarmCategory.HARM_CATEGORY_HARASSMENT,
    threshold: HarmBlockThreshold.BLOCK_ONLY_HIGH,
  },
  ...[
    HarmCategory.HARM_CATEGORY_HATE_SPEECH,
    HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
    HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
  ].map((category) => ({
    category,
    threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE,
  })),
];

function toContent(m: ConversationMessage): Content {
  return { role: m.role, parts: [{ text: m.text }] };
}

function getErrorStatusCode(cause: unknown): number | undefined {
  if (cause === null || typeof cause !== "object") return undefined;
  const record = cause as Record<string, unknown>;
  if (typeof record.status === "number") return record.status;
  // 打ち切り (AbortError) の code は 20 で、HTTP の状態ではない
  if (typeof record.code === "number" && record.code >= 400) return record.code;
  const response = record.response;
  if (response !== null && typeof response === "object") {
    const responseRecord = response as Record<string, unknown>;
    if (typeof responseRecord.status === "number") return responseRecord.status;
  }
  const error = record.error;
  if (error !== null && typeof error === "object") {
    const errorRecord = error as Record<string, unknown>;
    if (typeof errorRecord.code === "number") return errorRecord.code;
  }
  return undefined;
}

function logAttempt(
  logger: Logger | undefined,
  input: {
    model: string;
    attempt: number;
    status: "success" | "error" | "safety_blocked";
    fallbackUsed: boolean;
    durationMs: number;
    upstreamStatusCode?: number;
    finishReason?: string;
  },
) {
  if (!logger) return;
  const logPayload = {
    model: input.model,
    attempt: input.attempt,
    status: input.status,
    fallbackUsed: input.fallbackUsed,
    durationMs: input.durationMs,
    ...(input.upstreamStatusCode === undefined
      ? {}
      : { upstreamStatusCode: input.upstreamStatusCode }),
    ...(input.finishReason === undefined
      ? {}
      : { finishReason: input.finishReason }),
  };
  const message =
    input.status === "success"
      ? "genai attempt completed"
      : input.status === "safety_blocked"
        ? "genai attempt safety blocked"
        : "genai attempt failed";
  if (input.status === "error") {
    logger.warn(logPayload, message);
  } else {
    logger.info(logPayload, message);
  }
}

/**
 * 今使えるモデルを優先順に返す。全部が上限に達しているときは、順に試して待たせず、
 * 最も早く戻るものを 1 つだけ試す。
 */
function getModelCandidates(
  models: readonly string[],
  limits: ModelLimits,
): readonly string[] {
  const available = models.filter((model) => !limits.has(model));
  if (available.length > 0) return available;
  const resetAt = (model: string) => limits.get(model)?.getTime() ?? 0;
  return [...models].sort((a, b) => resetAt(a) - resetAt(b)).slice(0, 1);
}

/**
 * 混雑などの失敗は返るまでが長く、覚えて飛ばすこともできない。一覧が長くても
 * 順に試して待たせないよう、この回数で諦める。
 */
const MAX_TRANSIENT_FAILURES = 2;

/**
 * 1 つのモデルの返事を待つ上限。先頭の 3.5 Flash Lite は実測で最大 5.8 秒なので、
 * これを超えたら混雑とみなして次のモデルへ進む (3.6 Flash は 72 秒かかったことがある)。
 */
const ATTEMPT_TIMEOUT_MS = 8_000;

/**
 * 進む先の無い最後の試行と、時間のかかる画像つきで待つ上限。2 回続いても、
 * 1 分ほどで切れる LINE の reply token と GAS の通信の上限に収まる長さにする。
 */
const LONG_ATTEMPT_TIMEOUT_MS = 20_000;

function isRetryableUpstreamFailure(statusCode: number | undefined): boolean {
  if (statusCode === undefined) return true;
  return [404, 429, 500, 502, 503, 504].includes(statusCode);
}

async function generateWithModel(input: {
  ai: GoogleGenAI;
  model: string;
  history: ConversationMessage[];
  userText: string;
  image?: GenaiImage;
  timeoutMs: number;
  attempt: number;
  fallbackUsed: boolean;
  logger?: Logger;
}): Promise<string> {
  const chat = input.ai.chats.create({
    model: input.model,
    config: {
      systemInstruction: akaSystemInstruction,
      safetySettings: SAFETY_SETTINGS,
      abortSignal: AbortSignal.timeout(input.timeoutMs),
    },
    history: input.history.map(toContent),
  });

  let response;
  const startedAt = Date.now();
  try {
    response = await chat.sendMessage({
      message: input.image
        ? // 画像 1 枚のプロンプトは画像を先に置く (Gemini の推奨)
          [{ inlineData: input.image }, { text: input.userText }]
        : input.userText,
    });
  } catch (cause) {
    // ApiKeyDecodeError は decodeApiKey からのみ伝播する想定だが念のため
    if (cause instanceof ApiKeyDecodeError) throw cause;
    logAttempt(input.logger, {
      model: input.model,
      attempt: input.attempt,
      status: "error",
      fallbackUsed: input.fallbackUsed,
      durationMs: Date.now() - startedAt,
      upstreamStatusCode: getErrorStatusCode(cause),
    });
    throw new GenaiServiceError("Failed to call Gemini", { cause });
  }

  // Req 4.3: SAFETY ブロック / 空 candidates / 空 text は SafetyBlockedError
  const candidates = response.candidates ?? [];
  const finishReason = candidates[0]?.finishReason;
  if (finishReason === FinishReason.SAFETY) {
    logAttempt(input.logger, {
      model: input.model,
      attempt: input.attempt,
      status: "safety_blocked",
      fallbackUsed: input.fallbackUsed,
      durationMs: Date.now() - startedAt,
      finishReason,
    });
    throw new GenaiSafetyBlockedError(
      "Gemini blocked the response by safetySettings",
    );
  }
  if (candidates.length === 0) {
    logAttempt(input.logger, {
      model: input.model,
      attempt: input.attempt,
      status: "safety_blocked",
      fallbackUsed: input.fallbackUsed,
      durationMs: Date.now() - startedAt,
      finishReason,
    });
    throw new GenaiSafetyBlockedError(
      "Gemini returned no candidates (treated as safety block)",
    );
  }

  const reply = response.text;
  if (!reply) {
    logAttempt(input.logger, {
      model: input.model,
      attempt: input.attempt,
      status: "safety_blocked",
      fallbackUsed: input.fallbackUsed,
      durationMs: Date.now() - startedAt,
      finishReason,
    });
    throw new GenaiSafetyBlockedError(
      "Gemini returned an empty response (treated as safety block)",
    );
  }
  logAttempt(input.logger, {
    model: input.model,
    attempt: input.attempt,
    status: "success",
    fallbackUsed: input.fallbackUsed,
    durationMs: Date.now() - startedAt,
    finishReason,
  });
  return reply;
}

export function createGenaiService(
  models: readonly string[],
  modelLimitStore: ModelLimitStore,
  logger?: Logger,
): GenaiService {
  return {
    async generate({ history, userText, encryptedApiKey, image, modelLimits }) {
      // ApiKeyDecodeError はそのまま投げる (route 層が 400 invalid_api_key として直接処理)
      const apiKey = decodeApiKey(encryptedApiKey);
      const ai = new GoogleGenAI({ apiKey });
      const candidates = getModelCandidates(models, modelLimits);
      const saves: Promise<void>[] = [];
      let transientFailures = 0;

      try {
        for (const [index, model] of candidates.entries()) {
          const isLastAttempt =
            index === candidates.length - 1 ||
            transientFailures === MAX_TRANSIENT_FAILURES - 1;
          try {
            return await generateWithModel({
              ai,
              model,
              history,
              userText,
              image,
              timeoutMs:
                isLastAttempt || image
                  ? LONG_ATTEMPT_TIMEOUT_MS
                  : ATTEMPT_TIMEOUT_MS,
              attempt: index + 1,
              fallbackUsed: model !== models[0],
              logger,
            });
          } catch (err) {
            if (!(err instanceof GenaiServiceError)) throw err;
            if (err instanceof GenaiSafetyBlockedError) throw err;

            const statusCode = getErrorStatusCode(err.cause);
            const until = limitedUntil(
              statusCode,
              err.cause instanceof Error ? err.cause.message : "",
              new Date(),
            );
            // 次のモデルを待たせないよう、保存は並行で進める
            if (until) saves.push(modelLimitStore.save(model, until));
            else transientFailures += 1;

            if (
              index === candidates.length - 1 ||
              transientFailures >= MAX_TRANSIENT_FAILURES ||
              !isRetryableUpstreamFailure(statusCode)
            ) {
              throw err;
            }
          }
        }
        throw new GenaiServiceError("No Gemini models configured");
      } finally {
        // Cloud Run は応答を返すと CPU を止めるので、返す前に保存を終わらせる
        await Promise.all(saves);
      }
    },
  };
}
