#!/usr/bin/env bash
# 部署后健康检查：用法 deploy/health-check.sh <服务地址> <期望的 commit>
#
# 全部通过才算健康，任何一项不通过退出码非 0（CD 据此自动回滚）：
#   1. /api/health 返回 ok 且 commit 等于期望值（Machine 停机时第一次请求会被唤醒，最多等约 3 分钟）
#   2. /api/health?deep=1 数据目录与临时目录都可写
#   3. 首页能打开
#   4. /api/config 正常；设置了 EXPECTED_ACCESS_MODE 时访问模式必须一致
#   5. SHARE_IDS 里的每个已有分享：数据、音频、分享页都能打开
#   6. 额度保护（QUOTA_CHECK=1，默认开）：不带凭证、或带无效邀请码调用对齐 / 翻译必须被拒绝，
#      证明未授权请求用不到所有者的 Gemini Key
#
# 可选环境变量：SHARE_IDS（空格分隔）、EXPECTED_ACCESS_MODE、QUOTA_CHECK、
#               HEALTH_CHECK_ATTEMPTS（默认 36）、HEALTH_CHECK_DELAY（默认 5 秒）
set -euo pipefail

BASE_URL="${1:?用法: health-check.sh <url> <commit>}"
EXPECTED_COMMIT="${2:?用法: health-check.sh <url> <commit>}"
BASE_URL="${BASE_URL%/}"
ATTEMPTS="${HEALTH_CHECK_ATTEMPTS:-36}"
DELAY="${HEALTH_CHECK_DELAY:-5}"
SHARE_IDS="${SHARE_IDS:-}"
QUOTA_CHECK="${QUOTA_CHECK:-1}"
EXPECTED_ACCESS_MODE="${EXPECTED_ACCESS_MODE:-}"

fail() {
  echo "::error::$1"
  exit 1
}

echo "健康检查：$BASE_URL（期望 commit $EXPECTED_COMMIT）"

health=""
for i in $(seq 1 "$ATTEMPTS"); do
  if health=$(curl -fsS --max-time 60 "$BASE_URL/api/health" 2>/dev/null) \
    && grep -q '"ok":true' <<< "$health" \
    && grep -q "\"commit\":\"$EXPECTED_COMMIT\"" <<< "$health"; then
    echo "  /api/health 正常：$health"
    break
  fi
  echo "  第 $i 次：尚未就绪（${health:-无响应}），${DELAY}s 后重试"
  health=""
  sleep "$DELAY"
done
[ -n "$health" ] || fail "/api/health 未通过：服务未就绪或 commit 不是 $EXPECTED_COMMIT"

deep=$(curl -fsS --max-time 30 "$BASE_URL/api/health?deep=1" || true)
grep -q '"storage":"writable"' <<< "$deep" || fail "持久化存储不可写：${deep:-无响应}"
echo "  存储可写：$deep"
# 数据盘剩余不足 15% 时提醒扩容（不算失败）
if disk=$(grep -o '"disk":{"freeMb":[0-9]*,"totalMb":[0-9]*}' <<< "$deep"); then
  free=$(grep -o '"freeMb":[0-9]*' <<< "$disk" | grep -o '[0-9]*')
  total=$(grep -o '"totalMb":[0-9]*' <<< "$disk" | grep -o '[0-9]*')
  if [ "$total" -gt 0 ] && [ $((free * 100 / total)) -lt 15 ]; then
    echo "::warning::数据盘剩余 ${free}MB / ${total}MB，不足 15%，请按 README 扩容 Volume"
  fi
fi

home=$(curl -fsS --max-time 30 "$BASE_URL/" || true)
grep -q '<div id="root">' <<< "$home" || fail "首页打不开或内容异常"
echo "  首页正常"

config=$(curl -fsS --max-time 20 "$BASE_URL/api/config" || true)
grep -q '"accessMode"' <<< "$config" || fail "/api/config 异常：${config:-无响应}"
if [ -n "$EXPECTED_ACCESS_MODE" ]; then
  grep -q "\"accessMode\":\"$EXPECTED_ACCESS_MODE\"" <<< "$config" \
    || fail "访问模式不是 $EXPECTED_ACCESS_MODE：$config"
fi
echo "  访问配置：$config"

for id in $SHARE_IDS; do
  meta=$(curl -fsS --max-time 30 "$BASE_URL/api/shares/$id" || true)
  grep -q '"lines"' <<< "$meta" || fail "已有分享 $id 的数据读不到"
  audio_status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 -H 'Range: bytes=0-99' "$BASE_URL/api/shares/$id/audio" || true)
  case "$audio_status" in
    200 | 206) ;;
    *) fail "已有分享 $id 的音频读不到（HTTP $audio_status）" ;;
  esac
  page=$(curl -fsS --max-time 30 "$BASE_URL/?share=$id" || true)
  grep -q '<div id="root">' <<< "$page" || fail "分享页 /?share=$id 打不开"
  echo "  已有分享 $id 可打开（数据、音频、页面）"
done

if [ "$QUOTA_CHECK" = "1" ]; then
  # 未授权的 AI 请求必须被拒绝（401/403；全站关闭 AI 时 503 AI_DISABLED 也算锁定）
  expect_rejected() {
    local label="$1" path="$2" body="$3"
    shift 3
    local out status
    out=$(curl -s --max-time 30 -w '\n%{http_code}' -X POST -H 'Content-Type: application/json' "$@" \
      --data "$body" "$BASE_URL$path" || true)
    status="${out##*$'\n'}"
    case "$status" in
      401 | 403) ;;
      503) grep -q '"AI_DISABLED"' <<< "$out" || fail "额度保护：$label 返回 $status" ;;
      *) fail "额度保护未生效：$label 返回 HTTP $status（应为 401/403）" ;;
    esac
    grep -q '"error"' <<< "$out" || fail "额度保护：$label 没有给出错误说明"
    echo "  额度保护：$label → HTTP $status（已拒绝）"
  }
  # 对齐接口先校验音频再校验凭证：先上传一段 0.01 秒的静音 WAV（非 AI 接口），让请求走到凭证检查
  wav_b64='UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  upload_id="hc$(date +%s)$RANDOM"
  upload=$(curl -fsS --max-time 30 -X POST -H 'Content-Type: application/json' \
    --data "{\"uploadId\":\"$upload_id\",\"chunkIndex\":0,\"totalChunks\":1,\"chunkBase64\":\"$wav_b64\",\"mimeType\":\"audio/wav\",\"fileName\":\"health-check.wav\"}" \
    "$BASE_URL/api/upload-audio/chunk" || true)
  audio_id=$(grep -o '"serverAudioId":"[^"]*"' <<< "$upload" | cut -d'"' -f4 || true)
  [ -n "$audio_id" ] || fail "上传测试音频失败：${upload:-无响应}"
  expect_rejected "无凭证调用对齐" /api/align/start "{\"serverAudioId\":\"$audio_id\",\"duration\":1,\"indexedLyrics\":[]}"
  expect_rejected "无凭证调用翻译" /api/translate-lyrics '{"lines":[{"lineIndex":0,"originalText":"health check"}]}'
  expect_rejected "无效邀请码调用翻译" /api/translate-lyrics '{"lines":[{"lineIndex":0,"originalText":"health check"}]}' \
    -H 'X-Access-Code: ci-health-check-invalid-code'
fi

echo "健康检查通过"
