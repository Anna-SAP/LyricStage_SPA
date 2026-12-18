#!/usr/bin/env bash
# 部署后健康检查：用法 deploy/health-check.sh <服务地址> <期望的 commit>
# 通过条件：/api/health 返回 ok 且 commit 等于期望值、/api/health?deep=1 存储可写、首页能打开。
# 冷启动最多等约 3 分钟。任何一项不通过则退出码非 0。
set -euo pipefail

BASE_URL="${1:?用法: health-check.sh <url> <commit>}"
EXPECTED_COMMIT="${2:?用法: health-check.sh <url> <commit>}"
BASE_URL="${BASE_URL%/}"
ATTEMPTS="${HEALTH_CHECK_ATTEMPTS:-36}"
DELAY="${HEALTH_CHECK_DELAY:-5}"

echo "健康检查：$BASE_URL（期望 commit $EXPECTED_COMMIT）"

health=""
for i in $(seq 1 "$ATTEMPTS"); do
  if health=$(curl -fsS --max-time 20 "$BASE_URL/api/health" 2>/dev/null) \
    && grep -q '"ok":true' <<< "$health" \
    && grep -q "\"commit\":\"$EXPECTED_COMMIT\"" <<< "$health"; then
    echo "  /api/health 正常：$health"
    break
  fi
  echo "  第 $i 次：尚未就绪（${health:-无响应}），${DELAY}s 后重试"
  health=""
  sleep "$DELAY"
done
if [ -z "$health" ]; then
  echo "::error::/api/health 未通过：服务未就绪或 commit 不是 $EXPECTED_COMMIT"
  exit 1
fi

deep=$(curl -fsS --max-time 30 "$BASE_URL/api/health?deep=1" || true)
if ! grep -q '"storage":"writable"' <<< "$deep"; then
  echo "::error::持久化存储不可写：${deep:-无响应}"
  exit 1
fi
echo "  存储可写：$deep"

home=$(curl -fsS --max-time 20 "$BASE_URL/" || true)
if ! grep -q '<div id="root">' <<< "$home"; then
  echo "::error::首页打不开或内容异常"
  exit 1
fi
echo "  首页正常"

config=$(curl -fsS --max-time 20 "$BASE_URL/api/config" || true)
if ! grep -q '"accessMode"' <<< "$config"; then
  echo "::error::/api/config 异常：${config:-无响应}"
  exit 1
fi
echo "  访问配置：$config"
echo "健康检查通过"
