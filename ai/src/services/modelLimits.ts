/**
 * ModelLimitStore — 上限に達した Gemini のモデルと、上限が戻る時刻を覚えておく。
 *
 * Cloud Run のインスタンスは会話が途切れると消えるため、メモリではなく Firestore の
 * 1 ドキュメント `modelLimits/gemini` (`{ [model]: Timestamp }`) に置く。
 * 無くても応答はできるので、I/O の失敗はログだけ出して続ける。
 */
import { type Firestore, Timestamp } from "@google-cloud/firestore";

import type { Logger } from "../lib/logger.js";

/** モデル名 → 上限が戻る時刻。まだ戻っていないものだけを持つ。 */
export type ModelLimits = ReadonlyMap<string, Date>;

export interface ModelLimitStore {
  getActive(now: Date): Promise<ModelLimits>;
  save(model: string, until: Date): Promise<void>;
}

export function createModelLimitStore(
  firestore: Firestore,
  logger: Logger,
): ModelLimitStore {
  const doc = () => firestore.collection("modelLimits").doc("gemini");
  return {
    async getActive(now) {
      try {
        const data = (await doc().get()).data() as
          Record<string, Timestamp> | undefined;
        return new Map(
          Object.entries(data ?? {})
            .map(([model, until]) => [model, until.toDate()] as const)
            .filter(([, until]) => until > now),
        );
      } catch (err) {
        logger.warn({ err }, "failed to read model limits");
        return new Map();
      }
    },

    async save(model, until) {
      try {
        await doc().set(
          { [model]: Timestamp.fromDate(until) },
          { merge: true },
        );
      } catch (err) {
        logger.warn({ err, model }, "failed to save model limit");
      }
    },
  };
}

const UNKNOWN_LIMIT_MS = 10 * 60 * 1000;

/** 1 日の上限が戻る、次の太平洋時間 0 時。 */
function nextPacificMidnight(now: Date): Date {
  const hourFormat = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    hourCycle: "h23",
  });
  // 夏時間の切り替え日は 1 日が 23 / 25 時間になるので、1 時間ずつ進めて 0 時を探す
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  do {
    next.setUTCHours(next.getUTCHours() + 1);
  } while (Number(hourFormat.format(next)) !== 0);
  return next;
}

/**
 * Gemini のエラーから、そのモデルを次に試してよい時刻を求める。
 * 覚えておくべき失敗 (上限・存在しないモデル) でなければ null。
 */
export function limitedUntil(
  statusCode: number | undefined,
  message: string,
  now: Date,
): Date | null {
  // 提供が終わったモデルや書き間違い。毎回試さないよう、1 日の上限と同じ扱いにする
  if (statusCode === 404) return nextPacificMidnight(now);
  if (statusCode !== 429) return null;
  // 1 日の上限でも retryDelay は数秒で返るため、先に PerDay を見る
  if (/"quotaId":\s*"[^"]*PerDay/.test(message)) {
    return nextPacificMidnight(now);
  }
  const delay = /"retryDelay":\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return new Date(
    now.getTime() + (delay ? Number(delay[1]) * 1000 : UNKNOWN_LIMIT_MS),
  );
}
