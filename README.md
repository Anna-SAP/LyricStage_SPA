# 词韵 LyricStage

**在线试用：** <https://lyricstage-spa.fly.dev>（Fly.io 新加坡；空闲 15 分钟后停机，停机后第一次打开约需 5 秒。默认 BYOK：AI 功能请填自己的 Gemini API Key）

上传歌词 txt 与音频（或粘贴 Suno 分享链接），由 Gemini 逐字对齐并分析情绪与视觉方向，生成逐字同步的动态歌词视频；支持多图背景轮播（每张图可设焦点与填充方式，竖屏不再切掉主体）、视频背景（一个播放列表：本地视频可多选上传，也可逐条粘贴 YouTube / 哔哩哔哩等视频网站的链接由服务器下载；多条视频按顺序依次播放、直接硬切，总时长比歌曲短时整表循环、比歌曲长时在歌曲结束处截断；可拖动排序、逐条删除；每条视频可各自去除或保留原音并调节原音音量、框选要保留的画面区域（把原视频自带的标题、水印等裁到画面之外，保留的部分放大铺满）、设置构图（方式与背景图相同）、在时间线上任选一帧作为封面——列表第一条的封面是未播放时显示的画面，也是导出视频的第一帧）、中英双语显示与 AI 翻译（歌词与歌名）、链接分享，以及在浏览器内导出 16:9 / 9:16 视频和 MP3（导出前可预览成片画面）。

- 本仓库是唯一事实源。迁移来源、逐项决策与实测记录见 [MIGRATION.md](MIGRATION.md)；开发约定（架构、接口、模型分工、安全红线）见 [CLAUDE.md](CLAUDE.md)。
- 渲染、预览、分享播放、视频导出全部在浏览器内完成，不耗 AI token；只有对齐、自动听写、AI 翻译三项在服务端调用 Gemini。

## 本地运行

需要 Node.js ≥ 22.12、[bun](https://bun.sh) 1.4.4（锁文件为 `bun.lock`；npm 也能跑脚本，但安装请用 bun 以保证依赖版本一致）。可选：系统里的 `ffmpeg` / `ffprobe`（Suno 音频转码、音频时长检查与视频背景转码用；没有时这几项自动跳过）。可选：[yt-dlp](https://github.com/yt-dlp/yt-dlp)（视频背景「从链接导入」用；用 `YTDLP_PATH` 指向它的可执行文件，没有时面板里不显示链接输入框）。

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

实测环境：Linux、Node 22.23、bun 1.4.4、ffmpeg 6.1.1（2026-12-18；测试与构建数字为阶段二提交，含 Fly.io 部署修正，其余为阶段一）。

| 命令 | 作用 | 实测结果 |
| --- | --- | --- |
| `bun install --frozen-lockfile` | 安装依赖（锁定 `bun.lock`） | ✅ 183 个包，锁文件无变化 |
| `bun run dev` | 本地开发（`tsx server.ts`，Vite 中间件 + HMR） | ✅ 约 1 秒就绪；`/api/health` 正常；浏览器控制台 `[vite] connected.` |
| `bun run typecheck` | 类型检查（`tsc --noEmit`） | ✅ exit 0 |
| `bun run test` | 全部测试（16 个文件，`node:test` + `tsx`） | ✅ **93 个测试，93 通过 / 0 失败**，约 34 秒（含启动真实服务端的停机 / 唤醒集成测试） |
| `bun run test:e2e` | 浏览器端到端测试（先 `bun run build`；要有 Chrome） | CI 每次都跑 |
| `bun run build` | 前端 → `dist/`，服务端 → `dist-server/server.mjs` | ✅ 首屏 JS 102 kB，最大 JS 块 218 kB（vendor-react），无 >500 kB 警告 |
| `bun run start` | 生产启动（`NODE_ENV=production`，服务 `dist/`） | ✅ 首页、`/api/health?deep=1`（存储可写）、`/?share=<id>` 均正常 |
| `docker build .` + `docker run` | 生产镜像（含 ffmpeg，非 root） | ✅ 健康检查通过；`docker stop` 退出码 0；同一数据卷重启 / 换新容器后旧分享仍可读 |
| `bash deploy/health-check.sh <url> <commit>` | 部署后健康检查（含已有分享与额度保护） | ✅ commit 一致时通过，不一致、分享打不开或未授权请求没被拒绝时 exit 1 |
| `bash deploy/fly-deploy.sh` | 部署到 Fly.io，检查失败自动回滚 | ✅ 用本地 Fly 模拟器跑 15 个场景全部符合预期（见 MIGRATION.md §10.6）；真实 Fly 部署待所有者完成一次性清单后验证 |

## 环境变量

本地放 `.env`（已被 `.gitignore` 忽略）；线上由部署平台设置：**密钥只放 Fly Secrets**（`GEMINI_API_KEY`、`ACCESS_CODES`），部署凭证 `FLY_API_TOKEN` 只放 GitHub 仓库 Secrets，绝不进仓库、镜像或流水线日志；非机密配置写在 `fly.toml` 的 `[env]` 或仓库 Variables（见「部署」）。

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
| `MAX_VIDEO_UPLOAD_MB` | `100` | 视频背景上传到服务器的单文件上限（只在生成分享链接或需要服务器转码时才上传；本地预览与导出不上传） |
| `SHARE_VIDEO_MAX_MB` | `30` | 一个分享里**全部背景视频合计**的上限（`shares/<id>/video-<n>.bin`，占持久化磁盘与出站流量）；也是服务器转码的目标体积。播放列表里多条视频分摊这一份额度，所以每个视频分享占用的磁盘与只有一条视频时一样有界 |
| `SHARE_VIDEO_MAX_COUNT` | `8` | 视频背景播放列表最多几条（1–20；添加时与生成分享时都按它检查，界面上明示） |
| `VIDEO_TRANSCODE_ENABLED` | `true` | 浏览器播不了的视频格式由服务器 ffmpeg 转成 MP4（H.264 + AAC，长边 ≤ 1280）；`false` 或没有 ffmpeg 时关闭，改为提示用户先自行转码 |
| `VIDEO_TRANSCODE_PER_IP_PER_HOUR` | `6` | 视频转码每 IP 每小时次数（同一时间全站只转一个） |
| `VIDEO_TRANSCODE_TIMEOUT_SECONDS` | `600` | 单次转码超时（秒） |
| `VIDEO_UPLOAD_CHUNKS_PER_IP_PER_HOUR` | `400` | 视频分片上传每 IP 每小时片数（每片 1 MB） |
| `VIDEO_DISK_RESERVE_MB` | `200` | 数据盘至少保留的空闲空间；不足时拒绝新的视频上传 / 转码 / 视频分享（HTTP 507），其他功能不受影响 |
| `VIDEO_URL_IMPORT_ENABLED` | `true` | 视频背景「从链接导入」总开关；`false` 或镜像里没有 yt-dlp 时关闭，面板里不显示链接输入框 |
| `VIDEO_URL_IMPORT_PER_IP_PER_HOUR` | `6` | 从链接导入每 IP 每小时次数（同一时间全站只下载一个，且不与视频转码同时进行） |
| `VIDEO_URL_MAX_MINUTES` | `15` | 链接视频的时长上限（分钟）；直播不支持 |
| `VIDEO_URL_IMPORT_TIMEOUT_SECONDS` | `300` | 单次链接导入（解析 + 下载 + 合并）超时（秒） |
| `VIDEO_URL_IMPORT_DAILY_MB` | `500` | 全站每天（UTC）从链接导入的总流量上限，用来封住由此新增的出站流量成本；`0` = 不设上限。调高前先按 MIGRATION.md §14.4 重新估算 |
| `VIDEO_URL_PROXY` | 空 | 可选：链接导入出站时走的上游 HTTP 代理（`http://[user:pass@]host:port`）。视频网站拒绝服务器所在 IP 时才需要。**可能带账号密码，按密钥对待：只放 Fly Secrets**，不进仓库与日志 |
| `VIDEO_URL_ALLOW_PRIVATE_HOSTS` | `false` | 只用于本地测试：允许链接指向本机 / 内网地址。**生产环境不得打开**（打开时启动日志会警告） |
| `VIDEO_URL_IMPORT_DEBUG` | 空 | 排查用：设为 `1` 时把 yt-dlp 的原始报错打到 stderr（**可能含链接与视频标题**，查完即关） |
| `JSON_BODY_LIMIT_MB` | `30` | 请求体上限（MB，最大 50） |
| `GEMINI_MODEL_PRIMARY` | `gemini-4-hydrogen` | 主模型（默认值即原版分工，一般不要改） |
| `GEMINI_MODEL_SECONDARY` | `gemini-helium` | 主模型被限流（429）后、兜底模型之前依次尝试的模型，可逗号分隔多个；`none` = 不要中间档 |
| `GEMINI_MODEL_FALLBACK` | `gemini-3.5-flash-lite` | 兜底模型 |
| `GEMINI_MODEL_TRANSCRIBE` | `gemini-3.5-transcribe` | 听写模型（不可用时用上面三个依次听写） |
| `CLAUDE_MODEL_TRANSLATE` | `claude-opus-5-6` | 访客自带 Claude Key 时的翻译模型（价格与更便宜的选项见下节） |
| `OPENAI_MODEL_TRANSLATE` | `gpt-6.2-sol` | 访客自带 OpenAI Key 时的翻译模型 |
| `AI_RETRY_BASE_MS` | `8000` | 池内模型全部被限流后第一次重试的等待（毫秒），之后逐次翻倍；供应商给了更长的恢复时间时以它为准 |
| `AI_RETRY_MAX_WAIT_SECONDS` | `150` | 一个对齐任务里等限流恢复累计最多多久；超过就报错并写明预计恢复时间 |
| `ALIGN_STREAM_PROGRESS` | `true` | 对齐的模型调用用流式接口，进度条在对齐阶段显示真实百分比（模型已返回的句子数）。设为 `false` 回到一次性返回：对齐阶段只有滚动条纹，其余行为不变 |
| `PORT` | `3000` | 监听端口（镜像内为 8080） |
| `APP_URL` | 空 | 对外地址，用于生成分享链接；空则取请求的 Host |
| `DATA_DIR` | `.data` | 分享与用量账本目录；生产指向持久化存储 |
| `TEMP_DIR` | `$DATA_DIR/temp` | 临时音频与临时视频（6 小时清理，分片残留 1 小时） |
| `TRUST_PROXY` | `0` | 在反向代理后（Fly 代理）设为 `1`，限流才能拿到真实客户端 IP |
| `IDLE_SHUTDOWN_MINUTES` | `0`（Fly 上 `15`） | 没有进行中的请求和对齐 / 听写任务、连续空闲满这么多分钟后进程以 0 退出，Fly Machine 随之停机省钱；`0` = 不自动停 |
| `SHUTDOWN_GRACE_SECONDS` | `0`（Fly 上 `280`） | 收到停机信号（重新部署、手动停机）后，最多等这么多秒让进行中的对齐任务跑完、结果被取走；期间新的对齐请求返回 503“服务正在更新” |
| `STATIC_DIR` | `dist` | 生产模式静态文件目录 |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `/usr/bin/ffmpeg` / `/usr/bin/ffprobe` | 转码与时长检查 |
| `YTDLP_PATH` | `/usr/local/bin/yt-dlp` | yt-dlp 可执行文件（镜像里已装好固定版本；本地开发可指向自己下载的那份） |
| `APP_VERSION` / `APP_COMMIT` | `1.0.0` / `dev` | 由镜像构建注入，`/api/health` 返回，部署检查用 |

不合法的数值会回退到默认值，并在启动日志里以 `config_warning` 提示。

## AI 访问模式与额度保护

默认配置下，匿名访客**无法**使用所有者的 Gemini Key。

| 模式 | 谁付 Gemini 费用 | 访客需要什么 | 适合 |
| --- | --- | --- | --- |
| `byok`（默认） | 访客自己 | 在「AI 访问」填自己的 Gemini API Key（只用翻译的话，Claude 或 OpenAI 的 Key 也行） | 公开 live demo |
| `invite` | 所有者 | 邀请码 | 只给熟人用、所有者付费 |
| `hybrid` | 有访客 Key 用访客的，否则用所有者的 | Key 或邀请码 | 两者兼顾 |

保护措施（服务端强制，前端提示只是辅助）：

- **访客 Key（BYOK）**：只存在访客浏览器的 sessionStorage（勾选“记住”时 localStorage），每次 AI 请求通过 `X-Gemini-Api-Key` 头发给服务端（Claude / OpenAI 的 Key 用 `X-Anthropic-Api-Key` / `X-OpenAI-Api-Key`，只随翻译请求发送，`invite` 模式下不接受），服务端仅在该次请求内用它调用对应的供应商：不落盘、不写日志、不进入对齐任务状态、不出现在前端构建产物中。
- **邀请码**：常量时间比对；每个邀请码每天限额（按标签计数，账本里只有标签）；日志不记录邀请码。
- **限流**：每 IP 每小时 AI 请求数；Suno 解析、分片上传、生成分享也各自按 IP 限流。
- **熔断**：所有者 Key 的每日调用数 / token 数到上限后，当天所有使用所有者 Key 的请求直接拒绝（账本存于 `$DATA_DIR/state/`，重启不清零）；`AI_DISABLED=true` 一键关闭全部 AI。
- **大小与时长**：音频大小、时长上限；分享总大小上限（提示里写明当前有几张背景图、合计多大）；Suno 抓取有超时与大小上限。
- **视频背景**：视频只在生成分享链接或需要服务器转码时才上传，有单文件上限、分享视频上限（播放列表的条数上限 `SHARE_VIDEO_MAX_COUNT`，以及一个分享里全部视频**合计**的体积上限 `SHARE_VIDEO_MAX_MB`——多条视频分摊同一份额度；两项都在面板里明示，超限时拒绝并提示）、按 IP 的上传 / 转码限流；转码全站同时只跑一个且有超时；数据盘空闲空间低于保留值时拒绝新的视频上传 / 转码 / 视频分享（其他功能不受影响）。
- **从链接导入视频**：服务器用 yt-dlp 下载链接里的视频（最高 720p），之后它就是一个普通的临时视频，与上传的视频走同一套上限与清理。保护措施：
  - 只接受 `http(s)` 链接；指向本机、内网、Fly 内部域名的链接直接拒绝。yt-dlp 的**所有**出站连接（包括跳转、播放列表里的分片）都经过一个只监听本机的出站防护代理：由它解析域名，任何一条解析结果不是公网地址就拒绝，并连接到它验证过的那个 IP（防 DNS 重绑定）。
  - 时长上限、体积上限（估算超过上限时自动降到 480p / 360p，仍超过则拒绝）、单次超时、每 IP 每小时次数、全站同时只下载一个、每日总流量上限（账本存于 `$DATA_DIR/state/video-url-import.json`，重启不清零）、磁盘余量检查。
  - yt-dlp 子进程只拿到 `PATH` 等最基本的环境变量，拿不到任何密钥；低优先级运行；下载期间不会空闲停机，用户取消或超时会结束整个进程组并清掉临时文件。
  - 日志只记录来源网站类别、清晰度、大小、耗时与失败类别，**不记录链接与视频标题**。
  - 界面提示“请确认你有权使用该视频”：能否把某个网站的视频用作背景，取决于该视频的授权与网站条款，由使用者自己负责。
  - yt-dlp 固定版本并校验 SHA-256（见 `Dockerfile` 的 `YTDLP_VERSION`）。视频网站改版后旧版本可能解析失败，届时把 `YTDLP_VERSION` 与两个校验值（取自对应版本发布页的 `SHA2-256SUMS`）改成新版本，合并后自动部署。
- **明确的中文错误**：超限返回 HTTP 4xx/5xx + `{ error, code, retryAfterSec }`，例如“AI 请求过于频繁：每个网络地址每小时最多 30 次 AI 请求，请 12 分钟后再试。”、“本站今日的 AI 调用总额度已用尽（每日熔断保护，UTC 0 点恢复），请明天再试，或改用你自己的 Gemini API Key。”；缺少凭证时前端自动打开「AI 访问」对话框并显示原因，不会静默失败。
- **日志**：单行 JSON，只含功能、模型、成功 / 兜底 / 失败类别、用量类别（owner / byok）、耗时、token 数。不记录 Key、邀请码、歌词全文、音频内容或模型原始输出；万一错误信息里夹带 Key，也会被打码。

取舍：`byok` 要求每位访客自备 Gemini Key，门槛最高但所有者零成本；`invite` 方便但所有者承担费用，靠每日熔断兜底。

### 遇到 429（限流）时会发生什么

Gemini 的配额**按 Google Cloud 项目**计（同一项目下换一把 Key 没有用），分每分钟请求数、每分钟 token 数、每日请求数三项，每日配额在太平洋时间 0 点重置。

**余额与消费上限是另一回事**，等待或换模型都没有用，要到 Google AI Studio 处理：

| Google 的说法 | 含义 | 去哪里处理 |
| --- | --- | --- |
| HTTP 402，`prepayment credits are depleted` | 结算账号的预付余额用尽，该账号下**所有项目**的 Key 一起停用 | [账单页](https://aistudio.google.com/billing)充值；或换另一个结算账号下的 Key |
| HTTP 429，`project has exceeded its monthly spending cap` | 到了项目自己设的每月上限 | [消费页](https://aistudio.google.com/spend)调高；或换另一个项目的 Key |
| HTTP 429，`billing account has exceeded its monthly spending cap` | 到了结算账号所在层级的每月上限 | [账单页](https://aistudio.google.com/billing)申请提高，或等下个月 1 日；或换另一个结算账号下的 Key |

遇到这三种时只发一次请求就停（翻译会换到其他已填 Key 的引擎），报错写明是谁的 Key、哪一种、去哪里处理；处理完最多 1 分钟本站就会重新放行（Google 那边入账可能要几分钟）。

1. **先换模型**：主模型被限 → 立刻改用 `gemini-helium` → `gemini-3.5-flash-lite`。被限的模型在冷却期内直接跳过。
2. **翻译再换引擎**：Gemini 的模型都被限、而访客还填了 Claude 或 OpenAI 的 Key 时，自动切过去。首选哪家在「AI 访问」里选，默认 Gemini。对齐与听写要听音频，只能用 Gemini。
3. **都被限才等**：按指数退避（或供应商给出的恢复时间）等待后自动重试，界面上有倒计时。每日配额用尽这类等不回来的限流不等，直接报错：哪家哪个模型、哪一项配额、多久恢复、可以怎么办。
4. **发生过降级或切换会提示**，也能在浏览器控制台（`[LyricStage AI]` 开头）和「AI 访问 → 最近的 AI 调用」里看到；服务端日志的 `ai_call` 记下 `limit`（哪一项限额）、`quotaId`、`retryAfterSec`，余额 / 消费上限另有 `spendScope`（`prepay` / `project_cap` / `account_cap`）与 `httpStatus`。

重复点击、断网或超时后重试不会重复计费：同一把 Key 对同一段音频、同一份歌词的对齐任务，服务器只跑一次。浏览器同一时间只发一个 AI 请求。

翻译模型的官方价格（2026-12 查阅，每百万 token 输入 / 输出）：

| 引擎 | 默认模型 | 价格 | 更便宜的选项 |
| --- | --- | --- | --- |
| Gemini | `gemini-4-hydrogen` | $1.50 / $7.50 | `gemini-3.5-flash-lite` $0.30 / $2.50 |
| Claude | `claude-opus-5-6` | $4 / $20 | `claude-sonnet-5-6` $2 / $10；`claude-haiku-5-5` $0.10 / $0.50 |
| OpenAI | `gpt-6.2-sol` | $2 / $10 | `gpt-6.1-terra` $1 / $5；`gpt-6-luna` $0.10 / $0.50 |

`claude-opus-5-6` 要求该 Anthropic 组织允许 30 天数据留存；设了零留存的组织会报错，改用别的模型即可。Claude 因安全策略拒绝翻译时，会在同一次请求里由 Anthropic 换用它的替补模型（已启用服务端 `fallbacks`）。

## 分享与数据存储

- 分享链接格式 `/?share=<id>`（与原版一致，旧链接继续可用）。数据存于 `$DATA_DIR/shares/<id>/meta.json` + `audio.bin`（背景是视频的分享另有 `video-0.bin`、`video-1.bin`…——播放列表里每条视频一个文件，序号就是它在列表里的位置，经 `/api/shares/<id>/video/<序号>` 读取；meta 里追加 `videoMimeTypes` 与视频背景设置 `customBackground.videos[]`，某一条框选过画面时有 `crop`（保留区域，以原画面宽高为 1 的 `x` / `y` / `width` / `height`；没有该字段时显示完整画面——视频文件本身不会被裁剪），第一条选过封面时还有 `coverTimeSec` / `coverDataUrl`——封面在视频里的位置与那一帧的图片，没有这两个字段时开头显示视频的开头。改成播放列表之前生成的视频分享是单个 `video.bin` + `videoMimeType`、设置直接写在 `customBackground` 上，照常可以打开，按只有一条视频的列表显示，与以前一致。某条视频的文件丢失时跳过那一条，全部丢失时该分享退回默认背景，仍可打开）；`meta.json` 字段只追加不改义，包含歌词与时间轴、译文、歌名译文（`titleTranslation`；旧分享没有该字段时标题按仅原文显示）、双语显示模式、歌词位置、歌词颜色（`lyricColor`，预设色板的 id；只在选过颜色时才写，旧分享没有该字段时按默认字色显示）、背景设置（多图、轮播、过渡，以及每张图的焦点与填充方式；旧分享没有这些字段时按居中裁切显示）、情绪标签与中央歌名卡的显示控制（`moodLabel` / `showMoodLabel` / `showTitleCard` / `titleCardPosition`；旧分享没有这些字段时显示 AI 原标签、歌名卡居中显示）。
- 线上 `DATA_DIR=/app/.data`，挂载 Fly Volume `lyricstage_data`；目录结构与原版 `.data` 相同：`shares/`（分享）、`temp/`（临时音频与临时视频，6 小时清理）、`state/`（用量账本、链接导入的每日流量账本）。重新部署、停机唤醒都不会清空分享——每次部署都会实测（见下文 CD 步骤）。
- Fly 每天自动给 Volume 做快照，保留 5 天（10 GB 以内免费），误删可用 `fly volumes snapshots list` 找回。
- 对齐结果存在你自己的浏览器里（IndexedDB），不上传服务器。同一首歌（音频内容相同）+ 同一份歌词再次生成时直接使用，不调用模型、不消耗 tokens，也不需要填 Key；在「微调时间轴」里改过的时间一并保留。歌曲、演唱文字、标点或段落标注变了就重新对齐；想重做就点「重新对齐」。换浏览器或设备、用无痕窗口、清除本站数据后没有。背景、歌词颜色与位置、播放页里做的翻译不在其中，刷新后要重新设置。
- 浏览器另外只保存「AI 访问」里的 Key / 邀请码。

## 部署（Fly.io）

```
合并进 main ─▶ GitHub Actions
                ├─ build-test：安装、类型检查、测试、构建、冒烟（PR 上也跑）
                └─ deploy（build-test 通过后）：deploy/fly-deploy.sh
                     ├─ 在 runner 上用 Docker 构建镜像 → registry.fly.io/<FLY_APP>:git-<commit>
                     └─ fly deploy --ha=false ─▶ Fly 应用（新加坡 sin，1 个 Machine：shared-cpu-1x / 1 GB）
                                                  ├─ /app/.data ← Volume lyricstage_data（shares/、temp/、state/）
                                                  └─ GEMINI_API_KEY / ACCESS_CODES ← Fly Secrets（只有 invite/hybrid 模式用）
```

- **只跑一个 Machine**：对齐异步任务的状态在进程内存里（沿用原版设计），多实例会让 `/api/align/status/:jobId` 轮询落到没有该任务的实例。部署始终带 `--ha=false`；预检发现多于一个 Machine 或 Volume 会直接停下并说明原因。
- **空闲自动停机**：由应用自己判断（`IDLE_SHUTDOWN_MINUTES=15`）——没有进行中的请求和对齐 / 听写任务、连续空闲满 15 分钟才退出，Machine 随之停机不计 CPU / 内存费；下一次请求由 Fly 代理自动唤醒（首次请求多等几秒）。平台侧 `auto_stop_machines` 保持关闭，避免代理在对齐任务的轮询间隙误判“无流量”而停机。重新部署时，进行中的对齐任务最多等 280 秒跑完再停。
- **每次部署有短暂停机**：单 Machine + Volume 不能蓝绿部署，替换 Machine 时站点约有十几到几十秒不可用。

### 流水线

[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml)：

- **CI（job `build-test`）**：每个 PR 与每次 push 到 main 都跑——`bun install --frozen-lockfile`、类型检查、全部测试、前端与服务端构建、生产模式冒烟、Docker 镜像冒烟（挂数据卷、停机退出码为 0、重启后卷上的分享仍可打开）。不需要任何真实 API Key。
- **CI 红灯本身不会阻止合并**：必须按下面清单第 5 步，把 `build-test` 设为 main 的必需状态检查，红灯时 GitHub 才会禁用合并按钮。
- **CD（job `deploy`）**：只在 main 上、且 `build-test` 通过后运行 [`deploy/fly-deploy.sh`](deploy/fly-deploy.sh)：
  1. 预检：应用存在、恰好一个 `lyricstage_data` Volume 且在 sin、最多一个 Machine；`ACCESS_MODE` 为 invite / hybrid 时必须有 `OWNER_KEY_APPROVED=true`。
  2. 记录当前在线版本（镜像、commit、访问模式）并检查它健康；在旧版本上生成一个“部署检查分享”。
  3. 构建并部署新版本。
  4. 部署后检查：`/api/health` 正常且 commit 等于本次提交、存储可写、首页能打开、部署检查分享（旧版本写下的）与 `HEALTH_SHARE_ID` 的数据 / 音频 / 页面都能打开、**额度保护**（无凭证或带无效邀请码调用对齐 / 翻译必须被拒绝）、仍然只有一个 Machine。
  5. 停机唤醒检查：停掉 Machine 后第一次请求首页必须能打开；再停一次，第一次请求分享链接必须能打开。
  6. **任一项失败就自动回滚**：用第 2 步记录的镜像、当时的 `fly.toml` 与访问模式重新部署（`fly deploy --rollback`），确认回滚后的版本通过同样的检查，然后让流水线变红。首次部署没有可回滚的版本时直接下线（删除 Machine，Volume 数据保留）；回滚后仍不健康也下线——不会把坏版本留在线上。
  - 构建失败时线上版本没有被替换：脚本确认旧版本健康后直接报错，不做多余的回滚。
  - 运行结束在 Summary 里列出结果、live demo 地址、本次与线上 commit、回滚目标、唤醒耗时。

### 一次性清单（需要你手动完成，其余全部自动化）

在自己电脑上先安装 flyctl：macOS `brew install flyctl`；Linux / WSL：

```bash
curl -L https://fly.io/install.sh | sh
```

- [ ] **1. 注册 Fly.io 并绑卡。** 打开 <https://fly.io/app/sign-up> 注册 → 登录后在 Dashboard 的 **Billing** 页添加信用卡（本应用按量计费，需要绑卡；预计月费见下文「费用」）。然后在终端登录：

  ```bash
  fly auth login
  ```

- [ ] **2. 创建应用、Volume 与公网地址**（应用名全球唯一；`lyricstage-spa` 被占用时换一个，例如 `lyricstage-你的名字`，下面几条命令和第 3 步都用同一个名字）：

  ```bash
  fly apps create lyricstage-spa
  ```

  ```bash
  fly volumes create lyricstage_data --app lyricstage-spa --region sin --size 1 --yes
  ```

  ```bash
  fly ips allocate-v6 --app lyricstage-spa
  ```

  ```bash
  fly ips allocate-v4 --shared --app lyricstage-spa
  ```

  Volume 名必须是 `lyricstage_data`、区域必须是 `sin`、只建一个。1 GB 起步（健康检查在剩余不足 15% 时会提醒，用 `fly volumes extend <卷 ID> --size 3 --app lyricstage-spa` 扩到 3 GB）。两个 IP 都是免费的（**不要**分配独立 IPv4，那个每月 2 美元）；漏了也没关系，首次部署会自动补上。有多个组织时 `apps create` 加 `--org personal`。

- [ ] **3. 生成部署 Token，填到 GitHub。**

  ```bash
  fly tokens create deploy --app lyricstage-spa --expiry 8760h
  ```

  复制输出的**整行**（以 `FlyV1 ` 开头，空格也要），打开 GitHub 仓库 **Settings → Secrets and variables → Actions**：
  - **Secrets** 标签 → **New repository secret** → Name 填 `FLY_API_TOKEN`，Secret 粘贴整行 → **Add secret**。
  - **Variables** 标签 → **New repository variable** → Name 填 `FLY_APP`，Value 填应用名（如 `lyricstage-spa`）→ **Add variable**。

  这个 Token 只能管理这一个应用，一年后过期（到期重复本步）。不要把它发给任何人或贴进 issue。

- [ ] **4. （可选，只为将来的邀请码模式）在 Fly 设置所有者的 Gemini Key 与邀请码。** 默认 byok 模式完全不用所有者 Key，可以跳过。要设置时用 `import --stage`，Key 不会留在 shell 历史里，也不会立刻重启机器：

  ```bash
  fly secrets import --stage --app lyricstage-spa
  ```

  回车后粘贴两行，再按 Ctrl-D：

  ```
  GEMINI_API_KEY=你的 Gemini Key
  ACCESS_CODES=me:一串足够长的随机字符,friend:另一串随机字符
  ```

  Key 只存在 Fly Secrets 里，仓库、流水线与日志都读不到。**在额度保护验收（第 8 步）通过之前不要开启 invite / hybrid**——流水线也会拦住：没有 `OWNER_KEY_APPROVED=true` 时拒绝部署这两种模式。

- [ ] **5. 开启分支保护，让 CI 红灯真正阻止合并。** GitHub 仓库 **Settings → Rules → Rulesets → New ruleset → New branch ruleset**：
  - Ruleset name 填 `main`，**Enforcement status** 选 **Active**；
  - **Target branches → Add target → Include default branch**；
  - 勾选 **Require a pull request before merging**；
  - 勾选 **Require status checks to pass** → **Add checks** → 搜索并选中 **`build-test`**（来源 GitHub Actions）；建议同时勾选 **Require branches to be up to date before merging**；
  - **Bypass list** 留空（否则管理员仍可绕过）→ 页面底部 **Create**。

  用经典规则也可以：**Settings → Branches → Add classic branch protection rule** → Branch name pattern 填 `main` → 勾选 **Require a pull request before merging**、**Require status checks to pass before merging** 并在搜索框选 **`build-test`**、**Do not allow bypassing the above settings** → **Create**。

- [ ] **6. 确认 Actions 可以运行。** **Settings → Actions → General**：Actions permissions 选 **Allow all actions and reusable workflows**（或至少允许 `oven-sh/setup-bun`、`superfly/flyctl-actions`）；Workflow permissions 保持默认的 **Read repository contents** 即可。

- [ ] **7. 用一次真实合并验证。** 合并一个 CI 通过的 PR（比如本次迁移的 PR）→ 打开 **Actions → CI/CD** 对应的运行：`build-test` 通过 → `deploy` 自动开始 → Summary 显示“✅ 已上线”、live demo 地址 `https://<应用名>.fly.dev` 和 commit → 打开地址确认首页正常、`/api/health` 里的 `commit` 等于合并后的提交。

- [ ] **8. 回滚演练（验收要求实测一次）。** **Actions → CI/CD → Run workflow** → Branch 选 `main` → 勾选 **simulate_health_failure** → **Run workflow**。预期：新版本（commit 记为 `<提交>-rollback-drill`）上线 → 健康检查故意失败 → 自动回滚 → 运行变红，Summary 显示“↩️ 已自动回滚”，`/api/health` 的 commit 回到演练前的值。

- [ ] **9. 额度保护验收。** 每次部署的健康检查已经自动验证“无凭证 / 无效邀请码调用 AI 必须被拒绝”。你再在浏览器无痕窗口打开 live demo，不填任何 Key 点「生成歌词视频」，应弹出「AI 访问」并说明原因。若之后要开放邀请码模式：仓库 Variables 加 `ACCESS_MODE=invite`（或 `hybrid`）和 `OWNER_KEY_APPROVED=true` → 再 Run workflow 一次；部署后检查会验证无效邀请码被拒（403），不通过则自动回滚到 byok 版本。

- [ ] **10.（建议）** 在 live demo 上生成一个真实分享，把它的 ID 填进仓库 Variables `HEALTH_SHARE_ID`，以后每次部署和回滚都会检查这条链接能打开；把 live demo 地址填到仓库 About 的 Website。没有真实分享时，可以先填第一次部署自动生成的 `qQ-gWNTQ`。

之后每次合并进 main 都会自动部署。注意：清单第 3 步完成前合并的 PR，`deploy` 会以“部署未配置”失败（线上不受影响），完成后在 Actions 里重新运行即可。

### 仓库 Variables（全部可选，除 `FLY_APP` 外）

| Variable | 作用 |
| --- | --- |
| `FLY_APP` | **必填**。Fly 应用名 |
| `APP_URL` | 对外地址（默认 `https://<FLY_APP>.fly.dev`；绑定自定义域名后再填） |
| `ACCESS_MODE` | `byok`（默认）/ `invite` / `hybrid` |
| `OWNER_KEY_APPROVED` | 额度保护验收通过后设为 `true`，才允许部署 invite / hybrid |
| `HEALTH_SHARE_ID` | 一个已有分享 ID，每次部署与回滚后检查它能打开 |
| `AI_DISABLED`、`AI_RATE_LIMIT_PER_IP_PER_HOUR`、`AI_DAILY_LIMIT_PER_CODE`、`AI_DAILY_BUDGET_CALLS`、`AI_DAILY_BUDGET_TOKENS`、`MAX_AUDIO_MB`、`MAX_AUDIO_MINUTES`、`SHARE_MAX_MB`、`SUNO_RATE_LIMIT_PER_IP_PER_HOUR`、`SHARE_RATE_LIMIT_PER_IP_PER_HOUR`、`UPLOAD_CHUNKS_PER_IP_PER_HOUR`、`IDLE_SHUTDOWN_MINUTES`、`MAX_VIDEO_UPLOAD_MB`、`SHARE_VIDEO_MAX_MB`、`SHARE_VIDEO_MAX_COUNT`、`VIDEO_TRANSCODE_ENABLED`、`VIDEO_URL_IMPORT_ENABLED`、`VIDEO_URL_IMPORT_DAILY_MB`、`VIDEO_URL_MAX_MINUTES`、`VIDEO_URL_IMPORT_PER_IP_PER_HOUR`、`GEMINI_MODEL_PRIMARY`、`GEMINI_MODEL_SECONDARY`、`GEMINI_MODEL_FALLBACK`、`GEMINI_MODEL_TRANSCRIBE`、`CLAUDE_MODEL_TRANSLATE`、`OPENAI_MODEL_TRANSLATE` | 设置了才传给应用，覆盖默认值（含义见「环境变量」） |

改了 Variables 之后，在 **Actions → CI/CD → Run workflow**（选 main）重新部署一次才生效。

### 回滚与紧急操作

- **自动**：部署后任一检查失败，流水线自动回滚（见上）。
- **手动回到某个旧版本**：在 GitHub 上 revert 有问题的 PR 并合并，流水线会部署 revert 后的版本（同样带检查与回滚）。也可以在仓库根目录直接用 flyctl——镜像标签就是提交号：

  ```bash
  fly deploy --app lyricstage-spa --image registry.fly.io/lyricstage-spa:git-<完整提交号> --rollback --ha=false --yes
  ```

- **立刻停止使用所有者 Key**（邀请码模式下额度异常时）：

  ```bash
  fly secrets unset GEMINI_API_KEY --app lyricstage-spa
  ```

  机器会立即重启，邀请码通道随即不可用（返回明确的中文提示），访客自带 Key 不受影响。
- **看日志**：`fly logs --app lyricstage-spa`（单行 JSON，不含 Key、邀请码、歌词）。
- 分享数据在 Volume 里，与版本无关，部署和回滚都不影响已有分享。

### 费用（2026-12-18 按 Fly.io 官方价目估算，详见 MIGRATION.md §10.4）

| 情形 | 每月 |
| --- | --- |
| 最坏情况：Machine 24 小时不停（shared-cpu-1x / 1 GB，sin $8.50）+ 1 GB Volume（$0.15）+ 出站 10 GB（亚太 $0.04/GB） | **约 $9.05** |
| 预期（demo 访问稀疏，空闲 15 分钟自动停机，每天平均开机约 6 小时）+ 1 GB Volume + 出站 5 GB | **约 $2.6** |

总成本按要求控制在每月 $10 以内：机器 + 1 GB Volume 封顶约 $8.65，只有出站流量超过约 33 GB / 月才会超限（Volume 扩到 3 GB 且写满时，加上快照封顶约 $9.35，出站超过约 16 GB 就会超限，所以建议先用 1 GB）。超限风险与应对见 MIGRATION.md §10.4。视频背景「从链接导入」每次导入多一次出站下载，由 `VIDEO_URL_IMPORT_DAILY_MB`（默认 500 MB / 天）封顶，最多再加约 $0.62 / 月，最坏情况合计约 $9.67（MIGRATION.md §14.4）。`byok` 模式下 Gemini 费用由访客承担。

## 目录

见 [CLAUDE.md](CLAUDE.md#目录)。`fly.toml` 为 Fly 部署配置，`deploy/` 为部署、健康检查与容器入口脚本，`docs/reference/aistudio/` 为迁移前 AI Studio 对话中的参考截图（不参与构建）。
