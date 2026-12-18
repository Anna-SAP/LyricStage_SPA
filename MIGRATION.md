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
| `GEMINI_API_KEY` 由 AI Studio Secrets 注入 | — | **改为部署平台 Secret**（Cloud Run ← Secret Manager） | 本地用 `.env`（不入库） |
| `APP_URL` 由 AI Studio 注入 | — | **改为部署平台环境变量**（Cloud Run 固定服务 URL） | 未设置时回退为请求 Host，与 baseline 一致 |
| `User-Agent: aistudio-build` | 标识 AI Studio 构建的应用流量 | **改为 `lyricstage-server`** | 不再是 AI Studio 应用 |
| 错误提示中的 “Settings > Secrets 面板” | 指向 AI Studio UI | **改为指向“AI 访问”入口或服务器配置** | AI Studio 面板不再存在，原文会误导用户 |
| `public/assets/aistudio/*` | AI Studio 对话附件 | 见 §5.4 | — |

### 5.2 API 额度保护

见 README「AI 访问模式与额度保护」。默认 `ACCESS_MODE=byok`（所有者 Key 默认不对访客开放）。

### 5.3 分享持久化

部署到 Cloud Run 时，`DATA_DIR` 挂载 Google Cloud Storage 存储桶（Cloud Run 原生 Cloud Storage 卷，gcsfuse），容器重启/重新部署不影响已有分享。旧分享 `meta.json` 结构保持不变，旧链接 `/?share=<id>` 继续可用。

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
| 部署 | Dockerfile（node 22 + ffmpeg，非 root）；CI/CD 流水线；GCP 一次性初始化脚本；部署后健康检查脚本 | `Dockerfile`、`.github/workflows/ci-cd.yml`、`deploy/` |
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
| revert 该提交 + 升级 Actions 版本（`checkout@v7`、`setup-node@v7`、`auth@v3`、`setup-gcloud@v3`，消除 Node 20 弃用告警） | 见 PR #1 最新一次运行 |

说明：`deploy` job 只在 main 上运行，PR 上无法验证“合并 → 部署”。main 上的红灯不部署由 `needs: build-test` 保证；真实的“合并 → CI → 自动部署 → live demo 更新”需所有者完成 GCP 一次性前提后验证（§7.5）。

### 7.5 未能在本会话实测的项（如实列出）

| 项 | 原因 | 怎样补测 |
| --- | --- | --- |
| 真实 Gemini 对齐 / 听写 / 翻译质量 | 本会话无法携带 Gemini Key 访问 `generativelanguage.googleapis.com`（Gemini 要求 `x-goog-api-key` 头，会话的凭证表单不支持该头） | 部署后在 live demo 用自己的 Key 走一遍 §7.2 流程；或本地 `bun run dev` 填 Key |
| 部署到 Cloud Run、live demo 地址、存储桶持久化 | 需要所有者的 GCP 项目与一次性初始化（README「部署 → 一次性前提」） | 完成清单后合并 PR 或手动运行 “CI/CD” |
| 合并进 main → CI → 自动部署 → live demo 更新 | 同上；合并需所有者操作 | 同上；流水线日志与 Summary 会打印 commit 与地址 |
| H.264 MP4 导出 | 无头 Chromium 无 H.264 / AAC 编码器 | 桌面 Chrome 打开 live demo 导出 |
| Suno 分享链接导入（真实链接） | 本会话未用真实 Suno 链接测试；解析逻辑的单元测试通过 | live demo 上粘贴一个 Suno 分享链接 |

## 8. 与原版的行为差异

| 差异 | 原版 | 现在 | 原因 |
| --- | --- | --- | --- |
| 谁能用 AI | 任何访客都消耗所有者的 Key | 默认访客必须自带 Key（`byok`）；可改为邀请码模式 | 保护 API 额度 |
| AI 前置条件 | 无 | 未设置凭证时点「生成歌词视频」/「AI 翻译」会弹出「AI 访问」并说明原因 | 同上 |
| 限额 | 只有 `express.json` 50 MB | 音频 30 MB / 10 分钟、分享 24 MB、请求体 30 MB、各接口按 IP 限流、所有者 Key 每日熔断 | 额度与滥用保护；Cloud Run 单请求上限 32 MiB |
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

- **单实例**：对齐任务、分片上传、限流计数在进程内存（沿用原版设计），因此 `max-instances=1`；实例重启时进行中的对齐任务与上传会丢失（用户重试即可），已完成的分享不受影响。并发量大时需要把这些状态外置后才能扩容。
- **Cloud Storage FUSE**：没有文件锁，写入为整对象上传；用量账本每秒最多写一次。与本应用的写入模式（一次写入、多次读取）相符，但它不是本地磁盘。
- **限流计数在内存**：实例重启后每 IP / 每小时计数清零；每日用量账本在存储桶中不受影响。
- **共享出口 IP**：同一公司 / 校园网的多个访客共用每 IP 限额。
- **BYOK 的信任前提**：访客 Key 经本站服务端转发（HTTPS，不落盘、不写日志），访客需信任站点运营者；对外说明已写在「AI 访问」对话框中。
- **Gemini 地区可用性**：Cloud Run 区域需在 Gemini API 支持的地区（默认 `us-central1`）。
- **组织策略**：若 GCP 组织禁止 `allUsers`，`--allow-unauthenticated` 会失败，需要调整策略。
- **模型名**：沿用原版的 `gemini-4-hydrogen` / `gemini-3.5-flash-lite` / `gemini-3.5-transcribe`；若 Google 调整模型，可用环境变量临时覆盖，但更换模型须先向仓库所有者汇报。
- **真实模型行为未在本会话验证**（见 §7.5）。

