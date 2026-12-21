# CLAUDE.md — 词韵 LyricStage 开发约定

本仓库（Anna-SAP/LyricStage_SPA）是 LyricStage 的**唯一事实源**。源仓库 Anna-SAP/LyricStage 只读留档，
不要再回 Google AI Studio 或源仓库编辑。迁移基线与逐项决策见 [MIGRATION.md](MIGRATION.md)。

- 迁移基线：源仓库 `main` 提交 `89d27dc7d8d8b710456dc3aa584c2d3c3b69f01e`（完整历史已原样迁入本仓库 `main`）
- 仓库名带 SPA 不代表纯静态：Suno 链接解析、分享链接、API Key 保护都需要服务端，**全栈架构保留**。

## 架构

```
浏览器 (React 19 + Vite 8 + Tailwind 4)
  ├─ 上传/预览/微调/轮播/视频背景/双语显示/渲染/视频导出 —— 全部在浏览器内完成（Canvas + WebCodecs + mp4-muxer + mediabunny + lamejs），不耗 AI token
  └─ fetch /api/*
Express 服务端 (server.ts，Node 22)
  ├─ AI：@google/genai，只在服务端调用 Gemini（对齐 / 自动听写 / 翻译）
  ├─ Suno 分享链接解析与音频下载（含解密、可选 ffmpeg 转码）
  ├─ 分享数据持久化（DATA_DIR/shares/<id>/{meta.json,audio.bin}，视频背景的分享另有 video.bin）
  ├─ 视频背景：分片上传（仅分享 / 转码时）、浏览器播不了的格式用 ffmpeg 转成 MP4
  ├─ 视频背景「从链接导入」：yt-dlp 把视频网站页面 / 视频直链下载成临时视频（出站连接全部经本机防护代理）
  └─ 临时音频 / 临时视频（TEMP_DIR，6 小时自动清理）
```

### 目录

| 路径 | 内容 |
| --- | --- |
| `server.ts` | 服务端入口：路由、Gemini 调用与兜底链、Suno 解析、分享存储 |
| `server/` | 服务端模块：配置、访问控制与限流、熔断账本、安全日志（迁移后新增）；`backgroundVideo.ts` 是视频转码的纯计算（码率预算、ffmpeg 参数）；`videoUrlImport.ts` 是视频背景从链接导入（yt-dlp 的参数、输出解析、失败归类、每日流量账本、整个导入流程）；`egressGuard.ts` 是它的出站防护代理（只放行公网地址） |
| `src/core/` | 纯逻辑（歌词解析、对齐、均衡换行、双语翻译分批、轮播、背景构图、歌词颜色色板、视频背景的时间映射 / 音量 / 分享白名单、视频链接校验、Suno 解析），**前后端共用**，不得引用浏览器全局对象 |
| `src/renderer/` | Canvas 歌词视频渲染器：预览、分享页与导出共用同一渲染器 |
| `src/export/` | 浏览器端视频/MP3 导出 |
| `src/video/` | 视频背景的浏览器端工具：会话内文件登记表（`videoId` → Blob / 分享地址）、探测（时长 / 尺寸 / 首帧 / 是否有音轨）、导出取帧、原音解码与混音 |
| `src/components/` | React 组件 |
| `src/api/` | 前端调用服务端的封装（`aiAccess.ts`：AI 访问凭证、`aiFetch`） |
| `src/hooks/` · `src/audio/` · `src/types/` | React hooks、音频工具与示例歌曲、类型 |
| `test/fixtures/` | 测试夹具（歌词样例；`fake-yt-dlp.mjs` 是不联网的假 yt-dlp，链接导入的测试用它） |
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
| POST | `/api/video/transcode` | 把已上传的临时视频转成 MP4（H.264 + AAC，体积压到分享上限内），返回 `jobId`；全站同时只转一个 | 否 |
| GET | `/api/video/transcode/:jobId` | 轮询转码任务（进度、结果的 `serverVideoId`） | 否 |
| POST | `/api/video/import-url` | 视频背景从链接导入：`{ url }`（视频网站页面或视频直链）→ `jobId`；服务器用 yt-dlp 下载成临时视频。全站同时只下载一个，不与转码同时进行 | 否 |
| GET | `/api/video/import-url/:jobId` | 轮询导入任务（阶段、进度、结果的 `serverVideoId` / `serverVideoUrl` / `fileName`） | 否 |
| DELETE | `/api/video/import-url/:jobId` | 取消进行中的导入 | 否 |
| POST | `/api/import-suno` | 解析 Suno 分享链接并下载音频/封面 | 否 |
| POST | `/api/align/start` | 发起异步对齐任务（有歌词：对齐；无歌词：先听写再对齐） | 是 |
| GET | `/api/align/status/:jobId` | 轮询对齐任务 | 否 |
| POST | `/api/align` | 同步对齐兜底接口 | 是 |
| POST | `/api/translate-lyrics` | AI 翻译一批歌词（按 lineIndex 对位）；可选 `songTitle` + `translateTitle` 一并翻译歌名，响应带 `titleTranslation`（旧客户端不带这两个字段时行为不变） | 是 |
| POST | `/api/shares` | 生成分享（视频背景时带 `serverVideoId`，服务端把临时视频另存为 `video.bin`） | 否 |
| GET | `/api/shares/:id` | 读取分享数据（视频背景的分享多一个 `videoUrl`） | 否 |
| GET | `/api/shares/:id/audio` | 读取分享音频（支持 Range） | 否 |
| GET | `/api/shares/:id/video` | 读取分享的视频背景（支持 Range） | 否 |

分享链接格式固定为 `/?share=<id>`，`id` 匹配 `^[A-Za-z0-9_-]{6,32}$`。**不得改变此格式与 meta.json 字段含义**，新字段只能追加且必须对旧数据有默认值。

## 模型分工（不得擅自更换）

| 功能 | 主模型 | 兜底 | 备注 |
| --- | --- | --- | --- |
| 有歌词对齐 + 情绪/视觉方向分析（同一次调用） | `gemini-4-hydrogen`（thinking low） | `gemini-3.5-flash-lite`（minimal） | 尝试序列：hydrogen(0ms) → flash-lite(1200ms) → flash-lite(3000ms) → hydrogen(4500ms)；hydrogen 冷却时 flash-lite ×3（0/2000/4000ms） |
| 无歌词自动听写 | `gemini-3.5-transcribe` | `gemini-4-hydrogen`（medium）→ `gemini-3.5-flash-lite`（minimal） | 听写后再走上面的对齐 |
| AI 翻译 | `gemini-4-hydrogen`（low） | `gemini-3.5-flash-lite`（minimal） | 尝试序列：hydrogen(0) → flash-lite(900) → hydrogen(2500)；冷却时 flash-lite ×2（0/1500）；结构化 JSON 按 lineIndex 对位 |

- Hydrogen 每日配额冷却：hydrogen 返回 429 且消息含 `PerDay`/`per day` 时，该 Key 冷却 10 分钟，期间跳过 hydrogen。
- 模型名可由环境变量覆盖（`GEMINI_MODEL_PRIMARY` / `GEMINI_MODEL_FALLBACK` / `GEMINI_MODEL_TRANSCRIBE`），默认值必须保持上表。
- **如认为必须换模型，停下来向仓库所有者汇报理由，不得自行更换。**
- Suno 解析、轮播、双语显示、渲染与视频导出不耗 AI token。

## 数据存储

- 分享：`$DATA_DIR/shares/<id>/meta.json` + `audio.bin`；背景是视频的分享另有 `video.bin`（meta 里追加 `videoMimeType`）。生产环境 `DATA_DIR=/app/.data`，挂载 Fly Volume `lyricstage_data`（目录结构与原版 `.data` 相同），重新部署、停机唤醒不得清空。
- 临时音频与临时视频：`$TEMP_DIR`（默认 `$DATA_DIR/temp`），6 小时清理；分片残留 1 小时清理。视频只在生成分享链接或需要服务器转码时才上传，预览与导出用浏览器里的本地文件。从链接导入的视频也先落在这里（下载用的工作目录 `ds_url_<jobId>/` 用完即删），浏览器取回后同样只用本地那一份。
- 视频背景文件本身不进项目数据：项目里只有一个 `videoId`，文件登记在 `src/video/backgroundVideoStore.ts`（内存，刷新即失效，与项目本身一致）。
- 用量账本（熔断计数）：`$DATA_DIR/state/`；链接导入的每日流量账本也在这里（`video-url-import.json`）。
- 前端不使用 IndexedDB；访客自带的 Gemini Key / 邀请码只存在浏览器 sessionStorage（勾选“记住”时 localStorage）。

## 安全红线

- 真实 API Key **绝不**进入仓库、前端产物、日志、截图或 CI 日志。密钥只放部署平台 Secrets。
- 访客自带 Key（BYOK）只随单次请求经服务端转发：不落盘、不写日志、不放进对齐任务状态。
- 默认配置不得允许匿名访客无限制消耗所有者的 Key（默认 `ACCESS_MODE=byok`）。
- 日志只记录：功能、模型、成功/兜底/失败类别、用量类别（owner/byok）、耗时、token 数。**不记录** Key、邀请码、歌词全文、音频内容、模型原始输出。

## 常用命令（bun 为准，npm 亦可）

```bash
bun install --frozen-lockfile   # 安装（锁定 bun.lock）
bun run dev                     # 本地开发：Express + Vite 中间件（HMR），http://localhost:3000
bun run typecheck               # 类型检查（tsc --noEmit）
bun run test                    # 全部测试（node:test + tsx）
bun run build                   # 构建前端 dist/ + 服务端 dist-server/server.mjs
bun run start                   # 生产启动（NODE_ENV=production，服务 dist/）
```

## 改动约定

- 不从零重写，不改变现有视觉与交互，除非为解除 AI Studio 依赖、保护 API 额度或完成竖屏修复所必需。
- 均衡换行算法：示例行 “A blue rim, chipped where you used to drink” 不得把 `drink` 单独留在末行；逐字高亮顺序与时机不得改变（见 `src/core/lyricLineLayout.test.ts`）。
- 双语：逐字对齐只针对原文；译文副行跟随同一时间轴；AI 翻译只补缺失、按行号对位、不覆盖已有译文、不重置已对齐时间轴。
- 歌名是双语数据的一部分：`title`（原文）+ `titleTranslation`（译文，可选；项目与分享 meta.json 里都是追加字段，缺省 = 仅原文）。显示规则集中在 `src/core/songTitle.ts` 的 `resolveTitleDisplay`，左上角小标题与片头 / 片尾大标题都走它（双语 = 原文 + 小一号译文；仅译文无译文时回退原文）。批量 AI 翻译（含「重新翻译全部」）随第一批一并翻译歌名但**不覆盖已有歌名译文**，只有「重译歌名」入口才替换；歌名译文缺失 / 无效不得让歌词行翻译失败。分享数据两端都是字段白名单（前端 `src/core/sharePayload.ts` 的 `buildSharePayload`、服务端 `/api/shares` 写 meta 处），新增随分享保存的字段两处都要加。「下载双语歌词 TXT」首行是 `[歌名：原文 / 译文]` 标注行（`formatBilingualTxtDownload`；写成方括号标注是为了再次上传时不被当成歌词对齐），项目里的 `rawLyrics` 不带这一行（见 `src/core/bilingualTranslate.test.ts`、`src/renderer/titleDisplay.test.ts`）。
- 预览、分享、导出必须走同一渲染器，三处一致。
- 中央歌名卡与情绪标签的显示控制（都是项目与分享 meta.json 的追加字段，缺省 = 改动前的画面）：`moodLabel`（用户手动改过的情绪标签；缺省 = 没改过，用 AI 的 `analysis.moodLabelZh`；空字符串 = 清空隐藏）、`showMoodLabel`（缺省 true）、`showTitleCard`（缺省 true；关掉后片头 / 间奏 / 片尾不画大标题、歌名译文、情绪标签、倒计时与圆环，左上角小标题不受影响）、`titleCardPosition`（`top` / `center` / `bottom`，缺省 `center`）。取值与排版集中在 `src/core/titleCard.ts`（`resolveMoodLabel`、`computeTitleCardLayout`），页面信息行与渲染器都走它；三档只平移卡片锚点，卡片内部间距不变。手动编辑不改 `analysis`；同一音频重新对齐时只保留用户改过 / 关掉的情绪标签（`carryOverMoodLabelControls`），没改过的照常用新生成的（见 `src/core/titleCard.test.ts`、`src/renderer/titleDisplay.test.ts`）。
- 歌词颜色（`lyricColor`，项目与分享 meta.json 的追加字段；缺省 / 不认识的值 = 没选过，字色仍由视觉风格与背景自动决定，画面与改动前逐项相同）：值是预设色板里的 id，不存 RGB。色板、id 校验与四档墨色的换算集中在 `src/core/lyricColor.ts`：选了颜色后 `inkActive` / `inkPast` / `inkFuture` / `inkSecondary` 是同一种颜色的四档浓淡（已唱 / 未唱、当前行 / 相邻行仍靠浓淡区分），歌词、歌名卡、左上角小标题与情绪标签一起换色；背景、声波条与强调色不动。渲染器在画完背景之后调用 `applyLyricColor`，不得在别处单独给歌词上色。**已发布的色板 id 不得改名或删除**（旧分享靠它还原颜色），新颜色只能追加；改色板后 `src/core/lyricColor.test.ts` 的覆盖范围（每档灰底都选得到对比度 ≥ 4.5 的颜色）与层次断言必须仍然通过。分享两端都走 `readLyricColor`（见 `src/renderer/lyricColor.test.ts` 与集成测试里的 lyric colour 用例）。
- 背景构图（阶段二）：每张背景图的 `focalX` / `focalY`（0–1，缺省 0.5）与 `fit`（`cover` / `contain_blur` / `contain_solid`，缺省 `cover`）存在 `customBackground.images[]` 里；缺字段必须等同原版居中裁切（见 `src/renderer/backgroundLayers.test.ts` 的基线对照测试）。转场的平移 / 缩放 / 透明度作用于整个图层，不得绕开 `drawBackgroundImageLayer` 单独画图。背景面板构图区的「前一张 / 后一张」（含键盘 ← / →，到头不循环）只切换当前调整的是哪一张，不读写背景数据，边界与按键归属判断在 `src/core/backgroundImageNav.ts`；图片超过 12 张时顶部缩略图列表限高并在自身内部滚动，选中项只在列表内滚入可视区，不带动整页（见 `src/core/backgroundImageNav.test.ts`）。
- 视频背景（`customBackground.type === 'video'`，项目与分享 meta.json 的追加类型；旧数据没有，不受影响）：
  - 设置字段 `audioMode`（`mute` 去除原音，缺省；`keep` 保留原音）、`audioReductionPercent`（0–100，0 = 原视频音量，100 = 完全消音；增益 = 1 − 百分比 / 100）、`focalX` / `focalY` / `fit`（与背景图同一套构图，缺省居中裁切铺满）、`scrimOpacity` / `blurPx`。取值与换算集中在 `src/core/backgroundVideo.ts`，面板、播放器、导出都走它。
  - MV 长度始终由歌曲决定：视频比歌曲短就循环（原音跟着循环），比歌曲长只用到歌曲结束（`mapSongTimeToVideoTime`）。
  - 视频帧必须经 `renderLyricVideoFrame` 的 `backgroundVideoFrame` 进入画面，由 `drawImageBackground` / `drawBackgroundImageLayer` 按构图绘制，不得绕开渲染器单独画；预览与分享页给的是跟随歌曲时间的 `<video>`，导出给的是按帧解码的画面（`src/video/videoFrameProvider.ts`，解不了时退回 `<video>` 逐帧 seek），帧未就绪时用首帧封面 `posterDataUrl` 兜底。
  - 封面（面板里视频缩略图右侧的「视频封面」）：`coverTimeSec`（所选那一帧在视频时间线上的位置，秒）+ `coverDataUrl`（那一帧的画面，JPEG dataUrl，长边 ≤ 1280，长度 ≤ `MAX_VIDEO_COVER_CHARS`），两个字段成对追加在视频背景设置里；缺省 = 没选过，画面与改动前逐项相同（开头就是视频的开头）。封面是歌词 MV 未播放时的画面，也是导出视频的第一帧：**只由渲染器决定何时画它**——歌曲时间还在开头（`isVideoCoverMoment`，短于 30 fps 的一帧）时，`renderLyricVideoFrame` 用 `backgroundVideoCover` 代替视频帧，仍经 `drawImageBackground` 按同一套构图 / 遮罩 / 虚化绘制，歌名卡等叠加内容照常。预览、分享页、导出预览与两条导出路径都只是把这张图交给渲染器，不得在别处判断「该不该显示封面」。读写与校验走 `readVideoCover` / `setVideoCover`（`src/core/backgroundVideo.ts`），截帧在 `src/video/videoCover.ts`；本地上传与从链接导入的视频没有区别。换了视频封面回到默认，同一段视频经服务器压缩后沿用。
  - 导出时原音在浏览器里解码、重采样、按视频时长循环后混进歌曲音轨（`src/video/videoAudio.ts` + `mixLoopedOverlayAudio`）；同步导出的 MP3 始终只有歌曲。
  - 分享：设置走白名单 `sanitizeVideoBackgroundForShare`（前端 `buildSharePayload` 与服务端 `/api/shares` 两处都用它，`videoId` 不随分享保存）；新增随分享保存的视频字段要加进这个函数。
  - 服务端转码是后台任务：用 `activity.beginWork()` 登记，全站同时只转一个，并受磁盘余量保护（`VIDEO_DISK_RESERVE_MB`）。视频相关上限见 README「环境变量」；调高 `SHARE_VIDEO_MAX_MB` / `MAX_VIDEO_UPLOAD_MB` 前先按 MIGRATION.md §12.4 重新估算磁盘与出站流量成本。
  - 从链接导入（面板里的「从链接导入」，`POST /api/video/import-url`）：服务器用 yt-dlp 把链接下载成临时视频，浏览器取回成 Blob 后登记进 `backgroundVideoStore`（带上 `serverVideoId`），**此后与本地上传的视频没有任何区别**——不得为链接视频另开预览 / 导出 / 分享的分支，项目与分享数据里也不保存来源链接。链接校验在 `src/core/videoUrl.ts`（前后端共用）；导入流程在 `server/videoUrlImport.ts`。不得绕开的保护：yt-dlp 的出站连接必须全部经 `server/egressGuard.ts`（只放行公网地址，防 SSRF）；子进程环境只能用 `childEnv`（不带任何密钥）；链接作为参数必须放在 `--` 之后；日志不记录链接与标题；任务用 `activity.beginWork()` 登记；每日流量上限 `VIDEO_URL_IMPORT_DAILY_MB` 是成本上限的一部分，调高前先按 MIGRATION.md §14.4 重新估算。yt-dlp 版本固定在 `Dockerfile`（`YTDLP_VERSION` + 两个 SHA-256），升级时三处一起改。
  - 见 `src/core/backgroundVideo.test.ts`、`src/renderer/backgroundVideoLayer.test.ts`、`server/backgroundVideo.test.ts`、`src/core/videoUrl.test.ts`、`server/egressGuard.test.ts`、`server/videoUrlImport.test.ts` 与集成测试里的 video 用例（封面：前两个文件里的 cover 用例与集成测试的 chosen cover 用例）。
- 每次改动后跑 `bun run typecheck && bun run test && bun run build`；CI 也跑同样的步骤。
- 合并进 `main` 即自动部署 live demo（见 `.github/workflows/ci-cd.yml`）；部署后检查失败会自动回滚到上一个成功版本。

## 部署约束（所有者指定，见 MIGRATION.md §10）

- 平台 Fly.io：区域 `sin`，shared-cpu-1x + 1 GB，**只跑一个 Machine**（对齐任务状态在进程内存；部署始终 `--ha=false`）。Volume `lyricstage_data` 挂 `/app/.data`。
- 每月总成本（机器 + Volume + 出站）≤ $10；预计超限时停下来向所有者汇报，**不得自行升配**（换机型、加内存、加机器、换区域都算）。
- 空闲停机由应用判断（`server/lifecycle.ts`，`IDLE_SHUTDOWN_MINUTES`）：对齐 / 听写进行中不许停机；新增后台任务时必须用 `activity.beginWork()` 登记。
- CD 必须保留：部署后检查（`/api/health`、首页、已有分享、额度保护、停机唤醒）+ 失败自动回滚。
- 额度保护验收前不得公开部署使用所有者 Key 的版本：invite / hybrid 需仓库变量 `OWNER_KEY_APPROVED=true`。`FLY_API_TOKEN` 只在 GitHub Secrets，`GEMINI_API_KEY` 只在 Fly Secrets。
