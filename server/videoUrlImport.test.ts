import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAppError } from './accessControl.ts';
import {
  DailyByteBudget,
  DownloadProgressTracker,
  SITE_REFUSED_MAX_TRIES,
  buildDownloadArgs,
  buildProbeArgs,
  buildReselectArgs,
  childEnv,
  classifyYtDlpFailure,
  cleanupStaleImportScratch,
  formatSortForRes,
  importVideoFromUrl,
  importedVideoFileName,
  parseDonePath,
  parseYtDlpInfo,
  type UrlImportOptions,
} from './videoUrlImport.ts';

const FAKE_YTDLP = path.resolve(import.meta.dirname, '../test/fixtures/fake-yt-dlp.mjs');
const COMMON = { nodePath: '/usr/bin/node', proxyUrl: 'http://127.0.0.1:4567', ffmpegPath: '/usr/bin/ffmpeg' };

test('yt-dlp args: one video only, through the guard proxy, H.264 first, URL after "--"', () => {
  const url = '--exec=touch /tmp/pwned';
  const probe = buildProbeArgs(url, 720, COMMON);
  // 链接是最后一个参数，且在 "--" 之后：长得像选项的链接不会被当成选项
  assert.deepEqual(probe.slice(-2), ['--', url]);
  assert.equal(probe.filter((a) => a === url).length, 1);
  for (const flag of ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '-J']) {
    assert.ok(probe.includes(flag), flag);
  }
  assert.equal(probe[probe.indexOf('--proxy') + 1], COMMON.proxyUrl);
  assert.equal(probe[probe.indexOf('--playlist-items') + 1], '1');
  assert.equal(probe[probe.indexOf('--js-runtimes') + 1], 'node:/usr/bin/node');
  assert.equal(probe[probe.indexOf('--ffmpeg-location') + 1], '/usr/bin/ffmpeg');
  assert.equal(probe[probe.indexOf('-S') + 1], formatSortForRes(720));
  assert.match(formatSortForRes(480), /^vcodec:h264,res:480,/);
  // 没有 ffmpeg 时不传位置
  assert.equal(buildProbeArgs('https://a.example/v', 720, { ...COMMON, ffmpegPath: null }).includes('--ffmpeg-location'), false);

  const reselect = buildReselectArgs('/tmp/info.json', 360, COMMON);
  assert.equal(reselect[reselect.indexOf('--load-info-json') + 1], '/tmp/info.json');
  assert.equal(reselect[reselect.indexOf('-S') + 1], formatSortForRes(360));
  assert.equal(reselect.includes('--'), false);

  const download = buildDownloadArgs('/tmp/info.json', '/data/temp/ds_url_x', 480, 50 * 1024 * 1024, COMMON);
  assert.equal(download[download.indexOf('-o') + 1], '/data/temp/ds_url_x/video.%(ext)s');
  assert.equal(download[download.indexOf('--merge-output-format') + 1], 'mp4');
  assert.equal(download[download.indexOf('--max-filesize') + 1], String(50 * 1024 * 1024));
  assert.equal(download[download.indexOf('--proxy') + 1], COMMON.proxyUrl);
  assert.equal(download.includes('-J'), false);
  assert.ok(download.includes('--no-simulate'));
});

test('yt-dlp info: duration, live flag, short side and size estimate', () => {
  const merged = parseYtDlpInfo(
    JSON.stringify({
      _type: 'video',
      title: 'Clip',
      extractor: 'Youtube',
      duration: 149,
      is_live: false,
      live_status: 'not_live',
      requested_formats: [
        { vcodec: 'avc1.4D401F', acodec: 'none', width: 1280, height: 720, filesize: 20_000_000 },
        { vcodec: 'none', acodec: 'mp4a.40.2', filesize_approx: 2_400_000 },
      ],
    }),
  );
  assert.ok(merged);
  assert.equal(merged.title, 'Clip');
  assert.equal(merged.extractor, 'youtube');
  assert.equal(merged.durationSec, 149);
  assert.equal(merged.isLive, false);
  assert.equal(merged.res, 720);
  assert.equal(merged.estimatedBytes, 22_400_000);

  // 竖屏：短边是宽
  const portrait = parseYtDlpInfo(JSON.stringify({ title: 'v', width: 720, height: 1280, duration: 10, tbr: 800 }));
  assert.equal(portrait?.res, 720);
  // 单个文件、没有体积：按码率 × 时长估（800 kbps × 10 s = 1 MB）
  assert.equal(portrait?.estimatedBytes, 1_000_000);

  // 任何一路估不出来 → 整体未知（由下载时的实际体积把关）
  const unknown = parseYtDlpInfo(
    JSON.stringify({ title: 'v', requested_formats: [{ vcodec: 'avc1', filesize: 5 }, { vcodec: 'none', acodec: 'opus' }] }),
  );
  assert.equal(unknown?.estimatedBytes, null);
  assert.equal(unknown?.durationSec, null);

  assert.equal(parseYtDlpInfo(JSON.stringify({ title: 'live', is_live: true }))?.isLive, true);
  assert.equal(parseYtDlpInfo(JSON.stringify({ title: 'soon', live_status: 'is_upcoming' }))?.isLive, true);

  // 播放列表只取第一个条目
  const fromList = parseYtDlpInfo(
    JSON.stringify({ _type: 'playlist', entries: [null, { title: 'first', duration: 3 }, { title: 'second' }] }),
  );
  assert.equal(fromList?.title, 'first');
  assert.equal(parseYtDlpInfo(JSON.stringify({ _type: 'playlist', entries: [] })), null);
  assert.equal(parseYtDlpInfo('not json'), null);
  assert.equal(parseYtDlpInfo('null'), null);
});

test('yt-dlp output: progress of separately downloaded files adds up; done line gives the path', () => {
  const tracker = new DownloadProgressTracker();
  assert.equal(tracker.feed('LSPROG 1024 5000 NA'), 1024);
  assert.equal(tracker.feed('LSPROG 5000 5000 NA'), 5000);
  // 第二个文件（音频）从头开始
  assert.equal(tracker.feed('LSPROG 100 800 NA'), 5100);
  assert.equal(tracker.feed('  LSPROG 800 800 NA  '), 5800);
  assert.equal(tracker.feed('LSPROG NA NA NA'), null);
  assert.equal(tracker.feed('[download] something else'), null);
  assert.equal(tracker.total(), 5800);

  assert.equal(parseDonePath('LSDONE "/data/temp/ds_url_x/video.mp4"'), '/data/temp/ds_url_x/video.mp4');
  assert.equal(parseDonePath('LSDONE "/tmp/with \\"quote\\".mp4"'), '/tmp/with "quote".mp4');
  assert.equal(parseDonePath('LSDONE not-json'), null);
  assert.equal(parseDonePath('LSPROG 1 2 3'), null);
});

test('yt-dlp failures map to clear Chinese errors', () => {
  const code = (stderr: string, ctx = {}) => classifyYtDlpFailure(stderr, ctx).code;
  assert.equal(
    code('ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies'),
    'VIDEO_SITE_REFUSED',
  );
  assert.equal(code('ERROR: unable to download video data: HTTP Error 403: Forbidden'), 'VIDEO_SITE_REFUSED');
  assert.equal(code('ERROR: [x] HTTP Error 429: Too Many Requests'), 'VIDEO_SITE_REFUSED');
  assert.equal(code("ERROR: [youtube] abc: Private video. Sign in if you've been granted access"), 'VIDEO_LOGIN_REQUIRED');
  assert.equal(code('ERROR: [vimeo] 1: The web client only works when logged-in. Use --cookies'), 'VIDEO_LOGIN_REQUIRED');
  assert.equal(code('ERROR: [youtube] abc: Sign in to confirm your age'), 'VIDEO_LOGIN_REQUIRED');
  assert.equal(code('ERROR: [youtube] abc: Video unavailable'), 'VIDEO_UNAVAILABLE');
  assert.equal(code('ERROR: [generic] x: Unable to download webpage: HTTP Error 404: Not Found'), 'VIDEO_UNAVAILABLE');
  assert.equal(code('ERROR: Unsupported URL: https://example.com/'), 'VIDEO_URL_UNSUPPORTED');
  assert.equal(code('ERROR: [x] 1: Requested format is not available'), 'VIDEO_URL_UNSUPPORTED');
  assert.equal(code('ERROR: [BiliBili] 1: This video may be deleted or geo-restricted.'), 'VIDEO_GEO_BLOCKED');
  assert.equal(code('ERROR: [x] 1: This video is DRM protected'), 'VIDEO_DRM_PROTECTED');
  assert.equal(code('ERROR: [x] 1: This live event will begin in 2 hours'), 'VIDEO_IS_LIVE');
  assert.equal(code('[download] File is larger than max-filesize (200 bytes > 100 bytes). Aborting.'), 'VIDEO_TOO_LARGE');
  assert.equal(code('ERROR: [generic] Unable to download webpage: <urlopen error timed out>'), 'VIDEO_SITE_UNREACHABLE');
  assert.equal(code('something nobody has seen before'), 'VIDEO_URL_IMPORT_FAILED');
  assert.equal(code(''), 'VIDEO_URL_IMPORT_FAILED');
  // 被出站防护拦下的优先解释成内网地址，不管 yt-dlp 自己怎么报
  const blocked = classifyYtDlpFailure('ERROR: Tunnel connection failed: 403 Forbidden', { blockedByGuard: true });
  assert.equal(blocked.code, 'VIDEO_URL_PRIVATE_HOST');
  assert.equal(blocked.status, 400);
  // 每条消息都是给用户看的中文，不回显 yt-dlp 的原文（里面有链接）
  const err = classifyYtDlpFailure('ERROR: Unsupported URL: https://secret.example/private?token=abc');
  assert.equal(err.message.includes('secret.example'), false);
  assert.match(err.message, /选择本地视频/);
});

test('imported file name: the video title without characters that cannot be in a file name', () => {
  assert.equal(importedVideoFileName('小跳蛙 / Leap Frog: "MV"', 'mp4'), '小跳蛙 Leap Frog MV.mp4');
  assert.equal(importedVideoFileName('  ..hidden\u0000name  ', 'WEBM'), 'hidden name.webm');
  assert.equal(importedVideoFileName('', 'mp4'), '链接视频.mp4');
  assert.equal(importedVideoFileName(undefined, '../../etc'), '链接视频.mp4');
  const long = importedVideoFileName('字'.repeat(300), 'mp4');
  assert.equal(Array.from(long).length, 84);
});

test('daily transfer budget: persists across restarts and resets each UTC day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-budget-'));
  const file = path.join(dir, 'video-url-import.json');
  try {
    let now = Date.parse('2026-12-21T10:00:00Z');
    const budget = new DailyByteBudget(file, 1000, () => now);
    assert.equal(budget.exhausted(), false);
    budget.add(600);
    assert.equal(budget.exhausted(), false);
    budget.add(400);
    assert.equal(budget.exhausted(), true);
    assert.equal(budget.usedBytes(), 1000);

    // 重启（停机唤醒）后账本还在
    const reloaded = new DailyByteBudget(file, 1000, () => now);
    assert.equal(reloaded.exhausted(), true);

    // 第二天清零
    now = Date.parse('2026-12-22T00:00:01Z');
    assert.equal(reloaded.exhausted(), false);
    assert.equal(reloaded.usedBytes(), 0);

    // 0 = 不设上限；账本损坏按没用过算
    const unlimited = new DailyByteBudget(null, 0, () => now);
    unlimited.add(10 ** 12);
    assert.equal(unlimited.exhausted(), false);
    fs.writeFileSync(file, '{broken');
    assert.equal(new DailyByteBudget(file, 1000, () => now).usedBytes(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('yt-dlp child environment never carries secrets', () => {
  const env = childEnv('/tmp/scratch', {
    PATH: '/usr/bin',
    GEMINI_API_KEY: 'AIzaSy-secret',
    ACCESS_CODES: 'alice:code',
    FLY_API_TOKEN: 'token',
    VIDEO_URL_PROXY: 'http://user:pass@proxy:1',
    HTTPS_PROXY: 'http://other-proxy:1',
    SSL_CERT_FILE: '/etc/ssl/custom.pem',
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    HOME: '/tmp/scratch',
    TMPDIR: '/tmp/scratch',
    LANG: 'C.UTF-8',
    SSL_CERT_FILE: '/etc/ssl/custom.pem',
  });
});

// ---------------------------------------------------------------------------
// 整个导入流程（假 yt-dlp，不联网）
// ---------------------------------------------------------------------------

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-import-'));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir);
  return {
    root,
    workDir,
    logPath: path.join(root, 'calls.log'),
    statePath: path.join(root, 'state'),
    calls(): Array<{ kind: string; res: number; proxy: boolean; noPlaylist: boolean; env: string[] }> {
      try {
        return fs
          .readFileSync(path.join(root, 'calls.log'), 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function options(box: ReturnType<typeof sandbox>, query: Record<string, string | number>, extra: Partial<UrlImportOptions> = {}): UrlImportOptions {
  const params = new URLSearchParams({ log: box.logPath, state: box.statePath });
  for (const [k, v] of Object.entries(query)) params.set(k, String(v));
  return {
    url: `https://video.test/watch?${params}`,
    ytdlpPath: FAKE_YTDLP,
    nodePath: process.execPath,
    ffmpegPath: null,
    workDir: box.workDir,
    maxBytes: 100_000,
    maxSeconds: 600,
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    ...extra,
  };
}

async function failure(promise: Promise<unknown>): Promise<{ code: string; status: number; message: string }> {
  try {
    await promise;
  } catch (err) {
    assert.ok(isAppError(err), `expected an AppError, got ${String(err)}`);
    return { code: err.code, status: err.status, message: err.message };
  }
  throw new Error('expected the import to fail');
}

function scratchDirs(): string[] {
  // 只看本进程的：并行跑的其他测试进程也会在这里建目录
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`lyricstage-ytdlp-${process.pid}-`));
}

test('URL import: downloads one video, reports progress, cleans up its scratch files', async () => {
  const box = sandbox();
  const before = scratchDirs();
  try {
    const stages: string[] = [];
    let diskAsked = 0;
    const result = await importVideoFromUrl(
      options(box, { dur: 149, s720: 30_000, bytes: 31_000 }, {
        onProgress: (stage) => {
          if (stages[stages.length - 1] !== stage) stages.push(stage);
        },
        ensureDiskSpace: (bytes) => {
          diskAsked = bytes;
        },
      }),
    );
    assert.equal(result.filePath, path.join(box.workDir, 'video.mp4'));
    assert.equal(result.ext, 'mp4');
    assert.equal(result.sizeBytes, 31_000);
    assert.equal(fs.statSync(result.filePath).size, 31_000);
    assert.equal(result.title, 'Fake / Video: "Title"');
    assert.equal(result.extractor, 'fake');
    assert.equal(result.durationSec, 149);
    assert.equal(result.res, 720);
    assert.deepEqual(stages, ['resolving', 'downloading', 'processing']);
    // 合并期间音视频两份都在盘上：按估算体积（30000 + 1000）的两倍问磁盘
    assert.equal(diskAsked, 62_000);

    const calls = box.calls();
    assert.deepEqual(calls.map((c) => `${c.kind}:${c.res}`), ['probe:720', 'download:720']);
    assert.ok(calls.every((c) => c.proxy && c.noPlaylist));
    // 子进程拿不到本进程的环境变量
    assert.deepEqual(calls[0].env.filter((k) => !['PATH', 'HOME', 'TMPDIR', 'LANG'].includes(k) && !/^(SSL_CERT|REQUESTS_CA|CURL_CA)/.test(k)), []);
    assert.deepEqual(scratchDirs(), before);
  } finally {
    box.cleanup();
  }
});

test('URL import: drops to 480p / 360p when the estimate is over the limit, refuses when 360p is still too big', async () => {
  const fits = sandbox();
  try {
    const result = await importVideoFromUrl(
      options(fits, { s720: 500_000, s480: 200_000, s360: 60_000, bytes: 61_000 }),
    );
    assert.equal(result.res, 360);
    assert.deepEqual(fits.calls().map((c) => `${c.kind}:${c.res}`), [
      'probe:720',
      'reselect:480',
      'reselect:360',
      'download:360',
    ]);
  } finally {
    fits.cleanup();
  }

  const tooBig = sandbox();
  try {
    const err = await failure(
      importVideoFromUrl(options(tooBig, { s720: 900_000, s480: 600_000, s360: 300_000 })),
    );
    assert.equal(err.code, 'VIDEO_TOO_LARGE');
    assert.equal(err.status, 413);
    assert.match(err.message, /360p/);
    // 没有开始下载
    assert.equal(tooBig.calls().some((c) => c.kind === 'download'), false);
    assert.deepEqual(fs.readdirSync(tooBig.workDir), []);
  } finally {
    tooBig.cleanup();
  }

  // 网站不报体积：下载完按实际大小把关
  const unknown = sandbox();
  try {
    const err = await failure(
      importVideoFromUrl(options(unknown, { s720: 'none', bytes: 150_000 })),
    );
    assert.equal(err.code, 'VIDEO_TOO_LARGE');
  } finally {
    unknown.cleanup();
  }
});

test('URL import: live streams, over-long videos, private videos and unsupported pages fail before downloading', async () => {
  for (const [query, code] of [
    [{ mode: 'live' }, 'VIDEO_IS_LIVE'],
    [{ dur: 601 }, 'VIDEO_TOO_LONG'],
    [{ mode: 'private' }, 'VIDEO_LOGIN_REQUIRED'],
    [{ mode: 'unsupported' }, 'VIDEO_URL_UNSUPPORTED'],
  ] as const) {
    const box = sandbox();
    try {
      const diagnostics: string[] = [];
      const err = await failure(
        importVideoFromUrl(options(box, query, { onDiagnostic: (phase) => diagnostics.push(phase) })),
      );
      assert.equal(err.code, code);
      assert.deepEqual(box.calls().map((c) => c.kind), ['probe']);
      assert.deepEqual(fs.readdirSync(box.workDir), []);
      assert.equal(diagnostics.length, code === 'VIDEO_IS_LIVE' || code === 'VIDEO_TOO_LONG' ? 0 : 1);
    } finally {
      box.cleanup();
    }
  }

  // 下载步骤没有产出文件
  const box = sandbox();
  try {
    assert.equal((await failure(importVideoFromUrl(options(box, { mode: 'nofile' })))).code, 'VIDEO_URL_IMPORT_FAILED');
  } finally {
    box.cleanup();
  }
});

test('URL import: a playlist link imports its first video; non-MP4 output keeps its extension', async () => {
  const box = sandbox();
  try {
    const result = await importVideoFromUrl(options(box, { mode: 'playlist', ext: 'webm', title: 'From a list' }));
    assert.equal(result.title, 'From a list');
    assert.equal(result.ext, 'webm');
    assert.equal(path.basename(result.filePath), 'video.webm');
  } finally {
    box.cleanup();
  }
});

test('URL import: an occasional bot check is retried; a persistent one gives up after a few tries', async () => {
  const flaky = sandbox();
  try {
    const result = await importVideoFromUrl(options(flaky, { flaky: 1 }));
    assert.equal(result.sizeBytes, 4096);
    assert.deepEqual(flaky.calls().map((c) => c.kind), ['probe', 'probe', 'download']);
  } finally {
    flaky.cleanup();
  }

  const refused = sandbox();
  try {
    const err = await failure(importVideoFromUrl(options(refused, { mode: 'bot' })));
    assert.equal(err.code, 'VIDEO_SITE_REFUSED');
    assert.equal(err.status, 502);
    assert.equal(refused.calls().length, SITE_REFUSED_MAX_TRIES);
  } finally {
    refused.cleanup();
  }
});

test('URL import: cancelling and timing out stop the download and leave nothing running', async () => {
  const cancelled = sandbox();
  const before = scratchDirs();
  try {
    const abort = new AbortController();
    const started = Date.now();
    const pending = failure(importVideoFromUrl(options(cancelled, { mode: 'slow' }, { signal: abort.signal })));
    // 等它进入下载阶段再取消
    for (let i = 0; i < 200 && !cancelled.calls().some((c) => c.kind === 'download'); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    abort.abort();
    const err = await pending;
    assert.equal(err.code, 'VIDEO_URL_IMPORT_CANCELLED');
    assert.ok(Date.now() - started < 15_000, 'cancel must not wait for the download to finish');
    assert.deepEqual(scratchDirs(), before);
  } finally {
    cancelled.cleanup();
  }

  const slow = sandbox();
  try {
    const err = await failure(importVideoFromUrl(options(slow, { mode: 'slow' }, { timeoutMs: 1500 })));
    assert.equal(err.code, 'VIDEO_URL_IMPORT_TIMEOUT');
    assert.equal(err.status, 504);
  } finally {
    slow.cleanup();
  }

  // 已经取消的任务不启动 yt-dlp
  const never = sandbox();
  try {
    const abort = new AbortController();
    abort.abort();
    const err = await failure(importVideoFromUrl(options(never, {}, { signal: abort.signal })));
    assert.equal(err.code, 'VIDEO_URL_IMPORT_CANCELLED');
    assert.deepEqual(never.calls(), []);
  } finally {
    never.cleanup();
  }
});

test('URL import: startup removes scratch directories left by a killed run, not ones another live instance is using', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-tmproot-'));
  try {
    const mk = (name: string) => fs.mkdirSync(path.join(root, name, '_MEI1'), { recursive: true });
    mk('lyricstage-ytdlp-abc123'); // 旧格式（没有 pid）
    mk('lyricstage-ytdlp-4242-own'); // 与本进程同 pid：上一次运行留下的
    mk('lyricstage-ytdlp-999999999-dead'); // 主人已经不在
    mk(`lyricstage-ytdlp-${process.pid}-live`); // 另一个仍在运行的实例正在用
    fs.mkdirSync(path.join(root, 'someone-elses-dir'));
    cleanupStaleImportScratch(root, 4242);
    assert.deepEqual(fs.readdirSync(root).sort(), [`lyricstage-ytdlp-${process.pid}-live`, 'someone-elses-dir'].sort());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
