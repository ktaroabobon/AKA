/**
 * ChatService — 1 回の発話に対する紅の返事を作る。
 *
 * マスク → 履歴・返信先・モデルの上限の読み取り → Gemini → 返事のマスク、の順に進める。
 * 履歴への保存は返り値の `commit` に分け、いつ行うかを呼び出し元に任せる。
 * 各サービスのエラーは包まずにそのまま投げる (呼び出し元がレスポンスやセリフに変える)。
 */
import type { ChatRequest } from "../schemas/chat.js";
import type { Logger } from "../lib/logger.js";
import { pickRandom } from "../lib/pickRandom.js";
import { SAFETY_FALLBACK_MESSAGES } from "../prompts/aka.js";
import { GenaiSafetyBlockedError, type GenaiService } from "./genai.js";
import {
  MessageStoreError,
  type MessageStore,
  type StoredMessage,
} from "./messageStore.js";
import type { ModelLimitStore } from "./modelLimits.js";
import type { MaskFn } from "./moderation.js";
import type { SessionService } from "./session.js";

type QuotedImage = NonNullable<ChatRequest["quotedImage"]>;

export interface ChatServiceDeps {
  moderation: MaskFn;
  sessionService: SessionService;
  messageStore: MessageStore;
  genaiService: GenaiService;
  modelLimitStore: ModelLimitStore;
  logger: Logger;
}

export interface ChatInput {
  sessionKey: string;
  prompt: string;
  encryptedApiKey: string;
  quotedMessageId?: string;
  quotedImage?: QuotedImage;
  /** 返信先のテキストが保存されていないとき、画像かもしれないので取りに行く (#76)。 */
  loadQuotedImage?: (messageId: string) => Promise<QuotedImage | null>;
}

export interface ChatResult {
  reply: string;
  /** この回のやりとりを履歴に保存する (マスク後のみ)。 */
  commit: () => Promise<void>;
}

export interface ChatService {
  /** 本文が空で返信先も無いときは、話すことが無いので null。 */
  reply(input: ChatInput): Promise<ChatResult | null>;
}

/**
 * 見出し `[...]` を全角に置き換え、本文に仕込んだ見出しで別の発言を偽装させない。
 */
function neutralizeHeadings(text: string): string {
  return text.replace(/\[/g, "［").replace(/\]/g, "］");
}

/**
 * 返信先の発言・画像と今の発話を、Gemini がどれがどれか分かる 1 つの発話にする。
 * 返信先が無ければ今の発話をそのまま返す (従来どおり)。
 * 画像は `[画像]` の印だけを入れる (この文字列は履歴にも入るため、画像のデータや
 * 「添付を見て」の指示は含めない #76。指示はその回の Gemini 呼び出しにだけ付ける)。
 */
function buildUserText(
  maskedPrompt: string,
  quoted: StoredMessage | null,
  hasImage: boolean,
): string {
  const parts: string[] = [];
  if (quoted) {
    const who = quoted.sender === "bot" ? "紅の発言" : "誰かの発言";
    parts.push(`[返信先の${who}]\n${neutralizeHeadings(quoted.text)}`);
  }
  if (hasImage) {
    parts.push("[画像]");
  }
  if (parts.length === 0) return maskedPrompt;
  const current =
    maskedPrompt.trim().length > 0
      ? neutralizeHeadings(maskedPrompt)
      : "（本文なし。返信先について話しかけている）";
  return [...parts, `[今の発話]\n${current}`].join("\n\n");
}

const IMAGE_INSTRUCTION = "（返信先は画像。添付の画像を見て答える）";

export function createChatService({
  moderation,
  sessionService,
  messageStore,
  genaiService,
  modelLimitStore,
  logger,
}: ChatServiceDeps): ChatService {
  /**
   * 返信先を読む (別のグループの発言は messageStore.get が返さない)。
   * 読み取りに失敗しても、今の発話があれば返信先なしとして応答を続ける。
   * 今の発話が空なら話すことが無いので、失敗をそのまま上げて 500 にする。
   */
  async function findQuoted(
    quotedMessageId: string | undefined,
    sessionKey: string,
    now: Date,
    hasPrompt: boolean,
  ): Promise<StoredMessage | null> {
    if (quotedMessageId === undefined) return null;
    try {
      return await messageStore.get(quotedMessageId, sessionKey, now);
    } catch (err) {
      if (err instanceof MessageStoreError && hasPrompt) {
        logger.warn({ err }, "failed to read quoted message");
        return null;
      }
      throw err;
    }
  }

  /** 返信先のテキストと画像。画像は、渡されておらずテキストも無いときだけ取りに行く。 */
  async function findQuote(
    input: ChatInput,
    now: Date,
    hasPrompt: boolean,
  ): Promise<{ quoted: StoredMessage | null; image?: QuotedImage }> {
    const { sessionKey, quotedMessageId, quotedImage, loadQuotedImage } = input;
    const quoted = await findQuoted(
      quotedMessageId,
      sessionKey,
      now,
      // 画像があれば、返信先のテキストが読めなくても話すことはある
      hasPrompt || quotedImage !== undefined,
    );
    if (quoted || quotedImage || !quotedMessageId || !loadQuotedImage) {
      return { quoted, image: quotedImage };
    }
    return {
      quoted,
      image: (await loadQuotedImage(quotedMessageId)) ?? undefined,
    };
  }

  return {
    async reply(input) {
      const { sessionKey, prompt, encryptedApiKey } = input;

      // Step 1: 入力テキストをマスク (Req 5.1, 5.2, 5.5)
      const maskedInput = moderation(prompt);
      const now = new Date();
      const hasPrompt = maskedInput.masked.trim().length > 0;

      // Step 2: 履歴取得 (Req 3.1, 3.2)・返信先・上限に達したモデルの読み取りは
      // 互いに依存しないので並行に
      const [history, { quoted, image }, modelLimits] = await Promise.all([
        sessionService.getRecent(sessionKey, now),
        findQuote(input, now, hasPrompt),
        modelLimitStore.getActive(now),
      ]);
      if (!hasPrompt && !quoted && !image) return null;

      const userText = buildUserText(
        maskedInput.masked,
        quoted,
        image !== undefined,
      );
      const { pii: piiRedactions, profanity: profanityRedactions } =
        maskedInput.redactionCount;
      // Req 8.1: 原文は出さず、件数とメタのみ構造化ログ。画像も mimeType と長さだけ
      const logFields = {
        sessionKey,
        historyTurns: history.length,
        quoted: quoted !== null,
        quotedImage: image && {
          mimeType: image.mimeType,
          base64Length: image.data.length,
        },
      };

      // Step 3: Gemini 呼出 (Req 4.1)
      const startedAt = Date.now();
      let replyText: string;
      try {
        replyText = await genaiService.generate({
          history,
          userText: image ? `${IMAGE_INSTRUCTION}\n\n${userText}` : userText,
          encryptedApiKey,
          image,
          modelLimits,
        });
      } catch (err) {
        if (!(err instanceof GenaiSafetyBlockedError)) throw err;
        logger.warn(
          {
            ...logFields,
            geminiDurationMs: Date.now() - startedAt,
            piiRedactions,
            profanityRedactions,
            finishReason: "SAFETY",
          },
          "gemini safety blocked",
        );
        // Req 4.3 / 4.5: 中立メッセージをランダム選択、履歴には残さない
        return {
          reply: pickRandom(SAFETY_FALLBACK_MESSAGES),
          commit: async () => undefined,
        };
      }
      const geminiDurationMs = Date.now() - startedAt;

      // Step 4: 応答テキストをマスク (Req 5.3, 5.5)
      const maskedReply = moderation(replyText);
      logger.info(
        {
          ...logFields,
          geminiDurationMs,
          piiRedactions: piiRedactions + maskedReply.redactionCount.pii,
          profanityRedactions:
            profanityRedactions + maskedReply.redactionCount.profanity,
          finishReason: "STOP",
        },
        "chat completed",
      );

      return {
        reply: maskedReply.masked,
        // Req 2.5, 4.4, 5.4 — マスク後のみを保存
        commit: () =>
          sessionService.append(
            sessionKey,
            history,
            userText,
            maskedReply.masked,
            now,
          ),
      };
    },
  };
}
