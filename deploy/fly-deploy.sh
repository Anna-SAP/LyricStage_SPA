#!/usr/bin/env bash
# 部署到 Fly.io；部署后任一检查失败就自动回滚到上一个成功版本，并以非 0 退出（流水线变红）。
#
# 由 .github/workflows/ci-cd.yml 的 deploy job 调用；也可在本机运行（已 fly auth login 或设置了 FLY_API_TOKEN）：
#   FLY_APP=lyricstage-spa COMMIT="$(git rev-parse HEAD)" bash deploy/fly-deploy.sh
#
# 步骤：
#   1. 预检：应用存在；恰好一个名为 lyricstage_data 的 Volume 且在 sin；最多一个 Machine（不多实例）
#   2. 记录当前在线版本（镜像、commit、访问模式）并检查它是否健康；在旧版本上生成一个“部署检查分享”，
#      用来证明新版本能打开旧版本留下的分享（Volume 数据在重新部署后仍在）
#   3. 构建并部署新版本：--ha=false（始终单 Machine）、镜像标签 git-<commit>
#   4. 部署后检查（deploy/health-check.sh）：/api/health 正常且 commit 一致、存储可写、首页、
#      已有分享（部署检查分享 + HEALTH_SHARE_ID）、额度保护（未授权请求用不到所有者 Key）；仍然只有一个 Machine
#   5. 唤醒检查：停掉 Machine 后，第一次请求首页必须能打开；再停一次，第一次请求分享链接必须能打开
#   6. 任一步失败：用第 2 步记录的镜像、当时的 fly.toml 与访问模式重新部署（fly deploy --rollback），
#      确认回滚后的版本通过同样的检查，然后退出 1。首次部署没有可回滚的版本时直接下线
#      （删除 Machine，Volume 与其中的数据保留）；回滚后仍不健康也下线——不把坏版本留在线上。
#
# 环境变量：
#   FLY_APP                   必填：Fly 应用名
#   COMMIT                    本次部署的提交（默认 GITHUB_SHA）
#   APP_URL                   对外地址（默认 https://$FLY_APP.fly.dev）
#   ACCESS_MODE               byok（默认）/ invite / hybrid
#   OWNER_KEY_APPROVED        invite / hybrid 会使用所有者的 GEMINI_API_KEY：额度保护验收通过后由所有者设为 true 才放行
#   HEALTH_SHARE_ID           可选：一个已有分享 ID，每次部署与回滚后都检查它能打开
#   LAST_GOOD_COMMIT          可选：上一次部署成功的提交；当前在线版本不健康时，用它的镜像（git-<commit>）作为回滚目标
#   SIMULATE_HEALTH_FAILURE   1 = 回滚演练：新版本（commit 记为 <commit>-rollback-drill）照常上线，
#                             但健康检查故意多查一个不存在的分享，必然失败 → 触发自动回滚
#   WAKE_CHECK                1（默认）做停机唤醒检查；0 跳过
#   FLYCTL                    flyctl 可执行文件（默认 flyctl；本地测试时换成桩）
#   FLY_BUILD_FLAGS           构建参数（默认 --local-only：在 CI 机器上用 Docker 构建，再推到 Fly 镜像仓库）
#   DEPLOY_WAIT_TIMEOUT       等待 Machine 启动并通过平台健康检查的时间（默认 10m）
#   AI_DISABLED、AI_RATE_LIMIT_PER_IP_PER_HOUR 等限额变量（见 OVERRIDE_VARS）：设置了才以 --env 传给应用，
#                             覆盖 fly.toml / 代码里的默认值；流水线从同名仓库 Variables 读取
set -euo pipefail

cd "$(dirname "$0")/.."

FLYCTL="${FLYCTL:-flyctl}"
FLY_APP="${FLY_APP:-}"
COMMIT="${COMMIT:-${GITHUB_SHA:-}}"
APP_URL="${APP_URL:-}"
ACCESS_MODE="${ACCESS_MODE:-byok}"
OWNER_KEY_APPROVED="${OWNER_KEY_APPROVED:-}"
HEALTH_SHARE_ID="${HEALTH_SHARE_ID:-}"
LAST_GOOD_COMMIT="${LAST_GOOD_COMMIT:-}"
SIMULATE_HEALTH_FAILURE="${SIMULATE_HEALTH_FAILURE:-0}"
WAKE_CHECK="${WAKE_CHECK:-1}"
FLY_BUILD_FLAGS="${FLY_BUILD_FLAGS---local-only}"
DEPLOY_WAIT_TIMEOUT="${DEPLOY_WAIT_TIMEOUT:-10m}"
VOLUME_NAME="lyricstage_data"
REGION="sin"
HEALTH_CHECK="deploy/health-check.sh"
ROLLBACK_CONFIG=".fly-rollback.toml"
DRILL_SHARE_ID="rollbackDrillMissing"
OVERRIDE_VARS="AI_DISABLED AI_RATE_LIMIT_PER_IP_PER_HOUR AI_DAILY_LIMIT_PER_CODE AI_DAILY_BUDGET_CALLS
  AI_DAILY_BUDGET_TOKENS MAX_AUDIO_MB MAX_AUDIO_MINUTES SHARE_MAX_MB SUNO_RATE_LIMIT_PER_IP_PER_HOUR
  SHARE_RATE_LIMIT_PER_IP_PER_HOUR UPLOAD_CHUNKS_PER_IP_PER_HOUR IDLE_SHUTDOWN_MINUTES
  MAX_VIDEO_UPLOAD_MB SHARE_VIDEO_MAX_MB SHARE_VIDEO_MAX_COUNT VIDEO_TRANSCODE_ENABLED
  VIDEO_URL_IMPORT_ENABLED VIDEO_URL_IMPORT_DAILY_MB VIDEO_URL_MAX_MINUTES VIDEO_URL_IMPORT_PER_IP_PER_HOUR
  GEMINI_MODEL_PRIMARY GEMINI_MODEL_SECONDARY GEMINI_MODEL_FALLBACK GEMINI_MODEL_TRANSCRIBE
  CLAUDE_MODEL_TRANSLATE OPENAI_MODEL_TRANSLATE"

RESULT="failed"
LIVE_COMMIT=""
WAKE_SECONDS=""
FAILURE=""
PREV_IMAGE=""
PREV_COMMIT=""
PREV_ACCESS_MODE=""
PREV_HEALTHY=0
CANARY_ID=""
DEPLOY_COMMIT=""

step() { printf '\n==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
error() { echo "::error::$*"; }
warn() { echo "::warning::$*"; }

output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1=$2" >> "$GITHUB_OUTPUT"; fi
}

write_summary() {
  output result "$RESULT"
  output live_commit "$LIVE_COMMIT"
  output app_url "$APP_URL"
  output wake_seconds "$WAKE_SECONDS"
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] || return 0
  local label
  case "$RESULT" in
    deployed) label="✅ 已上线" ;;
    rolled_back) label="↩️ 新版本未通过检查，已自动回滚" ;;
    offline) label="⛔ 没有健康的版本可用，已下线（Volume 数据保留）" ;;
    unchanged) label="⚠️ 部署未生效，线上仍是旧版本" ;;
    *) label="❌ 部署失败" ;;
  esac
  {
    echo "## Fly.io 部署：$label"
    echo ""
    echo "| 项 | 值 |"
    echo "| --- | --- |"
    echo "| 应用 | \`$FLY_APP\`（$REGION，单 Machine） |"
    echo "| live demo | $APP_URL |"
    echo "| 本次提交 | \`${DEPLOY_COMMIT:-$COMMIT}\` |"
    echo "| 线上版本 | \`${LIVE_COMMIT:-无}\` |"
    echo "| 回滚目标 | \`${PREV_COMMIT:-无（首次部署）}\` |"
    echo "| 访问模式 | \`$ACCESS_MODE\` |"
    echo "| 部署检查分享 | ${CANARY_ID:+$APP_URL/?share=$CANARY_ID} |"
    echo "| 唤醒后首次请求耗时 | ${WAKE_SECONDS:-未测}${WAKE_SECONDS:+ 秒} |"
    [ -z "$FAILURE" ] || echo "| 失败原因 | $FAILURE |"
  } >> "$GITHUB_STEP_SUMMARY"
}

cleanup() { rm -f "$ROLLBACK_CONFIG"; }
trap cleanup EXIT

die() {
  FAILURE="$1"
  error "$1"
  write_summary
  exit 1
}

ENV_FLAGS=()
build_env_flags() {
  # 用法：build_env_flags <访问模式>；结果放在数组 ENV_FLAGS
  local name value
  ENV_FLAGS=(--env "ACCESS_MODE=$1" --env "APP_URL=$APP_URL")
  for name in $OVERRIDE_VARS; do
    value="${!name:-}"
    [ -z "$value" ] || ENV_FLAGS+=(--env "$name=$value")
  done
}

machines_json() {
  "$FLYCTL" machines list --app "$FLY_APP" --json \
    | jq -c '[.[] | select((.state // "") | test("destroy") | not)]'
}

machine_count() { machines_json | jq 'length'; }

health_commit() {
  # 读取线上 /api/health 的 commit；Machine 停机时这次请求会把它唤醒
  local health
  for _ in 1 2 3 4 5 6; do
    if health=$(curl -fsS --max-time 60 "$APP_URL/api/health" 2>/dev/null); then
      jq -r '.commit // empty' <<< "$health"
      return 0
    fi
    sleep 5
  done
  return 1
}

run_health_check() {
  # 用法：run_health_check <期望 commit> <期望访问模式> <分享 ID…>
  local commit="$1" mode="$2"
  shift 2
  SHARE_IDS="$*" EXPECTED_ACCESS_MODE="$mode" QUOTA_CHECK=1 bash "$HEALTH_CHECK" "$APP_URL" "$commit"
}

share_ids() {
  local ids="$CANARY_ID $HEALTH_SHARE_ID"
  echo "${ids# }"
}

create_canary_share() {
  bash deploy/create-test-share.sh "$APP_URL" "$1"
}

wait_machine_state() {
  # 用法：wait_machine_state <期望状态> <最多秒数>
  local want="$1" limit="$2" waited=0 state=""
  while [ "$waited" -le "$limit" ]; do
    state=$(machines_json | jq -r '.[0].state // "none"')
    [ "$state" = "$want" ] && return 0
    sleep 2
    waited=$((waited + 2))
  done
  info "Machine 状态仍为 $state（期望 $want）"
  return 1
}

wake_check() {
  # 停掉 Machine，然后让第一次请求落在 $1（首页或分享页），确认 Fly 代理能唤醒并正常返回页面
  local label="$1" path="$2" id start body elapsed
  id=$(machines_json | jq -r '.[0].id')
  info "停止 Machine $id，模拟空闲停机"
  "$FLYCTL" machine stop "$id" --app "$FLY_APP" --wait-timeout 60s > /dev/null || return 1
  wait_machine_state stopped 90 || return 1
  start=$(date +%s)
  body=$(curl -fsS --max-time 120 "$APP_URL$path") || { info "唤醒后首次请求 $label 失败"; return 1; }
  elapsed=$(($(date +%s) - start))
  grep -q '<div id="root">' <<< "$body" || { info "唤醒后 $label 内容异常"; return 1; }
  info "唤醒后首次请求 $label 正常，耗时 ${elapsed}s"
  if [ -z "$WAKE_SECONDS" ] || [ "$elapsed" -gt "$WAKE_SECONDS" ]; then WAKE_SECONDS="$elapsed"; fi
}

take_offline() {
  local ids id
  ids=$(machines_json | jq -r '.[].id')
  for id in $ids; do
    info "删除 Machine $id（Volume $VOLUME_NAME 与其中的分享数据保留）"
    "$FLYCTL" machine destroy "$id" --app "$FLY_APP" --force || true
  done
  RESULT="offline"
  LIVE_COMMIT=""
}

rollback() {
  FAILURE="$1"
  error "$1"
  if [ -z "$PREV_IMAGE" ]; then
    step "首次部署失败：没有可回滚的旧版本，下线新版本"
    take_offline
    write_summary
    exit 1
  fi

  step "自动回滚到上一个成功版本：${PREV_COMMIT:-未知提交}（$PREV_IMAGE）"
  local config="fly.toml"
  if [ -n "$PREV_COMMIT" ] && git cat-file -e "$PREV_COMMIT:fly.toml" 2> /dev/null; then
    git show "$PREV_COMMIT:fly.toml" > "$ROLLBACK_CONFIG"
    config="$ROLLBACK_CONFIG"
    info "使用该版本当时的 fly.toml"
  fi
  local mode="${PREV_ACCESS_MODE:-byok}"
  build_env_flags "$mode"
  if ! "$FLYCTL" deploy --app "$FLY_APP" --config "$config" --image "$PREV_IMAGE" --rollback \
    --ha=false --strategy rolling --wait-timeout "$DEPLOY_WAIT_TIMEOUT" --yes "${ENV_FLAGS[@]}"; then
    error "回滚部署命令失败"
  fi

  local expected="$PREV_COMMIT"
  [ -n "$expected" ] || expected=$(health_commit || true)
  step "检查回滚后的版本"
  # shellcheck disable=SC2046
  if [ -n "$expected" ] && [ "$(machine_count)" = "1" ] \
    && run_health_check "$expected" "$mode" $(share_ids); then
    RESULT="rolled_back"
    LIVE_COMMIT="$expected"
    error "新版本未通过部署后检查，已自动回滚到 $expected。失败原因：$FAILURE"
  else
    error "回滚后的版本也未通过检查：下线，等待人工处理（Volume 数据保留）"
    take_offline
    FAILURE="$FAILURE；回滚后的版本也未通过检查，已下线"
  fi
  write_summary
  exit 1
}

# ---------------------------------------------------------------------------
step "1/6 预检"
command -v jq > /dev/null || die "需要 jq"
[ -n "$FLY_APP" ] || die "缺少 FLY_APP（Fly 应用名，见 README「部署」一次性清单）"
[ -n "$COMMIT" ] || die "缺少 COMMIT"
APP_URL="${APP_URL:-https://$FLY_APP.fly.dev}"
APP_URL="${APP_URL%/}"

case "$ACCESS_MODE" in
  byok) ;;
  invite | hybrid)
    [ "$OWNER_KEY_APPROVED" = "true" ] \
      || die "ACCESS_MODE=$ACCESS_MODE 会让邀请码访客使用所有者的 GEMINI_API_KEY。额度保护验收通过前不得公开部署这样的版本：验收通过后在仓库 Variables 设置 OWNER_KEY_APPROVED=true 再部署。"
    ;;
  *) die "ACCESS_MODE 只能是 byok / invite / hybrid，当前为 $ACCESS_MODE" ;;
esac

machines=$(machines_json) || die "读不到应用 $FLY_APP 的 Machine：应用不存在，或 FLY_API_TOKEN 无权限（见 README 一次性清单）"
volumes=$("$FLYCTL" volumes list --app "$FLY_APP" --json) || die "读不到应用 $FLY_APP 的 Volume"
volumes=$(jq -c --arg name "$VOLUME_NAME" '[.[] | select(.name == $name and ((.state // "") | test("destroy") | not))]' <<< "$volumes")
volume_count=$(jq 'length' <<< "$volumes")
[ "$volume_count" = "1" ] \
  || die "需要恰好一个名为 $VOLUME_NAME 的 Volume，当前 $volume_count 个。没有就按 README 创建；多于一个时 Machine 可能挂到空 Volume 上、旧分享会打不开，请先确认并删掉多余的"
volume_region=$(jq -r '.[0].region' <<< "$volumes")
[ "$volume_region" = "$REGION" ] || die "Volume $VOLUME_NAME 在 $volume_region，应在 $REGION"
info "Volume：$(jq -r '.[0] | "\(.id) \(.size_gb)GB \(.region)"' <<< "$volumes")"

# 公网地址：共享 IPv4 与 IPv6 都免费；首次部署前没有就分配（不分配收费的独立 IPv4）
if ips=$("$FLYCTL" ips list --app "$FLY_APP" --json 2> /dev/null); then
  ip_types=$(jq -r '[.[] | ((.Type // .type // "") | ascii_downcase)] | join(" ")' <<< "$ips")
  if ! grep -q 'v6' <<< "${ip_types//private_v6/}"; then
    info "分配免费的 IPv6 地址"
    "$FLYCTL" ips allocate-v6 --app "$FLY_APP" || warn "分配 IPv6 失败，请按 README 手动执行 fly ips allocate-v6"
  fi
  if ! grep -q 'v4' <<< "$ip_types"; then
    info "分配免费的共享 IPv4 地址"
    "$FLYCTL" ips allocate-v4 --shared --app "$FLY_APP" || warn "分配共享 IPv4 失败，请按 README 手动执行 fly ips allocate-v4 --shared"
  fi
fi

count=$(jq 'length' <<< "$machines")
[ "$count" -le 1 ] \
  || die "应用 $FLY_APP 有 $count 个 Machine：对齐任务状态在进程内存里，只能单实例运行。请先删掉多余的 Machine（fly machine destroy <id>）"

DEPLOY_COMMIT="$COMMIT"
if [ "$SIMULATE_HEALTH_FAILURE" = "1" ]; then
  DEPLOY_COMMIT="$COMMIT-rollback-drill"
  [ "$count" = "1" ] || die "回滚演练需要线上已有一个成功部署的版本"
fi

# ---------------------------------------------------------------------------
step "2/6 记录当前在线版本"
if [ "$count" = "1" ]; then
  PREV_IMAGE=$(jq -r '.[0].config.image // empty' <<< "$machines")
  [ -n "$PREV_IMAGE" ] || PREV_IMAGE=$(jq -r '.[0].image_ref | "\(.registry)/\(.repository):\(.tag)"' <<< "$machines")
  info "当前 Machine：$(jq -r '.[0] | "\(.id) \(.state) \(.region)"' <<< "$machines")，镜像 $PREV_IMAGE"
  if PREV_COMMIT=$(health_commit) && [ -n "$PREV_COMMIT" ]; then
    PREV_ACCESS_MODE=$(curl -fsS --max-time 30 "$APP_URL/api/config" | jq -r '.accessMode // empty' || true)
    # shellcheck disable=SC2086
    if run_health_check "$PREV_COMMIT" "$PREV_ACCESS_MODE" $HEALTH_SHARE_ID; then
      PREV_HEALTHY=1
    fi
  fi
  if [ "$PREV_HEALTHY" = "1" ]; then
    info "当前在线版本 $PREV_COMMIT 健康，作为回滚目标"
    if CANARY_ID=$(create_canary_share "$PREV_COMMIT") && [ -n "$CANARY_ID" ]; then
      info "在旧版本上生成部署检查分享：$APP_URL/?share=$CANARY_ID"
    else
      CANARY_ID=""
      warn "在旧版本上生成部署检查分享失败（不影响部署，新版本上线后再生成）"
    fi
  elif [ -n "$LAST_GOOD_COMMIT" ]; then
    warn "当前在线版本不健康，回滚目标改为上一次部署成功的提交 $LAST_GOOD_COMMIT"
    PREV_COMMIT="$LAST_GOOD_COMMIT"
    PREV_IMAGE="registry.fly.io/$FLY_APP:git-$LAST_GOOD_COMMIT"
    PREV_ACCESS_MODE="byok"
  else
    warn "当前在线版本不健康，也没有上一次部署成功的记录：回滚目标仍为当前镜像"
    if [ -z "$PREV_COMMIT" ] && [[ "$PREV_IMAGE" =~ :git-([0-9a-f]{7,40})$ ]]; then
      PREV_COMMIT="${BASH_REMATCH[1]}"
    fi
  fi
else
  info "首次部署：应用还没有 Machine"
fi

# ---------------------------------------------------------------------------
step "3/6 构建并部署 $DEPLOY_COMMIT"
# shellcheck disable=SC2206
build_flags=($FLY_BUILD_FLAGS)
build_env_flags "$ACCESS_MODE"
info "运行参数：${ENV_FLAGS[*]}"
if ! "$FLYCTL" deploy --app "$FLY_APP" --config fly.toml "${build_flags[@]}" \
  --image-label "git-$DEPLOY_COMMIT" --build-arg "APP_COMMIT=$DEPLOY_COMMIT" \
  --ha=false --strategy rolling --wait-timeout "$DEPLOY_WAIT_TIMEOUT" --yes "${ENV_FLAGS[@]}"; then
  current_image=$(machines_json | jq -r '.[0].config.image // empty' || true)
  # shellcheck disable=SC2046
  if [ -n "$PREV_IMAGE" ] && [ "$current_image" = "$PREV_IMAGE" ] && [ "$PREV_HEALTHY" = "1" ] \
    && run_health_check "$PREV_COMMIT" "$PREV_ACCESS_MODE" $(share_ids); then
    # 构建失败或还没替换 Machine：线上仍是旧版本且健康，不需要回滚（回滚会多一次停机）
    RESULT="unchanged"
    LIVE_COMMIT="$PREV_COMMIT"
    die "fly deploy 失败（构建或发布阶段），线上仍是旧版本 $PREV_COMMIT，已确认健康"
  fi
  rollback "fly deploy 失败（新版本没能启动或没通过 Fly 平台健康检查）"
fi

# ---------------------------------------------------------------------------
step "4/6 部署后检查"
count=$(machine_count)
[ "$count" = "1" ] || rollback "部署后有 $count 个 Machine，应为 1 个"
if [ -z "$CANARY_ID" ]; then
  if CANARY_ID=$(create_canary_share "$DEPLOY_COMMIT") && [ -n "$CANARY_ID" ]; then
    info "生成部署检查分享：$APP_URL/?share=$CANARY_ID"
  else
    CANARY_ID=""
    rollback "新版本生成分享失败"
  fi
fi
checked_ids="$(share_ids)"
if [ "$SIMULATE_HEALTH_FAILURE" = "1" ]; then
  warn "回滚演练：健康检查故意多查一个不存在的分享 $DRILL_SHARE_ID，必然失败并触发自动回滚"
  checked_ids="$checked_ids $DRILL_SHARE_ID"
fi
# shellcheck disable=SC2086
run_health_check "$DEPLOY_COMMIT" "$ACCESS_MODE" $checked_ids \
  || rollback "部署后健康检查未通过（/api/health、首页、已有分享或额度保护）"

# ---------------------------------------------------------------------------
if [ "$WAKE_CHECK" = "1" ]; then
  step "5/6 停机唤醒检查"
  wake_check "首页" "/" || rollback "停机后唤醒，首次请求打不开首页"
  wake_check "分享链接" "/?share=$CANARY_ID" || rollback "停机后唤醒，首次请求打不开分享链接"
  # shellcheck disable=SC2046
  HEALTH_CHECK_ATTEMPTS=12 run_health_check "$DEPLOY_COMMIT" "$ACCESS_MODE" $(share_ids) \
    || rollback "停机唤醒后健康检查未通过"
  [ "$(machine_count)" = "1" ] || rollback "唤醒后 Machine 数量不是 1"
else
  step "5/6 跳过停机唤醒检查（WAKE_CHECK=0）"
fi

# ---------------------------------------------------------------------------
step "6/6 完成"
RESULT="deployed"
LIVE_COMMIT="$DEPLOY_COMMIT"
info "已上线：$APP_URL（commit $DEPLOY_COMMIT）"
write_summary
