# MIGRATION.md — 从 Google AI Studio 导出状态迁移到 LyricStage_SPA

## 1. 基线

| 项 | 值 |
| --- | --- |
| 源仓库 | `Anna-SAP/LyricStage`（只读留档） |
| 源仓库 `main` HEAD（开工时核对） | `89d27dc7d8d8b710456dc3aa584c2d3c3b69f01e` ✅ 与指定 baseline 一致 |
| 迁入方式 | 完整历史原样迁入 `Anna-SAP/LyricStage_SPA` 的 `main`（7 个提交，hash、作者、提交者、时间均未改写） |
| 开发分支 | `claude/elegant-galileo-dznald`（阶段一） |

源仓库提交历史（迁入后 hash 不变）：

```
89d27dc fix(core): add .ts extension to lyrics import
0e1eaae refactor(layout): extract lyric line layout algorithm and add tests
662849f feat(translation): add AI lyric translation support with bilingual export
5660c37 feat(lyrics): add bilingual lyric parsing and display mode support
3c8beea feat: add customizable lyric display positions
5abcf2c feat: initialize LyricStage application with audio/lyric sync and export capabilities
878d943 Initial commit
```

## 2. Baseline 实测（未做任何改动时）

环境：Linux，Node v22.23，bun 1.4.4，ffmpeg 6.1.1。

| 命令 | 结果 |
| --- | --- |
| `bun install --frozen-lockfile` | ✅ 183 个包，锁文件无变化 |
| `tsc --noEmit`（package.json 中名为 `lint`） | ✅ exit 0 |
| 测试（package.json **没有** test 脚本，手动 `tsx --test src/*/*.test.ts`） | ✅ 8 个文件，**41 个测试，41 通过 / 0 失败** |
| `vite build` | ✅ 但 `index-*.js` **550.76 kB**（gzip 176.58 kB），触发 >500 kB chunk 警告；`dist/` 共 **14 MB**（其中约 13 MB 是 `public/assets/aistudio/` 截图被原样复制） |
| `tsx server.ts`（dev） | ✅ `/api/health` → `{"ok":true}`，首页由 Vite 中间件提供 |
| `NODE_ENV=production node server.ts`（start） | ✅ 依赖 Node 22 的类型剥离直接跑 TS；服务端**没有**独立构建产物 |

## 3. 源仓库现状复核（以代码为准，与任务描述的差异）

| 任务描述 | 实际代码 | 处理 |
| --- | --- | --- |
| `public/assets/aistudio` 有 8 张 PNG（约 8 MB） | **10 张 PNG，合计 13,284,245 字节（≈12.7 MiB）**，另有 3 个歌词 txt | 见 §5.4 |
| 这些 PNG 是背景图 | **应用代码从未引用这些 PNG**。逐张查看后确认它们都是在 AI Studio 对话里上传给 AI 的 bug 截图与参考截图（如 “drink 单字末行” 截图、503 报错截图、背景面板截图）。但它们在 `public/` 下，每次构建都会被复制进 `dist/` 公开发布 | 见 §5.4 |
| JS 包约 519 KB | 实测 550.76 kB（≈537.9 KiB） | 以实测为准 |
| 3 个歌词 txt | 被 `lyrics.test.ts` / `bilingualTranslate.test.ts` / `lyricLineLayout.test.ts` 当作测试夹具读取 | 移到 `test/fixtures/lyrics/` |
| 其余（接口、存储、模型分工、express.json 50mb、轮播 1–5 秒、上传图 1280px 压缩、无 localStorage/IndexedDB、`dev`=`tsx server.ts`、`start`=`node server.ts`、`build` 只构建前端） | 与描述一致 | — |

## 4. 迁移前的架构（baseline）

- 前端 React 19 + Vite 8 + Tailwind 4；服务端 Express 4（`server.ts`），依赖由 `bun.lock` 锁定。
- 服务端接口 11 个：`/api/health`、`/api/upload-audio/chunk`、`/api/temp-audio/:id`、`/api/import-suno`、`/api/align/start`、`/api/align/status/:jobId`、`/api/align`、`/api/translate-lyrics`、`/api/shares`、`/api/shares/:id`、`/api/shares/:id/audio`。
- 存储：分享 `.data/shares/<id>/{meta.json,audio.bin}`；临时音频 `.data/temp/<id>.{bin,json}`（6 小时清理）；对齐任务与 Hydrogen 冷却在进程内存。
- AI：服务端 `@google/genai`，环境变量 `GEMINI_API_KEY`，User-Agent 固定为 `aistudio-build`；应用内无 BYOK 入口。
- 模型分工见 [CLAUDE.md](CLAUDE.md#模型分工不得擅自更换)。
- **额度风险**：在 AI Studio Public 应用中，所有访客（即使登录了自己的 Google 账号）都消耗仓库所有者在 Secrets 中配置的 `GEMINI_API_KEY`；没有任何鉴权、限流或熔断。

### 环境变量（baseline）

| 变量 | 来源 | 用途 |
| --- | --- | --- |
| `GEMINI_API_KEY` | AI Studio Secrets 注入 | 所有 Gemini 调用 |
| `APP_URL` | AI Studio 注入（Cloud Run URL） | 生成分享链接的 baseUrl |
| `DISABLE_HMR` | AI Studio 注入 | 关闭 Vite HMR/文件监听（防 Agent 编辑时闪烁） |
| `PORT` | 运行时 | 默认 3000 |
| `NODE_ENV` | 运行时 | `production` 时服务 `dist/`，否则挂 Vite 中间件 |

## 5. 迁移决策（阶段一）

### 5.1 AI Studio 依赖逐项处理

| 依赖 | 作用 | 决定 | 理由 |
| --- | --- | --- | --- |
| `metadata.json`（`MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API`） | AI Studio applet 清单：名称、描述、声明“服务端调用 Gemini”能力，让 AI Studio 注入 Secrets | **删除** | 迁移后不再由 AI Studio 托管，构建/运行均不读取；名称与描述移入 `package.json` 与 README |
| `vite.config.ts` 中 `DISABLE_HMR` | AI Studio Agent 编辑代码时关闭 HMR 与文件监听 | **删除** | 本地开发需要 HMR；AI Studio 之外无人设置该变量 |
| `vite.config.ts` 中 `copy-unbundled-src-assets` 插件 | 把 `src/assets` 复制进 `dist/`，供 AI Studio `generate_image` 产物用根相对路径访问 | **删除** | 仓库中不存在 `src/assets`，插件从未生效 |
| `GEMINI_API_KEY` 由 AI Studio Secrets 注入 | — | **改为部署平台 Secret**（Fly Secrets，见 §10） | 本地用 `.env`（不入库） |
| `APP_URL` 由 AI Studio 注入 | — | **改为部署时传入的环境变量**（默认 `https://<FLY_APP>.fly.dev`） | 未设置时回退为请求 Host，与 baseline 一致 |
| `User-Agent: aistudio-build` | 标识 AI Studio 构建的应用流量 | **改为 `lyricstage-server`** | 不再是 AI Studio 应用 |
| 错误提示中的 “Settings > Secrets 面板” | 指向 AI Studio UI | **改为指向“AI 访问”入口或服务器配置** | AI Studio 面板不再存在，原文会误导用户 |
| `public/assets/aistudio/*` | AI Studio 对话附件 | 见 §5.4 | — |

### 5.2 API 额度保护

见 README「AI 访问模式与额度保护」。默认 `ACCESS_MODE=byok`（所有者 Key 默认不对访客开放）。

### 5.3 分享持久化

线上 `DATA_DIR=/app/.data` 挂载 Fly Volume `lyricstage_data`，目录结构与原版 `.data` 相同（`shares/`、`temp/`、`state/`）；重新部署、停机唤醒都不影响已有分享（见 §10）。旧分享 `meta.json` 结构保持不变，旧链接 `/?share=<id>` 继续可用。

### 5.4 `public/assets/aistudio` 处理

- 3 个歌词 txt → `test/fixtures/lyrics/`（测试路径同步修改，测试断言不变）。
- 10 张截图 → 不再放在 `public/`（不再打进 `dist/` 公开发布），压缩为 WebP 存入 `docs/reference/aistudio/` 作为历史参考；原 PNG 仍保留在 git 历史（baseline 提交）中。
- 应用实际运行时**没有任何位图背景资源**（主题背景由 Canvas 绘制），因此应用视觉不受影响。

---

## 6. 阶段一实施清单

| 方面 | 改动 | 主要文件 |
| --- | --- | --- |
| 文档先行 | 基线、架构、接口、存储、环境变量、模型分工写入文档后才动代码 | `CLAUDE.md`、`MIGRATION.md` |
| AI Studio 依赖 | 按 §5.1 逐项删除 / 改为平台配置 | `vite.config.ts`、`server.ts`、`metadata.json`（删） |
| 资源 | 截图移出 `public/`（WebP，13.3 MB → 0.83 MB，存 `docs/reference/aistudio/`）；歌词 txt 移到 `test/fixtures/lyrics/` | — |
| 工程化 | `test` / `typecheck` / `build:server` 脚本；服务端用 esbuild 打包成 `dist-server/server.mjs`；`start` 跑打包产物 | `package.json` |
| 代码分割 | 播放器舞台 `React.lazy`；视频与 MP3 导出器按需动态加载（打开导出窗口时预加载）；react / 图标拆 vendor 块 | `src/App.tsx`、`vite.config.ts` |
| 服务端配置 | 全部从环境变量读取：模型名（默认值不变）、目录、ffmpeg、访问模式、限额；非法值回退默认并告警 | `server/config.ts` |
| 模型兜底链 | 模型、顺序、thinking、延迟、429 每日配额 10 分钟冷却**逐字保留**；冷却从“全局 + 换 Key 时重置”改为“按 Key 指纹分别冷却”（访客 Key 与所有者 Key 互不影响，效果等价） | `server.ts` |
| 额度保护 | 访问模式、每 IP 限流、每邀请码日限、所有者 Key 日熔断（调用数 / token）、`AI_DISABLED`；音频大小 / 时长、分享大小、请求体上限；Suno 超时与大小上限；上传、Suno、分享按 IP 限流；所有超限返回 `{error, code, retryAfterSec}` 中文 JSON | `server/accessControl.ts`、`server.ts` |
| 安全日志 | 单行 JSON；只记功能、模型、结果类别、用量类别、耗时、token；字符串字段自动打码 Key | `server/logger.ts` |
| 前端 | 「AI 访问」入口与对话框（访客 Key / 邀请码，只存浏览器）；AI 请求自动带凭证，缺凭证或被拒时弹窗说明原因；上传前音频大小 / 时长预检；分享前体积预检（提示图片张数与总大小） | `src/api/aiAccess.ts`、`src/components/AiAccessDialog.tsx`、`src/components/TopBar.tsx`、`src/App.tsx` |
| 分享 | 链接格式与 `meta.json` 字段不变；超限提示写明背景图张数；`DATA_DIR` 可指向持久化存储 | `server.ts`、`src/core/shareLimits.ts` |
| 健康检查 | `/api/health` 返回版本与 commit；`?deep=1` 检查数据目录与临时目录可写 | `server.ts` |
| 部署 | Dockerfile（node 22 + ffmpeg，非 root）；CI/CD 流水线；部署后健康检查脚本。部署平台后改为 Fly.io（§10） | `Dockerfile`、`.github/workflows/ci-cd.yml`、`deploy/`、`fly.toml` |
| 测试 | 新增 5 个测试文件：配置、访问控制、日志、分享体积，以及启动真实 `server.ts` + 本地模拟 Gemini 的集成测试（不需要真实 Key） | `server/*.test.ts`、`src/core/shareLimits.test.ts` |

阶段一**没有改动**渲染器、导出器、均衡换行、轮播、歌词解析、对齐、播放器、背景面板、导出窗口与上传页（`git diff 89d27dc -- src/renderer src/export src/core/{lyricLineLayout,backgroundCarousel,lyrics,alignment}.ts src/components/{VideoPlayerStage,BackgroundDrawer,ExportModal,UploadStage}.tsx` 为空）。

## 7. 阶段一实测结果

实测环境：Linux 容器，Node 22.23，bun 1.4.4，ffmpeg 6.1.1，Playwright Chromium（无头），2026-12-18。

### 7.1 命令

| 命令 | 结果 |
| --- | --- |
| `bun install --frozen-lockfile`（删除 node_modules 后） | ✅ 183 个包，锁文件无变化。protobufjs 的 postinstall 被 bun 默认拦截（只是版本检查，与 baseline 相同，无影响） |
| `bun run typecheck` | ✅ exit 0 |
| `bun run test` | ✅ 13 个文件，**74 个测试，74 通过 / 0 失败**（原 41 个全部保留且通过） |
| `bun run build` | ✅ 主入口 103.75 kB（gzip 33.60 kB），vendor-react 218.24 kB，导出器 35.34 kB / 165.37 kB 按需加载；无 >500 kB 警告；`dist/` 616 KB（baseline 14 MB）；`dist-server/server.mjs` 105 KB |
| `bun run dev` | ✅ 约 1 秒就绪；浏览器控制台 `[vite] connecting... / [vite] connected.`（HMR 正常） |
| `bun run start` | ✅ `/api/health`、`/api/health?deep=1`（存储可写）、首页、`/?share=<id>`、缺失静态资源 404、`/assets` 长缓存头 |
| `docker build` + `docker run` | ✅ 镜像内 `node` 用户运行、ffmpeg / ffprobe 可用；生成分享 → 删除容器 → 用同一数据卷起新容器 → 分享 meta 与音频仍可读。（本地沙箱需给 apt / bun 注入代理证书才能构建，仓库中的 Dockerfile 未做任何沙箱特定修改；GitHub CI 中用原样 Dockerfile 构建通过） |
| `actionlint` + `shellcheck` | ✅ 工作流与 `deploy/*.sh` 无告警（修正了 `pipefail` 下 `curl \| grep -q` 可能误报失败的问题） |
| CI 各步骤按工作流脚本原样在本地执行 | ✅ 安装、类型检查、测试、构建、生产冒烟、Docker 冒烟全部通过 |

### 7.2 浏览器端到端（生产构建 + 本地模拟 Gemini）

本会话拿不到可用的真实 Gemini Key（见 §7.5），因此用本地模拟服务替代 Gemini：它按服务端发来的逐行 / 逐 token 信息返回均匀分布的时间戳，按 lineIndex 返回“译文”。这能验证本仓库的全部代码路径与数据流，但**不能**验证真实模型的对齐与翻译质量。

样例：58 行英文《Keep One Chair Beside the Door》（`test/fixtures/lyrics/…0d1ef6d7.txt`，77 行含 10 个段落标签）+ 60 秒音频 + 3 张背景图（横图、竖图、方图）。

| 检查 | 结果 |
| --- | --- |
| 「AI 访问」填访客 Key：只存 sessionStorage，不进 localStorage | ✅ |
| 导入歌词 + 音频 → 生成：服务端用访客 Key 调用 `gemini-4-hydrogen`（thinking LOW），58 行全部对齐，进入播放器 | ✅ |
| 微调：全局偏移 +0.20 s | ✅ |
| 一键 AI 翻译：3 批（20 / 20 / 18 行），按 lineIndex 对位，段落标签从未发给模型 | ✅ |
| 翻译后全局偏移仍为 +0.20 s，58 行逐行时间与翻译前完全一致 | ✅ |
| 全部有译文后「AI 翻译」按钮不可点（只补缺失，不覆盖） | ✅ |
| 下载双语 TXT：77 行，58 行为 `English / 中文`，10 个段落标签原样保留未翻译，行序与原文一致；文件名 `Keep One Chair Beside the Door-双语歌词.txt` | ✅（无头浏览器在非 UTF-8 locale 下会把中文文件名记成 `download`，设 `LANG=C.UTF-8` 后正确，属测试环境问题） |
| 三种显示模式：双语 / 仅原文 / 仅译文 | ✅ 截图核对 |
| 背景上传 3 张图进入轮播 | ✅ |
| 生成分享链接 `/?share=<8位id>`，在全新浏览器会话打开：无报错、无访客 Key；meta 中含 58 行译文、`bilingualDisplayMode`、偏移 0.2、3 张图与轮播间隔 / 转场种子 | ✅ |
| 导出 16:9 与 9:16：分别得到 1280×720 与 720×1280 视频（约 60 秒，含音轨）及 MP3 | ✅（无头 Chromium 不带 H.264 / AAC 编码器，走原版既有的 MediaRecorder 兜底，产物为 VP9/Opus WebM；桌面 Chrome 的 WebCodecs MP4 路径本会话未实测） |
| 一致性：t = 20 s 时预览、分享页、16:9 导出帧——同一行歌词、同一译文、同一张轮播图、同一排版 | ✅ 截图并排核对（导出为实时录制，逐字高亮有几十毫秒级偏差） |
| 旧格式分享（无译文、无显示模式、无歌词位置、只有旧 `imageDataUrl` 单图背景）在浏览器打开 | ✅ 正常播放，歌词位置默认居中，不显示双语切换 |
| 全流程页面无报错；服务端日志 31 行只有功能 / 模型 / 结果 / 用量类别，不含 Key、歌词；数据目录中无访客 Key | ✅ |

均衡换行示例行（`drink` 不单独成行）与逐字高亮顺序由 `src/core/lyricLineLayout.test.ts` 覆盖，阶段一未改动该算法，测试通过。

### 7.3 服务端集成测试（`server/server.integration.test.ts`，CI 每次都跑）

- byok 默认：无凭证 → 401 `AI_ACCESS_REQUIRED`，模拟 Gemini 收不到任何请求。
- invite：所有者 Key 的兜底顺序为 `gemini-4-hydrogen/LOW` → `gemini-3.5-flash-lite/MINIMAL`；日志不含 Key、邀请码、歌词。
- byok：访客 Key 原样转发给 Gemini，不出现在日志与数据目录；无效 Key → 403 `BYOK_KEY_INVALID`。
- 熔断：所有者日预算用尽 → 503 `AI_BUDGET_EXHAUSTED`，不再调用 Gemini；`AI_DISABLED` → 503。
- 上限：音频过大 / 过长、分享过大（提示“2 张背景图”）、请求体过大，均返回 413 中文 JSON。
- 分享往返（译文、显示模式、背景、歌词位置、Range 206）与旧 meta 兼容。
- 深度健康检查：数据目录与临时目录可写 → 200；临时目录不可写 → 503。

### 7.4 GitHub Actions（真实运行）

| 运行 | 结果 |
| --- | --- |
| PR #1 首次推送（`3b6a63f`） | ✅ `build-test` 通过（约 75 秒）；`deploy` 跳过（PR 不部署）。<https://github.com/Anna-SAP/LyricStage_SPA/actions/runs/50366703523> |
| 故意让一个测试失败（`208a304`，在 `shareLimits.test.ts` 末尾断言 `1 + 1 === 3`） | ✅ 如预期：`build-test` 失败（红），`deploy` 跳过。<https://github.com/Anna-SAP/LyricStage_SPA/actions/runs/50368894786> |
| revert 该提交 + 升级 Actions 版本（`checkout@v7`、`setup-node@v7`，消除 Node 20 弃用告警） | ✅ `build-test` 通过。<https://github.com/Anna-SAP/LyricStage_SPA/actions/runs/50369243089> |

说明：`deploy` job 只在 main 上运行，PR 上无法验证“合并 → 部署”。main 上的红灯不部署由 `needs: build-test` 保证；红灯阻止合并需要所有者开启分支保护（README 一次性清单第 5 步）；所有者完成 Fly 一次性清单后，真实的“合并 → CI → 自动部署 → live demo 上线”与回滚演练已实测通过（§10.9）。

### 7.5 未能在本会话实测的项（如实列出）

| 项 | 原因 | 怎样补测 |
| --- | --- | --- |
| 真实 Gemini 对齐 / 听写 / 翻译质量 | 本会话无法携带 Gemini Key 访问 `generativelanguage.googleapis.com`（Gemini 要求 `x-goog-api-key` 头，会话的凭证表单不支持该头） | 部署后在 live demo 用自己的 Key 走一遍 §7.2 流程；或本地 `bun run dev` 填 Key |
| H.264 MP4 导出 | 无头 Chromium 无 H.264 / AAC 编码器 | 桌面 Chrome 打开 live demo 导出 |
| Suno 分享链接导入（真实链接） | 本会话未用真实 Suno 链接测试；解析逻辑的单元测试通过 | live demo 上粘贴一个 Suno 分享链接 |

部署到 Fly.io、live demo 地址、Volume 持久化、合并 → 自动部署、真实回滚：已在所有者完成一次性清单后实测通过，见 §10.9。

## 8. 与原版的行为差异

| 差异 | 原版 | 现在 | 原因 |
| --- | --- | --- | --- |
| 谁能用 AI | 任何访客都消耗所有者的 Key | 默认访客必须自带 Key（`byok`）；可改为邀请码模式 | 保护 API 额度 |
| AI 前置条件 | 无 | 未设置凭证时点「生成歌词视频」/「AI 翻译」会弹出「AI 访问」并说明原因 | 同上 |
| 限额 | 只有 `express.json` 50 MB | 音频 30 MB / 10 分钟、分享 24 MB、请求体 30 MB、各接口按 IP 限流、所有者 Key 每日熔断 | 额度与滥用保护 |
| 报错文案 | 指向 “Settings > Secrets 面板” | 指向「AI 访问」或服务器配置；新增限流 / 熔断 / 超限等中文错误 | AI Studio 面板不再存在 |
| Hydrogen 每日配额冷却 | 全局一份，换 Key 时重置 | 按 Key 指纹分别冷却 | 多个访客 Key 并存时互不影响；单 Key 时效果相同 |
| User-Agent | `aistudio-build` | `lyricstage-server` | 不再是 AI Studio 应用 |
| `/assets/aistudio/*.png` | 可公开访问 | 404（截图移到 `docs/reference/`） | 从未被应用引用 |
| 未知 `/api/*` 路径 | 返回首页 HTML | 返回 JSON 404 | 前端更易识别错误 |
| 首屏加载 | 单个 550 kB JS | 播放器与导出器按需加载（切到播放器时可能看到极短的加载占位） | 代码分割 |
| `/api/health` | `{ok:true}` | 另含版本、commit、访问模式、ffmpeg；`?deep=1` 检查存储 | 部署检查 |
| 新增 `/api/config` | — | 前端读取访问模式与上限（不含任何密钥） | 前端预检与提示 |
| 日志 | 少量 `console.log` | 单行 JSON，字段受控 | 不泄露 Key 与歌词 |

视觉、交互、渲染、导出、分享链接格式与 `meta.json` 字段含义均未改变。

## 9. 遗留风险

- **单实例**：对齐任务、分片上传、限流计数在进程内存（沿用原版设计），因此只跑一个 Fly Machine；重新部署时最多等 280 秒让进行中的对齐任务跑完，超过仍会丢失（用户重试即可），已完成的分享不受影响。并发量大时需要把这些状态外置后才能扩容。
- **限流计数在内存**：机器重启或停机唤醒后每 IP / 每小时计数清零；每日用量账本在 Volume 上不受影响。
- Fly 部署相关风险见 §10.8。
- **共享出口 IP**：同一公司 / 校园网的多个访客共用每 IP 限额。
- **BYOK 的信任前提**：访客 Key 经本站服务端转发（HTTPS，不落盘、不写日志），访客需信任站点运营者；对外说明已写在「AI 访问」对话框中。
- **Gemini 地区可用性**：服务端从 Fly 新加坡（sin）机房调用 Gemini；新加坡在 Gemini API 支持地区内，但 Google 调整地区政策时需要换区域（换区域要迁移 Volume，先向所有者汇报）。
- **模型名**：沿用原版的 `gemini-4-hydrogen` / `gemini-3.5-flash-lite` / `gemini-3.5-transcribe`；若 Google 调整模型，可用环境变量临时覆盖，但更换模型须先向仓库所有者汇报。
- **真实模型行为未在本会话验证**（见 §7.5）。


## 10. 部署平台修正：Fly.io（所有者指定，覆盖阶段一的 Cloud Run 方案）

所有者在阶段一之后指定：部署平台为 Fly.io，区域 sin（新加坡），shared-cpu-1x + 1 GB 内存，单 Machine，1–3 GB Volume 挂到 `.data`；每月总成本（机器 + Volume + 出站流量）≤ $10；CI 红灯阻止合并要落到分支保护；CD 失败自动回滚；额度保护验收前不公开部署使用所有者 Key 的版本。阶段一的 Cloud Run 流水线与 `deploy/gcp-bootstrap.sh` 因此删除（未曾部署过，无线上数据需要迁移）。

### 10.1 架构

| 项 | 做法 | 文件 |
| --- | --- | --- |
| 机器 | `fly.toml`：`primary_region = "sin"`，`[[vm]] shared-cpu-1x / 1gb`；部署始终 `--ha=false`；预检发现多于一个 Machine 直接停下 | `fly.toml`、`deploy/fly-deploy.sh` |
| 存储 | Volume `lyricstage_data` 挂到 `/app/.data`（镜像里 `DATA_DIR=/app/.data`，临时音频默认 `$DATA_DIR/temp`）：`shares/`、`temp/`、`state/` 与原版 `.data` 结构相同；每日快照保留 5 天 | `fly.toml`、`Dockerfile` |
| 权限 | Volume 刚挂载时归 root。容器入口脚本先把数据目录交给 `node`（uid 1000），再用 `setpriv` 降权运行应用；进程仍是非 root | `deploy/docker-entrypoint.sh` |
| 密钥 | `FLY_API_TOKEN`（只能管这一个应用的部署 Token）只在 GitHub 仓库 Secrets；`GEMINI_API_KEY` / `ACCESS_CODES` 只在 Fly Secrets；流水线既读不到所有者 Key，也不打印任何 Token | `.github/workflows/ci-cd.yml` |
| 上线顺序 | 默认 `ACCESS_MODE=byok`（服务端代码在 byok 下根本不读所有者 Key）。invite / hybrid 必须有仓库变量 `OWNER_KEY_APPROVED=true` 才部署；每次部署后都实测“无凭证 / 无效邀请码调用 AI 被拒绝”，不通过就回滚 | `deploy/fly-deploy.sh`、`deploy/health-check.sh` |

### 10.2 空闲停机与唤醒

- Fly 平台的 `auto_stop_machines` 只看代理层流量：对齐任务在后台运行、前端每隔几秒轮询一次，轮询间隙可能被判为“无流量”而停机，进行中的任务会丢失。因此平台侧保持 `auto_stop_machines = "off"`，改由应用自己判断（`server/lifecycle.ts`）：
  - 统计进行中的 HTTP 请求（`/api/health` 不算，Fly 的健康检查不会让机器一直醒着）与后台任务（对齐 / 听写）；
  - 连续空闲满 `IDLE_SHUTDOWN_MINUTES`（Fly 上 15）分钟才以退出码 0 结束进程；`[[restart]] policy = "on-failure"` 让正常退出的 Machine 保持停机，不计 CPU / 内存费；
  - 下一次请求由 Fly 代理唤醒（`auto_start_machines = true`）。
- 收到停机信号（重新部署、`fly machine stop`）时：新的对齐请求返回 503“服务正在更新或进入休眠，请几秒后重新点击生成。”；进行中的任务、以及 2 分钟内完成但结果还没被前端取走的任务，最多等 `SHUTDOWN_GRACE_SECONDS`（280 秒，`kill_timeout = 300` 是 Fly 上限）再退出。
- 唤醒后的首次请求必须能打开首页与分享链接：CD 每次部署后都实测（§10.5 第 5 步）。

### 10.3 为什么不多实例、为什么部署会短暂停机

对齐任务状态、分片上传、限流计数都在进程内存（原版设计）。两个实例时，`/api/align/start` 和随后的 `/api/align/status/:jobId` 可能落到不同实例，轮询会 404。Volume 只能挂到一个 Machine 上，Fly 也不允许带 Volume 的应用用 canary / bluegreen 策略，所以每次部署是“停旧 → 起新”，站点约有十几到几十秒不可用。这是单实例的代价，已写进 README。

### 10.4 成本估算（按 2026-12-18 Fly.io 官方价目，<https://fly.io/docs/about/pricing/>）

| 计费项 | 单价 | 本应用 |
| --- | --- | --- |
| Machine shared-cpu-1x / 1 GB，sin | 24 小时运行 $8.50 / 月（按秒计费，约 $0.0116 / 小时） | 只在开机时计费 |
| 停机 Machine 的根文件系统 | $0.15 / GB / 月 | 镜像约 1.1 GB（本地实测未压缩大小；推送到 Fly 时报告 297 MB）→ 按 1.1 GB 保守估算，全月停机最多约 $0.17 |
| Volume | $0.15 / GB / 月（按分配大小） | 1 GB $0.15；3 GB $0.45 |
| Volume 快照 | $0.08 / GB / 月，前 10 GB 免费 | 每日快照保留 5 天。保守按每份快照 = 已用数据量计：1 GB Volume 最多 5 GB → $0；3 GB 写满时最多 15 GB → 约 $0.40 |
| 出站流量 | 亚太 $0.04 / GB（北美 / 欧洲 $0.02）；入站免费 | 主要是分享页下载音频与背景图 |
| IP | IPv6 与共享 IPv4 免费；独立 IPv4 $2 / 月 | 只用免费的 |
| 构建 | 镜像在 GitHub runner 上用 Docker 构建（`--local-only`），不用 Fly 远程构建机 | $0 |

| 情形 | 机器 | 停机 rootfs | Volume | 出站 | 合计 / 月 |
| --- | --- | --- | --- | --- | --- |
| 最坏：一直有流量，从不空闲停机；1 GB Volume；出站 10 GB | $8.50 | $0 | $0.15 | $0.40 | **$9.05** |
| 最坏 + 3 GB Volume 写满（另加快照约 $0.40） | $8.50 | $0 | $0.45 + $0.40 | $0.40 | **$9.75** |
| 预期：demo 访问稀疏，平均每天开机约 6 小时；1 GB Volume；出站 5 GB | $2.13 | $0.13 | $0.15 | $0.20 | **约 $2.6** |

结论：预计不超过 $10 / 月，未达到“停下来汇报”的条件。建议 Volume 先用 1 GB。机器 + Volume + 快照封顶约 $8.65（1 GB）/ $9.35（3 GB 写满），超限只可能来自出站流量：一直开机时超过约 33 GB / 月（1 GB Volume）或约 16 GB / 月（3 GB Volume 写满）。一次分享页访问约下载 5–10 MB（音频 3–8 MB + 背景图），即每月约 3,000–6,000 次分享播放才会触顶。

- 风险：某条分享被大量转发，或被爬虫反复下载大文件。应对：每周看一次 Fly Dashboard → Billing 的当月用量；必要时调低 `SHARE_MAX_MB`、关停个别分享（删除 `shares/<id>`），或向所有者汇报后再决定是否加分享下载限流。**不会自行升配。**
- 视频背景（§12）上线后，带视频背景的分享每次播放的下载量更大、占用 Volume 也更多，触顶所需的播放次数相应减少；重新估算见 §12.4。
- 视频背景从链接导入（§14）上线后，每次导入多一次出站下载，由每日流量上限封顶（默认最多约 $0.62 / 月）；重新估算见 §14.4。
- 未计入：Fly 账号可能有的免费额度或最低消费（价目页对新账号的说明未核实），以 Fly 账单为准。Fly 镜像仓库存储不在价目表的计费项里（未核实）。

### 10.5 CD：部署、检查与自动回滚（`deploy/fly-deploy.sh`）

1. 预检：应用存在且 Token 有权限；恰好一个 `lyricstage_data` Volume 且在 sin（多于一个时 Machine 可能挂到空 Volume 上、旧分享打不开，所以直接停下）；最多一个 Machine；缺 IPv6 / 共享 IPv4 时补上（免费）；invite / hybrid 必须 `OWNER_KEY_APPROVED=true`。
2. 记录当前在线版本：Machine 的镜像、`/api/health` 的 commit、`/api/config` 的访问模式，并对它跑一遍健康检查。健康则作为回滚目标，并在它上面生成一个“部署检查分享”；不健康时改用 GitHub 记录里上一次部署成功的提交的镜像（`git-<commit>`）。
3. 部署：`fly deploy --local-only --ha=false --strategy rolling --image-label git-<commit> --build-arg APP_COMMIT=<commit>`，访问模式与限额覆盖以 `--env` 传入。
4. 部署后检查（`deploy/health-check.sh`）：`/api/health` 的 commit 等于本次提交、存储可写（剩余空间不足 15% 时告警）、首页、旧版本写下的分享与 `HEALTH_SHARE_ID` 的数据 / 音频 / 页面、额度保护（无凭证调用对齐与翻译、带无效邀请码调用翻译必须返回 401 / 403，全站关闭 AI 时 503 `AI_DISABLED` 也算），以及仍只有一个 Machine。
5. 停机唤醒：`fly machine stop` 后第一次请求首页必须能打开；再停一次，第一次请求分享链接必须能打开；然后再跑一遍健康检查。
6. 任一步失败 → 用第 2 步的镜像、该提交当时的 `fly.toml`（`git show <commit>:fly.toml`）和当时的访问模式执行 `fly deploy --image … --rollback`，对回滚后的版本跑同样的检查，然后退出 1（流水线变红）。首次部署没有旧版本：删除 Machine 下线（Volume 保留）；回滚后仍不健康：同样下线。构建失败时线上没被替换：确认旧版本健康后直接报错，不做多余的停机回滚。
7. 回滚演练：手动 Run workflow 勾选 `simulate_health_failure`。新版本以 `<commit>-rollback-drill` 的 commit 号真实上线，健康检查故意多查一个不存在的分享 → 失败 → 自动回滚，`/api/health` 的 commit 回到演练前的值，前后可区分。

### 10.6 本会话实测

| 项 | 结果 |
| --- | --- |
| `server/lifecycle.test.ts`（新增 4 个） | ✅ 进行中请求计数且忽略 `/api/health`；后台任务阻止空闲；空闲期满只触发一次；`waitUntilQuiet` 按时返回 |
| 集成测试新增 3 个子测试（启动真实服务端） | ✅ 空闲期满以 0 退出（期间每 0.5 秒请求一次 `/api/health` 也不影响）；对齐任务进行中（模拟 Gemini 延迟 6 秒）不停机，任务完成后才退出；SIGTERM 后进行中的任务跑完、结果被取走才退出，期间新的对齐请求得到 503 “服务正在更新…” |
| Docker（原样 Dockerfile 加沙箱证书注入构建） | ✅ 数据卷目录归其他 uid、含 `lost+found` 时，入口脚本接管目录、应用以 uid 1000 运行；`docker stop` 退出码 0；同一数据卷重启后分享仍可打开；`IDLE_SHUTDOWN_MINUTES=0.1` 时 6 秒后以 0 退出 |
| `flyctl config validate --strict`（flyctl v0.5.38） | ✅ `fly.toml` 合法；故意写错的取值会被拒绝 |
| `deploy/fly-deploy.sh` × 本地 Fly 模拟器（模拟器起真实的 `dist-server/server.mjs`，模拟单 Machine、Volume、停机后由代理唤醒、按镜像回滚；flyctl 换成桩，桩会拒绝缺少 `--ha=false` 的部署与付费独立 IPv4） | ✅ 15 / 15 场景符合预期，见下表 |
| `shellcheck deploy/*.sh`、`actionlint` | ✅ 无告警 |

| 场景 | 预期与结果 |
| --- | --- |
| 首次部署 | ✅ 自动补 IPv6 与共享 IPv4；部署、检查、两轮停机唤醒都通过，退出 0 |
| 第二次部署 | ✅ 旧版本上生成的分享在新版本可打开；退出 0 |
| 回滚演练 | ✅ `…-rollback-drill` 真实上线 → 健康检查失败 → `fly deploy --rollback` 回到上一版本并复查通过 → 退出 1 |
| 新镜像启动即崩溃 | ✅ 自动回滚，线上回到上一版本，退出 1 |
| 新版本首页打不开（`/api/health` 正常） | ✅ 自动回滚，退出 1 |
| 构建失败 | ✅ 线上未被替换，确认旧版本健康后退出 1，不做回滚部署 |
| `ACCESS_MODE=invite` 但没有 `OWNER_KEY_APPROVED` | ✅ 预检拒绝，没有任何部署动作 |
| invite 模式（Fly Secrets 里有所有者 Key 与邀请码）且已批准 | ✅ 部署通过；额度保护实测：无凭证 401、无效邀请码 403 |
| invite 模式下回滚演练 | ✅ 回滚后访问模式仍为 invite |
| 应用有 2 个 Machine | ✅ 预检拒绝 |
| 有 2 个同名 Volume | ✅ 预检拒绝 |
| 切回 byok，并检查第一次部署时生成的分享 | ✅ 退出 0，第一次部署时的分享仍可打开 |
| 仓库变量 `AI_DISABLED=true` | ✅ 传到应用（`/api/config` 显示 `aiDisabled: true`），额度保护检查接受 503 `AI_DISABLED` |
| 首次部署就失败 | ✅ 删除 Machine 下线（代理返回 503），退出 1 |
| 下线后再部署正常版本 | ✅ 新建 Machine 挂上原 Volume，退出 0 |

### 10.7 未能在本会话实测的项（如实列出）

| 项 | 原因 | 怎样补测 |
| --- | --- | --- |
| `build-test` 红灯时 PR 被挡住 | 规则已开启并经 API 核实（§10.9）；PR #3 在 `build-test` 排队时 GitHub 报告 `mergeable_state: blocked`，说明必需检查对 PR 生效。但没有专门提交一个红灯 PR 去看合并按钮 | 下次有 PR 的 `build-test` 失败时看合并按钮是否变灰 |
| 每月实际费用 | 需要运行一段时间 | Fly Dashboard → Billing |
| invite / hybrid 模式在真实 Fly 上的部署 | 所有者尚未决定开放邀请码（仓库没有 `ACCESS_MODE` / `OWNER_KEY_APPROVED`），线上是 byok；该路径只在模拟器上验证过（§10.6） | 按 README 清单第 9 步 |

### 10.8 Fly 相关风险

- **单 Volume、单机**：Volume 位于一台物理主机上；主机故障时站点不可用直到 Fly 恢复，数据靠每日快照（保留 5 天）兜底，最坏丢失不到一天的新分享。
- **部署期间短暂不可用**（§10.3）；部署时恰好有超过 280 秒的对齐任务会被中断（用户重试即可）。
- **唤醒延迟**：停机后的首次访问要等机器启动。
- **出站流量费用**（§10.4）。
- **`superfly/flyctl-actions/setup-flyctl@master`**：按 Fly 官方文档用法跟随最新 flyctl；flyctl 行为变化可能让部署失败（失败时线上不变或自动回滚）。
- **部署 Token 一年过期**（清单第 3 步 `--expiry 8760h`）：过期后部署会在预检失败，线上不受影响，重新生成填入即可。

### 10.9 真实部署验收（2026-12-18）

所有者完成了 README 一次性清单：应用 `lyricstage-spa`、Volume `lyricstage_data` 1 GB sin、GitHub Secret `FLY_API_TOKEN` 与 Variable `FLY_APP`、`main` 分支规则。没有设置 `ACCESS_MODE` / `OWNER_KEY_APPROVED`，所以线上是默认的 byok，不使用所有者的 Gemini Key。

**live demo：<https://lyricstage-spa.fly.dev>**

| 项 | 结果 |
| --- | --- |
| 真实合并验证：PR #2 合并进 main（`f7773be`）→ <https://github.com/Anna-SAP/LyricStage_SPA/actions/runs/50386595950> | ✅ `build-test` 通过（1 分 39 秒）→ `deploy` 自动开始并通过（2 分 11 秒）。首次部署：在 runner 上构建镜像，推送到 `registry.fly.io/lyricstage-spa:git-f7773be…`（297 MB），新建 1 个 sin 的 Machine 并挂上 Volume |
| 部署后检查 | ✅ `/api/health` 的 commit = `f7773be…`；存储可写（Volume 974 MB，剩余 907 MB）；首页；部署检查分享 `qQ-gWNTQ` 的数据 / 音频（Range）/ 页面；额度保护：无凭证调用对齐、无凭证调用翻译、无效邀请码调用翻译都返回 401 |
| 停机唤醒 | ✅ `fly machine stop` 后第一次请求首页正常，耗时 5 秒；再停一次，第一次请求分享链接正常，耗时 5 秒；之后复查通过 |
| 回滚演练：手动 Run workflow 勾选 `simulate_health_failure` → <https://github.com/Anna-SAP/LyricStage_SPA/actions/runs/50387720872> | ✅ 运行变红（如预期）。`f7773be…-rollback-drill` 真实上线 → 故意多查的分享 `rollbackDrillMissing` 返回 404，检查失败 → 用上一版本的镜像和当时的 `fly.toml` 执行 `fly deploy --rollback`，29 秒后回滚完成 → 复查回滚后的版本（commit、存储、首页、分享、额度保护）通过 → 退出 1 |
| 回滚的独立旁证 | ✅ 本会话每 10 秒左右请求一次线上 `/api/health`：21:06:24Z 起 commit 变为 `…-rollback-drill`，21:06:57Z 起回到 `f7773be…` |
| Volume 持久化 | ✅ 回滚演练结束后（又经历两次换镜像），首次部署时写下的分享 `qQ-gWNTQ` 与演练前写下的 `XAq5L7uB` 的数据 200、音频 Range 206、页面 200 |
| 单 Machine | ✅ 两次运行都只有 1 个 Machine，部署带 `--ha=false` |
| `main` 分支规则（GitHub API 核实） | ✅ 规则集 `main` 已启用，作用于默认分支：必须通过 PR 合并、必需检查 `build-test`（GitHub Actions）、禁止强推与删除，没有可绕过规则的角色。规则在 PR #2 合并之前创建 |
| 流水线日志不含密钥 | ✅ 两次部署日志里 `FLY_API_TOKEN` 只显示为 `***`；按 Fly Token 与 Gemini Key 的格式搜索，0 处匹配 |

说明：

- 这次是首次部署，live demo 从“没有”变为 `f7773be`。“旧版本 → 新版本”的替换在回滚演练里真实发生过一次（`f7773be` → `…-rollback-drill` → 回滚）；下一次普通合并会再走一次。
- 每次部署都会在旧版本上生成一个“部署检查分享”（几 KB）。建议把 `qQ-gWNTQ` 填进仓库 Variables `HEALTH_SHARE_ID`，以后每次部署都检查第一次部署留下的这条链接。
- 实际月费还要等运行一段时间看 Fly 账单；推送后的镜像（297 MB）比估算用的 1.1 GB 小，停机 rootfs 那一项只会更低。

## 11. 阶段二：竖屏裁切修复

### 11.1 问题

原版背景图一律按画面中心等比裁切铺满（cover）。横图放进 9:16 竖屏时只剩中间约 32% 的宽度，主体不在正中的图片会被切掉；方图在 9:16 下也会丢掉 44%。

### 11.2 改动

| 位置 | 内容 |
| --- | --- |
| `src/types/lyricVideo.ts` | `BackgroundImageItem` 追加可选字段 `focalX` / `focalY`（0–1，缺省 0.5）与 `fit`（`cover` / `contain_blur` / `contain_solid`，缺省 `cover`） |
| `src/core/backgroundFraming.ts` | 纯计算：按焦点的 cover 矩形（越界时夹紧到图片边缘，焦点居中时与原版公式逐位相同）、contain 矩形、裁切比例估算、>40% 裁切检查、按图片 id 修改构图设置（旧数据自动展开成 `images` 数组） |
| `src/renderer/lyricVideoRenderer.ts` | 背景改为逐图层绘制：每张图按自己的焦点 / 填充方式绘制；淡入淡出、左滑、推近、中分四种转场的平移、缩放、透明度作用于整个图层，因此同一张图在静止帧、转出、转入时位置一致。模糊填充的底图每张图只生成一次小尺寸预模糊副本并缓存，逐帧放大绘制，不增加每帧滤镜开销 |
| `src/components/BackgroundFramingEditor.tsx` | 背景面板「上传图片」下的构图编辑：点缩略图选图，在原图上拖动（或方向键、Shift 加大步长、Home 居中）设置焦点；原图上标出 9:16 / 16:9 实际可见区域；三种填充方式；“应用到全部”；实时 9:16 与 16:9 小预览（与成片同一渲染函数）并显示裁切比例 |
| `src/components/VideoPlayerStage.tsx` | 播放条新增「预览画幅」16:9 / 9:16（分享页同样可用），与导出窗口的画幅选择是同一个状态；9:16 时舞台按竖屏比例显示，歌词位置与字号由渲染器按画幅自适应（与导出一致） |
| `src/components/ExportModal.tsx` | 导出前按导出分辨率（1280×720 / 720×1280）渲染一帧预览，可拖动时间点；cover 模式下裁切超过 40% 的图片列出并给出「一键改用模糊填充」。导出窗口改为按需加载 |
| `src/hooks/useLoadedImages.ts` | 背景图解码（面板预览与导出预览共用） |

分享沿用原有存储：新字段随 `customBackground.images[]` 写入 `meta.json`，服务端不做裁剪。旧分享没有这些字段，一律按「居中 + cover」显示，与原版画面相同。

### 11.3 测试

- `src/core/backgroundFraming.test.ts`（8 个）：居中焦点与原版公式逐一相等（4 种图片 × 4 种画面）；9:16 下焦点偏左 / 偏右时主体位于画面中央且铺满；焦点 0 / 1 与越界、NaN 时夹紧且不露底；转场推近仍按焦点并铺满；contain 横图进竖屏、竖图进横屏、同比例、转场缩放；裁切比例与 >40% 提示列表（已改填充、未加载的图片跳过）；旧数据（只有 `imageDataUrl`、脏字段）回退为居中 cover；修改构图只影响指定图片、保留其他背景字段。
- `src/renderer/backgroundLayers.test.ts`（4 个，用记录 Canvas 调用的假上下文）：**旧数据在四种转场、两种画幅、有无虚化、三个随机种子、0–36 秒每 0.05 秒的全部帧上，与迁移基线 `7f714ad` 的原版背景绘制调用逐一相同**；设置焦点后静止帧与淡入淡出 / 推近转场中每个图层都铺满画面；同一张图作为当前图、下一张图与静止帧时位置相同；`contain_solid` / `contain_blur` 完整显示整张图且先填满留边。

### 11.4 实测结果（2026-12-18）

| 命令 | 结果 |
| --- | --- |
| `bun run typecheck` | ✅ exit 0 |
| `bun run test` | ✅ **86 个测试，86 通过 / 0 失败**（15 个文件） |
| `bun run build` | ✅ 首屏 JS 102 kB（比阶段一少 1.6 kB：导出窗口改为按需加载），无 >500 kB 警告 |

变基到 Fly.io 部署修正（§10，`bf6a440`）之后重跑：`bun run typecheck` ✅；`bun run test` ✅ **93 个测试，93 通过 / 0 失败**（16 个文件，多出的 7 个是 §10 的停机 / 唤醒测试）；`bun run build` ✅。

浏览器端到端（生产构建 + 本地模拟 Gemini，Playwright Chromium，1440×1000），测试图为左侧 20% 处有红色主体的 1600×900 横图 + 900×1600 竖图 + 1200×1200 方图，三图轮播。全部 27 项通过：

| 检查 | 结果 |
| --- | --- |
| 新上传图片默认焦点居中；背景面板出现构图编辑 | ✅ |
| 主预览切到 9:16，舞台比例 9:16（439×780） | ✅ |
| 居中时 9:16 画面中央不是主体（取色 rgb(29,38,77)，蓝色背景） | ✅ |
| 在原图上拖动焦点到主体：焦点变为水平 20%、垂直 52%；方向键可微调 | ✅ |
| 面板 9:16 小预览、主预览、导出预览、分享页 9:16 的画面中央都是主体（取色均约 rgb(116,49,46)） | ✅ |
| 焦点拖到最左：图片左缘贴住画面左缘，不露底 | ✅ |
| 竖图改「模糊填充」：16:9 下两侧是同一张图的模糊色（rgb(58,54,33)），不是纯黑 | ✅ |
| 方图改「纯色留边」：16:9 下两侧为深色 rgb(14,14,17) | ✅ |
| 9:16 下 8 个转场时刻截图：中分、左滑、推近、淡入淡出均保持各图构图，无空隙 | ✅（目测，见下） |
| 导出窗口预览按导出分辨率渲染（720×1280 / 1280×720），切换画幅时主预览同步 | ✅ |
| 9:16 下只提示主体横图「裁掉 68%」；已改填充的两张不提示；16:9 下不提示 | ✅ |
| 「一键改用模糊填充」后提示消失，上下留边为模糊底图；改回「裁切铺满」后原焦点保留 | ✅ |
| 导出 9:16 与 16:9 视频（VP9 WebM，720×1280 / 1280×720）+ MP3 | ✅ |
| 导出视频第 1 / 2.7（转场中）/ 4 秒帧与导出窗口预览帧逐像素比较：平均差 2.5–5.7 / 255（VP9 压缩与实时录制时间误差）；9:16 导出帧中央是主体 | ✅ |
| 分享数据 `images[]` 保存 `{focalX:0.2, focalY:0.52, fit:"cover"}`、`{fit:"contain_blur"}`、`{fit:"contain_solid"}`；分享页在全新会话打开无报错 | ✅ |
| 旧分享（只有 `imageDataUrl`，无 `scrimOpacity` / `blurPx` / 构图字段）照常打开，居中显示，无报错 | ✅ |
| 阶段一端到端流程（58 行歌词、翻译不重置时间轴、三种显示模式、轮播、分享、16:9 / 9:16 导出）重跑 | ✅ 12/12；双语 TXT 58 行「English / 中文」，10 个段落标签未翻译 |

### 11.5 阶段二与原版的行为差异

| 差异 | 原版 | 现在 |
| --- | --- | --- |
| 背景图构图 | 一律居中裁切铺满 | 每张图可设焦点与填充方式；默认仍为居中裁切铺满，不设置时画面与原版相同 |
| 播放器画幅 | 只有 16:9 | 可切换 16:9 / 9:16，与导出画幅同步 |
| 导出窗口 | 只有画幅选择 | 多了成片单帧预览与裁切提示 |
| 背景面板缩略图 | 居中裁切显示 | 按焦点显示；非裁切模式时完整显示并标注填充方式 |

未改动：歌词排版、逐字高亮、双语显示、轮播节奏与转场类型选择、分享链接格式、`meta.json` 已有字段的含义。

## 12. 视频背景（2026-12-21）

### 12.1 功能

「更换背景」面板在「上传图片」之后新增「上传视频」：一个视频文件作为整首歌的背景。可选“去除原音”（缺省）或“保留原音”，保留时可把原音降低 0%–100%（0% = 原视频音量，100% = 完全消音）；构图与背景图相同（焦点 + 裁切铺满 / 模糊填充 / 纯色留边），另有压暗遮罩与虚化。实时预览、分享链接、导出视频三处都生效，走同一个渲染器。

### 12.2 未规定之处的选择

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 视频与歌曲时长不一致 | MV 长度始终等于歌曲：视频短则循环（原音跟着循环），视频长则只用到歌曲结束 | 与多图轮播“按歌曲时间循环”一致；歌词时间轴不受背景影响 |
| 默认音频模式 | 去除原音 | 歌词 MV 的主音轨是歌曲；保留原音需要用户明确选择 |
| “任意格式” | 浏览器能直接播放的（MP4 / WebM / MOV 等，取决于浏览器）直接用，不上传；播不了的（AVI、WMV、FLV、MPEG-2 等）自动上传到服务器用 ffmpeg 转成 MP4（H.264 + AAC，长边 ≤ 1280，≤ 30 fps）再用；服务器也读不出画面的给出明确提示 | 不引入几十 MB 的浏览器端转码器；镜像里本来就有 ffmpeg |
| 视频文件存在哪里 | 不进项目数据（太大，不能像背景图那样存 dataUrl）：浏览器内存里按 `videoId` 登记；只有生成分享链接或需要转码时才上传 | 预览与导出不占服务器资源；与“前端不使用 IndexedDB”一致，刷新页面后需重新选择视频 |
| 分享里的视频 | 另存为 `shares/<id>/video.bin`（从临时文件硬链接，不重复占盘），`meta.json` 追加 `videoMimeType` 与视频背景设置（白名单）；`GET /api/shares/:id/video` 支持 Range | 沿用 `audio.bin` 的做法；分享链接格式与已有字段不变；视频文件丢失时该分享退回默认背景 |
| 分享视频过大 | 上限 `SHARE_VIDEO_MAX_MB`（默认 30 MB）；超过时面板提示并提供“由服务器压缩为 720p”（码率按时长倒推，保证落在上限内；时长太长、压到上限内画质过低时提示先截短）；预览与导出不受此上限影响 | 分享永久占用 Volume，必须有上限 |
| 导出的原音 | 在浏览器里解码原音、重采样到歌曲采样率、按视频时长循环、乘以增益后叠加到歌曲音轨，叠加后限幅到 ±1；同步导出的 MP3 仍只有歌曲 | MP3 是“歌曲音频”的导出，不是 MV 的音轨 |
| 导出取帧 | 首选 WebCodecs 顺序解码（逐帧精确、比实时快）；解不了时退回 `<video>` 逐帧 seek；不支持 WebCodecs 编码的浏览器走原有的实时录制路径，背景视频同步实时播放 | 与原有导出的两条路径对应 |
| 预览同步 | 隐藏的 `<video loop>` 跟随歌曲时间：播放 / 暂停 / 拖动都跟随；小偏差靠微调播放速度（最多 ±8%）追平，超过 0.3 秒才 seek（避免画面和原音顿一下） | 歌曲音频是唯一时钟 |

### 12.3 新增依赖与服务端资源保护

- 新增前端依赖 `mediabunny@1.66.8`（MPL-2.0，拆容器 + WebCodecs 解码）。按需加载：只在选择视频（探测是否有音轨）和导出时才下载，首屏不受影响。
- 上传：`MAX_VIDEO_UPLOAD_MB`（100）、每 IP 每小时 400 片（每片 1 MB）、必须按序；临时视频与临时音频同目录，6 小时清理。
- 转码：全站同时只转一个；每 IP 每小时 6 次；超时 600 秒；ffmpeg 以低优先级运行；任务用 `activity.beginWork()` 登记，转码期间不会空闲停机；源文件转完即删。`VIDEO_TRANSCODE_ENABLED=false` 可整体关闭。
- 磁盘：数据盘空闲空间低于 `VIDEO_DISK_RESERVE_MB`（200）时，新的视频上传 / 转码 / 视频分享返回 507，其余功能照常。
- 日志只记录结果类别、耗时与文件大小（KB），不记录文件名、封面或内容。

### 12.4 成本影响（沿用 §10.4 的单价；机器规格、数量、区域都没有变）

| 项 | 影响 |
| --- | --- |
| 机器 | 规格不变。转码期间机器保持开机（单次 ≤ 10 分钟），按秒计费可忽略 |
| Volume（当前 1 GB，实测可用约 907 MB） | 每条视频分享永久占用 ≤ 30 MB。扣除 200 MB 保留后约可存 **23 条满额视频分享**（视频越小越多）；存满后新的视频分享被拒绝（507），其他功能不受影响。需要更多空间时由所有者决定扩容 Volume（3 GB 为 $0.45 / 月，仍在 §10.4 的估算内）或清理旧分享——**不会自行扩容** |
| 出站流量 | 一次视频分享播放最多约 35–38 MB（音频 3–8 MB + 视频 ≤ 30 MB；浏览器缓存 1 小时），约 $0.0015 / 次；另外每次服务器转码完成后浏览器下载一次结果（≤ 30 MB） |

| 情形 | 固定部分（机器 + Volume） | 触及 $10 / 月所需的出站流量 | 约合满额视频分享播放次数 |
| --- | --- | --- | --- |
| 最坏：机器从不停机，1 GB Volume | $8.65 | 约 33 GB | 约 **900 次 / 月**（图片背景的分享是 3,000–6,000 次） |
| 预期：平均每天开机约 6 小时 | 约 $2.4 | 约 190 GB | 约 5,000 次 / 月 |

结论：预期用量下仍远低于 $10 / 月，未达到“停下来汇报”的条件；但带视频背景的分享让“被大量转发”的风险更早触顶。可用的旋钮（都不涉及升配）：调低 `SHARE_VIDEO_MAX_MB`、`VIDEO_TRANSCODE_ENABLED=false`、删除个别 `shares/<id>`。仓库 Variables 里设置 `MAX_VIDEO_UPLOAD_MB` / `SHARE_VIDEO_MAX_MB` / `VIDEO_TRANSCODE_ENABLED` 后重新部署即可生效。

### 12.5 实测（2026-12-21，本地：Linux、Node 22、ffmpeg 6.1.1、无头 Chromium）

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | 见本次提交说明与 CI |
| 预览同步（6 秒视频配 18 秒示例歌曲，每 0.5 秒采样一次） | ✅ 第一遍偏差 0.007 秒；每次循环回到开头时落后 0.12–0.18 秒，随后约 3 秒内平滑追回到 0.02–0.05 秒，全程没有 seek；暂停后对齐到歌曲时间对应的那一帧 |
| 原音音量 | ✅ 去除原音 → 静音；保留 0% → 音量 1；30% → 0.7；100% → 静音 |
| 分享往返 | ✅ 生成链接 → 新页面打开：视频从 `/api/shares/<id>/video` 流式播放，音频模式与音量、构图设置一致 |
| 导出（WebCodecs 逐帧路径） | ✅ 18 秒歌曲 5.6 秒导出完成；歌曲 7.5 秒处的画面是视频 1.500 秒那一帧，12.2 秒处是 0.200 秒那一帧（逐帧精确）。该 Chromium 没有 AAC 编码器，这一项是用空的音频编码器顶替后验证的视频帧路径 |
| 导出（实时录制路径） | ✅ 9:16 + 模糊填充；保留原音降低 30% 时，导出文件里原音所在的 660 Hz 频段比仅歌曲的 MP3 高约 11 dB |
| 取帧与预览的颜色一致性 | ✅ 6 个样片（有 / 无色彩标记 × 标清 / 高清）解码帧与 `<video>` 的像素值一致。没有色彩标记的标清视频原本会有偏差（WebCodecs 按 BT.709、`<video>` 按 BT.601），已在取帧时补上相同的假设 |
| 不支持的格式（AVI：MPEG-4 Part 2 + MP3） | ✅ 自动上传 → 服务器转码 → 作为背景播放；非视频文件给出“服务器无法从该文件里读出视频画面” |
| 转码速度（单核，60 秒 1080p → 720p） | 本地约 23 秒（约 2.6 倍速），输出 6.6 MB |

未能在本会话实测：Fly 的 shared-cpu-1x 上的真实转码速度与内存占用（共享 CPU 有限速，长视频可能触发 600 秒超时，届时提示用户换短视频或自行转码）；iOS Safari 不允许网页设置 `<video>` 音量，预览与分享页里“原音降低幅度”在 iOS 上可能不生效（去除原音与导出文件不受影响）；Safari / Firefox 上的实际表现。

## 13. 歌词颜色（2026-12-21）

### 13.1 功能

播放器操作按钮在「歌词位置」之后新增「歌词颜色」：从预设色板里点选歌词字体颜色（不用调 RGB）。实时预览、分享链接、导出视频三处都生效，走同一个渲染器。没选过颜色的项目、旧分享画面不变。

### 13.2 未规定之处的选择

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 入口与交互 | 与「歌词位置」同款的面板：按色系分组的色块，点一下即生效；第一个色块是「默认 · 跟随风格」，随时可以恢复；选过颜色后歌名下方的信息行多一项「歌词颜色：×××」 | 与现有面板一致；预览画面就在面板正上方 |
| 色板范围 | 5 组 29 色：经典（纯白 → 纯黑）、马卡龙（柔和浅色）、多巴胺（高饱和亮色）、美拉德（由浅到深的暖棕）、深色（藏青、酒红、墨绿等） | 浅色字给深色背景，深色字给浅色 / 灰白背景；测试保证从纯黑到纯白的每一档灰底、以及取样的彩色底上，都选得到对比度 ≥ 4.5:1 的颜色 |
| 色块怎么展示 | 每个色块左半深色底、右半浅色底，各放一个字 | 不用试就能看出这个颜色配哪种背景清楚 |
| 存什么 | 只存色板 id（`lyricColor`），不存 RGB；服务端同样按色板校验，不在色板里的值不写进 meta | 白名单最简单；已发布的 id 不改名、不删除 |
| 已唱 / 未唱、当前行 / 相邻行 | 同一种颜色的四档浓淡（正在唱 100%、已唱约 90%、未唱约 30%、相邻行约 56% 再乘原有的整行透明度），做法与默认字色相同；中等亮度的颜色（玫红、电光蓝、焦糖等）本身对比度低，淡的几档按比例加深（未唱最多到 44%），未唱始终不到已唱的一半 | 层次关系不变；避免高饱和色的未唱部分淡到看不见 |
| 颜色作用范围 | 歌词（含译文）、片头 / 片尾歌名卡、左上角小标题、情绪标签与倒计时一起换色；背景、声波条、圆环与逐字下划线等强调色不动 | 背景偏浅时这些文字同样看不清；它们本来就与歌词共用同一组墨色 |
| 「张力节奏」风格 | 原本用主题强调色点亮正在唱的字；选了颜色后改用所选颜色点亮 | 否则会出现「橙红闪一下再变成所选颜色」 |
| 重新对齐同一首歌 | 歌词颜色与歌词位置、背景一样回到默认 | 颜色是配着背景选的，背景重置后保留它没有意义 |

### 13.3 实测（2026-12-21，本地：Linux、Node 22、无头 Chromium，生产构建）

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | ✅ 全部通过（测试 195 项） |
| 浅色图片背景（压暗后是中灰底，默认白字对比度约 3.5:1）上点选藏青 / 纯黑 / 玫红 / 酒红 | ✅ 画布上的字色即所选颜色（藏青读到 `rgb(20,40,90)`），信息行出现「歌词颜色：藏青」；点「默认」后字色与信息行恢复原样 |
| 片头歌名卡、9:16 预览 | ✅ 同一颜色 |
| 分享往返 | ✅ 生成链接 → 新页面打开：字色一致，meta 里 `lyricColor: "deep_navy"`；分享页不显示「歌词颜色」按钮 |
| 导出视频（1280×720，实时录制路径，VP9） | ✅ 导出文件 4.2 秒处的画面：已唱为藏青、未唱为同色淡一档、下一行更淡，与预览一致 |

未能在本会话实测：Safari / Firefox 与手机浏览器上的实际表现；WebCodecs 逐帧导出路径（这个无头 Chromium 里导出走的是实时录制路径；两条路径调用的是同一个渲染函数 `renderLyricVideoFrame`）。

## 14. 视频背景：从链接导入（2026-12-21）

### 14.1 功能

「上传视频」选项卡里，「选择本地视频」下方新增一行链接输入框与「从链接导入」按钮：粘贴视频网站的播放页链接（例如 `https://www.youtube.com/watch?v=…&list=…&start_radio=1`、哔哩哔哩的 `/video/BV…`）或直接指向视频文件的链接，服务器把视频下载下来作为背景。导入完成后它与本地上传的视频**完全等效**：实时预览、分享链接、导出的视频文件都以它为背景，大小提示与“由服务器压缩为 720p”、去除 / 保留原音与音量、构图（焦点 + 三种填充）、遮罩与虚化全部照常可用。

实现上只有“视频文件从哪来”这一步不同：服务器用 yt-dlp 下载 → 存成一个普通的临时视频 → 浏览器把它取回成 Blob、登记进会话内的视频登记表（同时记下服务器上那一份的 `serverVideoId`）。之后走的就是 §12 的同一条路径，没有为链接视频另开分支；项目与分享数据里也不保存来源链接。

### 14.2 未规定之处的选择

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 入口形式 | 「选择本地视频」按钮下方的一行输入框 + 按钮（回车也可提交）；已有视频时按钮变成「用链接视频替换」；下方一行小字说明支持范围与上限 | 与同一面板里现有控件的样式一致；不新增选项卡，上传与链接是同一件事的两种来源 |
| 谁来下载 | 服务器（yt-dlp），不是浏览器 | 视频网站的页面链接不是视频文件，浏览器受跨域限制既解析不了也下载不了；服务端解析是唯一可行的做法 |
| 用什么解析 | [yt-dlp](https://github.com/yt-dlp/yt-dlp) 官方独立可执行文件，固定版本 2026.12.12，按 SHA-256 校验后装进镜像；YouTube 需要的 JS 运行时直接用镜像里的 Node | 一个工具覆盖上千个视频网站与视频直链；自己为每个网站写解析既不现实也跟不上网站改版。独立可执行文件不需要在镜像里装 Python |
| 清晰度 | 最高 720p，优先 H.264 + AAC、≤ 30 fps、SDR、立体声，合并成 MP4；估算体积超过上限时依次降到 480p、360p，仍超过则拒绝并说明 | 导出的 MV 是 1280×720（或 720×1280），更高清晰度没有收益；H.264 + AAC 的 MP4 各浏览器都能直接播放与逐帧解码，多数情况下不需要再转码 |
| 播放列表链接（`&list=…`） | 只取链接指向的那一个视频（`--no-playlist`） | 示例链接就带 `list` 参数；用户要的是当前这个视频 |
| 上限 | 时长 ≤ 15 分钟（`VIDEO_URL_MAX_MINUTES`）；体积沿用上传上限 `MAX_VIDEO_UPLOAD_MB`（100 MB）；直播不支持；单次超时 300 秒 | 背景只用到歌曲长度；与本地上传同一上限，后续处理不需要区分来源 |
| 需要登录 / 会员 / 地区限制 / DRM 的视频 | 不支持，给出对应的中文提示并建议“自行下载后用「选择本地视频」上传” | 服务器上不存任何视频网站的账号或 Cookie |
| 网站偶发拒绝（如 YouTube 的“确认不是机器人”） | 整个导入自动重试，最多 3 次；仍失败则提示稍后再试或改用本地上传 | 本会话实测该拒绝是偶发的，重试一次通常就过 |
| 不带协议的链接（`www.youtube.com/watch?v=…`） | 自动补 `https://` | 从地址栏复制时常见 |
| 分享与压缩 | 直接复用服务器上那一份临时视频（`serverVideoId`），不用浏览器再上传一遍；过期（6 小时）后回退为重新上传 | 省一次 ≤ 100 MB 的上行 |
| 版权 | 输入框下方提示“请确认你有权使用该视频”；不做内容识别 | 能否使用某个视频取决于它的授权与网站条款，由使用者负责；与本地上传视频的情形相同 |

### 14.3 新增依赖与服务端保护

- 新增运行时依赖：yt-dlp 2026.12.12（Unlicense；镜像增大约 41 MB）。没有新增 npm 依赖。`YTDLP_PATH` 指向的文件不存在或 `VIDEO_URL_IMPORT_ENABLED=false` 时，`/api/config` 的 `videoUrlImport` 为 `false`，面板不显示链接输入框，其余功能不受影响。
- **SSRF 防护**（让服务器去访问用户给的地址，这是本功能最大的风险）：
  - 入口校验（`src/core/videoUrl.ts`，前后端共用）：只接受 `http(s)`；带账号密码的、IPv6 字面量、私网 / 回环 / 链路本地（含云元数据地址 169.254.169.254）IPv4 字面量、`localhost`、单标签主机名、`.local` / `.internal` / `.flycast` 等内部域名一律拒绝。
  - 出站防护代理（`server/egressGuard.ts`）：yt-dlp 与它调用的 ffmpeg 的所有连接都被 `--proxy` 指到一个只监听 127.0.0.1 的代理上。代理自己解析域名，**任何一条**解析结果不是公网地址就拒绝，然后连接到它验证过的那个 IP——网页跳转、播放清单里的分片地址、DNS 重绑定都绕不过去。只放行 80、443 与 ≥ 1024 的端口。
  - yt-dlp 以 `--ignore-config --no-plugin-dirs --no-cache-dir` 运行，链接放在 `--` 之后（长得像选项的链接不会被当成选项）。
- **资源保护**：每 IP 每小时 6 次；全站同时只下载一个，且不与视频转码同时进行（1 GB 内存的单机）；时长 / 体积 / 超时上限；全站每日导入总流量上限 `VIDEO_URL_IMPORT_DAILY_MB`（默认 500 MB，账本在 Volume 上，重启不清零）；下载前按估算体积的两倍检查磁盘余量（`VIDEO_DISK_RESERVE_MB`）；子进程低优先级；取消、超时、停机时结束整个进程组并删除工作目录；启动时清理上次被强杀留下的临时目录。任务用 `activity.beginWork()` 登记，下载期间不会空闲停机。
- **密钥**：yt-dlp 子进程的环境变量只有 `PATH`、`HOME`、`TMPDIR`、`LANG` 与 CA 证书路径，拿不到 `GEMINI_API_KEY` 等任何密钥（有测试）。可选的上游代理 `VIDEO_URL_PROXY` 可能带账号密码，按密钥对待：只放 Fly Secrets，不进前端配置、警告与日志（有测试）。
- **日志**：`video_url_import` 只记录结果类别、失败代码、来源网站类别（如 `youtube`）、清晰度、大小（KB）、时长与耗时；不记录链接、视频标题（有测试）。排查开关 `VIDEO_URL_IMPORT_DEBUG=1` 会把 yt-dlp 的原始报错打到 stderr，可能含链接与标题，默认关闭，查完即关。

### 14.4 成本影响（沿用 §10.4 的单价；机器规格、数量、区域都没有变）

| 项 | 影响 |
| --- | --- |
| 机器 | 规格不变。导入期间机器保持开机（单次 ≤ 5 分钟），按秒计费可忽略 |
| 入站流量（服务器从视频网站下载） | Fly 不计费 |
| 出站流量（浏览器把导入结果取回去） | 每次导入一次，大小 = 视频体积（720p 的 4 分钟 MV 约 20–40 MB，上限 100 MB）。由每日上限封顶：默认 500 MB / 天 → 每月最多约 15.5 GB → **最多约 $0.62 / 月** |
| Volume | 导入的视频是临时文件（6 小时清理），不长期占用；与上传的视频共用磁盘余量保护。随后生成分享时的占用同 §12.4 |
| 停机时的根文件系统 | 镜像增大约 41 MB → 约 $0.006 / 月 |

| 情形 | 原估算（§10.4） | 加上链接导入 | 合计 / 月 |
| --- | --- | --- | --- |
| 最坏：机器从不停机，1 GB Volume，其他出站 10 GB，**且每天把导入额度用完** | $9.05 | + $0.62 | **约 $9.67** |
| 预期：每天开机约 6 小时，其他出站 5 GB，每天导入 5 个约 30 MB 的视频 | 约 $2.6 | + 约 $0.19 | **约 $2.8** |

结论：默认配置下最坏情况仍不超过 $10 / 月，未达到“停下来汇报”的条件。默认每日上限定为 500 MB 就是按这个约束倒推的（最初打算用 1 GB / 天，最坏情况会到约 $10.3，所以调低）。需要注意的两点：

- 每天把导入额度用完时，触及 $10 所需的其他出站流量从约 33 GB 降到约 18 GB / 月。
- 如果以后把 Volume 扩到 3 GB 并写满（§10.4 的第二种最坏情形，$9.75），再加 $0.62 会超过 $10：扩容前应同时把 `VIDEO_URL_IMPORT_DAILY_MB` 调到 200 以下，或由所有者重新定上限。

可用的旋钮（都不涉及升配）：`VIDEO_URL_IMPORT_DAILY_MB`、`VIDEO_URL_MAX_MINUTES`、`VIDEO_URL_IMPORT_PER_IP_PER_HOUR`、`VIDEO_URL_IMPORT_ENABLED=false`。

### 14.5 实测（2026-12-21，本会话的沙箱：Linux、Node 22、ffmpeg 6.1.1、无头 Chromium、真实的 yt-dlp 2026.12.12，出站经会话代理）

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | 见本次提交说明与 CI |
| 示例形式的链接（`watch?v=…&list=…&start_radio=1`） | ✅ 只下载链接指向的那一个视频；得到 H.264 + AAC 的 MP4。短视频解析约 5 秒 + 下载约 2 秒 |
| 较长的视频（10 分 35 秒） | ✅ 720p 估算 105 MB 超过 100 MB 上限 → 自动改用 480p，63 MB，全程约 10–18 秒；把上限设为 40 MB 时降到 360p（30 MB） |
| 浏览器端到端（真实界面，示例歌曲） | ✅ 粘贴链接 → 「正在解析视频链接」→「服务器正在下载视频」→ 面板显示时长 / 尺寸 / 体积；预览里视频时间跟随歌曲时间（偏差 0.01 秒）、默认静音；超过分享上限时出现压缩提示 |
| 由服务器压缩为 720p | ✅ 直接用服务器上那一份，没有再上传；60 MB → 28 MB，提示消失（本地单核约 72 秒） |
| 分享 | ✅ 生成链接时只上传了音频（视频没有再传）；分享页从 `/api/shares/<id>/video` 播放该视频 |
| 保留原音 + 降低 30%、构图、遮罩 | ✅ 与上传的视频相同的控件与效果 |
| 导出 | ✅ 导出的视频文件以链接视频为背景，歌词叠在上面（抽取 9 秒处的画面确认），同步导出 MP3 |
| 视频文件直链（`…/flower.mp4`） | ✅ 导入成功 |
| 其他网站 | ✅ 哔哩哔哩、archive.org 的页面链接可以解析下载；Vimeo 的测试视频要求登录 → 按 14.2 提示不支持 |
| 不是视频的页面、已删除的视频 | ✅ 分别提示“无法从这个链接里找到可下载的视频”“视频不存在或已被删除” |
| 无效 / 内网 / `file://` 链接 | ✅ 直接返回 400 与中文说明，没有启动任何下载 |
| 取消 | ✅ 任务结束，工作目录与临时目录清空，没有残留的 yt-dlp / ffmpeg 进程 |
| 网站偶发拒绝 | 加重试之前，连续 8 次导入里有 1 次被 YouTube 以“确认不是机器人”拒绝；加上自动重试后未再遇到失败 |

自动化测试（CI 每次都跑，不联网，用 `test/fixtures/fake-yt-dlp.mjs` 顶替 yt-dlp）：链接校验 4 项、出站防护 4 项（含 DNS 重绑定、多条解析结果里混入内网地址、经上游代理）、导入流程 14 项（参数、清晰度回退、过大 / 过长 / 直播 / 需登录 / 不支持、偶发拒绝后重试成功、持续拒绝在 3 次后放弃、取消、超时、子进程环境不含密钥）、接口集成 4 项（开关、成功后预览 / 分享 / 压缩复用同一份文件、日志不含链接与标题、同时只下载一个、取消、每 IP 限流、每日流量上限、下载期间不空闲停机）。

### 14.6 未能在本会话实测的项与遗留风险（如实列出）

- **YouTube 对 Fly 出口 IP 的拒绝仍可能偶发**：上线后已实测一次成功（见 §14.7），但只是一次、测的是一个 19 秒的短视频，不能说明以后不会被拒。YouTube 对机房 IP 会不定期要求“登录以确认不是机器人”；遇到时应用自动重试（最多 3 次），仍失败则用户看到“视频网站暂时拒绝了服务器的下载请求…”并被引导改用本地上传，其他网站与视频直链不受影响。如果以后变成持续被拒，可选的做法（需要所有者决定，因为涉及额外费用或第三方服务）：给 `VIDEO_URL_PROXY` 配一个上游 HTTP 代理（放 Fly Secrets）；或接受“YouTube 不保证可用”。
- **yt-dlp 需要跟着网站改版升级**：版本固定在 Dockerfile，不会自动更新（自动更新会绕过校验值）。某个网站突然全部解析失败时，先升级 yt-dlp（改 `YTDLP_VERSION` 与两个 SHA-256）。
- 镜像构建（下载 yt-dlp、校验、`yt-dlp --version`）本会话没有 Docker 守护进程，未能在本地构建；已由 CI 的「Docker 镜像构建与冒烟测试」验证通过（见 §14.7）。arm64 的校验值取自发布页的 `SHA2-256SUMS`，未实际在 arm64 上构建（Fly 与 CI 都是 amd64）。
- Fly 的 shared-cpu-1x / 1 GB 上较长视频的真实耗时与内存（短视频已实测，见 §14.7）：yt-dlp 的独立可执行文件每次启动要先自解压（本地约 1–2 秒，共享 CPU 上会更慢），一次导入启动 2–4 次；音视频合并是流复制，不重新编码。未实测，超时（300 秒）与“不与转码同时进行”是为此留的余量。
- “访问跳转到内网地址的公网链接”这一条没有用真实网站端到端验证（沙箱里找不到可用的跳转服务），由出站防护的单元测试覆盖：所有连接都经过防护代理，与是否跳转无关。
- 版权与网站条款：本功能只提供技术手段；把第三方网站的视频下载下来用作 MV 背景并公开分享是否合规，取决于具体视频的授权与该网站的服务条款，需要使用者自行判断。若所有者不希望公开的 demo 提供这项能力，设 `VIDEO_URL_IMPORT_ENABLED=false` 即可关闭。

### 14.7 真实部署验收（2026-12-21）

| 项 | 结果 |
| --- | --- |
| PR 的 CI（`build-test`，含 Docker 镜像构建与冒烟测试） | ✅ 通过：固定版本的 yt-dlp 下载、SHA-256 校验、`yt-dlp --version`、以非 root 用户运行、`/api/health` 返回 `"ytdlp":true` |
| 合并进 `main` 后的自动部署（合并提交 `b771978`） | ✅ `build-test` 与 `deploy` 均成功，没有触发回滚 |
| 线上 `/api/health` | ✅ `commit` 为 `b771978…`，`ffmpeg: true`，`ytdlp: true`，`accessMode: byok` |
| 线上 `/api/config` | ✅ `videoUrlImport: true`，`videoUrlMaxMinutes: 15` |
| 已有分享（`HEALTH_SHARE_ID`） | ✅ 仍可打开 |
| 线上实际导入一次（示例形式的 YouTube 链接，带 `&list=…&start_radio=1`，19 秒的短视频） | ✅ 14 秒完成，得到 629 KB 的 MP4；没有被 YouTube 拒绝 |

没有在线上验证的：较长视频（需要降清晰度、接近体积上限）的导入耗时与内存；线上的浏览器端到端（导入后预览 / 分享 / 导出，这部分只在本地跑过，见 §14.5）；哔哩哔哩等其他网站从 Fly 出口的可用性。

## 15. 视频背景：封面选择（2026-12-21）

### 15.1 功能

「更换背景 → 上传视频」里，当前视频缩略图卡片的右侧新增「视频封面」：一个显示所选画面的小窗、一条覆盖整段视频的时间线滑块、「上一帧 / 下一帧」（按 1/30 秒步进）、「恢复默认」和「在预览中查看封面」。拖动时小窗实时显示那一帧，停下后这一帧即成为封面。封面是歌词 MV 未播放时呈现的画面：页面上的预览、分享页打开后未播放时、导出窗口的成片预览（拖到开头时）都是它；导出的视频文件里它是第一帧。本地上传的视频与从链接导入的视频用的是同一个控件、同一份数据，没有区别。

### 15.2 数据怎么存、怎么传

- **存储**：视频背景设置（`customBackground`，`type: 'video'`）里追加两个成对的字段——`coverTimeSec`（所选那一帧在视频时间线上的位置，秒，精确到毫秒）与 `coverDataUrl`（那一帧的画面：JPEG dataUrl，长边不超过 1280 像素，长度不超过 1,400,000 字符）。两者缺省 = 没选过封面，画面与本次改动前逐项相同。存画面而不是只存时间点，是因为分享页和导出都要在视频尚未解码出任何一帧之前就能画出封面，而且同一时间点在不同浏览器 / 解码器里取到的帧可能差一帧；存下来的图保证三处看到的是同一张。时间点留着，是为了再次打开面板时滑块能回到原位。
- **预览**：播放器把 `coverDataUrl` 加载成图片，作为 `backgroundVideoCover` 交给渲染器。渲染器里只有一条规则（`isVideoCoverMoment`）：歌曲时间还在开头（小于 0.03 秒，短于 30 fps 的一帧）时，背景画封面而不是视频帧；构图、遮罩、虚化与之后的视频画面完全相同，歌名卡等叠加内容照常。所以停在开头看到的是封面，一播放就是视频；中途暂停显示的是暂停处的画面，不是封面。
- **分享链接**：两个字段加进了视频背景的分享白名单 `sanitizeVideoBackgroundForShare`——前端组装分享数据（`buildSharePayload`）与服务端写 `meta.json`（`/api/shares`）用的是同一个函数。服务端只接受 JPEG / PNG / WebP 的 base64 dataUrl 且不超过长度上限，否则把封面整个丢弃（分享照常生成，开头显示视频的开头）；时间点会夹回视频长度以内。分享页读回 `meta.json` 后走与预览相同的代码。分享链接格式与已有字段的含义都没有变；旧分享没有这两个字段，表现不变。
- **导出**：导出时把 `coverDataUrl` 加载成图片交给同一个渲染器。逐帧导出（WebCodecs → MP4）第 i 帧的歌曲时间是 i / fps，所以只有第 0 帧满足上面的规则——文件的第一帧就是封面，第二帧起是视频画面。实时录制路径（浏览器不支持逐帧导出时的退路）在开始录制之前先把开头这一帧画到画布上，录到的第一帧同样是封面。

### 15.3 未规定之处的选择

- **封面只替换背景画面**：歌名卡、左上角小标题、遮罩与虚化仍然照常画在封面上（它是「这支 MV 的第一帧」，不是一张单独的图片）。想要干净的封面可以关掉中央歌名卡（已有的开关）。
- **封面在成片里只占一帧**（30 fps 下 1/30 秒），不加停留时间：歌曲与歌词的时间轴不变。多数播放器和平台会把第一帧当作缩略图。
- **不做独立的封面图片上传**：需求是「在视频时间线上选一帧」；封面图的尺寸跟随视频（不放大），长边超过 1280 时缩小。
- **换了视频，封面回到默认**（那一帧已经不属于新视频）；同一段视频经「由服务器压缩为 720p」后沿用原封面。
- **缩略图卡片显示的是当前封面**（没选过时仍是原来的首帧图）。
- 画面细节很多、JPEG 超过长度上限时，按（1280, 0.86）→（1280, 0.74）→（960, 0.8）→（960, 0.66）→（640, 0.7）依次降低尺寸 / 质量，保证总能存下来。

### 15.4 成本影响

机器规格、数量、区域都没有变，没有新增服务端计算、后台任务或依赖。唯一的增量是选了封面的视频分享的 `meta.json` 变大：上限约 1.4 MB；实测满屏噪点的 1080p 画面（JPEG 的最坏情况）是 0.85 MB，细节丰富的 1080p 画面约 0.13 MB（见 §15.5）。相比同一分享里最多 30 MB 的 `video.bin`，对 Volume 占用与出站流量的影响在 5% 以内，§12.4 / §14.4 的估算（最坏约 $9.67 / 月）不需要调整。

### 15.5 实测（2026-12-21，本会话的沙箱：Linux、Node 22、ffmpeg 6.1.1、无头 Chromium，生产构建）

测试视频是 6 秒的三段纯色（0–2 秒红、2–4 秒绿、4–6 秒蓝，画面上烧了时间码），这样画布和导出文件里是哪一帧可以直接从颜色读出来。

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | ✅ 全部通过（测试 233 项，其中 11 项是本次新增：封面的读写与校验、分享白名单、渲染器规则、分享往返） |
| 本地上传的视频：没选封面时停在开头 | ✅ 画面是红色（视频开头），与改动前一致 |
| 拖到 3 秒 | ✅ 状态显示「视频 0:03.00 处的画面」，停在开头的预览变成绿色 |
| 播放 1 秒 / 中途暂停 | ✅ 画面是红色（视频自己的画面），暂停处不显示封面 |
| 「在预览中查看封面」 | ✅ 预览回到 0:00 并暂停，画面是绿色 |
| 「下一帧 / 上一帧」 | ✅ 0:03.00 ↔ 0:03.03 |
| 调虚化滑块后封面仍在；改拖到 5 秒 | ✅ 预览变成蓝色 |
| 分享往返 | ✅ `meta.json` 里 `coverTimeSec: 5`、`coverDataUrl` 为 JPEG dataUrl，没有 `videoId`；新页面打开分享链接未播放时是蓝色，播放 1 秒后是红色 |
| 导出（实时录制路径，VP9）| ✅ 文件第 0 帧（pts 0）是蓝色、带 5 秒的时间码（封面），第 1 帧起是红色 |
| 导出（逐帧 MP4 路径，H.264，540 帧）| ✅ 第 0 帧蓝色（封面），第 1 帧红色，第 60 帧（2 秒）绿色，第 150 帧（5 秒）蓝色。这个无头 Chromium 没有 AAC 编码器，测试里用一个不出声的替身让这条路径跑起来，所以这一项只验证了视频帧，没有验证该路径的音轨 |
| 从链接导入的视频（视频直链，经同一个「从链接导入」入口）| ✅ 封面控件照常出现；拖到 6 秒后停在开头的预览随之改变；9:16 下同样生效；「恢复默认」后画面与最初完全相同 |
| 换成另一段视频 | ✅ 封面回到「默认（视频开头）」 |
| 封面图的尺寸与体积（经面板实际截帧）| ✅ 1920×1080 → 1280×720，1080×1920 → 720×1280，640×360 不放大；dataUrl 长度：满屏噪点 847,007 字符、细节丰富的画面 125,819 字符、纯色 8,979 字符，都在 1,400,000 的上限内，没有触发降质 |

未能在本会话实测：Safari / Firefox 与手机浏览器；iOS Safari 上对未播放过的视频逐帧 seek 取画面的表现（封面小窗依赖它）；逐帧 MP4 路径的音轨（见上）；本次验证时 YouTube 对沙箱出口做了机器人校验，链接导入这一项用的是视频直链而不是 YouTube 页面链接（导入之后两者是同一种本地文件，§14.5 已分别验证过导入本身）。

### 15.6 真实部署验收（2026-12-21）

| 项 | 结果 |
| --- | --- |
| PR 的 CI（`build-test`，含 Docker 镜像构建与冒烟测试） | ✅ 通过 |
| 合并进 `main` 后的自动部署（合并提交 `524a7dd`） | ✅ `build-test` 与 `deploy` 均成功，没有触发回滚 |
| 线上 `/api/health` | ✅ `commit` 为 `524a7dd…`，`ffmpeg: true`，`ytdlp: true`，`accessMode: byok` |
| 首页与已有分享（`HEALTH_SHARE_ID`） | ✅ 都能打开 |
| 线上浏览器实测（无头 Chromium，§15.5 的三色测试视频，本地选择、不上传）：没选封面时停在开头 | ✅ 视频开头（红色） |
| 拖到 5 秒处 | ✅ 状态显示「视频 0:05.00 处的画面」，停在开头的预览变成那一帧（蓝色） |
| 播放 1 秒 | ✅ 视频自己的画面（红色） |
| 「在预览中查看封面」 | ✅ 预览回到 0:00 并暂停，画面是封面 |
| 「恢复默认」 | ✅ 回到视频开头的画面 |
| 上述过程中对服务器的写请求 | ✅ 没有（选封面与预览全部在浏览器内完成） |

没有在线上验证的：生成分享链接（会在生产数据里留下一条测试分享，所以没有做）与导出视频——这两项只在本地用同一份代码验证过（§15.5）；线上从 YouTube 链接导入之后再选封面。


## 16. 视频背景：多条视频播放列表（2026-12-22）

### 16.1 功能

视频背景从「一条视频」升级为「播放列表」，做法参照图片轮播（`images` 数组 + 选中的 id）。

- **添加**：「更换背景 → 上传视频」里的本地文件选择框可以多选；粘贴链接（YouTube / 哔哩哔哩 / 视频直链，服务端下载规则不变：最高 720p、≤ 15 分钟、≤ 100 MB）一次添加一条。添加是**追加**到列表末尾，不替换已有的。多个文件逐个处理，某一个失败（解不了、转码失败、超过上限……）只在「没有处理成功」的列表里记下它的文件名和原因，其余照常加入；失败的链接只报这一条，输入框里的链接留着方便修改。
- **播放**：按列表顺序依次播放，条与条之间直接硬切（没有转场）；每一条自己不循环。列表总时长比歌曲短时整表从头循环，比歌曲长时在歌曲结束处截断。预览、分享页、导出三处用同一个时间映射，seek 到任意时刻都由它算出该播第几条第几秒。
- **管理**：缩略图列表（封面帧 / 首帧 + 序号 + 时长 + 是否保留原音），可删除、拖动排序（也有 ‹ › 按钮，方便触屏与键盘）、点选后编辑这一条的封面、原音与构图；底部构图区有「前一条 / 后一条」（键盘 ← / → 同样可用，到头不循环，与图片版一致）。顶部显示条数、总时长、歌曲时长，以及「整表循环约 N 遍」或「在歌曲结束处截断：播到第 n 条的 m:ss，后面 k 条不会出现」（轮不到的条目在缩略图上有标记）。
- **分享**：每条视频的文件逐条上传，服务端按列表顺序存成 `video-0.bin`、`video-1.bin`…，经 `/api/shares/<id>/video/<序号>` 读取。
- **导出**：两条导出路径（逐帧 MP4 / 实时录制）都按同一个时间映射合成多条背景；第一帧仍是封面（取列表第一条选定的封面）。

### 16.2 数据怎么存、旧数据怎么办

- **项目里**：`customBackground = { type: 'video', videos: [...], scrimOpacity, blurPx }`。`videos` 的每一项保留原来单条视频的全部字段（`videoId`、文件名、类型、时长、尺寸、体积、是否有音轨、首帧小图、封面 `coverTimeSec` / `coverDataUrl`、原音 `audioMode` / `audioReductionPercent`、构图 `focalX` / `focalY` / `fit`），另加一个列表内的 `id`。
- **压暗遮罩与虚化是整个背景共用的（全局），其余设置逐条**。选全局的理由：与图片轮播一致；硬切时歌词的对比度不会忽明忽暗；构图编辑区本来就把这两项当作共用参数来预览；实现上少一组「逐条 / 应用到全部」的状态。封面、原音、构图逐条是因为它们本来就跟着某一段画面走。
- **旧项目与旧分享**（设置直接写在 `customBackground` 上、没有 `videos`）：所有读取都经过 `getBackgroundVideos`，它把旧数据当成只有一条的列表，各项设置原样带过去，显示与以前逐项相同；只有一条时时间映射与原来的 `mapSongTimeToVideoTime` 逐位相同（有对照测试），播放仍用 `<video loop>` 与浏览器报告的时长，行为没有变化。旧分享的 `meta.json` 不改写。
- **分享的 `meta.json`**（只追加）：`customBackground.videos[]`、`videoMimeTypes[]`（与列表按位置对应）。改动之前的视频分享是 `customBackground` 上的平铺字段 + `videoMimeType` + 单个 `video.bin`，读取端两种都认：`video.bin` 就是第 0 条，原来的 `/api/shares/<id>/video` 路径继续可用（新分享上它等于第 0 条）。`GET /api/shares/<id>` 多返回一个 `videoUrls` 数组（与 `customBackground.videos` 按位置对应），`videoUrl` 仍然给出（= 第一条）。
- **白名单**：`sanitizeVideoBackgroundForShare` 改为输出列表形式，前端 `buildSharePayload` 与服务端 `/api/shares` 仍是同一个函数；`videoId` 不进分享；列表项的 `id` 只接受 `[A-Za-z0-9_-]{1,40}` 且不重复，否则按位置重新编号。提交时 `serverVideoIds` 与 `videos` 按位置一一对应，个数对不上直接 400；旧客户端的单个 `serverVideoId` 仍然接受。

### 16.3 未规定之处的选择

- **总量上限按「合计」算**：`SHARE_VIDEO_MAX_MB`（默认 30 MB）现在是一个分享里**全部视频合计**的上限，不是每条 30 MB；另加条数上限 `SHARE_VIDEO_MAX_COUNT`（默认 8，可调范围 1–20）。这样单个分享占用的 Volume 与出站流量和只有一条视频时一样有界（见 §16.5）。两项都写在面板里（「最多添加 N 条……合计不能超过 X MB」+ 当前用量「n / N 条 · 合计 a / X MB」）。
- **条数在添加时就拦**（到上限后添加按钮禁用，多选超出的文件逐条报「达到上限，未添加」），服务端生成分享时再查一遍（413 `SHARE_VIDEO_TOO_MANY`）。**合计体积只在生成分享时拦**（前端预检，不白传；服务端 413 `SHARE_VIDEO_TOO_LARGE`）：预览与导出用的是浏览器里的本地文件，不占服务器，所以不受合计体积限制——这与改动前「一条大视频可以预览 / 导出，只是不能分享」的行为一致。合计超限时面板里有黄色提示。
- **合计超限时的「由服务器压缩」**：每条视频按时长占比分到一份体积，只压超出自己份额的那几条（逐条进行，转码接口新增可选参数 `targetBytes`，服务端不会让它超过分享总上限）；压完合计一定落回上限内。份额小到画质没法看（视频码率低于 250 kbps）时那一条会失败并提示截短或减少视频。
- **封面**：整个背景的封面取**列表第一条**选定的那一帧（规则不变：未播放时的画面、导出的第一帧；整表循环回到第一条时不再出现）。其余各条也能选封面，但只用作列表缩略图，面板里写明了「把这一条排到最前面，它的封面就会生效」。分享里只保存第一条的封面（分享页不能编辑背景，其余的存了只会白占磁盘）。
- **新加的一条沿用上一条的原音处理与填充方式**（一组视频通常用同一种），焦点回到居中；原音设置与填充方式都有「应用到全部」。
- **时长无效（探测不到）的条目不占时间**，播放时跳过。
- **时间基准**：多条时用项目里记录的各条时长（探测时取得）算切点，三处一致；与文件实际时长相差的零头表现为切点前定格极短的一瞬，不影响同步。
- **硬切的衔接**：下一条提前加载并停在开头，切换时只是换一个 `<video>` 出画面并开始播放，不重新加载。
- 页面信息行：一条时与以前相同；多条时显示「n 条 · 已去除原音 / 保留原音 / 部分保留原音」。

### 16.4 内存与资源

- 预览、分享页与实时录制：只有两个 `<video>`（当前条 + 预载的下一条），其余条目不加载、不解码；只有一条时第二个是空的。实测 3–4 条的列表里页面上始终只有 2 个视频元素。
- 逐帧导出：同一时间最多两个解码器（当前条 + 下一条），切过去之后上一条的解码器关闭。
- 原音混音：保留原音的各条一条一条解码、混进歌曲、释放，不同时持有全部解码结果；去除原音的、以及在歌曲结束后才轮到的条目不解码。
- 视频文件（Blob）本身仍登记在会话内的 `backgroundVideoStore`，从列表里删除的条目由 `App.tsx` 统一释放。

### 16.5 成本影响（沿用 §10.4 / §12.4 / §14.4 的单价；机器规格、数量、区域都没有变）

| 项 | 影响 |
| --- | --- |
| 机器 | 规格不变，没有新增后台任务。「由服务器压缩」对多条视频是逐条排队转码（全站仍然同时只转一个，每 IP 每小时 6 次的限流不变） |
| Volume | **每个视频分享永久占用仍然 ≤ 30 MB**（合计上限），所以 §12.4「约 23 条满额视频分享」的估算不变；只是这 30 MB 现在可以分成最多 8 个文件。`meta.json` 里每条视频多一张首帧小图（长边 640 的 JPEG，通常几十 KB，上限约 0.3 MB / 条），封面只存第一条的，相对视频文件可以忽略 |
| 临时文件 | 每条视频的上传 / 导入 / 转码与以前是同一套上限（单文件 ≤ 100 MB、6 小时清理、磁盘余量保护、每 IP 上传分片限流）。一个人现在可以连续添加多条，但链接导入仍受每日总流量 `VIDEO_URL_IMPORT_DAILY_MB` 封顶 |
| 出站流量 | 一次视频分享完整播放下载的视频合计仍然 ≤ 30 MB（而且只在轮到某一条之前才去取它，没播到的不下载）；§12.4 的「约 900 次 / 月触顶」不变。链接导入的出站上限（§14.4，最坏约 $0.62 / 月）不变 |

结论：最坏情况仍是 §14.4 的约 $9.67 / 月，没有达到「停下来汇报」的条件，也不需要升配。**如果以后想把上限改成「每条 30 MB」或调高 `SHARE_VIDEO_MAX_MB`，Volume 与出站的估算要按 §12.4 重做**（8 条 × 30 MB 的话，1 GB 的 Volume 只够存 3 个满额分享）。可用的旋钮：仓库 Variables 里的 `SHARE_VIDEO_MAX_COUNT`、`SHARE_VIDEO_MAX_MB`（CD 已加上透传）。

### 16.6 实测（2026-12-22，本会话的沙箱：Linux、Node 22、ffmpeg 6.1.1、无头 Chromium，生产构建）

测试视频是纯色片段（红 3 秒带 440 Hz 音轨、绿 4 秒竖屏无音轨、蓝 5 秒带 880 Hz 音轨，另有一条前半红后半黄的 3 秒片段、一条浏览器解不了的 AVI、一个不是视频的文件），这样画布和导出文件里是哪一条可以直接从颜色读出来；歌曲是 18 秒的示例作品。

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | ✅ 全部通过（测试 261 项，其中 28 项是本次新增：时间映射与单条对照、预载槽位、列表操作、循环 / 截断说明、分享额度与压缩份额、按条混音、渲染器按时间挑条目与逐条构图、旧数据基线、播放列表分享往返、旧版分享照常打开、条数 / 合计上限、转码目标体积） |
| 多选 4 个文件（3 个正常 + 1 个不是视频） | ✅ 加入 3 条；失败列表里只有那一个文件及原因，「其余视频不受影响」；汇总显示「已添加 3 条 · 总时长 0:12 · 歌曲 0:18 · 比歌曲短，整表循环约 1.5 遍」 |
| seek 映射（暂停状态，12 个时刻） | ✅ 红 0–3、绿 3–7、蓝 7–12，随后整表循环：红 12–15、绿 15–18；全部正确 |
| 连续播放整首歌（每 40 毫秒采样画布） | ✅ 切换点在 3.04 / 7.03 / 12.02 / 15.03 秒（硬切，误差在一两帧内），切点之外没有一次采到错误的条目 |
| 页面上的视频元素数量 | ✅ 始终 2 个（当前条 + 预载的下一条） |
| 排序（‹ › 按钮 / 拖动缩略图）、删除、点选、「前一条 / 后一条」、键盘 ← / → | ✅ 顺序与画面随之改变；删除后选中项顺延 |
| 逐条原音 | ✅ 给红色那条设「保留原音、降低 40%」：轮到它时出画面的视频元素音量 0.6、不静音，轮到别的条时静音；没有音轨的那条「保留原音」不可选；信息行显示「3 条 · 部分保留原音」 |
| 从链接添加（经真实的导入接口与流程，下载端用仓库里不联网的假 yt-dlp） | ✅ 追加到末尾；需要登录的链接只报这一条的错误，列表不变 |
| AVI（浏览器解不了）| ✅ 服务器转码后追加为第 4 条 |
| 条数上限（测试时设为 4） | ✅ 第 4 条之后添加按钮禁用，再从链接添加提示「列表已有 4 条，达到上限，未添加」 |
| 分享往返（4 条） | ✅ 磁盘上是 `video-0.bin`…`video-3.bin`，`videoUrls` 4 个；新页面打开分享链接，6 个时刻的画面都是该播的那一条；分享页同样只有 2 个视频元素 |
| 合计超限（测试时上限设为 1 MB，两条共 1.6 MB） | ✅ 面板显示黄色提示与「合计 1.6 / 1.0 MB」；直接点「生成分享链接」被前端拒绝并说明原因，没有上传任何视频分片；点「由服务器压缩其中 2 条」后合计 0.6 MB，随后分享成功 |
| 改动之前的视频分享（按旧格式手工造的 `meta.json` + `video.bin`） | ✅ 照常打开：3 秒的视频循环播放（6 个时刻的画面都正确），原音降低 40% 仍然生效，页面请求的还是 `/api/shares/<id>/video`，信息行与以前相同 |
| 导出（实时录制路径，VP9 + Opus） | ✅ 第一帧是第一条选定的封面（黄色），随后红 → 黄（第一条自己的画面）→ 绿 3 秒 → 蓝 7 秒 → 第一条 12 秒 → 绿 15 秒；音轨里 440 Hz 只出现在第一条的两段（0–3、12–15 秒），880 Hz 只出现在蓝色那条（7–12 秒），同步导出的 MP3 里两者都没有 |
| 导出（逐帧 MP4 路径，H.264） | ✅ 第 0 帧是封面，第 1 帧（0.034 秒）起是第一条的画面；3.05 / 7.05 / 12.05 / 15.05 秒处已是下一条，6.95 / 11.95 / 14.95 秒处仍是上一条（切点精确到帧）。这个无头 Chromium 没有 AAC 编码器，测试里用替身让这条路径跑起来，所以只核对了视频帧；音轨与实时录制路径用的是同一份混好的音频 |
| 浏览器控制台 | ✅ 上述过程没有报错 |

未能在本会话实测：Safari / Firefox 与手机浏览器——尤其是 iOS Safari 上硬切时「保留原音」的那一条能否不经点击直接出声（它的自动播放限制比桌面严格；出不了声时会退回静音播放，画面不受影响）；逐帧 MP4 路径的音轨（见上）；真实的 YouTube / 哔哩哔哩链接（本次只改了「导入之后加到哪里」，导入流程本身没有动，§14.5 / §14.7 已验证过）；很长的列表与很大的文件（20 条、每条上百 MB）下的内存占用。

## 17. 视频背景：画面裁切（2026-12-23）

### 17.1 功能

「更换背景 → 上传视频」里每条视频多一张「画面裁切」卡片（在「视频原音」与「构图」之间）：选「框选裁切」后，在原视频画面上拖出一个矩形，框外的内容（自带的标题、水印等）被丢弃，框内的画面放大铺满画幅。预览、分享页、导出三处一致。

- 框可以直接拖出来，也可以拖四边 / 四角调整、在框内拖动移动位置、在框外重新拖一个；键盘可用（方向键移动或缩放，Shift 加大步长）；触屏可用。
- 「框选比例」：自由 / 16:9 / 9:16。锁定后的框在对应画幅里正好铺满，所见即所得。
- 「换个时刻看看」：滑杆只换框选底图显示的时刻，用来确认中途才出现的水印也在框外；不改动任何设置。
- 选「完整画面」就恢复；再切回「框选裁切」框还在，方便对比。多条视频时可以「裁切应用到全部」。

### 17.2 与构图、画幅的衔接

先裁切、后构图：保留的那一块当作“原视频”，三种填充方式、焦点、16:9 / 9:16 都只作用在它上面。

- 「裁切铺满」：这一块铺满画幅；它的比例与画幅不同时，仍按焦点再裁掉一点（构图预览下方写「再裁掉 N%」，正好时写「正好铺满」）。「模糊填充 / 纯色留边」：完整显示这一块，模糊的留边也只用它生成。
- 构图卡片的焦点面板只显示保留的那一块。改框时焦点会换算，仍指着原画面里的同一个主体；从没调过焦点的保持居中。
- 导出前的裁切提醒按裁切后的画面计算，用户自己框掉的部分不算。

### 17.3 数据与兼容

- 列表里每条视频追加可选字段 `crop = { x, y, width, height }`（以原画面宽高为 1，最小边长 0.1）。没有该字段的旧项目 / 旧分享画面不变（绘制调用逐项相同，有对照测试）。分享白名单两端同一个函数，只留四个数字。
- 视频文件不裁剪、不重新编码：分享里存的仍是完整视频，裁切在绘制时进行。没有新增接口、依赖与服务器开销，§16.5 的成本估算不变。**因此拿到分享链接的人直接下载视频文件时，看到的仍是完整画面**；裁切是排版手段，不能用来隐藏敏感内容。
- 逐帧导出的解码尺寸改为按保留区域算：以前整帧先缩到长边 1280，2K / 4K 视频裁掉一半后会发虚。

### 17.4 实测（2026-12-23，本会话的沙箱：Linux、Node 22、无头 Chromium，生产构建）

测试视频外圈是红色（代表要去掉的内容）、中间左绿右蓝，画面里有没有框外内容可以直接数红色像素。

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | ✅ 全部通过（测试 278 项，其中 17 项是本次新增） |
| 预览：三种填充方式 × 两种画幅 | ✅ 裁切前红色占 44%，裁切后六种组合都是 0 |
| 分享往返（含选定的封面） | ✅ `meta.json` 里有 `crop`；新页面打开后开头封面、播放中、切到 9:16 都没有红色 |
| 导出（逐帧 MP4 路径，540 帧逐帧检查；裁切铺满 / 模糊填充 9:16，裁切铺满 16:9） | ✅ 每一帧红色都是 0；2560×1440 视频裁掉一半后 4 像素宽的黑白条纹仍是满对比度。这个无头 Chromium 没有 AAC 编码器，音轨用了替身，所以只核对画面 |
| 导出（实时录制路径，裁切铺满 16:9 / 模糊填充 9:16） | ✅ 导出文件里红色都是 0 |
| 拖出 / 移动 / 拖边 / 拖角 / 框外重画 / 误点 / 键盘 / 比例锁定 / 开关来回 | ✅ 框的位置与预期一致；来回切换比例框不会越换越小 |
| 手机尺寸触屏（模拟 iPhone 13 尺寸与触摸） | ✅ 可以拖出与调整，拖动时页面不跟着滚动，没有横向溢出 |

未能在本会话实测：Safari / Firefox 与真机。选定的封面截图长边最多 1280，1080p 以上的视频裁掉很多时，开头那张封面会比随后的视频画面略软。

## 18. AI 接口 429 容错：模型池、翻译多引擎、串行队列（2026-12-23）

### 18.1 根因

线上报错（对齐，访客自带 Key）的文案是「AI 接口请求频率暂时受限（429）……」。

**能确定的**

- 429 来自 Google，不是本站的限流：本站自己的限流文案是「AI 请求过于频繁：每个网络地址每小时最多……」。
- 不是带每日配额标识（`PerDay`）的 429：那种情况旧代码会写「今日调用配额已用尽」。所以是每分钟限额（RPM / TPM），或 Google 没有注明是哪一项的 429。
- 旧代码扛不过一分钟的限流窗口。用真实 `server.ts` + 真实 SDK + 模拟上游（返回 Google 官方格式的 429）实测旧代码：

| 上游返回 | 对齐（旧） | 翻译一批（旧） |
| --- | --- | --- |
| 每分钟限额，37 秒后恢复 | 4 次请求、9.2 秒后放弃 | **15 次请求**、23.0 秒后放弃 |
| 每日配额 | 3 次、4.4 秒 | 15 次、23.2 秒，且**误报**成「频率暂时受限」 |
| 429，没注明是哪一项 | 4 次、9.0 秒 | 15 次、22.7 秒 |

由此得出旧代码的三个缺陷：

1. 对齐的整条重试链只有约 9 秒，而且不看 Google 给的恢复时间，每分钟限额下必然失败；只有两个模型可换，且只有「主模型每日配额」会冷却。
2. 翻译用的 Interactions SDK 默认会在背后再重试 4 次，一批翻译被放大成最多 15 次请求，自己就能把每分钟配额用光。
3. 翻译链路认不出每日配额（SDK 把细节放在 `err.error`，旧代码只看 `err.message`）。

**不能确定的**：那一次具体是 RPM 还是 TPM、那把 Key 是不是免费层、失败前是否刚点过翻译。旧日志没有记 `quotaId`，本会话也没有 Fly 日志权限与真实 Key。新日志会记下 `limit` / `quotaId` / `retryAfterSec`，再出现时可以直接看出来。

### 18.2 改动

| 项 | 做法 | 位置 |
| --- | --- | --- |
| Gemini 模型池 | 对齐 / 翻译：hydrogen → helium → flash-lite；听写：transcribe → hydrogen → helium → flash-lite。429 / 404 立刻换下一个；冷却期内直接跳过；全部被限才按指数退避等待，最多再试 3 轮 | `server/modelPool.ts`、`server/upstreamErrors.ts` |
| 翻译多引擎 | 访客可另填 Claude / OpenAI Key（BYOK），在「AI 访问」选首选引擎，默认 Gemini；首选引擎被限时自动换到其他已填 Key 的引擎 | `server/translateEngines.ts`、`server/accessControl.ts` |
| 请求数不再放大 | 三家 SDK 的自带重试全部关掉，重试只由模型池决定；浏览器取消翻译后服务器也停止重试 | `server.ts` |
| 串行队列 | 浏览器同一时间只发一个 AI 请求（对齐占住整个任务期间）；翻译全部被限且 2 分钟内能恢复时倒计时后自动重试，最多 2 次 | `src/api/aiQueue.ts` |
| 幂等 | 同一 Key + 同一音频内容 + 同一歌词的对齐任务只跑一次；浏览器超时后重新点击直接取回结果；听写成功但对齐失败时，重试不再重复听写（识别结果在内存里留 30 分钟） | `server.ts` |
| 可观测 | 界面提示、控制台 `[LyricStage AI]`、「AI 访问 → 最近的 AI 调用」；服务端日志记限额类别 | `src/core/aiRun.ts`、`src/api/aiRunLog.ts` |

503（服务繁忙）的重试顺序与以前一致，走完仍不行才多试一个 helium。对齐算法、时间轴、渲染、导出与分享格式都没有改；`AiRunInfo` 不进项目与分享数据；翻译接口的响应体字段不变（实际用的模型放在响应头 `X-AI-Run`）。

### 18.3 改后实测（2026-12-23，本会话的沙箱，同一套模拟上游）

上游**一直**返回 429 时：

| 上游返回 | 对齐（新） | 翻译一批（新，只填了 Gemini Key） |
| --- | --- | --- |
| 每分钟限额，37 秒后恢复 | 换 3 个模型后等恢复再试，12 次、119.0 秒后报错（中途恢复就直接成功） | 3 次、0.1 秒返回；页面倒计时后自动重试 |
| 每日配额 | 3 次、0.3 秒，写明太平洋时间 0 点恢复 | 3 次、0.1 秒，同左 |
| 429，没注明是哪一项 | 12 次、58.2 秒（退避 8 → 16 → 32 秒，盖过一分钟窗口） | 9 次、25.0 秒，之后页面倒计时 |

| 项 | 结果 |
| --- | --- |
| `bun run typecheck` / `bun run test` / `bun run build` | ✅ 全部通过（测试 340 项，其中 62 项是本次新增） |
| 主模型 429 → 对齐自动降级成功，界面有提示 | ✅ 只多 1 次请求；下一次任务直接跳过被限的模型 |
| 主模型设成不存在的模型 | ✅ 改用 helium 完成 |
| Gemini 429 → 翻译切到 Claude / OpenAI | ✅ 两家都成功，界面写明已切换 |
| 全部引擎被限 | ✅ 写明哪家哪个模型、哪一项限额、多久恢复、建议动作 |
| 连点「生成歌词视频」、断网重试、重新上传同一段音频 | ✅ 只有一个任务、一次模型调用；不同 Key 不会拿到别人的任务 |
| 对齐与翻译同时点 | ✅ 同时在途的 AI 请求最多 1 个，后点的显示「排队中」 |
| 三家 Key 与歌词 | ✅ 不在服务端日志里；Key 不在数据目录里 |

未能在本会话实测：真实的 Gemini / Claude / OpenAI Key。请求格式按官方文档与 SDK 类型写，并用真实 SDK 打到模拟上游；真实模型的翻译质量、真实 429 的字段要上线后用自己的 Key 验证。Safari / Firefox 与真机没有测。

### 18.4 成本

费用都由访客自己的 Key 承担，站点成本不变：没有新增机器、磁盘与接口；镜像多两个 SDK（约 72 MB 磁盘），只在有人用到对应引擎时才加载。等限流恢复期间任务算“进行中”，机器不会空闲停机，单个任务累计最多多等 150 秒。

## 19. Gemini 余额 / 消费上限的处理（2026-12-27）

### 19.1 根因

线上报错（对齐，访客自带 Key）：「Gemini 的 3 个模型都被限流（429）：…… 余额或消费上限已用尽，需充值或调高消费上限」。

**能确定的**

- 不是把普通限流误判成余额问题：只有 Google 返回的文字里出现预付余额 / 消费上限，才会走到这句文案；Google 通用的 429 文案（`check your plan and billing details`）不会命中，有测试覆盖。
- 用的是访客自己的 Key，不是站点的 Key（两者的建议文案不同）。
- 预付余额与层级上限按**结算账号**算、项目上限按项目算，池内三个模型必然一起用不了。

**不能确定的**：三种情况里具体是哪一种。旧代码把 402 也写成 429，日志与文案都不区分；另外 Google 论坛上有余额充足却仍报余额用尽的反馈，要以 AI Studio 账单页显示的余额为准。

旧代码的缺陷（均已用单元测试复现）：

1. Google 从 2026-09-18 起用 HTTP 402 报告预付余额用尽。对齐链路仍能认出，但写成「被限流（429）」；翻译链路（Interactions 接口，`code: "payment_required"`）完全认不出，直接抛英文原文，也不会切到已填 Key 的 Claude / OpenAI。
2. 一个模型报余额用尽后仍拿其余模型各试一次，每次都重新上传整段音频。
3. 充值之后最多还要被本站挡 10 分钟（沿用了每日配额的冷却时间）。
4. 建议「换另一个 Google Cloud 项目」对预付余额不成立：同一结算账号的项目共用余额。

### 19.2 改动

| 项 | 做法 | 位置 |
| --- | --- | --- |
| 识别 | 402 / `payment_required` 归为余额用尽；区分预付余额、项目上限、结算账号上限；Interactions 的 `quota_exceeded` 归为每日配额 | `server/upstreamErrors.ts` |
| 请求数 | 余额 / 消费上限按整把 Key 计：一次请求就停，翻译立刻换引擎 | `server/modelPool.ts` |
| 冷却 | 余额 / 消费上限由 10 分钟改为 1 分钟；每日配额、404 仍是 10 分钟 | `server/modelPool.ts` |
| 文案 | 写明是谁的 Key、哪一种上限、去哪个页面处理、换哪种 Key 才有用；不再叫「限流」 | `server/modelPool.ts`、`server.ts` |
| 日志 | `ai_call` 增加 `spendScope`、`httpStatus`；错误类别增加 `spend_exhausted` | `server.ts`、`server/logger.ts` |

模型、模型顺序、每分钟限额与每日配额的处理、接口字段都没有改。余额不足本身只能由 Key 的所有者充值或调高上限解决。

未能实测：真实 Key 的 402 / 429。错误体按 Google 官方文档、官方公告与论坛里贴出的原文写。

## 20. 预览里背景视频停在首帧（2026-12-28）

### 20.1 现象与根因

用上传的 WebM（1920×1080、4:05、214 MB）做背景，播放预览时歌曲与歌词正常，背景一直停在首帧。两个问题叠在一起：

1. **反复 seek，一帧也画不出来**（`src/video/videoPlaylistPlayer.ts`）。画面与歌曲相差超过 0.3 秒就 seek 到“现在”。seek 期间 `<video>` 没有可画的帧，渲染器用首帧小图兜底；这种文件一次 seek 要 0.3 秒以上，跳完又落后超过阈值，于是接着 seek。拖进度条、页面卡一下、播放中途才加视频，都能触发第一次。
2. **每次 seek 都让页面更慢**（`src/components/VideoPlayerStage.tsx`，2026-12-18 的初版就有）。逐帧循环开始时排了两个动画帧，停止时只取消一个。每次重启（seek 完成就会重启一次）都漏掉一条停不下来的循环，页面越来越慢，画面越追不上。漏掉的循环还会在歌曲暂停后继续叫背景视频播放，所以暂停后画面也不稳。

文件本身的因素：浏览器录出来的 WebM 没有 seek 索引（Cues），关键帧约 7–10 秒一个。Firefox 对这种文件每次 seek 都落到**下一个**关键帧，画面停在那里等歌曲走到。TubeMuse 在 Chrome 里录 MP4，只有在 Firefox 里才录成 WebM，所以出问题的那个文件很可能是 Firefox 录的（推断，没有拿到原文件）。

### 20.2 改动

| 项 | 做法 | 位置 |
| --- | --- | --- |
| 跟随歌曲 | 超前就停下来等；落后不到一次 seek 的实测耗时就加快播放（最多 +25%）；落后更多才 seek，并带提前量 | `planVideoFollow`、`getVideoSeekLead`（`src/core/backgroundVideo.ts`） |
| seek 期间的画面 | 用 seek 之前的那一帧顶着，不闪回首帧小图 | `src/video/videoPlaylistPlayer.ts` |
| 逐帧循环 | 同一时刻只排一个动画帧，停止后保证不再画 | `src/renderer/frameLoop.ts` |
| 没有索引的 WebM | 添加时补上 Cues 与时长，不重新编码；看不懂的结构原样使用 | `src/video/webmIndex.ts` |

时间映射、分享数据、接口、服务端都没有改，没有新增依赖。

影响范围：预览、分享页、实时录制导出（Firefox，以及不支持 WebCodecs 编码 H.264 / AAC 的浏览器）用的是同一个播放器，一起修好。逐帧 MP4 导出按顺序解码，不 seek，不受影响。已经生成的分享里的 WebM 不会补索引。

### 20.3 验证

完整应用、真实浏览器（GitHub Actions 上的 Chrome 159 与 Firefox 162），背景是用 Firefox 的 MediaRecorder 现录的 1920×1080 WebM（约 190 MB，没有索引），歌曲 3:52。数字是拖动之后背景定住不动的最长时间：

| 场景 | 改前 | 改后 |
| --- | --- | --- |
| Chrome：播放中拖到 1:40 / 0:40 / 2:10 / 0:15 | 5.7 / 5.8 / 5.3 / 1.2 秒，停在首帧小图；页面从 60 帧掉到约 2 帧 | 0.1 / 0.3 / 0.3 / 0.6 秒；一直 60 帧 |
| Firefox：同上 | 最长 6.1 秒；页面掉到约 1 帧 | 1.9 / 2.4 / 2.2 / 2.2 秒（其中 1 秒多是歌曲自己还没起播）；一直 60 帧 |
| 暂停后拖到 1:17 | 两个浏览器里背景都在反复跳，Chrome 里大多数时候是首帧小图 | 停在正确的那一帧 |
| 导出 18 秒示例（实时录制路径） | 正常 | 正常 |

Firefox 的 8 个定点 seek：补索引前 7 个落到下一个关键帧，补索引后 8 个都准确。本机 Chromium 158 里另用 4:05、约 214 MB 的 VP8 / VP9 测试文件跑过跳转、暂停、单条循环、两条硬切。

未能实测：出问题的原文件；Safari 与手机；真实分享链接（会在生产数据里留下测试分享）。

## 21. 保存并复用对齐结果（2026-12-28）

### 21.1 问题

对齐结果原来只在页面内存里：误关网页后，同一首歌、同一份歌词要再对齐一次，再花一次 tokens。服务端原有的幂等只管“任务进行中或结果没被取走”，存在进程内存里，停机即失。

### 21.2 选择

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 存在哪里 | 浏览器 IndexedDB | 站点没有账号：存服务器就得解决谁能读到谁的歌词，还要占 1 GB Volume。代价是换浏览器 / 设备、清除网站数据后没有 |
| 怎样算同一首歌 | 音频文件内容的 SHA-256 | 改文件名不影响；重新编码、剪辑过的文件算另一首 |
| 怎样算同一份歌词 | 逐行演唱文字 + 逐字单元 + 段落标注 | 换行符、空行、多余空格、译文、导出 TXT 的歌名行不影响；改字、改标点、改 `[段落标注]` 就重新对齐 |
| 没给歌词（自动听写） | 同样保存，听写出的歌词一起存 | 听写与对齐两次调用都省掉 |
| 降级模型的结果 | 保存并复用，提示条写明模型 | 要不要再花 tokens 换主模型由用户决定 |
| 以后换模型 / 改提示词 | 旧结果继续有效 | 同上；只有存储格式不兼容才升版本号 |
| 时间轴微调 | 随对齐结果保存（逐行时间 + 全局偏移），可一键去掉 | 那是对时间轴的人工修正，比 tokens 更难重来 |
| 译文、背景、颜色等 | 不保存 | 不是对齐结果；译文可用「下载双语歌词 TXT」留住，再次上传仍然命中保存的结果 |
| 残缺结果 | 有时间的句子不到一半就不保存 | 否则会一直复用一份坏的 |
| 存储不可用 / 写不进去 | 照常对齐，提示没能保存 | 不自动删除旧结果腾地方 |
| 对齐途中关掉网页 | 沿用服务端原有的幂等：任务继续跑，30 分钟内（且机器没有停机）用同一个 Key 再点生成就取回同一个结果，然后保存 | 不必新增接口 |

重新对齐有两个入口：制作台（选好歌曲与歌词后提示已有结果）与播放页提示条。播放页里重新对齐保留背景、歌词位置、颜色、标题与译文，只换时间轴与分析。失败时旧结果还在。

服务端、接口、分享数据都没有改；没有新增依赖；成本不变。

### 21.3 验证

`test/e2e/savedAlignment.e2e.ts` 在 CI 里用真实 Chrome 跑：对齐 → 微调 → 杀掉浏览器进程 → 用同一个用户目录重开，不填 Key 直接复用，模型调用 0 次、没有上传音频，微调还在。另有：改歌词 / 换音频重新对齐、无歌词自动听写、主动重新对齐、对齐途中关掉、存储打不开 / 不响应 / 写入失败。

未能实测：真实 Gemini Key；Safari 与 Firefox；整机重启（用杀进程代替，写入时要求落盘）。

## 22. 导出：可选 MP3、可只导出一段（2026-12-30）

### 22.1 选择

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 时段怎么填 | 开始 / 结束两个 mm:ss 输入框 | 滑杆在几分钟的歌上很难停在准确的一秒。填好后弹窗里的预览跳到那一刻，看得到首尾两帧 |
| 时段用什么时间 | 歌曲绝对时间；`null` = 完整时长 | 歌词、背景图片、视频播放列表原来就按歌曲时间取，不必另算；默认路径的取值与以前逐位相同 |
| 超出总时长 | 离开输入框时钳回总时长 | 写成界面上显示的总时长（四舍五入到整秒）就是“到歌曲结束”，不会少掉最后不到半秒 |
| 自定义时段正好是整首歌 | 等同完整时长 | 文件名不带后缀，MP3 仍是原文件 |
| 视频原音 | 先按整首歌混好，再截取 | 混音的位置计算只有一份 |
| 封面 | 只有从 0 开始的成片才画 | 所有者指定 |
| 片段的 MP3 | 从解码后的音轨截取，按 192 kbps 重新编码 | MP3 原文件按帧切只能切在帧边界上，还会带上前面帧的数据 |
| 选择保留多久 | 同一首作品反复打开导出窗口时保留，换作品回到默认 | 同一段横屏、竖屏各导一份不用重填 |

逐帧导出从歌曲中间开始时，解码器直接跳到那里，不从背景视频的开头一路解过去；实时录制要等背景视频停在时段开头的那一帧才开录。

渲染器、对齐、分享、背景设置、服务端都没有改，没有新增依赖。

### 22.2 验证

`test/e2e/exportRange.e2e.ts` 在 CI 里用真实 Chrome 导出，再把下载的文件读回来：歌曲每一秒是一个不同的音高，背景视频画着自己的时间码，所以成片里每一刻都能反查出来自歌曲的哪一刻。日常跑一分钟的歌；设 `E2E_EXPORT_LONG=1` 跑验收用的长套（2:10 的歌、1:23–2:05、整首带 / 不带 MP3、实时录制整首）。

Linux 版 Chrome 没有 AAC 编码器，逐帧 MP4 在那里用一个替身编码器：声音从送进编码器的 PCM 核对。真的 AAC 在 Windows 版 Chrome 上跑过长套（合并前一次，全部通过）。

默认选项与上一版对比（18 秒示例 + 背景视频）：MP3 逐字节相同，送进编码器的声音逐样本相同，视频帧数与时间戳相同；画面的差异不超过上一版自己连续导出两次之间的差异。

未能实测：Safari、Firefox、手机。

## 23. 整首导出停在「正在封装」（2026-12-31）

### 23.1 原因与修法

逐帧 MP4 导出把每一帧交给编码器后马上画下一帧，从不看编码器排了多少。`VideoEncoder.encode()` 只是入队，每个排队的帧都占着整幅没压缩的画面。实测（Linux 无头 Chromium，1280×720）编码器在画完之前几乎一帧也没取走：540 帧排了 540 帧，浏览器多占约 2.1 GB，平均每帧约 4 MB。2:10 的歌是 3900 帧，按此约 15 GB。macOS 测试机上卡住时队列里有 3898 帧；短片段的帧数少，撑得过去，所以只有整首会卡。

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 画得比编得快 | 排队满 16 帧就等编码器取走一帧（`dequeue` 事件，另有 250 ms 轮询兜底） | 内存占用不再随歌曲长度增长；16 帧够编码器不断粮，总用时不变 |
| 编码器卡死 | 60 秒没有任何进展就放弃，走原有的退路（实时录制） | 以前会永远停在「正在封装」。电脑睡眠与后台标签页的停顿不算在内 |
| 取消、失败 | 等待时也能取消；结束时关闭编码器 | 排队的画面马上释放，不和实时录制抢内存 |

画面、声音、帧数、时间戳、片段导出、实时录制与 MP3 都没有改，没有新增依赖。

### 23.2 验证

| 场景（Linux 无头 Chromium，真的 H.264 编码器，声音与封装用替身） | 改之前 | 改之后 |
| --- | --- | --- |
| 18 秒整首：排队最多 / 浏览器多占内存 / 用时 | 540 帧 / 约 2.1 GB / 43 秒 | 16 帧 / 约 0.24 GB / 42 秒 |
| 2:10 整首（3900 帧） | 没有跑（估计会用光内存） | 完成，3900 帧齐全，排队最多 16 帧，多占约 0.7 GB |
| 18 秒整首、3 秒片段（横屏、竖屏）的帧数、时间戳与关键帧位置 | — | 与改之前逐项相同 |

`src/export/encoderQueue.test.ts` 覆盖慢编码器、没有 `dequeue` 事件、卡死、取消、中途出错；`test/e2e/exportRange.e2e.ts` 另外核对排队的帧不超过 16。

## 24. 对齐进度条（2027-01-01）

### 24.1 现状与选择

需求是在生成按钮下面显示进度条、百分比与阶段文案。动手前核对了服务端：`/api/align/status/:jobId` 只返回阶段文案 `stage`，**没有数字进度**——按已处理秒数推进、上限 0.99 的 `progress` 是视频转码任务（`/api/video/transcode/:jobId`）的。听写与对齐各是一次不流式的模型调用，中途没有可量的进度。

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 等模型回答时显示什么 | 不确定态：滚动条纹 + 已用时，不显示百分比 | 所有者的要求：给不出进度的阶段不冻结数字、不编造数字。按已用时间估一个百分比就是编造 |
| 百分比什么时候有 | 上传音频（已传分片 / 总分片）；全部完成时 100% | 只有这两处是真的。Suno 导入的音频已经在服务器上，没有上传这一步 |
| 进度条上的位置 | 每个阶段占固定的一段（上传 2–20%、准备 22–28%、听写 28–45%、对齐 45–95%）；进入一个阶段 = 它之前的都做完了 | 看得出走到第几步。只决定位置，不代表耗时比例 |
| 数字倒退 | 整体进度取历史最大值；新报的数字比已显示的小（重新上传、降级后从头再来）时改成不确定态 | 不倒退，也不把旧数字冻在那里冒充进度 |
| 阶段怎么认 | 服务端在每次换阶段时记下 `phase`（`prepare` / `transcribe` / `align`），随 `/api/align/start` 与状态接口返回；阶段文案集中成常量 | 浏览器每秒才查一次：主模型立刻被限流时只查得到“已自动改用某模型”，这句文案在听写和对齐里一样，单看它分不清 |
| 停住不动 | 超过 30 秒没有前进（没换阶段、数字没涨、没换模型）补一句「模型响应较慢，仍在处理中」；等限流恢复时显示服务端的倒计时，不说模型慢 | 不假装在动 |
| 完成 | 进度到 100% 后停 0.7 秒再进结果页 | 看得到它走完。直接用保存的结果时没有进度条，不等 |
| 失败 / 429 | 进度条留在原处变红，带着原有的错误文案，有「重试」；上面的错误条不再重复同一句 | 看得出停在哪一步 |
| 还没开始就失败（没填 Key、音频超长） | 不出进度条，照旧用错误条 | 什么都没开始，画一条红色进度条没有意义 |
| 剩余时间 | 不显示 | 只有上传有真实进度，而它只占全程的几秒；其余阶段估不准 |
| 「生成视觉排版」阶段 | 没有 | 情绪 / 视觉分析与对齐是同一次模型调用，结果回来后浏览器里的处理不到 0.1 秒 |

无歌词的自动听写没有单独的接口，和对齐是同一个任务、同一个状态接口，多一个「识别歌词」阶段，同样处理。播放页提示条里的「重新对齐」仍是原来的一行文案。

服务端的改动只有两处，都不碰对齐算法、模型调用、轮询间隔与超时：阶段文案换成 `src/core/alignProgress.ts` 里的常量（文字不变），任务状态多记一个 `phase`。状态接口将来若返回 `progress`（0–1，整个任务的进度），前端已经会用它（这一阶段变成有数字的确定态）；要让对齐本身有真实进度，得把模型调用改成流式、按已返回的句子估算，那是对模型调用的改动，需所有者另行决定（已决定并实现，见 §25）。没有新增依赖，成本不变。

### 24.2 验证

`src/core/alignProgress.test.ts`：百分比单调不减（固定场景：重新上传、降级重试、服务端报的数字变小、阶段文案倒退；另有 200 组固定种子的随机事件序列）、每个服务端阶段文案都归得到阶段、不确定态没有数字、30 秒停滞说明、没做完不显示 100%、失败后不再变化。

`test/e2e/alignProgress.e2e.ts` 在 CI 里用真实 Chrome + 真实 server.ts + 模拟的 Gemini（对齐延迟几秒）跑：有歌词（上传 3 片 → 提交 → 准备音频 → 逐字对齐 → 100% → 结果页，逐次记录进度条，数字与宽度只增不减）、全部模型 429（先显示等待限流恢复的倒计时，放弃后变红、带错误文案，点「重试」成功）、无歌词（多一个「识别歌词」阶段）。

未能实测：真实 Gemini Key 下 3–5 分钟的歌（本地与 CI 都没有 Key；模型调用本身没有改动）；Safari、Firefox、手机。

## 25. 对齐阶段的真实进度：流式返回（2027-01-01）

### 25.1 做了什么

§24 里对齐阶段只有滚动条纹，因为对齐是一次不流式的模型调用。所有者决定改成流式。改动只在异步对齐任务（`/api/align/start`）的那一次模型调用上：

| 问题 | 选择 | 理由 |
| --- | --- | --- |
| 怎么调用 | `generateContent` 换成 `generateContentStream`，请求体一字不改（模型、提示词、thinking、JSON schema、兜底顺序都不变） | 同一个请求、同一份回答，只是边生成边返回；对齐质量不受影响 |
| 进度怎么算 | 模型按句子顺序输出 JSON，数已经出现的 `"lineIndex"`：（已开始的句子 − 1）/ 总句数，上限 0.99 | 量的是真的返回了多少；正在写的那一句不算完成 |
| 第一句返回之前 | 没有数字，仍是滚动条纹 + 已用时 | 模型在听音频、思考，这一段量不出来，不编数字。**一首歌里这一段可能占大半**，见 25.3 |
| 重试 / 换模型 | 每次新的尝试从头算；中途失败立即清掉进度。界面上的百分比只增不减：新一次的进度追上已显示的数字之前是条纹 | 不倒退，也不拿上一次的数字冒充这一次的 |
| 状态接口 | `progress`（0–0.99）= 对齐这一步自己的进度，前端换算到进度条的 45–95% 一段 | §24 预留的字段原本写的是“整个任务的进度”，服务端其实只量得出对齐这一步，按实际情况改了含义（此前没有任何版本返回过它） |
| 流里报错 | 带状态码的（429 / 503…）原样交给模型池，换模型、重试序列、冷却都不变 | 只是错误出现得晚一点 |
| 连接中途断开 | 不自动重发，任务失败并提示「与 Gemini 的连接在返回对齐结果的途中断开了…请直接重试」 | 一次性返回时连接断开同样不重发（只会报一个 "terminated"）；重发策略没有改，只把话说清楚 |
| 用量记账 | 照旧：token 数取流里最后一块的 `usageMetadata` | 熔断账本与日志不受影响 |
| 哪些不流式 | 听写、翻译、同步兜底接口 `/api/align` | 听写返回的是整段歌词，没有“总句数”可比；翻译几秒就回来；同步接口没有地方报进度 |
| 开关 | `ALIGN_STREAM_PROGRESS`（默认 `true`） | 真实 Gemini 下没能实测（见 25.3）；万一流式在生产上有问题，设成 `false` 就回到 §24 的行为，不用回滚代码 |

没有新增依赖；多出来的只是同一个请求的返回方式，token 用量、出站流量与成本不变。

### 25.2 验证

- `server/alignStream.test.ts`：任意切块下拼回的文本与原文逐字相同、进度只增不减、思考内容不算回答、流中途出错原样抛出。
- `server/aiFailover.integration.test.ts`（真实 server.ts + 模拟的 Gemini 流式接口）：进度跟着句子前进、第一句之前没有数字、结果与用量和一次性返回时相同；流里 503 → 按原有序列换模型并从头算进度；连接断开 → 任务失败、文案明确、服务器照常接下一个任务；首个请求 429 → 与以前完全相同；无歌词时只有对齐是流式；同步接口不流式；`ALIGN_STREAM_PROGRESS=false` 时不流式、没有 `progress`。
- `src/core/alignProgress.test.ts`、`src/api/alignApi.test.ts`：`progress` 落在对齐那一段（0.5 → 70%），没做完不超过 95%。
- `test/e2e/alignProgress.e2e.ts`（真实 Chrome）：对齐阶段先是条纹，模型开始返回后出现百分比并前进，不再回到条纹，最后 100% 进结果页。

### 25.3 未能实测与已知的局限

- **真实 Gemini Key 下没有跑过**（本地与 CI 都没有 Key）。模拟的流式接口按官方 SDK 的 SSE 格式写，SDK 自己解析。真实模型在 JSON schema 约束下流式输出的节奏（一块里有几句、第一句之前等多久）只能在生产上看。
- 百分比覆盖的是模型“写答案”的那一段。模型先要听完音频、思考，这一段仍是条纹；如果某个模型把大部分时间花在这里，用户看到的就是条纹很久、然后百分比很快走完。这是真实情况，不用估算去填。
- 浏览器每秒查一次状态（轮询间隔没有改），所以数字是一秒跳一次。

