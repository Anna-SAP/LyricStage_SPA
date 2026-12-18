#!/bin/sh
# 容器入口：Fly.io 的 Volume 首次挂载到 /app/.data 时归 root 所有，应用以非 root 用户 node 运行会写不进去。
# 以 root 启动时先把数据目录交给 node，再降权运行应用；以非 root 启动（如 docker run --user）则直接运行。
set -eu

DATA_DIR="${DATA_DIR:-/app/.data}"
TEMP_DIR="${TEMP_DIR:-$DATA_DIR/temp}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR" "$TEMP_DIR"
  # 只修正挂载点和应用用到的一级目录；其中的文件本来就由 node 创建
  chown node:node "$DATA_DIR" "$TEMP_DIR"
  for dir in "$DATA_DIR/shares" "$DATA_DIR/state"; do
    if [ -d "$dir" ]; then
      chown node:node "$dir"
    fi
  done
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi

exec "$@"
