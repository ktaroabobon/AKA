/**
 * LineQueue — 受け取った Webhook を Cloud Tasks に預け、`/line/events` へ届け直させる。
 *
 * LINE は 2 秒で Webhook の応答を待つのをやめ、Cloud Run は応答を返すと CPU を絞る。
 * 応答を作る時間 (Gemini の待ち時間) はこれを超えうるので、受け取りと処理を別のリクエストに分ける。
 */
import { GoogleAuth } from "google-auth-library";

const TASKS_API = "https://cloudtasks.googleapis.com/v2";
const LOCATION = "asia-northeast1";
const QUEUE = "line-events";
// LINE が待つ 2 秒のうちに、預けられなかったと分かるようにする
const TIMEOUT_MS = 1_500;

export class LineQueueError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LineQueueError";
  }
}

export interface LineQueue {
  /** 署名ごと預ける。同じ id を 2 回預けても、処理は 1 回だけになる。 */
  enqueue(id: string, body: Buffer, signature: string): Promise<void>;
}

export interface LineQueueOptions {
  projectId: string;
  /** このサービス自身の URL。 */
  serviceUrl: string;
  /** テスト用。既定は Cloud Run の ADC。 */
  getAccessToken?: () => Promise<string | null | undefined>;
}

export function createLineQueue({
  projectId,
  serviceUrl,
  getAccessToken,
}: LineQueueOptions): LineQueue {
  const auth = new GoogleAuth({
    scopes: "https://www.googleapis.com/auth/cloud-platform",
  });
  const getToken = getAccessToken ?? (() => auth.getAccessToken());
  const queue = `projects/${projectId}/locations/${LOCATION}/queues/${QUEUE}`;
  const url = new URL("/line/events", serviceUrl).href;

  return {
    async enqueue(id, body, signature) {
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      let res: Response;
      try {
        // トークンの取得は signal で止められないので、期限と競わせる
        const token = await Promise.race([
          getToken(),
          new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
        ]);
        res = await fetch(`${TASKS_API}/${queue}/tasks`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            task: {
              name: `${queue}/tasks/${id}`,
              httpRequest: {
                url,
                httpMethod: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Line-Signature": signature,
                },
                body: body.toString("base64"),
              },
            },
          }),
          signal,
        });
      } catch (cause) {
        throw new LineQueueError("Cloud Tasks request failed", { cause });
      }
      // 409 は同じ id を預け済み (LINE の再送)
      if (!res.ok && res.status !== 409) {
        throw new LineQueueError(
          `Cloud Tasks returned ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`,
        );
      }
    },
  };
}
