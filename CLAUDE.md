# CLAUDE.md — 词韵 LyricStage 开发约定

本仓库（Anna-SAP/LyricStage_SPA）是 LyricStage 的**唯一事实源**。源仓库 Anna-SAP/LyricStage 只读留档，
不要再回 Google AI Studio 或源仓库编辑。迁移基线与逐项决策见 [MIGRATION.md](MIGRATION.md)。

- 迁移基线：源仓库 `main` 提交 `89d27dc7d8d8b710456dc3aa584c2d3c3b69f01e`（完整历史已原样迁入本仓库 `main`）
- 仓库名带 SPA 不代表纯静态：Suno 链接解析、分享链接、API Key 保护都需要服务端，**全栈架构保留**。

## 架构

```
浏览器 (React 19 + Vite 8 + Tailwind 4)
  ├─ 上传/预览/微调/轮播/视频背景（播放列表）/双语显示/渲染/视频导出 —— 全部在浏览器内完成（Canvas + WebCodecs + mp4-muxer + mediabunny + lamejs），不耗 AI token
  └─ fetch /api/*
Express 服务端 (server.ts，Node 22)
  ├─ AI：只在服务端调用。@google/genai（对齐 / 自动听写 / 翻译，Gemini 模型池）；翻译另可用访客自带 Key 的 @anthropic-ai/sdk、openai
  ├─ Suno 分享链接解析与音频下载（含解密、可选 ffmpeg 转码）
  ├─ 分享数据持久化（DATA_DIR/shares/<id>/{meta.json,audio.bin}，视频背景的分享另有 video-<n>.bin，每条视频一个；播放列表之前的旧分享是单个 video.bin）
  ├─ 视频背景：分片上传（仅分享 / 转码时）、浏览器播不了的格式用 ffmpeg 转成 MP4
  ├─ 视频背景「从链接导入」：yt-dlp 把视频网站页面 / 视频直链下载成临时视频（出站连接全部经本机防护代理）
  └─ 临时音频 / 临时视频（TEMP_DIR，6 小时自动清理）
```

### 目录

| 路径 | 内容 |
| --- | --- |
| `server.ts` | 服务端入口：路由、Gemini 调用与兜底链、Suno 解析、分享存储 |
| `server/` | 服务端模块：配置、访问控制与限流、熔断账本、安全日志（迁移后新增）；`modelPool.ts` 是 429 容错（按 Key + 模型冷却、降级 / 换引擎顺序、退避、全部被限时的文案）；`upstreamErrors.ts` 把三家的错误归类（哪一项限额、多久恢复）；`translateEngines.ts` 是翻译用的 Claude / OpenAI；`alignStream.ts` 是流式对齐的纯逻辑（边收模型的回答边数已返回的句子，得到对齐进度）；`backgroundVideo.ts` 是视频转码的纯计算（码率预算、ffmpeg 参数）；`videoUrlImport.ts` 是视频背景从链接导入（yt-dlp 的参数、输出解析、失败归类、每日流量账本、整个导入流程）；`egressGuard.ts` 是它的出站防护代理（只放行公网地址） |
| `src/core/` | 纯逻辑（歌词解析、对齐、均衡换行、双语翻译分批、轮播、背景构图、画面裁切（`sourceCrop.ts`）、歌词颜色色板、视频背景的时间映射 / 音量 / 分享白名单、视频播放列表（`backgroundVideoPlaylist.ts`：歌曲时间 → 第几条第几秒、两个播放槽的分配、列表增删排序、总时长与循环说明、分享额度、按条混音）、视频链接校验、Suno 解析、本次 AI 调用实际用了哪个模型（`aiRun.ts`：类型与提示文案）、对齐进度（`alignProgress.ts`：服务端阶段文案、阶段归类、只增不减的百分比、界面文案）），**前后端共用**，不得引用浏览器全局对象 |
| `src/renderer/` | Canvas 歌词视频渲染器：预览、分享页与导出共用同一渲染器；`frameLoop.ts` 是预览的逐帧重画循环 |
| `src/export/` | 浏览器端视频/MP3 导出（整首或只导出一段，时段的换算在 `src/core/exportRange.ts`） |
| `src/video/` | 视频背景的浏览器端工具：会话内文件登记表（`videoId` → Blob / 分享地址）、探测（时长 / 尺寸 / 首帧 / 是否有音轨）、播放列表播放器（`videoPlaylistPlayer.ts`：两个 `<video>`，当前条 + 预载下一条）、导出取帧、原音解码与混音、给没有 seek 索引的 WebM 补索引（`webmIndex.ts`） |
| `src/components/` | React 组件 |
| `src/api/` | 前端调用服务端的封装（`aiAccess.ts`：AI 访问凭证、翻译引擎选择、`aiFetch`；`aiQueue.ts`：AI 串行队列与限流倒计时重试；`alignApi.ts`：提交对齐任务并轮询；`alignWithReuse.ts`：对齐的入口，先查保存的结果，没有才调用模型；`aiRunLog.ts`：最近的 AI 调用） |
| `src/storage/` | 浏览器本地存储：`alignmentStore.ts` 把对齐结果存进 IndexedDB |
| `src/hooks/` · `src/audio/` · `src/types/` | React hooks、音频工具与示例歌曲、类型 |
| `test/fixtures/` | 测试夹具（歌词样例；`fake-yt-dlp.mjs` 是不联网的假 yt-dlp，链接导入的测试用它；`video/` 是画着时间码的背景视频，导出的端到端测试用它） |
| `Dockerfile` · `fly.toml` · `deploy/` | 生产镜像（含 ffmpeg 与固定版本的 yt-dlp）；Fly.io 部署配置；容器入口（Volume 权限）、部署与自动回滚（`fly-deploy.sh`）、部署后健康检查、测试分享脚本 |
| `.github/workflows/ci-cd.yml` | CI（job `build-test`）与部署到 Fly.io（job `deploy`） |
| `docs/reference/aistudio/` | 迁移前 AI Studio 对话中的参考截图（不参与构建） |

### 服务端接口

| 方法 | 路径 | 说明 | AI |
| --- | --- | --- | --- |
| GET | `/api/health` | 健康检查（含版本与 commit；`?deep=1` 额外检查数据目录与临时目录可写，不可写返回 503） | 否 |
| GET | `/api/config` | 前端读取访问模式与各项上限（迁移后新增） | 否 |
| POST | `/api/upload-audio/chunk` | 分片上传音频（每片 512 KB base64） | 否 |
| GET | `/api/temp-audio/:id` | 读取临时音频（支持 Range） | 否 |
| POST | `/api/upload-video/chunk` | 分片上传视频背景（每片 1 MB base64，必须按序）；只在生成分享链接或需要服务器转码时调用 | 否 |
| GET | `/api/temp-video/:id` | 读取临时视频（支持 Range） | 否 |
| POST | `/api/video/transcode` | 把已上传的临时视频转成 MP4（H.264 + AAC，体积压到分享上限内），返回 `jobId`；全站同时只转一个。可选 `targetBytes`：压到更小（播放列表里每条视频按时长分摊分享总上限），服务端不会让它超过分享总上限 | 否 |
| GET | `/api/video/transcode/:jobId` | 轮询转码任务（进度、结果的 `serverVideoId`） | 否 |
| POST | `/api/video/import-url` | 视频背景从链接导入：`{ url }`（视频网站页面或视频直链）→ `jobId`；服务器用 yt-dlp 下载成临时视频。全站同时只下载一个，不与转码同时进行 | 否 |
| GET | `/api/video/import-url/:jobId` | 轮询导入任务（阶段、进度、结果的 `serverVideoId` / `serverVideoUrl` / `fileName`） | 否 |
| DELETE | `/api/video/import-url/:jobId` | 取消进行中的导入 | 否 |
| POST | `/api/import-suno` | 解析 Suno 分享链接并下载音频/封面 | 否 |
| POST | `/api/align/start` | 发起异步对齐任务（有歌词：对齐；无歌词：先听写再对齐）。幂等：同一凭证 + 同一音频内容 + 同一歌词的任务进行中、或已完成但结果没被取走时，返回同一个 `jobId`（`reused: true`），不再调用模型、不再扣额度 | 是 |
| GET | `/api/align/status/:jobId` | 轮询对齐任务；`stage` 是阶段文案，`phase`（`prepare` / `transcribe` / `align`）是任务走到哪一步（进度条据此显示阶段），`progress`（0–0.99）是对齐这一步已返回的句子占比——只在对齐的模型开始返回之后才有，准备音频、听写、等限流恢复时没有，`waitedMs` 是等限流恢复累计花的时间（前端据此顺延超时），`result.aiRuns` 是听写 / 对齐实际用的模型与降级经过 | 否 |
| POST | `/api/align` | 同步对齐兜底接口 | 是 |
| POST | `/api/translate-lyrics` | AI 翻译一批歌词（按 lineIndex 对位）；可选 `songTitle` + `translateTitle` 一并翻译歌名，响应带 `titleTranslation`（旧客户端不带这两个字段时行为不变）。引擎由请求头决定（`X-Translate-Engine` + 各家 Key），实际用的引擎 / 模型在响应头 `X-AI-Run` 里；全部被限时返回 429 + `retryAfterSec` | 是 |
| POST | `/api/shares` | 生成分享（视频背景时带 `serverVideoIds`——与 `customBackground.videos` 按位置一一对应的临时视频 id，服务端逐条另存为 `video-<n>.bin`；旧客户端的单个 `serverVideoId` 仍然接受） | 否 |
| GET | `/api/shares/:id` | 读取分享数据（视频背景的分享多出 `videoUrls`——与返回的 `customBackground.videos` 按位置一一对应，以及 `videoUrl` = 第一条） | 否 |
| GET | `/api/shares/:id/audio` | 读取分享音频（支持 Range） | 否 |
| GET | `/api/shares/:id/video/:index` | 读取分享里第 `index` 条背景视频（`video-<index>.bin`，支持 Range） | 否 |
| GET | `/api/shares/:id/video` | 单个视频的旧路径（= 第 0 条；播放列表之前的分享一直用它，支持 Range） | 否 |

分享链接格式固定为 `/?share=<id>`，`id` 匹配 `^[A-Za-z0-9_-]{6,32}$`。**不得改变此格式与 meta.json 字段含义**，新字段只能追加且必须对旧数据有默认值。

## 模型分工（不得擅自更换）

| 功能 | 主模型 | 兜底 | 备注 |
| --- | --- | --- | --- |
| 有歌词对齐 + 情绪/视觉方向分析（同一次调用） | `gemini-4-hydrogen`（thinking low） | `gemini-helium`（low）→ `gemini-3.5-flash-lite`（minimal） | 503 时的重试序列：hydrogen(0ms) → flash-lite(1200ms) → flash-lite(3000ms) → hydrogen(4500ms) → helium |
| 无歌词自动听写 | `gemini-3.5-transcribe` | `gemini-4-hydrogen`（medium）→ `gemini-helium`（medium）→ `gemini-3.5-flash-lite`（minimal） | 任何错误都换下一个；模型明确说没有人声则立即结束。听写后再走上面的对齐；对齐失败时识别出的歌词在内存里留 30 分钟，重试不再重复听写 |
| AI 翻译 | `gemini-4-hydrogen`（low） | `gemini-helium`（low）→ `gemini-3.5-flash-lite`（minimal）→ 其他已填 Key 的引擎 | 503 时的重试序列：hydrogen(0) → flash-lite(900) → hydrogen(2500) → helium；结构化 JSON 按 lineIndex 对位 |
| AI 翻译（访客自带 Key，可选） | Claude：`claude-opus-5-6`（effort low）；OpenAI：`gpt-6.2-sol`（effort low） | — | 首选引擎在「AI 访问」里选，默认 Gemini；首选被限时按 Gemini → Claude → OpenAI 的顺序换到已填 Key 的引擎 |

- **429 容错**（`server/modelPool.ts`，三条链路共用）：被限流（429）或模型不存在（404）→ 立刻换池内下一个，不等待；全部被限 → 指数退避（`AI_RETRY_BASE_MS` 起，逐次翻倍，供应商给了更长的恢复时间时以它为准），最多再试 3 轮；对齐 / 听写累计最多等 `AI_RETRY_MAX_WAIT_SECONDS`，翻译在服务器里最多等 30 秒、更久的由浏览器倒计时后重试（最多 2 次）。每日配额、余额这类等不回来的限流不等，直接报错并写明恢复时间。Gemini 的余额 / 消费上限（预付余额用尽是 **HTTP 402**，消费上限是 429）整把 Key 共用：一个模型报了就跳过同家其余模型，不再逐个去试（翻译直接换引擎），文案写明是谁的 Key、哪一种上限、去哪里处理。
- 冷却按「Key 指纹 + 引擎 + 模型」分别计：每日配额 / 404 冷却 10 分钟，余额 / 消费上限按「Key 指纹 + 引擎」冷却 1 分钟（充值后很快能再用），每分钟限流按供应商给的时间（没给则 8 秒起翻倍、最多 60 秒），冷却期内不向该模型发请求。
- **SDK 自带的重试必须关掉**（Gemini Interactions 与 Claude / OpenAI 都传 `maxRetries: 0`）：否则一批翻译会在背后放大成最多 15 次请求，自己把每分钟配额打爆。新增 AI 调用时同样处理，重试只由模型池决定。
- 对齐 / 听写要听音频，**只能留在 Gemini 家族内**，不得切到 Claude / OpenAI。
- 浏览器端所有 AI 请求都经 `aiQueue`（同一时间只有一个；对齐占住整个任务期间）；新增的 AI 调用也要走它。
- 实际用的模型与降级经过用 `AiRunInfo` 带回前端（界面提示、控制台 `[LyricStage AI]`、「AI 访问」里的「最近的 AI 调用」），不进项目与分享数据。
- 模型名可由环境变量覆盖（`GEMINI_MODEL_PRIMARY` / `GEMINI_MODEL_SECONDARY` / `GEMINI_MODEL_FALLBACK` / `GEMINI_MODEL_TRANSCRIBE` / `CLAUDE_MODEL_TRANSLATE` / `OPENAI_MODEL_TRANSLATE`），默认值必须保持上表。
- **如认为必须换模型，停下来向仓库所有者汇报理由，不得自行更换。**
- Suno 解析、轮播、双语显示、渲染与视频导出不耗 AI token。

## 数据存储

- 分享：`$DATA_DIR/shares/<id>/meta.json` + `audio.bin`；背景是视频的分享另有 `video-0.bin`、`video-1.bin`…（每条视频一个，序号 = 播放列表里的位置；meta 里追加 `videoMimeTypes` 数组）。改成播放列表之前的视频分享是单个 `video.bin` + `videoMimeType`，**读取端必须一直认它**（它就是第 0 条）。生产环境 `DATA_DIR=/app/.data`，挂载 Fly Volume `lyricstage_data`（目录结构与原版 `.data` 相同），重新部署、停机唤醒不得清空。
- 临时音频与临时视频：`$TEMP_DIR`（默认 `$DATA_DIR/temp`），6 小时清理；分片残留 1 小时清理。视频只在生成分享链接或需要服务器转码时才上传，预览与导出用浏览器里的本地文件。从链接导入的视频也先落在这里（下载用的工作目录 `ds_url_<jobId>/` 用完即删），浏览器取回后同样只用本地那一份。
- 视频背景文件本身不进项目数据：项目里每条视频只有一个 `videoId`，文件登记在 `src/video/backgroundVideoStore.ts`（内存，刷新即失效，与项目本身一致）。
- 用量账本（熔断计数）：`$DATA_DIR/state/`；链接导入的每日流量账本也在这里（`video-url-import.json`）。
- 对齐结果：存在访客自己浏览器的 IndexedDB（库 `lyricstage`、表 `alignments`），**不上传、不落服务器磁盘**——站点没有账号，存在服务器就得解决“谁能读到谁的歌词”，还要占 Volume。
  - 对齐一律走 `src/api/alignWithReuse.ts` 的 `alignWithReuse`：同一段音频内容 + 同一份歌词内容有保存的结果就直接用（不需要凭证、不上传音频、不调用模型）；没有才调用，成功后保存。不得绕开它直接调 `requestAlignment`。
  - “同一份”的判定集中在 `src/core/savedAlignment.ts`（`describeLyricsIdentity`）：文件名、换行符、空行、多余空格、译文、导出 TXT 的歌名标注行不算变化；演唱文字、标点、段落标注变了就重新对齐。
  - 存的是模型返回的结果（含情绪 / 视觉分析、听写出的歌词）+ 用户的时间轴微调（`timingEdits`），行号与字号存成序号。存储格式不兼容时升 `SAVED_ALIGNMENT_VERSION`（旧记录当作没有，不删除）；**换模型、改提示词不升版本**，要不要花 tokens 重新对齐由用户点「重新对齐」决定。降级到其他模型得到的结果同样保存，界面写明是哪个模型。
  - 有时间的句子不到一半的残缺结果不保存；存储不可用时照常对齐并提示没能保存，不得因此挡住对齐。不自动删除已保存的结果。
  - 见 `src/core/savedAlignment.test.ts`、`src/api/alignWithReuse.test.ts`、`test/e2e/savedAlignment.e2e.ts`（真实 Chrome，关掉重开后零调用）。
- 除此之外前端不持久保存项目数据（背景、颜色、译文等刷新即失效）；访客自带的 Key（Gemini / Claude / OpenAI）与邀请码只存在浏览器 sessionStorage（勾选“记住”时 localStorage）。

## 安全红线

- 真实 API Key **绝不**进入仓库、前端产物、日志、截图或 CI 日志。密钥只放部署平台 Secrets。
- 访客自带 Key（BYOK，三家同等对待）只随单次请求经服务端转发：不落盘、不写日志、不放进对齐任务状态。Claude / OpenAI 的 Key 只随翻译请求发送。
- 默认配置不得允许匿名访客无限制消耗所有者的 Key（默认 `ACCESS_MODE=byok`）。
- 日志只记录：功能、引擎、模型、成功/兜底/失败类别、限额类别（哪一项配额、供应商给的恢复秒数）、用量类别（owner/byok）、耗时、token 数。**不记录** Key、邀请码、歌词全文、音频内容、模型原始输出。

## 常用命令（bun 为准，npm 亦可）

```bash
bun install --frozen-lockfile   # 安装（锁定 bun.lock）
bun run dev                     # 本地开发：Express + Vite 中间件（HMR），http://localhost:3000
bun run typecheck               # 类型检查（tsc --noEmit）
bun run test                    # 全部测试（node:test + tsx）
bun run test:e2e                # 浏览器端到端测试（先 build；要有 Chrome，可用 CHROME_PATH 指定）
bun run build                   # 构建前端 dist/ + 服务端 dist-server/server.mjs
bun run start                   # 生产启动（NODE_ENV=production，服务 dist/）
```

## 改动约定

- 不从零重写，不改变现有视觉与交互，除非为解除 AI Studio 依赖、保护 API 额度或完成竖屏修复所必需。
- 均衡换行算法：示例行 “A blue rim, chipped where you used to drink” 不得把 `drink` 单独留在末行；逐字高亮顺序与时机不得改变（见 `src/core/lyricLineLayout.test.ts`）。
- 双语：逐字对齐只针对原文；译文副行跟随同一时间轴；AI 翻译只补缺失、按行号对位、不覆盖已有译文、不重置已对齐时间轴。
- 歌名是双语数据的一部分：`title`（原文）+ `titleTranslation`（译文，可选；项目与分享 meta.json 里都是追加字段，缺省 = 仅原文）。显示规则集中在 `src/core/songTitle.ts` 的 `resolveTitleDisplay`，左上角小标题与片头 / 片尾大标题都走它（双语 = 原文 + 小一号译文；仅译文无译文时回退原文）。批量 AI 翻译（含「重新翻译全部」）随第一批一并翻译歌名但**不覆盖已有歌名译文**，只有「重译歌名」入口才替换；歌名译文缺失 / 无效不得让歌词行翻译失败。分享数据两端都是字段白名单（前端 `src/core/sharePayload.ts` 的 `buildSharePayload`、服务端 `/api/shares` 写 meta 处），新增随分享保存的字段两处都要加。「下载双语歌词 TXT」首行是 `[歌名：原文 / 译文]` 标注行（`formatBilingualTxtDownload`；写成方括号标注是为了再次上传时不被当成歌词对齐），项目里的 `rawLyrics` 不带这一行（见 `src/core/bilingualTranslate.test.ts`、`src/renderer/titleDisplay.test.ts`）。
- 预览、分享、导出必须走同一渲染器，三处一致。
- 导出时段与 MP3 开关（导出窗口里的选择，只在页面内存里，不进项目与分享数据；同一首作品反复打开窗口时保留，换作品回到默认“完整时长 + 带 MP3”）：时段的解析、钳制、校验、成片时间 ↔ 歌曲时间、取样范围、文件名后缀都是 `src/core/exportRange.ts` 里的纯函数，弹窗、逐帧 MP4、实时录制、MP3 四处都用它，不得各算各的。时段是歌曲的绝对时间，`null` = 完整时长：**画面、声波能量、背景图片与视频播放列表一律按歌曲绝对时间取，只有写进文件的时间戳从 0 开始**；视频原音先按整首歌混好再截取。只有从 0 开始的成片第一帧才画封面。片段的 MP3 从解码后的音轨截取再编码（完整时长且原文件是 MP3 时仍直接用原文件）。实时录制从歌曲中间开始时，要等背景视频真的跳到那一帧才开录。见 `src/core/exportRange.test.ts`、`test/e2e/exportRange.e2e.ts`（真实 Chrome 导出后读回时间码），MIGRATION.md §22。
- 对齐进度条（生成按钮下方，`src/components/AlignProgressBar.tsx`）：阶段、百分比与文案都是 `src/core/alignProgress.ts` 里的纯函数。**百分比只增不减**（降级重试、音频过期后重新上传都不会让它倒退；新一次尝试的进度还没追上已显示的数字时改成不确定态）。只有拿得到真实进度的阶段才显示数字：上传音频（已传分片 / 总分片）与逐字对齐（模型已返回的句子数 / 总句数，见下一条）；准备音频、听写、对齐的模型还没开始返回时给不出进度，一律是不确定态（滚动条纹 + 已用时，不显示数字），**不得按已用时间估一个百分比出来**。进度超过 30 秒没有前进时补一句说明；没做完不显示 100%，到 100% 后停一下才进结果页；失败时进度条留在原处变红、带着原有的错误文案，可直接重试。服务端对齐任务的阶段文案只用 `ALIGN_SERVER_STAGE` 里的常量（新增阶段要同时加进 `classifyServerStage`），任务的 `phase` 由服务端在每次换阶段时记下——浏览器每秒才查一次，单看“已自动改用某模型”这类文案分不清是在听写还是对齐。见 `src/core/alignProgress.test.ts`、`test/e2e/alignProgress.e2e.ts`，MIGRATION.md §24。
- 流式对齐（`server/alignStream.ts`，MIGRATION.md §25）：异步对齐任务的模型调用用 `generateContentStream`——**请求内容（模型、提示词、thinking、JSON schema）与一次性返回时完全相同**，只是边生成边收；收完拼出的文本照原来的方式解析。进度 = 已经开始输出的 `lineIndex` 个数 − 1，再除以总句数，上限 0.99；每次新的尝试（重试、换模型）从头算，中途失败就清掉。流里的错误带状态码的（429 / 503…）原样交给模型池，换模型 / 重试 / 冷却规则不变；连接中途断开不自动重发（与一次性返回时一样），报一句看得懂的话。只有对齐这一次调用是流式的：听写、翻译、同步兜底接口 `/api/align` 都不是。`ALIGN_STREAM_PROGRESS=false` 可整个关掉（回到一次性返回，对齐阶段只有条纹）。不得为了进度去改提示词或输出结构；不解析、不记录流里的内容。见 `server/alignStream.test.ts` 与集成测试里的 streamed 用例。
- 逐帧导出必须跟着编码器的速度走：放进下一帧之前先过 `waitForEncoderQueue`（`src/export/encoderQueue.ts`，最多 16 帧排队），收尾用 `flushEncoder`。不得去掉——每个排队的帧占着整幅没压缩的画面，不等的话 2:10 的歌会在内存里堆出约 14 GB，整首导出停在「正在封装」。编码器 60 秒没有任何进展就放弃它，退回实时录制。见 `src/export/encoderQueue.test.ts`，MIGRATION.md §23。
- 中央歌名卡与情绪标签的显示控制（都是项目与分享 meta.json 的追加字段，缺省 = 改动前的画面）：`moodLabel`（用户手动改过的情绪标签；缺省 = 没改过，用 AI 的 `analysis.moodLabelZh`；空字符串 = 清空隐藏）、`showMoodLabel`（缺省 true）、`showTitleCard`（缺省 true；关掉后片头 / 间奏 / 片尾不画大标题、歌名译文、情绪标签、倒计时与圆环，左上角小标题不受影响）、`titleCardPosition`（`top` / `center` / `bottom`，缺省 `center`）。取值与排版集中在 `src/core/titleCard.ts`（`resolveMoodLabel`、`computeTitleCardLayout`），页面信息行与渲染器都走它；三档只平移卡片锚点，卡片内部间距不变。手动编辑不改 `analysis`；同一音频重新对齐时只保留用户改过 / 关掉的情绪标签（`carryOverMoodLabelControls`），没改过的照常用新生成的（见 `src/core/titleCard.test.ts`、`src/renderer/titleDisplay.test.ts`）。
- 歌词颜色（`lyricColor`，项目与分享 meta.json 的追加字段；缺省 / 不认识的值 = 没选过，字色仍由视觉风格与背景自动决定，画面与改动前逐项相同）：值是预设色板里的 id，不存 RGB。色板、id 校验与四档墨色的换算集中在 `src/core/lyricColor.ts`：选了颜色后 `inkActive` / `inkPast` / `inkFuture` / `inkSecondary` 是同一种颜色的四档浓淡（已唱 / 未唱、当前行 / 相邻行仍靠浓淡区分），歌词、歌名卡、左上角小标题与情绪标签一起换色；背景、声波条与强调色不动。渲染器在画完背景之后调用 `applyLyricColor`，不得在别处单独给歌词上色。**已发布的色板 id 不得改名或删除**（旧分享靠它还原颜色），新颜色只能追加；改色板后 `src/core/lyricColor.test.ts` 的覆盖范围（每档灰底都选得到对比度 ≥ 4.5 的颜色）与层次断言必须仍然通过。分享两端都走 `readLyricColor`（见 `src/renderer/lyricColor.test.ts` 与集成测试里的 lyric colour 用例）。
- 背景构图（阶段二）：每张背景图的 `focalX` / `focalY`（0–1，缺省 0.5）与 `fit`（`cover` / `contain_blur` / `contain_solid`，缺省 `cover`）存在 `customBackground.images[]` 里；缺字段必须等同原版居中裁切（见 `src/renderer/backgroundLayers.test.ts` 的基线对照测试）。转场的平移 / 缩放 / 透明度作用于整个图层，不得绕开 `drawBackgroundImageLayer` 单独画图。背景面板构图区的「前一张 / 后一张」（含键盘 ← / →，到头不循环）只切换当前调整的是哪一张，不读写背景数据，边界与按键归属判断在 `src/core/backgroundImageNav.ts`；图片超过 12 张时顶部缩略图列表限高并在自身内部滚动，选中项只在列表内滚入可视区，不带动整页（见 `src/core/backgroundImageNav.test.ts`）。
- 视频背景（`customBackground.type === 'video'`，项目与分享 meta.json 的追加类型；旧数据没有，不受影响）是一个**播放列表**，参照图片轮播的 `images` 数组：
  - 数据：`customBackground.videos[]`（按播放顺序），每一条有自己的 `id`（列表内的身份，选中 / 排序 / 删除用）、`videoId`（会话内的文件句柄）、时长 / 尺寸 / 体积 / 首帧小图，以及**逐条**的设置：`audioMode`（`mute` 去除原音，缺省；`keep` 保留原音）、`audioReductionPercent`（0–100，0 = 原视频音量，100 = 完全消音；增益 = 1 − 百分比 / 100）、`focalX` / `focalY` / `fit`（与背景图同一套构图，缺省居中裁切铺满）、封面 `coverTimeSec` / `coverDataUrl`。`scrimOpacity` / `blurPx` 写在背景这一层，**全部视频共用**（与图片轮播一致：硬切时歌词的对比度不会跳）。取值与换算集中在 `src/core/backgroundVideo.ts`，面板、播放器、导出都走它。
  - 旧数据（改成播放列表之前的项目与分享）没有 `videos`，各项设置直接写在背景这一层：**一律经 `getBackgroundVideos` 读取**，它把旧数据当成只有一条的列表，显示与以前逐项相同（见基线对照测试）。不得在别处直接读 `customBackground.duration` / `.videoId` 这类旧字段；写回时用 `buildVideoBackground` / `patchBackgroundVideos`，只写列表形式。
  - 播放规则（预览、分享页、导出三处同一个函数 `mapSongTimeToVideoPlaylist`，seek 到任意时刻由它算出第几条第几秒）：按列表顺序依次播放，条与条之间直接硬切、不做转场；每一条自己不循环；列表总时长短于歌曲时整表从头循环（原音跟着循环），长于歌曲时在歌曲结束处截断。MV 长度始终由歌曲决定。只有一条时结果与原来的 `mapSongTimeToVideoTime` 逐位相同。
  - 跟随歌曲（预览、分享页、实时录制导出共用 `VideoPlaylistPlayer`）：歌曲是唯一时钟，画面怎么追由纯函数 `planVideoFollow` 决定——偏差 0.3 秒内微调速度（±8%）；超前就停下来等；落后但不到“这个文件实测的一次 seek 耗时”就加快播放（最多 +25%）；落后更多才 seek，并且跳到“跳完时歌曲会走到的位置”（`getVideoSeekLead`）。**不得改回“超过阈值就 seek 到当前时间”**：没有索引、关键帧稀疏的 WebM（Firefox 录的片段就是）和网络慢的分享页，一次 seek 比阈值还久，会一直 seek、一帧也画不出来，画面停在首帧小图。seek 期间用 seek 之前的那一帧顶着，不闪回首帧小图。预览的逐帧重画一律经 `src/renderer/frameLoop.ts` 的 `startFrameLoop`，不要自己排 `requestAnimationFrame`（多排一个就会漏掉停不下来的循环）。见 `src/video/videoPlaylistPlayer.test.ts`、`src/renderer/frameLoop.test.ts`、MIGRATION.md §20。
  - 浏览器录出来的 WebM（没有 Cues；Firefox 的 MediaRecorder 只能录成这种）在面板里添加时由 `addWebmSeekIndex` 补上索引与时长：不重新编码，音视频数据是原文件的切片，结构看不懂就原样使用。没有索引时 Firefox 每次 seek 都落到下一个关键帧，画面停在那里最长约 9 秒。服务器上已有一份的（从链接导入、转码结果）不改。见 `src/video/webmIndex.test.ts`。
  - 内存：多条视频不全部常驻解码。预览、分享页与实时录制只用两个 `<video>`（`src/video/videoPlaylistPlayer.ts`：当前条 + 预载的下一条，槽位分配是纯函数 `planVideoPlaylistSlots`）；逐帧导出同一时间最多开两个解码器（`createPlaylistFrameSource`）；原音一条一条解码、混完即释放。不得改成每条视频各开一个 `<video>` / 解码器。
  - 视频帧必须经 `renderLyricVideoFrame` 进入画面：调用方按列表位置给出 `backgroundVideoFrames[]`（没准备好的位置留空）与首帧小图 `backgroundVideoPosters[]`，**该画第几条由渲染器按歌曲时间自己决定**，再由 `drawImageBackground` / `drawBackgroundImageLayer` 按那一条的构图绘制，不得绕开渲染器单独画；这一条的帧未就绪时用它自己的首帧小图兜底，不会画成相邻条的画面。
  - 画面裁切（面板里「画面裁切」，逐条）：`crop = { x, y, width, height }`，以原画面宽高为 1 归一化（缺省 / 不合法 / 框住整个画面 = 不裁切，绘制调用与没有这个字段时逐项相同）。**裁切在构图之前**：先从原画面取出框选的那一块，再把它当作原画面交给三种填充方式、焦点、两种画幅，模糊填充的底图也只取这一块；框外的内容不得以任何方式出现。取景只在渲染器的 `drawBackgroundImageLayer` 里做一次（`resolveImageFraming` 带出 `crop`），视频帧、首帧小图、封面帧都是**完整画面**，不得在解码、截封面或上传时预先裁掉。焦点存的是在保留区域里的位置，改裁切一律经 `applySourceCrop`（把焦点换算到原画面里的同一处）。按画幅估算“还会被裁掉多少”时用裁切后的尺寸（`getCroppedSize`）；逐帧导出的解码尺寸按保留区域算（`getDecodeLongSide`），否则高清视频裁切后会发虚。框的移动 / 缩放 / 锁定比例都是 `src/core/sourceCrop.ts` 里的纯函数。背景图目前没有裁切入口。
  - 封面（面板里「视频封面」）：每条视频都可以选一帧（`coverTimeSec` + `coverDataUrl`，JPEG dataUrl，长边 ≤ 1280，长度 ≤ `MAX_VIDEO_COVER_CHARS`，两个字段成对；缺省 = 没选过）。**整个背景的封面取列表第一条的**（`getVideoBackgroundCover`），规则与单条视频时相同：它是歌词 MV 未播放时的画面，也是导出视频的第一帧，**只由渲染器决定何时画它**——歌曲时间还在开头（`isVideoCoverMoment`，短于 30 fps 的一帧）时用 `backgroundVideoCover` 代替视频帧，仍经 `drawImageBackground` 按第一条的构图 / 遮罩 / 虚化绘制，歌名卡等叠加内容照常；整表循环回到第一条时不再出现。其余各条的封面只是列表缩略图（把它排到第一位就生效）。读写与校验走 `readVideoCover` / `setVideoCover`，截帧在 `src/video/videoCover.ts`。同一段视频经服务器压缩后沿用封面。
  - 面板（`BackgroundVideoPanel`）：添加是**追加**（本地多选 / 逐条粘贴链接），不替换已有的；一次处理多个文件时逐个进行，单个失败只记在逐条的失败列表里，不影响其余。列表操作（追加、删除、排序、删除后选中谁、总时长与「循环 N 遍」）都是 `src/core/backgroundVideoPlaylist.ts` 里的纯函数。视频文件的释放集中在 `App.tsx`（比较前后两份 `videoId` 集合），面板与抽屉不得自己释放。
  - 导出时保留原音的各条在浏览器里逐条解码、重采样，按它在列表时间线上的位置（整表循环）混进歌曲音轨（`src/video/videoAudio.ts` + `mixPlaylistItemAudio` / `getVideoPlaylistSamplePlan`）；同步导出的 MP3 始终只有歌曲。
  - 分享：设置走白名单 `sanitizeVideoBackgroundForShare`（前端 `buildSharePayload` 与服务端 `/api/shares` 两处都用它；输出一律是列表形式，`videoId` 不随分享保存，封面只保留第一条的）；新增随分享保存的视频字段要加进这个函数。视频文件逐条上传，服务端按列表顺序存成 `video-<n>.bin`、按序号读取；某一条的文件丢失时读取端跳过那一条，全丢了才退回默认背景。
  - 上限（界面上明示，超限拒绝并提示）：条数 `SHARE_VIDEO_MAX_COUNT`（缺省 8，硬上限 `MAX_VIDEO_PLAYLIST_ITEMS` = 20；添加时与生成分享时都检查）；体积 `SHARE_VIDEO_MAX_MB` 是**一个分享里全部视频合计**的上限（缺省 30 MB，生成分享时前端预检 + 服务端 413；预览与导出不受合计体积限制）。合计超限时面板提供「由服务器压缩」：每条按时长占比分到一份体积（`getVideoShareBudgets`），超出份额的逐条转码（`targetBytes`）。**不得把 `SHARE_VIDEO_MAX_MB` 改成按单条计**——那会让单个分享占用的 Volume 成倍增加。
  - 服务端转码是后台任务：用 `activity.beginWork()` 登记，全站同时只转一个，并受磁盘余量保护（`VIDEO_DISK_RESERVE_MB`）。视频相关上限见 README「环境变量」；调高 `SHARE_VIDEO_MAX_MB` / `MAX_VIDEO_UPLOAD_MB` 前先按 MIGRATION.md §12.4 重新估算磁盘与出站流量成本（`SHARE_VIDEO_MAX_COUNT` 只影响条数，不影响这两项）。
  - 从链接导入（面板里的「从链接导入」，`POST /api/video/import-url`）：服务器用 yt-dlp 把链接下载成临时视频，浏览器取回成 Blob 后登记进 `backgroundVideoStore`（带上 `serverVideoId`），**此后与本地上传的视频没有任何区别**——不得为链接视频另开预览 / 导出 / 分享的分支，项目与分享数据里也不保存来源链接。链接校验在 `src/core/videoUrl.ts`（前后端共用）；导入流程在 `server/videoUrlImport.ts`。不得绕开的保护：yt-dlp 的出站连接必须全部经 `server/egressGuard.ts`（只放行公网地址，防 SSRF）；子进程环境只能用 `childEnv`（不带任何密钥）；链接作为参数必须放在 `--` 之后；日志不记录链接与标题；任务用 `activity.beginWork()` 登记；每日流量上限 `VIDEO_URL_IMPORT_DAILY_MB` 是成本上限的一部分，调高前先按 MIGRATION.md §14.4 重新估算。yt-dlp 版本固定在 `Dockerfile`（`YTDLP_VERSION` + 两个 SHA-256），升级时三处一起改。
  - 见 `src/core/sourceCrop.test.ts`、`src/core/backgroundVideo.test.ts`、`src/core/backgroundVideoPlaylist.test.ts`、`src/renderer/backgroundVideoLayer.test.ts`、`server/backgroundVideo.test.ts`、`src/core/videoUrl.test.ts`、`server/egressGuard.test.ts`、`server/videoUrlImport.test.ts` 与集成测试里的 video 用例（画面裁切：crop 用例；封面：cover 用例与集成测试的 chosen cover 用例；播放列表：playlist 用例，含「改成播放列表之前的分享照常打开」）。
- 每次改动后跑 `bun run typecheck && bun run test && bun run build`；CI 也跑同样的步骤。
- 合并进 `main` 即自动部署 live demo（见 `.github/workflows/ci-cd.yml`）；部署后检查失败会自动回滚到上一个成功版本。

## 部署约束（所有者指定，见 MIGRATION.md §10）

- 平台 Fly.io：区域 `sin`，shared-cpu-1x + 1 GB，**只跑一个 Machine**（对齐任务状态在进程内存；部署始终 `--ha=false`）。Volume `lyricstage_data` 挂 `/app/.data`。
- 每月总成本（机器 + Volume + 出站）≤ $10；预计超限时停下来向所有者汇报，**不得自行升配**（换机型、加内存、加机器、换区域都算）。
- 空闲停机由应用判断（`server/lifecycle.ts`，`IDLE_SHUTDOWN_MINUTES`）：对齐 / 听写进行中不许停机；新增后台任务时必须用 `activity.beginWork()` 登记。
- CD 必须保留：部署后检查（`/api/health`、首页、已有分享、额度保护、停机唤醒）+ 失败自动回滚。
- 额度保护验收前不得公开部署使用所有者 Key 的版本：invite / hybrid 需仓库变量 `OWNER_KEY_APPROVED=true`。`FLY_API_TOKEN` 只在 GitHub Secrets，`GEMINI_API_KEY` 只在 Fly Secrets。
