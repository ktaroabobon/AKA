/**
 * LineClient — LINE Messaging API の呼び出し (返信と、返信先の画像の取得)。
 * 失敗は `LineClientError` に包んで投げる。アクセストークンはログにも例外にも出さない。
 */
import {
  IMAGE_MIME_TYPES,
  MAX_IMAGE_BYTES,
  type ChatRequest,
} from "../schemas/chat.js";

type QuotedImage = NonNullable<ChatRequest["quotedImage"]>;

const REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const CONTENT_URL = "https://api-data.line.me/v2/bot/message";
const TIMEOUT_MS = 10_000;
// これを超えると LINE が返信ごと拒否する
const MAX_REPLY_LENGTH = 5000;

function isImageMimeType(value: string): value is QuotedImage["mimeType"] {
  return (IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

export class LineClientError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LineClientError";
  }
}

export interface LineClient {
  /** テキストを 1 通返信し、送ったメッセージの ID を返す (取れなければ null)。 */
  reply(replyToken: string, text: string): Promise<string | null>;
  /** メッセージが使える画像 (対応する形式で 5 MB 以下) ならそれを、違えば null を返す。 */
  fetchImage(messageId: string): Promise<QuotedImage | null>;
}

export function createLineClient(accessToken: string): LineClient {
  const authorization = `Bearer ${accessToken}`;

  async function request(
    url: string,
    init: Parameters<typeof fetch>[1],
  ): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (cause) {
      throw new LineClientError("LINE API request failed", { cause });
    }
  }

  return {
    async reply(replyToken, text) {
      const res = await request(REPLY_URL, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          replyToken,
          messages: [{ type: "text", text: text.slice(0, MAX_REPLY_LENGTH) }],
        }),
      });
      if (!res.ok) {
        throw new LineClientError(
          `LINE reply returned ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`,
        );
      }
      // 送信は済んでいるので、ID が読めなくても失敗にしない
      const body = (await res.json().catch(() => null)) as {
        sentMessages?: { id?: unknown }[];
      } | null;
      const id = body?.sentMessages?.[0]?.id;
      return typeof id === "string" ? id : null;
    },

    async fetchImage(messageId) {
      const res = await request(`${CONTENT_URL}/${messageId}/content`, {
        headers: { authorization },
      });
      const mimeType = (res.headers.get("content-type") ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      const tooLarge =
        Number(res.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES;
      if (!res.ok || !isImageMimeType(mimeType) || tooLarge) {
        await res.body?.cancel();
        return null;
      }
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await res.arrayBuffer());
      } catch (cause) {
        throw new LineClientError("LINE content download failed", { cause });
      }
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
      return {
        mimeType,
        data: bytes.toString("base64"),
      };
    },
  };
}
