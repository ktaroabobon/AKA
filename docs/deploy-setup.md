# Deploy Setup

`workflow_dispatch` で単一 workflow `Deploy AKA` (`.github/workflows/deploy.yml`)
を回すために必要な GCP / GitHub 側の事前セットアップ手順をまとめる。
**1 回だけ実行する作業**。

> 旧 workflow `Deploy ai to Cloud Run` (`ai-deploy.yml`) と `Deploy bot to GAS`
> (`bot-deploy.yml`) は廃止された。Actions タブに残っていても起動せず、
> 後述の `Deploy AKA` を使うこと。

---

## 1. GCP: WIF + デプロイ用 Service Account

AKA は 2 種類の SA を使い分ける。

| SA                        | 役割                                                                                            | 必要ロール                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-actions-deployer` | GitHub Actions が WIF 経由で impersonate するデプロイ SA。Cloud Build / Cloud Run deploy を回す | `roles/cloudbuild.builds.editor`, `roles/run.admin`, `roles/iam.serviceAccountUser`, `roles/storage.admin`, `roles/artifactregistry.reader` |
| `aka-ai-api-sa`           | Cloud Run の **ランタイム SA**。コンテナ実行時の ADC として Firestore / Gemini API に到達する   | `roles/datastore.user`                                                                                                                      |

ランタイム SA に Firestore 権限が無いと `/chat/genai` が `SessionStoreError` で 500
を返す ([fix #49](https://github.com/ktaroabobon/AKA/pull/49) の不具合事例)。
LINE を直接つなぐための権限 (鍵の読み取りと Cloud Tasks) は 8 章のスクリプトが付ける。
**デプロイ SA に `roles/datastore.user` を付与しても効かない**点に注意。

```bash
PROJECT_ID=aka-ai-api
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
SA_NAME=github-actions-deployer
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
RUNTIME_SA_NAME=aka-ai-api-sa
RUNTIME_SA_EMAIL="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
POOL_ID=github-pool
PROVIDER_ID=github-provider
GITHUB_REPO=ktaroabobon/AKA

# 1) デプロイ SA を作成
gcloud iam service-accounts create "$SA_NAME" \
  --display-name="GitHub Actions deployer for AKA"

# 2) デプロイ SA にプロジェクトレベルのロールを付与
#    artifactregistry.reader は gcr.io が Artifact Registry に
#    バックエンド移行されているため Cloud Run deploy の pre-check で必須。
for role in \
  roles/cloudbuild.builds.editor \
  roles/run.admin \
  roles/iam.serviceAccountUser \
  roles/storage.admin \
  roles/artifactregistry.reader \
; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="$role"
done

# 2.5) ランタイム SA を作成し、Firestore アクセス権限を付与
gcloud iam service-accounts create "$RUNTIME_SA_NAME" \
  --display-name="AKA AI Cloud Run runtime"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${RUNTIME_SA_EMAIL}" \
  --role="roles/datastore.user"

# デプロイ SA がランタイム SA を act-as できるようにする
# (deploy.yml の `--service-account` 指定に必要)
gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA_EMAIL" \
  --role="roles/iam.serviceAccountUser" \
  --member="serviceAccount:${SA_EMAIL}"

# 3) Workload Identity Pool を作成
gcloud iam workload-identity-pools create "$POOL_ID" \
  --location=global --display-name="GitHub pool"

# 4) GitHub OIDC プロバイダを作成（リポジトリ条件付き）
gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" \
  --location=global --workload-identity-pool="$POOL_ID" \
  --display-name="GitHub provider" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository == '${GITHUB_REPO}'" \
  --issuer-uri="https://token.actions.githubusercontent.com"

# 5) GitHub からの impersonate を許可
gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/attribute.repository/${GITHUB_REPO}"

# 6) GitHub Actions に渡す値を出力
echo "GCP_WIF_PROVIDER: projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}"
echo "GCP_SERVICE_ACCOUNT: ${SA_EMAIL}"
```

### すでに WIF をセットアップ済みで artifactregistry.reader だけ追加する場合

```bash
gcloud projects add-iam-policy-binding aka-ai-api \
  --member="serviceAccount:github-actions-deployer@aka-ai-api.iam.gserviceaccount.com" \
  --role="roles/artifactregistry.reader"
```

### すでにランタイム SA を作成済みで datastore.user だけ追加する場合

```bash
gcloud projects add-iam-policy-binding aka-ai-api \
  --member="serviceAccount:aka-ai-api-sa@aka-ai-api.iam.gserviceaccount.com" \
  --role="roles/datastore.user"
```

### 各 SA に付与されているロールの確認

```bash
# デプロイ SA
gcloud projects get-iam-policy aka-ai-api \
  --flatten='bindings[].members' \
  --filter='bindings.members:github-actions-deployer@aka-ai-api.iam.gserviceaccount.com' \
  --format='value(bindings.role)'
# → roles/artifactregistry.reader / cloudbuild.builds.editor /
#   iam.serviceAccountUser / run.admin / storage.admin

# ランタイム SA
gcloud projects get-iam-policy aka-ai-api \
  --flatten='bindings[].members' \
  --filter='bindings.members:aka-ai-api-sa@aka-ai-api.iam.gserviceaccount.com' \
  --format='value(bindings.role)'
# → roles/datastore.user
```

---

## 2. GCP: Firestore Native DB と TTL ポリシー

ai サービスが会話履歴 (`conversation` collection) を保存するため、Firestore を
**Native モード** で 1 度だけ作成し、`expiresAt` フィールドに TTL ポリシーを設定する。

### Firestore Native DB の作成

```bash
gcloud firestore databases create \
  --location=asia-northeast1 \
  --type=firestore-native \
  --project=aka-ai-api
```

> すでに `(default)` データベースが Datastore モードで作成済みの場合は、新しい
> プロジェクトでやり直すか、別名 DB を作って `FIRESTORE_DATABASE_ID` で指定する
> (本プロジェクトでは `(default)` を Native で作成する前提)。
> GUI からセットアップしたい場合は GCP Console の Firestore → "Create database"
> で `Native mode` / `asia-northeast1` を選択する。

### TTL ポリシーの設定

`conversation` collection group の `expiresAt` フィールドを TTL に指定する。
これにより 24 時間経過したセッションドキュメントが Firestore 側で自動削除される。

```bash
gcloud firestore fields ttls update expiresAt \
  --collection-group=conversation \
  --enable-ttl \
  --project=aka-ai-api
```

確認:

```bash
gcloud firestore fields ttls list --project=aka-ai-api
# conversation.expiresAt  ACTIVE
```

### `messages` collection の TTL ポリシー

返信（引用）先の本文を読むため、ai は LINE のメッセージ（マスク後のテキストだけ）を
`messages` collection に保存する（#75）。`expiresAt`（保存時刻 + 7 日）を TTL に指定し、
7 日経過したドキュメントを自動削除させる。設定するまでは 7 日で消えない。

```bash
gcloud firestore fields ttls update expiresAt \
  --collection-group=messages \
  --enable-ttl \
  --project=aka-ai-api
```

確認:

```bash
gcloud firestore fields ttls list --project=aka-ai-api
# conversation.expiresAt  ACTIVE
# messages.expiresAt      ACTIVE
```

> TTL の伝搬には数分〜十数分かかることがある。`State: CREATING` のうちは
> 即時削除されない点に注意。

---

## 3. GAS: clasp credentials

```bash
# bot に紐づく Google アカウントで clasp login
pnpm --filter bot exec clasp login

# 認証情報の中身を Secret に登録するためコピー
pbcopy < ~/.clasprc.json
```

---

## 4. GitHub Secrets

リポジトリの **Settings → Secrets and variables → Actions → New repository secret** で
以下を登録する。

| Secret 名             | 値                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GCP_WIF_PROVIDER`    | 上記 1.6) の出力 (`projects/<NUM>/locations/global/workloadIdentityPools/github-pool/providers/github-provider`) |
| `GCP_SERVICE_ACCOUNT` | `github-actions-deployer@aka-ai-api.iam.gserviceaccount.com`                                                     |
| `CLASPRC_JSON`        | `~/.clasprc.json` の中身を改行込みで貼る                                                                         |
| `GAS_DEPLOYMENT_ID`   | LINE の Webhook URL の `/macros/s/` と `/exec` の間 (7 章)                                                       |
| `AI_AUTH_TOKEN`       | bot と ai で共有する合言葉 (下記)                                                                                |

確認:

```bash
gh secret list
# AI_AUTH_TOKEN        ...
# CLASPRC_JSON         ...
# GAS_DEPLOYMENT_ID    ...
# GCP_SERVICE_ACCOUNT  ...
# GCP_WIF_PROVIDER     ...
```

### `AI_AUTH_TOKEN` (bot と ai の合言葉)

ai は `X-Aka-Token` ヘッダーがこの値と一致するリクエストだけを受け付ける
(`/health` を除く)。同じ値を 2 か所に登録してから `Deploy AKA` を回す。

1. `openssl rand -hex 32` で値を作る
2. GitHub Secrets に `AI_AUTH_TOKEN` として登録する (`Deploy AKA` が Cloud Run の環境変数に渡す)
3. GAS エディタ (`make console`) の **プロジェクトの設定** → **スクリプト プロパティ** に、
   同じ値を `AI_AUTH_TOKEN` として追加する

値がずれているか Script Properties に無いと、あかは決まったセリフしか返さなくなる。値を変えるときは両方を書き換えてから
`Deploy AKA` を回す (終わるまでの数分は AI の応答が止まる)。

### `keepAiAwake` のトリガー (ai を起こしたままにする)

Cloud Run は使われないインスタンスを最大 15 分で止めるため、久しぶりに話しかけると
起動待ちで返事が約 3 秒遅れる。GAS から 5 分おきに `/health` を呼んで避ける。
`keepAiAwake` を含む bot をデプロイした後に、1 回だけ設定する。

1. GAS エディタ (`make console`) の左の **トリガー** (時計の印) → **トリガーを追加**
2. 次のように選んで **保存** する
   - 実行する関数: `keepAiAwake`
   - 実行するデプロイ: `Head`
   - イベントのソース: `時間主導型`
   - トリガーのタイプ: `分ベースのタイマー`
   - 間隔: `5 分おき`

やめるときは、同じ画面でトリガーを削除する。

---

## 5. GitHub Environment 「production」（任意）

Settings → Environments → New environment → `production`。

- 個人プロジェクトでは特に protection rule を入れる必要なし
- 厳しめに運用したい場合は `Deployment branches and tags` を `master` のみ
  に限定する
- 承認ゲートを置きたい場合は `Required reviewers` を有効化

---

## 6. デプロイの回し方

GitHub の Actions タブから **Deploy AKA** (`.github/workflows/deploy.yml`) を選び、
`Run workflow` で `workflow_dispatch` する。

- 入力 `ref` にデプロイ対象のブランチ / タグ / SHA を指定（通常は `master`）
- `Deploy AKA` 内で **jobs.ai → jobs.bot** の順に直列実行される
  (bot は新しい ai の API に依存するため、ai の反映を確認してから bot を公開する)
  - `jobs.ai`: `GAS_DEPLOYMENT_ID` と `AI_AUTH_TOKEN` の登録確認 → WIF 認証 → `gcloud builds submit`
    → `gcloud run deploy` (commit SHA タグのイメージ)
    → Cloud Run service URL の `/health` に対し smoke check (curl で HTTP コード確認)
  - `jobs.bot`: `needs: ai` 付きで、ai と同じ commit を checkout して clasp credentials を復元し `pnpm --filter bot build`
    → `clasp push --force` → `clasp update-deployment <GAS_DEPLOYMENT_ID>`
    (詳細は 7 章)
- 同時に複数回 dispatch した場合は、先の実行が終わるまで後の実行は待つ
- `jobs.ai` が失敗した場合は `jobs.bot` は実行されず (bot は公開されない) workflow が失敗する
- `/health` smoke check が 2xx 以外なら workflow は失敗で終了し、bot も公開されない

> 旧 `ai-deploy.yml` / `bot-deploy.yml` は削除済み。これらの workflow を個別に
> 起動する運用は終了しており、必ず `Deploy AKA` 経由で回す。

### smoke check 失敗時の手動 rollback

`Deploy AKA` の ai job 最後の `/health` smoke check が落ちた場合、Cloud Run の
revision は **自動ロールバックされない**。Cloud Run の revision 切替は
運用者が手動で行う前提。

GCP Console から戻す手順:

1. Cloud Run console で `aka-ai-api-service` を開く
2. **Revisions** タブで直前の green revision (smoke check 通過済みのもの) を選ぶ
3. **Manage traffic** → **Migrate traffic** → 該当 revision を **100%** に設定して保存

gcloud で戻す場合:

```bash
# 1) 直近の revision 一覧を確認
gcloud run revisions list \
  --service=aka-ai-api-service \
  --region=asia-northeast1 \
  --project=aka-ai-api

# 2) 一つ前の green revision に 100% トラフィックを切り替え
gcloud run services update-traffic aka-ai-api-service \
  --to-revisions=<prev-revision>=100 \
  --region=asia-northeast1 \
  --project=aka-ai-api
```

> rollback 後、失敗 revision の原因 (Cloud Run ログ / Firestore 権限 / env 変数等)
> を別途調査・修正してから `Deploy AKA` を再実行する。

### IAM 変更後に Cloud Run instance を強制リサイクル

ランタイム SA に新しいロールを付与した直後は、**既存 instance が古い ADC
トークンをキャッシュしたまま**生き残り、しばらくは古い権限で動くため
`PERMISSION_DENIED` が混ざることがある (本 spec 構築時の実例: PR #50 以前)。
Container image / env を変えずに instance だけ recycle するには、label 更新で
新 revision を強制的に切る:

```bash
gcloud run services update aka-ai-api-service \
  --region=asia-northeast1 \
  --project=aka-ai-api \
  --update-labels=force-restart=$(date +%s)
```

Cloud Run が新 revision を作って 100% traffic を切り替え、古い instance を
kill する。無停止で完了。

---

## 7. bot 反映 — GAS の新バージョン発行と LINE Webhook 確認

`jobs.bot` は `clasp push --force` でスクリプトエディタにコードを書き込んだあと、
`clasp update-deployment <GAS_DEPLOYMENT_ID> --description "Deploy AKA <短縮 SHA>"`
で **新しいバージョンを作り、LINE Webhook が叩く既存の Web App デプロイに割り当てる**。
deploymentId は変わらないので Web App URL も変わらず、LINE 側の設定変更は不要。

> 新規デプロイ (`clasp create-deployment` や GAS 画面の「新しいデプロイ」) を
> 作ると別 deploymentId の URL になり、LINE の Webhook が壊れる。workflow は
> 必ず既存 deploymentId を更新する。

### 前提: Secret `GAS_DEPLOYMENT_ID` の登録

4 章と同じ画面で Secret `GAS_DEPLOYMENT_ID` を登録する。値は LINE の Webhook URL
(`https://script.google.com/macros/s/<deploymentId>/exec`) の `/macros/s/` と
`/exec` の間の文字列。未登録のまま `Deploy AKA` を回すと、ai も bot も
反映する前に `jobs.ai` の最初のステップ「Check GAS_DEPLOYMENT_ID is set」で失敗する。

### バージョン数の上限

Apps Script のバージョンは 1 プロジェクトあたり 200 個まで。`Deploy AKA` を回すたびに
1 つ増えるので、上限に達すると `clasp update-deployment` が失敗する。近づいたら
GAS エディタの **プロジェクト履歴** (左メニューの時計アイコン) で、どのデプロイにも
使われていない古いバージョンを削除する。

### 戻すとき

GAS エディタ (`make console`、または
https://script.google.com/home/projects/1Mmc00qLMFH5seUCLg-uYDP8OGX7eKTgMNxYG7nOcevrIqEGA2XqNfnIu/edit)
の **デプロイ** → **デプロイを管理** → LINE Webhook が使っている既存デプロイの
**編集** (鉛筆アイコン) で、**バージョン** に前のバージョンを選んで **デプロイ** する。
各バージョンの説明に commit SHA が入っているので、戻したい commit のバージョンを選ぶ。

### LINE Messaging API 側の確認

LINE Developers Console:

- https://developers.line.biz/console/channel/1660869337/messaging-api

ここで **Webhook URL** の deploymentId が `GAS_DEPLOYMENT_ID` と一致していることを確認する。
通常は何も触らなくてよい (deploymentId 不変のため)。URL を貼り直した場合は
「検証」ボタンで疎通テストすると `Success` が返ることを確認する。

### 動作確認 (smoke)

LINE bot を経由した end-to-end チェック:

1. LINE のグループ or 個チャで「あか」にメンションして任意のメッセージを送る
2. 応答が返る (テンプレ即応 or AI 応答)
3. (任意) Cloud Logging で `chat completed` イベントに該当ターンが流れて
   いること、`piiRedactions` / `historyTurns` が記録されていることを確認
4. (任意) Firestore Console で `conversation/user:{userId}` ドキュメントに
   messages が追記されていることを確認

> bot 経由でランダム応答が連発する場合は ai 側で 500 / 502 が返って
> chatWithAi が null フォールバックしている。Cloud Logging で
> `severity>=WARNING` のフィルタを掛けて根本原因を確認する。

---

## 8. LINE を Cloud Run に直接つなぐ

LINE の Webhook を GAS を通さず ai の `/line/webhook` で受ける。切り替えは LINE 側の
Webhook URL だけで行い、戻すときも URL を戻すだけでよい。

### 1) GCP の準備 (1 回だけ。デプロイより先に行う)

[Cloud Shell](https://shell.cloud.google.com/) で実行する。鍵は画面に出さずに受け取り、
Secret Manager (`line-channel-secret` / `line-channel-access-token` / `gemini-api-key`) に入れる。

```bash
curl -fsSLO https://raw.githubusercontent.com/ktaroabobon/AKA/master/scripts/setup-line-direct.sh
bash setup-line-direct.sh
```

- チャネルシークレット: LINE Developers Console の **チャネル基本設定**
- チャネルアクセストークン: GAS の Script Properties の `CHANNEL_ACCESS_TOKEN` (再発行しない。今のあかが止まる)
- Gemini の API キー: GAS の Script Properties の `GEMINI_API_KEY`

鍵が無いと `Deploy AKA` の `gcloud run deploy` が失敗する (動いている revision はそのまま残る)。

### 2) Webhook URL の切り替え

`Deploy AKA` の後、LINE Developers Console の **Messaging API 設定** で、今の URL を控えてから
**Webhook URL** を次に変え、**検証** で成功することを確かめる。

```
https://aka-ai-api-service-225636122497.asia-northeast1.run.app/line/webhook
```

### 鍵を変えるとき

新しい値を `gcloud secrets versions add <名前> --data-file=-` で足し、`Deploy AKA` を回す
(起動時に読むため)。動くのを確かめたら、古い版は `gcloud secrets versions destroy` で消す
(無効にしただけでは料金の数に入る)。

### 返事の速さを見る

Actions の **Show LINE latency** を実行すると、返事ごとの所要時間が出る。
最初に 1 回だけ、Cloud Run の出力だけが見える view を作り、デプロイ SA にその view を読む権限だけを付ける
(プロジェクト全体のログが見える `roles/logging.viewer` は付けない)。

```bash
gcloud logging views create aka-ai --project=aka-ai-api --bucket=_Default --location=global \
  --log-filter='log_id("run.googleapis.com/stdout") AND resource.type="cloud_run_revision"'
gcloud logging views add-iam-policy-binding aka-ai --project=aka-ai-api --bucket=_Default --location=global \
  --member="serviceAccount:github-actions-deployer@aka-ai-api.iam.gserviceaccount.com" \
  --role="roles/logging.viewAccessor"
```
