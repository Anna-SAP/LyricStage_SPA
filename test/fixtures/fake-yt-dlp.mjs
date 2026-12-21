#!/usr/bin/env node
/**
 * 测试用的假 yt-dlp：不访问网络，按链接里的查询参数表演各种情况。
 * 只实现 server/videoUrlImport.ts 用到的那几种调用方式：
 *   解析：      … -J -f … -S vcodec:h264,res:<N>,… -- <url>
 *   重新选格式：… -J --load-info-json <file> -f … -S …
 *   下载：      … --load-info-json <file> … -o <dir>/video.%(ext)s
 *
 * 链接参数（https://video.test/watch?...）：
 *   mode   ok（缺省）| private | bot | unsupported | live | playlist | slow | nofile
 *   dur    时长（秒，缺省 12）
 *   s720 / s480 / s360   各档清晰度下报告的视频体积（字节，缺省 3000；写 none = 网站不报体积）
 *   bytes  实际写出的文件大小（缺省 4096）；src = 改为复制这个本地文件
 *   ext    输出扩展名（缺省 mp4）
 *   flaky  前几次解析报“确认不是机器人”，之后成功；需要同时给 state=<计数文件路径>
 *   log    把每次调用的方式追加到这个文件（每行一个 JSON）
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const valueOf = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const dashDash = args.indexOf('--');
const urlArg = dashDash >= 0 ? args[dashDash + 1] : undefined;
const infoFile = valueOf('--load-info-json');
const isProbe = args.includes('-J');
const res = Number(/res:(\d+)/.exec(valueOf('-S') || '')?.[1] || 720);

const fail = (message) => {
  process.stderr.write(`ERROR: ${message}\n`);
  process.exit(1);
};

let pageUrl = urlArg;
if (infoFile) {
  try {
    pageUrl = JSON.parse(fs.readFileSync(infoFile, 'utf-8')).webpage_url;
  } catch {
    fail('[fake] cannot read info json');
  }
}
if (!pageUrl) fail('[fake] no url');
const query = new URL(pageUrl).searchParams;
const mode = query.get('mode') || 'ok';
const duration = Number(query.get('dur') || 12);

const logPath = query.get('log');
if (logPath) {
  fs.appendFileSync(
    logPath,
    `${JSON.stringify({
      kind: isProbe ? (infoFile ? 'reselect' : 'probe') : 'download',
      res,
      proxy: Boolean(valueOf('--proxy')),
      noPlaylist: args.includes('--no-playlist'),
      env: Object.keys(process.env).sort(),
    })}\n`,
  );
}

function videoInfo() {
  const sizeParam = query.get(`s${res}`);
  const videoBytes = sizeParam === 'none' ? null : Number(sizeParam || 3000);
  return {
    _type: 'video',
    id: 'fake123',
    title: query.get('title') || 'Fake / Video: "Title"',
    extractor: 'Fake',
    duration,
    is_live: mode === 'live',
    live_status: mode === 'live' ? 'is_live' : 'not_live',
    webpage_url: pageUrl,
    requested_formats: [
      { format_id: `v${res}`, vcodec: 'avc1.4D401F', acodec: 'none', width: Math.round((res * 16) / 9), height: res, filesize: videoBytes },
      { format_id: 'a', vcodec: 'none', acodec: 'mp4a.40.2', filesize: videoBytes === null ? null : 1000 },
    ],
  };
}

if (isProbe) {
  if (!infoFile) {
    if (mode === 'private') fail("[fake] fake123: Private video. Sign in if you've been granted access to this video");
    if (mode === 'unsupported') fail(`Unsupported URL: ${pageUrl}`);
    const flaky = Number(query.get('flaky') || 0);
    if (mode === 'bot' || flaky > 0) {
      const statePath = query.get('state');
      const seen = statePath && fs.existsSync(statePath) ? Number(fs.readFileSync(statePath, 'utf-8')) : 0;
      if (statePath) fs.writeFileSync(statePath, String(seen + 1));
      if (mode === 'bot' || seen < flaky) {
        fail('[fake] fake123: Sign in to confirm you’re not a bot. Use --cookies for the authentication.');
      }
    }
  }
  const info = videoInfo();
  process.stdout.write(JSON.stringify(mode === 'playlist' ? { _type: 'playlist', entries: [info] } : info));
  process.exit(0);
}

// 下载
const template = valueOf('-o');
if (!template) fail('[fake] no output template');
const outPath = template.replace('%(ext)s', query.get('ext') || 'mp4');
const totalBytes = Number(query.get('bytes') || 4096);
process.stdout.write(`LSPROG 0 ${totalBytes} NA\n`);
if (mode === 'slow') {
  fs.writeFileSync(`${outPath}.part`, Buffer.alloc(1024, 1));
  await new Promise((resolve) => setTimeout(resolve, 120_000));
}
if (mode !== 'nofile') {
  const src = query.get('src');
  if (src) fs.copyFileSync(src, outPath);
  else fs.writeFileSync(outPath, Buffer.alloc(totalBytes, 7));
  process.stdout.write(`LSPROG ${Math.floor(totalBytes / 2)} ${totalBytes} NA\n`);
  // 音视频分开下载：第二个文件的进度从头开始
  process.stdout.write(`LSPROG 500 1000 NA\nLSPROG 1000 1000 NA\n`);
  process.stdout.write(`LSDONE ${JSON.stringify(path.resolve(outPath))}\n`);
}
process.exit(0);
