# セキュリティ

- LINE のチャネルアクセストークンなどは GAS の Script Properties に、ai の設定は環境変数に置く。`.env*` / `.clasprc.json` を commit しない
- Gemini の API キーは bot がリクエストごとに送る。ai はデコードしてその場で使い、保持・キャッシュ・ログ出力をしない
- ai は `/health` を除き、bot と共有する合言葉（`AI_AUTH_TOKEN`、ヘッダーは `X-Aka-Token`）が一致するリクエストだけを受ける
- ai の入力はすべて zod で検証する。失敗は 400 で、内部の詳細を応答に含めない
- 上流（Gemini）のエラー文を LINE の利用者へそのまま返さない。詳細はサーバのログにだけ出し、応答はコード化したエラー種別にする
- LINE Webhook の値（mention・text）を信用しすぎず、空文字・不正な型を弾く
- LINE Webhook の署名（`X-Line-Signature`）はまだ検証していない。Webhook の入力を認証済みとみなさない
