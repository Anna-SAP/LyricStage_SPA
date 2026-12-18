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

（以下各节在实施与验收后补充：实施清单、实测结果、与原版差异、遗留风险。）
