import { z } from "zod";

// LINE のテキストメッセージの上限が 5000 文字
const MAX_TEXT_LENGTH = 5000;

// LINE のメッセージ ID は数字の文字列。doc id に `/`・`..`・`__x__` を入れないよう数字に限る
export const lineMessageIdSchema = z
  .string()
  .regex(/^[0-9]{1,64}$/, "messageId must be 1-64 digits");

// bot の buildSessionKey が作る形だけを通す。Firestore の doc id に使うので `/` などを入れさせない
export const sessionKeySchema = z
  .string()
  .regex(
    /^(group|room|user):[A-Za-z0-9]{1,64}$/,
    "sessionKey must be group:{id}, room:{id} or user:{id}",
  );

export const saveMessageRequestSchema = z.object({
  sessionKey: sessionKeySchema,
  messageId: lineMessageIdSchema,
  sender: z.enum(["user", "bot"]),
  text: z.string().min(1).max(MAX_TEXT_LENGTH),
});

export const findMessageParamSchema = z.object({
  messageId: lineMessageIdSchema,
});

export const findMessageQuerySchema = z.object({
  sessionKey: sessionKeySchema,
});
