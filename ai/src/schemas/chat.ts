import { z } from "zod";
import { lineMessageIdSchema, sessionKeySchema } from "./messages.js";

// 返信先の画像として受け付ける大きさと形式 (#76)
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
] as const;

// base64 にした長さ。openapi の quotedImage.data.maxLength と揃える
const MAX_IMAGE_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);

// マスクの正規表現は長さの 2 乗で遅くなる。openapi の prompt.maxLength と揃える
const MAX_PROMPT_LENGTH = 10000;

export const chatRequestSchema = z
  .object({
    sessionKey: sessionKeySchema,
    prompt: z.string().max(MAX_PROMPT_LENGTH),
    encrypted_api_key: z.string().min(1, "encrypted_api_key must not be empty"),
    quotedMessageId: lineMessageIdSchema.optional(),
    quotedImage: z
      .object({
        mimeType: z.enum(IMAGE_MIME_TYPES),
        data: z.base64().min(1).max(MAX_IMAGE_BASE64_LENGTH),
      })
      .optional(),
  })
  // メンションだけで本文が空でも、返信先があれば受け付ける (#75, #76)
  .refine(
    (v) =>
      v.prompt.length > 0 ||
      v.quotedMessageId !== undefined ||
      v.quotedImage !== undefined,
    { message: "prompt must not be empty", path: ["prompt"] },
  );

export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const chatResponseSchema = z.object({
  reply: z.string(),
});

export type ChatResponse = z.infer<typeof chatResponseSchema>;
