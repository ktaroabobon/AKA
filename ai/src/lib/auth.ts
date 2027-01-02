import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** bot と共有する合言葉 (`X-Aka-Token`) が一致しないリクエストを 401 で弾く。 */
export function requireToken(token: string): MiddlewareHandler {
  const expected = sha256(token);
  return async (c, next) => {
    // 長さと一致した文字数を応答時間から推測されないよう、ハッシュ同士を比べる
    const actual = sha256(c.req.header("X-Aka-Token") ?? "");
    if (!timingSafeEqual(actual, expected)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  };
}
