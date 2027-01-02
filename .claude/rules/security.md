# セキュリティ

- LINE と Gemini の鍵は、bot では GAS の Script Properties、ai では Secret Manager（環境変数で受け取る）に置く。`.env*` / `.clasprc.json` を commit しない
- `/chat/genai` の Gemini の API キーは bot がリクエストごとに送る。ai はデコードしてその場で使い、保持・キャッシュ・ログ出力をしない
- ai は `/health` と `/line/*` を除き、bot と共有する合言葉（`AI_AUTH_TOKEN`、ヘッダーは `X-Aka-Token`）が一致するリクエストだけを受ける
- ai の入力はすべて zod で検証する。失敗は 400 で、内部の詳細を応答に含めない
- 上流（Gemini）のエラー文を LINE の利用者へそのまま返さない。詳細はサーバのログにだけ出し、応答はコード化したエラー種別にする
- LINE Webhook の値（mention・text）を信用しすぎず、空文字・不正な型を弾く
- `/line/*` は、受け取ったままの body で LINE の署名（`X-Line-Signature`）を検証してから読む。bot（GAS）はヘッダーを読めず検証できないので、その入力を認証済みとみなさない
