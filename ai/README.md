# ai

AKA の LLM 応答バックエンド。Hono を Node.js ランタイムで動かし、Cloud Run にデプロイする。

## エンドポイント

| Method | Path            | 説明                                               |
| ------ | --------------- | -------------------------------------------------- |
| GET    | `/health`       | ヘルスチェック                                     |
| POST   | `/chat/genai`   | Gemini を使って応答生成                            |
| POST   | `/line/webhook` | LINE の Webhook。Cloud Tasks に預けてすぐ返す      |
| POST   | `/line/events`  | Cloud Tasks から受け、返事を作って LINE に返信する |

リクエスト／レスポンスの詳細は `src/schemas/chat.ts` の zod スキーマを参照。

## 認証

`/line/*` は LINE の署名 (`X-Line-Signature`) で確かめる。`/health` とこれを除き、`X-Aka-Token` ヘッダーに `AI_AUTH_TOKEN` と同じ値が必要 (無い・違うと 401)。

## API キーの渡し方

`/chat/genai` は、GAS 側から base64 エンコードした API キーをリクエストごとに送る方式を引き継いでいる。

```json
{
  "sessionKey": "user:TEST001",
  "prompt": "こんにちは",
  "encrypted_api_key": "<base64-encoded gemini api key>"
}
```

## 使うモデル

`src/config/models.ts` の一覧で、上にあるものほど優先して使う。変更はデプロイすると反映される。
回数の上限に達したモデルは Firestore の `modelLimits/gemini` に戻る時刻を保存し、それまで試さずに飛ばす。

## ローカル開発

ルートで `pnpm install` 済みなら：

```bash
make ai/dev       # tsx watch（ホットリロード）
make ai/build     # tsc でビルド
make ai/test      # vitest
```

`.env` は `ai/.env.sample` をコピーして作成。

## デプロイ

`ai/Dockerfile` でマルチステージビルド。Cloud Run の既存サービス（`aka-ai-api-service`）に
デプロイする。CI/CD 整備は #20 で行う。

```bash
docker build -t aka-ai -f ai/Dockerfile ai
docker run -p 8080:8080 --env-file ai/.env aka-ai
```
