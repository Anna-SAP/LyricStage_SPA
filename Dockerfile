# 词韵 LyricStage 生产镜像：Express 服务端（dist-server/）+ 构建好的前端（dist/）+ ffmpeg。
#
# 本地构建并运行：
#   docker build -t lyricstage .
#   docker run --rm -p 8080:8080 -v lyricstage-data:/app/.data lyricstage
#
# 部署到 Fly.io 时由 .github/workflows/ci-cd.yml 调用 deploy/fly-deploy.sh 构建，
# Fly Volume 挂载到 /app/.data（与原版的 .data 目录结构相同：shares/、temp/、state/）。
# 镜像里不含任何密钥：GEMINI_API_KEY / ACCESS_CODES 只在运行时由 Fly Secrets 注入。

ARG NODE_IMAGE=node:22-bookworm-slim
ARG BUN_IMAGE=oven/bun:1.4.4

FROM ${BUN_IMAGE} AS bun

# ---- 1. 安装全部依赖并构建（与 CI 相同：锁定 bun.lock）----
FROM ${NODE_IMAGE} AS build
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

# ---- 2. 只装生产依赖（服务端打包时依赖保持 external）----
FROM ${NODE_IMAGE} AS deps
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# ---- 3. 运行镜像 ----
FROM ${NODE_IMAGE} AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/app/.data \
    STATIC_DIR=/app/dist \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY package.json ./
COPY deploy/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# 应用以非 root 用户 node（uid 1000）运行：入口脚本先把数据目录（可能是刚挂载、归 root 的 Volume）
# 交给 node，再用 setpriv 降权。临时音频默认在 $DATA_DIR/temp，与原版一致。
RUN mkdir -p /app/.data/temp && chown -R node:node /app/.data
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]

# 构建时写入的提交号，/api/health 会返回它，部署流水线据此确认新版本已上线。
ARG APP_COMMIT=dev
ENV APP_COMMIT=${APP_COMMIT}

EXPOSE 8080
CMD ["node", "--enable-source-maps", "dist-server/server.mjs"]
