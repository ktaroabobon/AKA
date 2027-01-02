/**
 * LineBot — LINE のイベント 1 件に応答する。
 *
 * - 決まったセリフ (参加・「こんにちは」・「自己紹介」) 以外は ChatService に任せる
 * - グループ / ルームでは、メンションか呼びかけ (「あか、」など) があるときだけ応答する
 * - 応答しない発言も保存する (後で誰かがその発言に返信して紅を呼ぶため #75)
 * - 返信を遅らせないよう、履歴と紅の発言の保存は返信の後に行う
 * - 例外は投げない。呼び出し元がやり直すと、同じ返事を 2 回作ってしまうため
 */
import {
  ERROR_MESSAGE,
  GREETING_MESSAGE,
  HELLO_MESSAGE,
  MENTION_PHRASES,
  RANDOM_MESSAGES,
} from "../config/line.js";
import type { Logger } from "../lib/logger.js";
import { pickRandom } from "../lib/pickRandom.js";
import type { LineEvent, LineMessageEvent } from "../schemas/line.js";
import type { ChatService } from "./chat.js";
import type { LineClient } from "./lineClient.js";
import type { MessageSender, MessageStore } from "./messageStore.js";
import type { MaskFn } from "./moderation.js";

export interface LineBotDeps {
  chatService: ChatService;
  lineClient: LineClient;
  messageStore: MessageStore;
  moderation: MaskFn;
  geminiApiKey: string;
  logger: Logger;
}

export interface LineBot {
  handle(event: LineEvent): Promise<void>;
}

interface Reply {
  text: string;
  /** 返信できた後に行う保存。 */
  commit?: () => Promise<void>;
}

/** 自分宛なら呼びかけを除いた発話を、自分宛でなければ null を返す。 */
function addressedText({ source, message }: LineMessageEvent): string | null {
  // スタンプや画像は、個チャなら本文が空の発話とみなす
  if (message.type !== "text") return source.type === "user" ? "" : null;
  if (source.type === "user") return message.text;
  const phrase = MENTION_PHRASES.find((p) => message.text.startsWith(p));
  if (phrase) return message.text.slice(phrase.length).trim();
  const mentioned = message.mention?.mentionees.some((m) => m.isSelf === true);
  return mentioned ? message.text : null;
}

export function createLineBot({
  chatService,
  lineClient,
  messageStore,
  moderation,
  geminiApiKey,
  logger,
}: LineBotDeps): LineBot {
  const encryptedApiKey = Buffer.from(geminiApiKey, "utf-8").toString("base64");

  async function saveMessage(
    sessionKey: string,
    messageId: string,
    sender: MessageSender,
    text: string,
  ): Promise<void> {
    try {
      // 原文は保存しない (マスク後のみ)
      const { masked } = moderation(text);
      await messageStore.save(
        { messageId, sessionKey, sender, text: masked },
        new Date(),
      );
    } catch (err) {
      logger.error({ err }, "failed to save line message");
    }
  }

  async function buildReply(event: LineEvent): Promise<Reply | null> {
    if (event.type === "join") return { text: GREETING_MESSAGE };

    const { message, source } = event;
    const prompt = addressedText(event);
    // 挨拶だけは、メンションが無くても返す
    const text = prompt ?? (message.type === "text" ? message.text : "");
    if (text === "こんにちは") return { text: HELLO_MESSAGE };
    if (prompt === null) return null;
    if (prompt.includes("自己紹介")) return { text: GREETING_MESSAGE };
    if (message.type !== "text") return { text: pickRandom(RANDOM_MESSAGES) };

    try {
      const result = await chatService.reply({
        sessionKey: source.sessionKey,
        prompt,
        encryptedApiKey,
        quotedMessageId: message.quotedMessageId,
        loadQuotedImage: async (messageId) => {
          try {
            return await lineClient.fetchImage(messageId);
          } catch (err) {
            logger.warn({ err }, "failed to fetch quoted image");
            return null;
          }
        },
      });
      if (result === null) return { text: pickRandom(RANDOM_MESSAGES) };
      return { text: result.reply, commit: result.commit };
    } catch (err) {
      logger.error({ err }, "failed to generate line reply");
      return { text: ERROR_MESSAGE };
    }
  }

  async function respond(event: LineEvent): Promise<void> {
    const startedAt = Date.now();
    const reply = await buildReply(event);
    if (reply === null) return;
    const generatedAt = Date.now();

    let sentMessageId: string | null;
    try {
      sentMessageId = await lineClient.reply(event.replyToken, reply.text);
    } catch (err) {
      // 届いていない返事を、話したこととして覚えない
      logger.error({ err }, "failed to send line reply");
      return;
    }
    logger.info(
      {
        sessionKey: event.source.sessionKey,
        // 発言から返信し終えるまで (利用者が待った時間)
        totalMs: Date.now() - event.timestamp,
        generateMs: generatedAt - startedAt,
        sendMs: Date.now() - generatedAt,
      },
      "line replied",
    );

    await Promise.all([
      reply.commit?.().catch((err: unknown) => {
        logger.error({ err }, "failed to save conversation");
      }),
      sentMessageId === null
        ? undefined
        : saveMessage(
            event.source.sessionKey,
            sentMessageId,
            "bot",
            reply.text,
          ),
    ]);
  }

  return {
    async handle(event) {
      await Promise.all([
        respond(event),
        event.type === "message" && event.message.type === "text"
          ? saveMessage(
              event.source.sessionKey,
              event.message.id,
              "user",
              event.message.text,
            )
          : undefined,
      ]);
    },
  };
}
