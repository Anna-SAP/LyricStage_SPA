# 词韵 LyricStage 生产镜像：Express 服务端（dist-server/）+ 构建好的前端（dist/）+ ffmpeg + yt-dlp。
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

# ---- 3. yt-dlp（视频背景「从链接导入」用）：固定版本的官方独立可执行文件，按 SHA-256 校验 ----
# 升级：改 YTDLP_VERSION 与下面两个校验值（取自该版本发布页的 SHA2-256SUMS），见 README「从链接导入视频」。
FROM ${NODE_IMAGE} AS ytdlp
ARG YTDLP_VERSION=2026.12.12
ARG YTDLP_SHA256_AMD64=57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a
ARG YTDLP_SHA256_ARM64=13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && arch="$(dpkg --print-architecture)" \
  && case "$arch" in \
       amd64) asset=yt-dlp_linux; sum="$YTDLP_SHA256_AMD64" ;; \
       arm64) asset=yt-dlp_linux_aarch64; sum="$YTDLP_SHA256_ARM64" ;; \
       *) echo "yt-dlp: unsupported architecture $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL --retry 3 --retry-delay 2 -o /yt-dlp \
       "https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${asset}" \
  && echo "${sum}  /yt-dlp" | sha256sum -c - \
  && chmod 0755 /yt-dlp

# ---- 4. 运行镜像 ----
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
    FFPROBE_PATH=/usr/bin/ffprobe \
    YTDLP_PATH=/usr/local/bin/yt-dlp

# 构建时就跑一次，确认这个可执行文件在本镜像里能启动（缺库会在这里失败，而不是上线后）
COPY --from=ytdlp /yt-dlp /usr/local/bin/yt-dlp
RUN /usr/local/bin/yt-dlp --version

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
