#!/usr/bin/env bash
# 词韵 LyricStage：Google Cloud 一次性初始化（可重复运行，已存在的资源会跳过）。
#
# 在已登录 gcloud 的电脑或 Cloud Shell 中运行：
#   PROJECT_ID=你的项目ID bash deploy/gcp-bootstrap.sh
# 如需邀请码模式（访客凭邀请码使用你的 Gemini Key），加 WITH_OWNER_KEY=1，脚本会提示输入 Key 与邀请码
# （输入不回显、不进 shell 历史、只写入 Secret Manager）。
#
# 创建内容：
#   - 启用 Cloud Run / Artifact Registry / IAM / STS / Secret Manager / Cloud Storage API
#   - Artifact Registry 镜像仓库
#   - Cloud Storage 存储桶（分享数据与用量账本，挂载到容器 /data，重新部署不会清空）
#   - 运行时服务账号（只能读写该存储桶、读取两个 Secret）
#   - 部署服务账号（只能部署 Cloud Run、推送镜像、以运行时账号身份运行服务）
#   - Workload Identity Federation：只信任 GitHub 仓库 $GITHUB_REPO 的 main 分支，无需任何 JSON 密钥
# 结束时打印需要填到 GitHub 仓库 Settings → Secrets and variables → Actions → Variables 的值。
set -euo pipefail

PROJECT_ID="${PROJECT_ID:?请设置 PROJECT_ID，例如：PROJECT_ID=my-project bash deploy/gcp-bootstrap.sh}"
REGION="${REGION:-us-central1}"
GITHUB_REPO="${GITHUB_REPO:-Anna-SAP/LyricStage_SPA}"
SERVICE="${SERVICE:-lyricstage}"
AR_REPOSITORY="${AR_REPOSITORY:-lyricstage}"
BUCKET="${BUCKET:-${PROJECT_ID}-lyricstage-data}"
POOL="${POOL:-github}"
PROVIDER="${PROVIDER:-github-oidc}"
RUNTIME_SA_NAME="${RUNTIME_SA_NAME:-lyricstage-runtime}"
DEPLOY_SA_NAME="${DEPLOY_SA_NAME:-lyricstage-deployer}"
WITH_OWNER_KEY="${WITH_OWNER_KEY:-0}"

RUNTIME_SA="$RUNTIME_SA_NAME@$PROJECT_ID.iam.gserviceaccount.com"
DEPLOY_SA="$DEPLOY_SA_NAME@$PROJECT_ID.iam.gserviceaccount.com"

step() { printf '\n==> %s\n' "$*"; }

step "项目 $PROJECT_ID，区域 $REGION，仓库 $GITHUB_REPO"
gcloud config set project "$PROJECT_ID" >/dev/null
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')

step "启用所需 API"
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  secretmanager.googleapis.com \
  storage.googleapis.com \
  cloudresourcemanager.googleapis.com

step "Artifact Registry 镜像仓库 $AR_REPOSITORY"
if ! gcloud artifacts repositories describe "$AR_REPOSITORY" --location "$REGION" >/dev/null 2>&1; then
  gcloud artifacts repositories create "$AR_REPOSITORY" \
    --repository-format=docker --location="$REGION" \
    --description="LyricStage container images"
fi

step "Cloud Storage 存储桶 gs://$BUCKET（分享数据持久化）"
if ! gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$BUCKET" \
    --location="$REGION" \
    --uniform-bucket-level-access \
    --public-access-prevention
fi

step "服务账号"
for pair in "$RUNTIME_SA_NAME:LyricStage runtime" "$DEPLOY_SA_NAME:LyricStage GitHub deployer"; do
  name="${pair%%:*}"; display="${pair#*:}"
  if ! gcloud iam service-accounts describe "$name@$PROJECT_ID.iam.gserviceaccount.com" >/dev/null 2>&1; then
    gcloud iam service-accounts create "$name" --display-name "$display"
  fi
done

step "权限：运行时账号读写存储桶"
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/storage.objectUser >/dev/null

step "权限：部署账号可部署 Cloud Run、推送镜像、以运行时账号运行服务"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/run.admin --condition=None >/dev/null
gcloud artifacts repositories add-iam-policy-binding "$AR_REPOSITORY" --location "$REGION" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/artifactregistry.writer >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA" \
  --member "serviceAccount:$DEPLOY_SA" --role roles/iam.serviceAccountUser >/dev/null

step "Workload Identity Federation（只信任 $GITHUB_REPO 的 main 分支）"
if ! gcloud iam workload-identity-pools describe "$POOL" --location global >/dev/null 2>&1; then
  gcloud iam workload-identity-pools create "$POOL" --location global --display-name "GitHub Actions"
fi
if ! gcloud iam workload-identity-pools providers describe "$PROVIDER" \
  --location global --workload-identity-pool "$POOL" >/dev/null 2>&1; then
  gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
    --location global --workload-identity-pool "$POOL" \
    --display-name "GitHub OIDC" \
    --issuer-uri "https://token.actions.githubusercontent.com" \
    --attribute-mapping "google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition "assertion.repository=='$GITHUB_REPO' && assertion.ref=='refs/heads/main'"
fi
gcloud iam service-accounts add-iam-policy-binding "$DEPLOY_SA" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/attribute.repository/$GITHUB_REPO" \
  >/dev/null
WIF_PROVIDER="projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL/providers/$PROVIDER"

if [ "$WITH_OWNER_KEY" = "1" ]; then
  step "Secret Manager：所有者 Gemini Key 与邀请码（输入不回显）"
  put_secret() {
    local name="$1" prompt="$2" value=""
    if ! gcloud secrets describe "$name" >/dev/null 2>&1; then
      gcloud secrets create "$name" --replication-policy=automatic
    fi
    gcloud secrets add-iam-policy-binding "$name" \
      --member "serviceAccount:$RUNTIME_SA" --role roles/secretmanager.secretAccessor >/dev/null
    read -r -s -p "$prompt（直接回车则保留现有值）: " value; echo
    if [ -n "$value" ]; then
      printf '%s' "$value" | gcloud secrets versions add "$name" --data-file=- >/dev/null
      echo "   已写入 $name 的新版本"
    fi
    value=""
  }
  put_secret lyricstage-gemini-api-key "Gemini API Key"
  put_secret lyricstage-access-codes "邀请码（逗号分隔，可带标签，如 alice:长随机串,bob:另一个长随机串）"
fi

cat <<EOF

==> 完成。把下面的值填到 GitHub：$GITHUB_REPO → Settings → Secrets and variables → Actions → Variables
    （都是非机密标识，放 Variables 即可；不要放任何 Key）

  GCP_PROJECT_ID     = $PROJECT_ID
  GCP_REGION         = $REGION
  GCP_WIF_PROVIDER   = $WIF_PROVIDER
  GCP_DEPLOY_SA      = $DEPLOY_SA
  GCP_RUNTIME_SA     = $RUNTIME_SA
  GCS_BUCKET         = $BUCKET
  CLOUD_RUN_SERVICE  = $SERVICE        （可省略，默认 lyricstage）
  AR_REPOSITORY      = $AR_REPOSITORY        （可省略，默认 lyricstage）
  ACCESS_MODE        = byok              （可省略，默认 byok；邀请码模式填 invite 或 hybrid）

或用 GitHub CLI 一次设置：
  gh variable set GCP_PROJECT_ID   --repo $GITHUB_REPO --body "$PROJECT_ID"
  gh variable set GCP_REGION       --repo $GITHUB_REPO --body "$REGION"
  gh variable set GCP_WIF_PROVIDER --repo $GITHUB_REPO --body "$WIF_PROVIDER"
  gh variable set GCP_DEPLOY_SA    --repo $GITHUB_REPO --body "$DEPLOY_SA"
  gh variable set GCP_RUNTIME_SA   --repo $GITHUB_REPO --body "$RUNTIME_SA"
  gh variable set GCS_BUCKET       --repo $GITHUB_REPO --body "$BUCKET"

然后在 Actions 页面对 main 手动运行一次 “CI/CD”（或合并任意 PR），流水线会打印 live demo 地址。
EOF
