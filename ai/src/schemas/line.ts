import { z } from "zod";
import { lineMessageIdSchema, sessionKeySchema } from "./messages.js";

// LINE の上限は 5000 文字。数え方の違いで弾かないよう余裕を持たせる
const MAX_TEXT_LENGTH = 10000;

/** LINE の source を、会話の記憶に使う sessionKey (`group:{id}` など) に変える。 */
const sourceSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("user"), userId: z.string() }),
    z.object({ type: z.literal("group"), groupId: z.string() }),
    z.object({ type: z.literal("room"), roomId: z.string() }),
  ])
  .transform((s) => {
    switch (s.type) {
      case "user":
        return { type: s.type, sessionKey: `user:${s.userId}` };
      case "group":
        return { type: s.type, sessionKey: `group:${s.groupId}` };
      case "room":
        return { type: s.type, sessionKey: `room:${s.roomId}` };
    }
  })
  .pipe(
    z.object({
      type: z.enum(["user", "group", "room"]),
      sessionKey: sessionKeySchema,
    }),
  );

const commonFields = {
  // 再送されても変わらない ID。Cloud Tasks のタスク名に使う
  webhookEventId: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
  // standby のときは返信してはいけない
  mode: z.literal("active"),
  replyToken: z.string().min(1),
  source: sourceSchema,
  timestamp: z.number(),
};

/** あかが扱うイベント。これ以外 (退会など) は読み飛ばす。 */
export const lineEventSchema = z.discriminatedUnion("type", [
  z.object({ ...commonFields, type: z.literal("join") }),
  z.object({
    ...commonFields,
    type: z.literal("message"),
    message: z.discriminatedUnion("type", [
      z.object({
        type: z.literal("text"),
        id: lineMessageIdSchema,
        text: z.string().min(1).max(MAX_TEXT_LENGTH),
        quotedMessageId: lineMessageIdSchema.optional(),
        mention: z
          .object({
            mentionees: z.array(z.object({ isSelf: z.boolean().optional() })),
          })
          .optional(),
      }),
      // 本文が無いので、個チャで決まったセリフを返すだけ
      z.object({
        type: z.enum([
          "sticker",
          "image",
          "video",
          "audio",
          "file",
          "location",
        ]),
      }),
    ]),
  }),
]);

export type LineEvent = z.infer<typeof lineEventSchema>;
export type LineMessageEvent = Extract<LineEvent, { type: "message" }>;

/** 接続確認では events が空で届く。 */
export const lineWebhookSchema = z.object({ events: z.array(z.unknown()) });
