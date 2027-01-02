import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  GCP_PROJECT_ID: z.string().min(1),
  // bot と共有する合言葉。未設定のまま誰でも呼べる状態で起動しないよう必須にする
  AI_AUTH_TOKEN: z.string().trim().min(32),
  // LINE と Gemini の鍵。本番では Secret Manager から渡る
  LINE_CHANNEL_SECRET: z.string().trim().min(1),
  // ヘッダーに入れられない値は、fetch の例外文にそのまま入ってログに出るため弾く
  LINE_CHANNEL_ACCESS_TOKEN: z
    .string()
    .trim()
    .regex(/^[\x21-\x7e]+$/),
  GEMINI_API_KEY: z.string().trim().min(1),
  // このサービス自身の URL。Cloud Tasks がここの /line/events を呼ぶ
  SERVICE_URL: z.url(),
  FIRESTORE_DATABASE_ID: z.string().min(1).default("(default)"),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(
      `Invalid environment variables: ${JSON.stringify(parsed.error.flatten().fieldErrors)}`,
    );
  }
  return parsed.data;
}
