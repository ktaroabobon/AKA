#!/usr/bin/env bash
# LINE を Cloud Run に直接つなぐための GCP 側の準備 (1 回だけ。何度実行してもよい)。
# Cloud Shell で実行する。鍵は入力しても画面に出ず、Secret Manager にだけ入る。
# 手順は docs/deploy-setup.md の 8 章。
set -euo pipefail

PROJECT_ID=aka-ai-api
REGION=asia-northeast1
RUNTIME_SA="serviceAccount:aka-ai-api-sa@${PROJECT_ID}.iam.gserviceaccount.com"
HEALTH_URL=https://aka-ai-api-service-225636122497.asia-northeast1.run.app/health

gcloud config set project "$PROJECT_ID" --quiet

echo "== 1/4 使うサービスを有効にします (数分かかることがあります)"
gcloud services enable \
  secretmanager.googleapis.com cloudtasks.googleapis.com cloudscheduler.googleapis.com

echo "== 2/4 鍵を登録します"
put_secret() {
  local name=$1 label=$2 value
  if gcloud secrets versions describe latest --secret="$name" >/dev/null 2>&1; then
    echo "  ${label}: 登録済みなのでそのまま使います"
  else
    read -rsp "  ${label} を貼り付けて Enter (画面には出ません): " value </dev/tty
    echo
    value=$(printf '%s' "$value" | tr -d '[:space:]')
    if [ -z "$value" ]; then
      echo "  空なので止めます。もう一度実行してください" >&2
      exit 1
    fi
    gcloud secrets describe "$name" >/dev/null 2>&1 ||
      gcloud secrets create "$name" --replication-policy=automatic
    printf '%s' "$value" | gcloud secrets versions add "$name" --data-file=-
    echo "  ${label}: ${#value} 文字を登録しました"
  fi
  gcloud secrets add-iam-policy-binding "$name" \
    --member="$RUNTIME_SA" --role=roles/secretmanager.secretAccessor >/dev/null
}
put_secret line-channel-secret "LINE のチャネルシークレット"
put_secret line-channel-access-token "LINE のチャネルアクセストークン"
put_secret gemini-api-key "Gemini の API キー"

echo "== 3/4 受け取ったメッセージの順番待ちの列を作ります"
gcloud tasks queues describe line-events --location="$REGION" >/dev/null 2>&1 ||
  gcloud tasks queues create line-events --location="$REGION" \
    --max-attempts=3 --min-backoff=1s
gcloud tasks queues add-iam-policy-binding line-events --location="$REGION" \
  --member="$RUNTIME_SA" --role=roles/cloudtasks.enqueuer >/dev/null

echo "== 4/4 5 分おきに ai を起こす予定を作ります"
gcloud scheduler jobs describe keep-ai-awake --location="$REGION" >/dev/null 2>&1 ||
  gcloud scheduler jobs create http keep-ai-awake --location="$REGION" \
    --schedule="*/5 * * * *" --uri="$HEALTH_URL" --http-method=GET

echo "完了しました"
