# 词韵 LyricStage

**在线试用：** 尚未部署——完成下方「部署 → 一次性前提」后，CD 流水线会打印固定地址，届时替换此行。

上传歌词 txt 与音频（或粘贴 Suno 分享链接），由 Gemini 逐字对齐并分析情绪与视觉方向，生成逐字同步的动态歌词视频；支持多图背景轮播、中英双语显示与 AI 翻译、链接分享，以及在浏览器内导出 16:9 / 9:16 视频和 MP3。

- 本仓库是唯一事实源。迁移来源、逐项决策与实测记录见 [MIGRATION.md](MIGRATION.md)；开发约定（架构、接口、模型分工、安全红线）见 [CLAUDE.md](CLAUDE.md)。
- 渲染、预览、分享播放、视频导出全部在浏览器内完成，不耗 AI token；只有对齐、自动听写、AI 翻译三项在服务端调用 Gemini。

## 本地运行

需要 Node.js ≥ 22.12、[bun](https://bun.sh) 1.4.4（锁文件为 `bun.lock`；npm 也能跑脚本，但安装请用 bun 以保证依赖版本一致）。可选：系统里的 `ffmpeg` / `ffprobe`（Suno 音频转码与音频时长检查用；没有时这两项自动跳过）。

```bash
bun install --frozen-lockfile
```

```bash
cp .env.example .env      # 可选：本地不填任何 Key 也能启动
```

```bash
bun run dev               # http://localhost:3000 ，Express + Vite 中间件，前端热更新
```

本地使用 AI 功能有两种方式：

1. **默认（byok）**：页面右上角「AI 访问」里填你自己的 Gemini API Key（[在 Google AI Studio 获取](https://aistudio.google.com/apikey)）。Key 只存在浏览器里，随每次 AI 请求经本地服务端转发给 Gemini。
2. **用服务器上的 Key**：在 `.env` 里设 `ACCESS_MODE="invite"`、`GEMINI_API_KEY="..."`、`ACCESS_CODES="me:任意长随机串"`，然后在「AI 访问」里填这个邀请码。

生产模式本地启动（与线上相同的产物与启动方式）：

```bash
bun run build && bun run start    # 默认端口 3000，可用 PORT 覆盖
```

### 常用命令与实测结果

实测环境：Linux、Node 22.23、bun 1.4.4、ffmpeg 6.1.1（2026-12-18，阶段一提交）。

| 命令 | 作用 | 实测结果 |
| --- | --- | --- |
| `bun install --frozen-lockfile` | 安装依赖（锁定 `bun.lock`） | ✅ 183 个包，锁文件无变化 |
| `bun run dev` | 本地开发（`tsx server.ts`，Vite 中间件 + HMR） | ✅ 约 1 秒就绪；`/api/health` 正常；浏览器控制台 `[vite] connected.` |
| `bun run typecheck` | 类型检查（`tsc --noEmit`） | ✅ exit 0 |
| `bun run test` | 全部测试（13 个文件，`node:test` + `tsx`） | ✅ **74 个测试，74 通过 / 0 失败**，约 6 秒 |
| `bun run build` | 前端 → `dist/`，服务端 → `dist-server/server.mjs` | ✅ 最大 JS 块 218 kB（vendor-react），无 >500 kB 警告；`dist/` 616 KB |
| `bun run start` | 生产启动（`NODE_ENV=production`，服务 `dist/`） | ✅ 首页、`/api/health?deep=1`（存储可写）、`/?share=<id>` 均正常 |
| `docker build .` + `docker run` | 生产镜像（含 ffmpeg，非 root） | ✅ 健康检查通过；换新容器后旧分享仍可读（数据卷持久化） |
| `bash deploy/health-check.sh <url> <commit>` | 部署后健康检查 | ✅ commit 一致时通过，不一致时 exit 1 |

## 环境变量

本地放 `.env`（已被 `.gitignore` 忽略）；线上由部署平台设置，**密钥只放平台 Secrets**（Cloud Run 上为 Secret Manager），绝不进仓库、镜像或流水线日志。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ACCESS_MODE` | `byok` | AI 访问模式：`byok` / `invite` / `hybrid`，见下节 |
| `GEMINI_API_KEY` | 空 | **密钥**。所有者的 Gemini Key，仅 `invite` / `hybrid` 模式下凭邀请码使用 |
| `ACCESS_CODES` | 空 | **密钥**。邀请码，逗号分隔，可带标签：`alice:长随机串,bob:另一个长随机串` |
| `AI_DISABLED` | `false` | AI 总开关；`true` 时三项 AI 功能都返回明确提示 |
| `AI_RATE_LIMIT_PER_IP_PER_HOUR` | `30` | 每个 IP 每小时 AI 请求数（任何模式都生效） |
| `AI_DAILY_LIMIT_PER_CODE` | `60` | 每个邀请码每天（UTC）AI 请求数 |
| `AI_DAILY_BUDGET_CALLS` | `300` | 所有者 Key 每天（UTC）模型调用上限，超出即熔断；`0` = 不限 |
| `AI_DAILY_BUDGET_TOKENS` | `0` | 所有者 Key 每天 token 上限；`0` = 不按 token 熔断 |
| `MAX_AUDIO_MB` | `30` | 单个音频文件上限（MB） |
| `MAX_AUDIO_MINUTES` | `10` | 单个音频时长上限（分钟，需要 ffprobe） |
| `SHARE_MAX_MB` | `24` | 单个分享（歌词 + 所有背景图）上限，最大 30 |
| `SUNO_RATE_LIMIT_PER_IP_PER_HOUR` | `20` | Suno 链接解析每 IP 每小时次数 |
| `SHARE_RATE_LIMIT_PER_IP_PER_HOUR` | `30` | 生成分享链接每 IP 每小时次数 |
| `UPLOAD_CHUNKS_PER_IP_PER_HOUR` | `600` | 音频分片上传每 IP 每小时片数（每片 512 KB） |
| `JSON_BODY_LIMIT_MB` | `30` | 请求体上限（Cloud Run 单请求上限 32 MiB） |
| `GEMINI_MODEL_PRIMARY` | `gemini-4-hydrogen` | 主模型（默认值即原版分工，一般不要改） |
| `GEMINI_MODEL_FALLBACK` | `gemini-3.5-flash-lite` | 兜底模型 |
| `GEMINI_MODEL_TRANSCRIBE` | `gemini-3.5-transcribe` | 听写模型 |
| `PORT` | `3000` | 监听端口（镜像内为 8080） |
| `APP_URL` | 空 | 对外地址，用于生成分享链接；空则取请求的 Host |
| `DATA_DIR` | `.data` | 分享与用量账本目录；生产指向持久化存储 |
| `TEMP_DIR` | `$DATA_DIR/temp` | 临时音频（6 小时清理，分片残留 1 小时） |
| `TRUST_PROXY` | `0` | 在反向代理后（Cloud Run）设为 `1`，限流才能拿到真实客户端 IP |
| `STATIC_DIR` | `dist` | 生产模式静态文件目录 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `/usr/bin/ffmpeg` / `/usr/bin/ffprobe` | 转码与时长检查 |
| `APP_VERSION` / `APP_COMMIT` | `1.0.0` / `dev` | 由镜像构建注入，`/api/health` 返回，部署检查用 |

不合法的数值会回退到默认值，并在启动日志里以 `config_warning` 提示。

## AI 访问模式与额度保护

默认配置下，匿名访客**无法**使用所有者的 Gemini Key。

| 模式 | 谁付 Gemini 费用 | 访客需要什么 | 适合 |
| --- | --- | --- | --- |
| `byok`（默认） | 访客自己 | 在「AI 访问」填自己的 Gemini API Key | 公开 live demo |
| `invite` | 所有者 | 邀请码 | 只给熟人用、所有者付费 |
| `hybrid` | 有访客 Key 用访客的，否则用所有者的 | Key 或邀请码 | 两者兼顾 |

保护措施（服务端强制，前端提示只是辅助）：

- **访客 Key（BYOK）**：只存在访客浏览器的 sessionStorage（勾选“记住”时 localStorage），每次 AI 请求通过 `X-Gemini-Api-Key` 头发给服务端，服务端仅在该次请求内用它调用 Gemini：不落盘、不写日志、不进入对齐任务状态、不出现在前端构建产物中。
- **邀请码**：常量时间比对；每个邀请码每天限额（按标签计数，账本里只有标签）；日志不记录邀请码。
- **限流**：每 IP 每小时 AI 请求数；Suno 解析、分片上传、生成分享也各自按 IP 限流。
- **熔断**：所有者 Key 的每日调用数 / token 数到上限后，当天所有使用所有者 Key 的请求直接拒绝（账本存于 `$DATA_DIR/state/`，重启不清零）；`AI_DISABLED=true` 一键关闭全部 AI。
- **大小与时长**：音频大小、时长上限；分享总大小上限（提示里写明当前有几张背景图、合计多大）；Suno 抓取有超时与大小上限。
- **明确的中文错误**：超限返回 HTTP 4xx/5xx + `{ error, code, retryAfterSec }`，例如“AI 请求过于频繁：每个网络地址每小时最多 30 次 AI 请求，请 12 分钟后再试。”、“本站今日的 AI 调用总额度已用尽（每日熔断保护，UTC 0 点恢复），请明天再试，或改用你自己的 Gemini API Key。”；缺少凭证时前端自动打开「AI 访问」对话框并显示原因，不会静默失败。
- **日志**：单行 JSON，只含功能、模型、成功 / 兜底 / 失败类别、用量类别（owner / byok）、耗时、token 数。不记录 Key、邀请码、歌词全文、音频内容或模型原始输出；万一错误信息里夹带 Key，也会被打码。

取舍：`byok` 要求每位访客自备 Gemini Key，门槛最高但所有者零成本；`invite` 方便但所有者承担费用，靠每日熔断兜底。

## 分享与数据存储

- 分享链接格式 `/?share=<id>`（与原版一致，旧链接继续可用）。数据存于 `$DATA_DIR/shares/<id>/meta.json` + `audio.bin`；`meta.json` 字段只追加不改义，包含歌词与时间轴、译文、双语显示模式、歌词位置、背景设置（多图、轮播、过渡）。
- 线上 `DATA_DIR` 是挂载到容器 `/data` 的 Cloud Storage 存储桶：重新部署、实例重启都不会清空分享。
- 临时音频在 `TEMP_DIR`（线上为 512 MiB 内存卷），6 小时自动清理。
- 前端不使用 IndexedDB；浏览器只保存「AI 访问」里的 Key / 邀请码。

## 部署（Google Cloud Run）

```
GitHub Actions ──(Workload Identity，无密钥文件)──▶ Artifact Registry 镜像
                                                  └▶ Cloud Run 服务 lyricstage（max 1 实例）
                                                       ├─ /data  ← Cloud Storage 存储桶（分享、用量账本）
                                                       ├─ /tmp/lyricstage ← 512 MiB 内存卷（临时音频）
                                                       └─ GEMINI_API_KEY / ACCESS_CODES ← Secret Manager（仅 invite/hybrid）
```

流水线 [`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml)：

- **CI（job `build-test`）**：每个 PR 与每次 push 到 main 都跑——`bun install --frozen-lockfile`、类型检查、全部测试、前端与服务端构建、生产模式冒烟、Docker 镜像构建与冒烟。不需要任何真实 API Key。
- **CD（job `deploy`）**：只在 main 上、且 CI 通过后运行。构建并推送镜像 → 以零流量 + 标签发布新版本 → 对标签地址做健康检查（`/api/health` 的 commit 必须等于本次提交、存储可写、首页可打开）→ 通过才切 100% 流量 → 再检查固定地址，失败自动把流量切回旧版本。任何一步失败流水线变红，线上继续是旧版本。日志与 Summary 打印 commit 和 live demo 地址。

为什么 `--max-instances=1`：对齐任务、分片上传与限流计数保存在进程内存中（与原版一致）。为什么 `--no-cpu-throttling`：对齐任务在接口返回后仍在后台运行，ffmpeg 转码也需要 CPU。

### 一次性前提（需要你手动完成）

- [ ] 1. 准备一个已开通结算的 Google Cloud 项目。
- [ ] 2. 在已登录 gcloud 的电脑或 [Cloud Shell](https://shell.cloud.google.com) 里，于本仓库根目录运行：

  ```bash
  PROJECT_ID=你的项目ID bash deploy/gcp-bootstrap.sh
  ```

  默认区域 `us-central1`（可用 `REGION=` 覆盖；请选 Gemini API 可用的地区，例如不要选香港 `asia-east2`）。要启用邀请码模式，加 `WITH_OWNER_KEY=1`，脚本会以不回显的方式让你输入 Gemini Key 和邀请码，直接写入 Secret Manager。
- [ ] 3. 把脚本最后打印的值填到 GitHub 仓库 **Settings → Secrets and variables → Actions → Variables**（都是非机密标识；不要放任何 Key）：`GCP_PROJECT_ID`、`GCP_REGION`、`GCP_WIF_PROVIDER`、`GCP_DEPLOY_SA`、`GCP_RUNTIME_SA`、`GCS_BUCKET`；可选 `ACCESS_MODE`、`APP_URL`，以及限额变量 `AI_DISABLED`、`AI_RATE_LIMIT_PER_IP_PER_HOUR`、`AI_DAILY_LIMIT_PER_CODE`、`AI_DAILY_BUDGET_CALLS`、`AI_DAILY_BUDGET_TOKENS`、`MAX_AUDIO_MB`、`MAX_AUDIO_MINUTES`、`SHARE_MAX_MB`、`SUNO_RATE_LIMIT_PER_IP_PER_HOUR`、`SHARE_RATE_LIMIT_PER_IP_PER_HOUR`（设置了才会传给服务，未设置用默认值）。
- [ ] 4. 确认仓库 **Settings → Actions → General** 允许运行 Actions（Workflow permissions 保持默认只读即可）。
- [ ] 5. 在 **Settings → Branches**（或 Rulesets）给 `main` 加保护：要求 PR、要求状态检查 **`build-test`** 通过后才能合并。
- [ ] 6. 在 Actions 页面手动运行一次 “CI/CD”（选 main），或合并任意 PR。流水线结束时打印 live demo 地址（形如 `https://lyricstage-xxxxxxxx.us-central1.run.app`）。
- [ ] 7. 把该地址填到仓库 About 的 Website，并替换本 README 第一行。

之后每次合并进 main 都会自动部署。

### 切换访问模式 / 调整限额

改仓库 Variables（如 `ACCESS_MODE=invite`、`AI_DAILY_BUDGET_CALLS=100`），然后重新运行最近一次 main 的 “CI/CD”。切到 `invite` / `hybrid` 前，先用 `WITH_OWNER_KEY=1` 运行一次 bootstrap 写入 Key 与邀请码（两个 Secret 都必须至少有一个版本，否则部署会失败并保留旧版本）。切回 `byok` 时流水线会把 Secret 从服务上移除。

### 回滚

- **最快（秒级）**：把流量切回上一个版本。

  ```bash
  gcloud run revisions list --service lyricstage --region us-central1
  ```

  ```bash
  gcloud run services update-traffic lyricstage --region us-central1 --to-revisions 上一个版本名=100
  ```

  注意：下一次合并进 main 仍会部署新版本。
- **正式回滚**：在 GitHub 上 revert 有问题的 PR 并合并，流水线自动部署 revert 后的版本。
- 分享数据在存储桶里，与版本无关，回滚不影响已有分享。

### 费用提示

Cloud Run 按实例运行时间计费（`--no-cpu-throttling` + `min-instances=0`：空闲约 15 分钟后缩到 0，不计费）；Cloud Storage 按存储量计费。`byok` 模式下 Gemini 费用由访客承担。

## 目录

见 [CLAUDE.md](CLAUDE.md#目录)。`deploy/` 为部署脚本，`docs/reference/aistudio/` 为迁移前 AI Studio 对话中的参考截图（不参与构建）。
