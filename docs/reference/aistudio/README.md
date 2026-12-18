# AI Studio 时期的参考截图

这些图片原本位于 `public/assets/aistudio/`（10 张 PNG，合计约 12.7 MiB），是在 Google AI Studio 对话中上传给 AI 的
bug 截图与需求参考截图。**应用代码从未引用它们**，但放在 `public/` 下会被原样打进 `dist/` 公开发布。

迁移时把它们移出 `public/`，压缩为 WebP（最长边 ≤1600px，quality 80，合计约 0.8 MiB）保存在这里，仅作历史参考；
原始 PNG 仍可在 baseline 提交 `89d27dc` 中找到。

| 文件 | 内容 |
| --- | --- |
| `image_184ed0af.webp` | Suno 歌曲页（《差一横》），歌词带 `[Intro …]` 等段落标注——示例歌词来源 |
| `image_322aeeb6.webp` | 上传页：AI 对齐模型 503 报错与自动重试提示 |
| `image_4c4ce449.webp` | 播放页（《往北的窗》）+ 更换背景面板（上传图片） |
| `image_4fdae316.webp` | 制作台：上传歌词 TXT 与 MP3，标注“可播放用户上传的 mp3” |
| `image_8c940047.webp` | 制作台首页，标注“生成 MP3”按钮位置 |
| `image_916d0fdd.webp` | 播放页多图背景（《做一把火把》），标注“导出视频文件” |
| `image_c34e655b.webp` | AI Studio 预览中的 “is not valid JSON” 报错 |
| `image_de71945a.webp` | 歌词 TXT 中的 `[Verse …]` 段落标签 |
| `image_ee78c66b.webp` | 播放页歌词叠加在照片背景上的效果 |
| `image_f19ad36d.webp` | 均衡换行问题：“A blue rim, chipped where you used to drink” 中 `drink` 单独掉到末行 |
