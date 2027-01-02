import { createHmac, timingSafeEqual } from "node:crypto";

/** LINE の署名 (`X-Line-Signature`) が、受け取ったままの body と一致するか。 */
export function isValidLineSignature(
  body: Buffer,
  signature: string | undefined,
  channelSecret: string,
): boolean {
  const expected = createHmac("sha256", channelSecret).update(body).digest();
  const actual = Buffer.from(signature ?? "", "base64");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
