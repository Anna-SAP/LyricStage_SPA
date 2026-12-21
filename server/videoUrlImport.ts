/**
 * 「从链接导入视频」：用 yt-dlp 把视频网站页面 / 视频文件直链下载成一个本地文件。
 *
 * 前半部分是纯函数（参数、yt-dlp 输出解析、体积估算、失败归类、每日流量账本），便于测试；
 * 后半部分 `importVideoFromUrl` 负责实际运行。路由与任务状态在 server.ts。
 *
 * 资源保护：
 *  - yt-dlp 的全部网络连接都经过出站防护代理（egressGuard.ts），连不到本机与内网；
 *  - 只下载一个视频（不跟播放列表）、最高 720p，按估算体积逐档降到 480p / 360p；
 *  - 时长、体积、总耗时都有上限，超限即中止并清理；
 *  - 子进程只拿到最小的环境变量（不含任何密钥），以低优先级运行。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError } from './accessControl.ts';
import { parseUpstreamProxy, startEgressGuard } from './egressGuard.ts';

/** 画面短边的上限档位：先试 720p，估算体积超限再依次降档 */
export const URL_IMPORT_RES_STEPS: readonly number[] = [720, 480, 360];

const FORMAT_SELECTOR = 'bv*+ba/b';
const PROGRESS_PREFIX = 'LSPROG';
const DONE_PREFIX = 'LSDONE';

/**
 * 格式偏好：先要 H.264（所有浏览器都能播、也都能导出，省掉一次服务器转码），再按画面短边不超过 res、
 * 不超过 30fps、不要 HDR、立体声、AAC 依次挑。只是偏好：网站没有 H.264 时照样能下到别的编码。
 */
export function formatSortForRes(res: number): string {
  return `vcodec:h264,res:${res},fps:30,hdr:SDR,channels:2,acodec:aac`;
}

export interface YtDlpCommonOptions {
  /** 用来解 YouTube 的 JS 挑战；传当前 Node 的路径 */
  nodePath: string;
  proxyUrl: string;
  ffmpegPath?: string | null;
}

function commonArgs(opts: YtDlpCommonOptions): string[] {
  const args = [
    '--ignore-config',
    '--no-plugin-dirs',
    '--no-cache-dir',
    '--no-warnings',
    '--color', 'never',
    '--js-runtimes', `node:${opts.nodePath}`,
    '--proxy', opts.proxyUrl,
    '--socket-timeout', '20',
    '--retries', '3',
    '--extractor-retries', '2',
    '--fragment-retries', '5',
    '--no-playlist',
    '--playlist-items', '1',
  ];
  if (opts.ffmpegPath) args.push('--ffmpeg-location', opts.ffmpegPath);
  return args;
}

/** 第一步：只解析链接，输出视频信息（JSON），不下载。链接放在 `--` 之后，不会被当成选项。 */
export function buildProbeArgs(url: string, res: number, opts: YtDlpCommonOptions): string[] {
  return [...commonArgs(opts), '-J', '-f', FORMAT_SELECTOR, '-S', formatSortForRes(res), '--', url];
}

/** 估算体积超限时：用已经拿到的视频信息换一档清晰度重新选格式（不再访问网站页面）。 */
export function buildReselectArgs(infoPath: string, res: number, opts: YtDlpCommonOptions): string[] {
  return [
    ...commonArgs(opts),
    '-J',
    '--load-info-json', infoPath,
    '-f', FORMAT_SELECTOR,
    '-S', formatSortForRes(res),
  ];
}

/** 第二步：按选好的清晰度下载，音视频分开的合并成 MP4，文件写到 outDir/video.<ext>。 */
export function buildDownloadArgs(
  infoPath: string,
  outDir: string,
  res: number,
  maxBytes: number,
  opts: YtDlpCommonOptions,
): string[] {
  return [
    ...commonArgs(opts),
    '--load-info-json', infoPath,
    '-f', FORMAT_SELECTOR,
    '-S', formatSortForRes(res),
    '--merge-output-format', 'mp4',
    '--max-filesize', String(Math.floor(maxBytes)),
    '--no-simulate',
    '--quiet',
    '--progress',
    '--newline',
    '--progress-template',
    `download:${PROGRESS_PREFIX} %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s`,
    '--print', `after_move:${DONE_PREFIX} %(filepath)j`,
    '--no-mtime',
    '-o', path.join(outDir, 'video.%(ext)s'),
  ];
}

export interface YtDlpVideoInfo {
  title: string;
  extractor: string;
  durationSec: number | null;
  isLive: boolean;
  /** 选中格式的画面短边（像素）；不知道时为 null */
  res: number | null;
  /** 选中格式的估算总体积；任何一路未知时为 null */
  estimatedBytes: number | null;
  /** 原始信息（单个视频），写成文件后交给 --load-info-json */
  raw: Record<string, unknown>;
}

function positiveNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function formatBytes(format: Record<string, unknown>, durationSec: number | null): number | null {
  const exact = positiveNumber(format.filesize) ?? positiveNumber(format.filesize_approx);
  if (exact !== null) return exact;
  const tbr = positiveNumber(format.tbr);
  return tbr !== null && durationSec !== null ? Math.round((tbr * 1000 * durationSec) / 8) : null;
}

/** 解析 `yt-dlp -J` 的输出。播放列表只取第一个条目；读不出单个视频时返回 null。 */
export function parseYtDlpInfo(stdout: string): YtDlpVideoInfo | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  let info = data as Record<string, unknown> | null;
  if (info && info._type === 'playlist') {
    const entries = Array.isArray(info.entries) ? info.entries : [];
    info = (entries.find((e) => e && typeof e === 'object') as Record<string, unknown> | undefined) ?? null;
  }
  if (!info || typeof info !== 'object') return null;

  const durationSec = positiveNumber(info.duration);
  const requested = Array.isArray(info.requested_formats)
    ? (info.requested_formats as Array<Record<string, unknown>>)
    : [info];
  const sizes = requested.map((f) => formatBytes(f, durationSec));
  const videoFormat =
    requested.find((f) => typeof f.vcodec === 'string' && f.vcodec !== 'none') ?? requested[0] ?? info;
  const width = positiveNumber(videoFormat.width) ?? positiveNumber(info.width);
  const height = positiveNumber(videoFormat.height) ?? positiveNumber(info.height);
  const liveStatus = typeof info.live_status === 'string' ? info.live_status : '';
  return {
    title: typeof info.title === 'string' ? info.title : '',
    extractor: typeof info.extractor === 'string' ? info.extractor.toLowerCase().slice(0, 40) : 'unknown',
    durationSec,
    isLive: info.is_live === true || liveStatus === 'is_live' || liveStatus === 'is_upcoming',
    res: width !== null && height !== null ? Math.min(width, height) : height ?? width,
    estimatedBytes: sizes.every((s): s is number => s !== null) ? sizes.reduce((a, b) => a + b, 0) : null,
    raw: info,
  };
}

/**
 * 把 yt-dlp 的下载进度（每个文件各自从 0 开始）折算成整个任务的已下载字节数：
 * 音视频分开下载时，后一个文件的进度接在前一个之后。
 */
export class DownloadProgressTracker {
  private finishedBytes = 0;
  private currentBytes = 0;

  /** 喂一行输出；是进度行时返回累计已下载字节数，否则返回 null。 */
  feed(line: string): number | null {
    const m = new RegExp(`^${PROGRESS_PREFIX} (\\S+)`).exec(line.trim());
    if (!m) return null;
    const downloaded = Number(m[1]);
    if (!Number.isFinite(downloaded) || downloaded < 0) return null;
    // 进度回落 = 开始下载下一个文件
    if (downloaded < this.currentBytes) this.finishedBytes += this.currentBytes;
    this.currentBytes = downloaded;
    return this.total();
  }

  total(): number {
    return this.finishedBytes + this.currentBytes;
  }
}

/** 从下载输出里取最终文件路径（`LSDONE "<path>"`）。 */
export function parseDonePath(line: string): string | null {
  const text = line.trim();
  if (!text.startsWith(`${DONE_PREFIX} `)) return null;
  try {
    const parsed = JSON.parse(text.slice(DONE_PREFIX.length + 1));
    return typeof parsed === 'string' && parsed ? parsed : null;
  } catch {
    return null;
  }
}

const LOCAL_UPLOAD_HINT = '可以先自行下载该视频，再用「选择本地视频」上传。';

interface FailureRule {
  pattern: RegExp;
  status: number;
  code: string;
  message: string;
}

// 顺序有意义：先匹配更具体的（“确认不是机器人”里也有 Sign in）
const FAILURE_RULES: readonly FailureRule[] = [
  {
    pattern: /not a bot|HTTP Error 429|Too Many Requests|rate.?limit|captcha|HTTP Error 403/i,
    status: 502,
    code: 'VIDEO_SITE_REFUSED',
    message: `该视频网站拒绝了本站服务器的访问（常见于 YouTube 等网站对机房网络的限制，或短时间内请求过多）。可以稍后再试一次；仍然不行的话，${LOCAL_UPLOAD_HINT}`,
  },
  {
    pattern: /larger than max-filesize/i,
    status: 413,
    code: 'VIDEO_TOO_LARGE',
    message: `该链接的视频体积超过本站上限。${LOCAL_UPLOAD_HINT}`,
  },
  {
    pattern: /DRM/,
    status: 422,
    code: 'VIDEO_DRM_PROTECTED',
    message: '该视频有版权保护（DRM），无法下载，请换一个视频。',
  },
  {
    pattern: /live event|live stream|is live|premieres? in|will begin in/i,
    status: 422,
    code: 'VIDEO_IS_LIVE',
    message: '暂不支持直播或尚未开始的首映，请换一个已发布的视频链接。',
  },
  {
    pattern:
      /private video|members.?only|confirm your age|age.?restricted|log ?in required|logged.?in|sign in|account credentials|requires? (?:authentication|login|payment|purchase)|registered users|premium/i,
    status: 422,
    code: 'VIDEO_LOGIN_REQUIRED',
    message: `该视频（或它所在的网站）需要登录后才能观看，服务器无法下载。请换一个公开视频；${LOCAL_UPLOAD_HINT}`,
  },
  {
    pattern: /not available in your country|geo.?restrict|blocked it in your country|not available from your location/i,
    status: 422,
    code: 'VIDEO_GEO_BLOCKED',
    message: `该视频在本站服务器所在的地区无法播放（也可能已被删除）。${LOCAL_UPLOAD_HINT}`,
  },
  {
    pattern: /Unsupported URL|No video formats found|no video could be found|No media found|Unable to extract|Requested format is not available|is not a valid URL/i,
    status: 422,
    code: 'VIDEO_URL_UNSUPPORTED',
    message: `没能从这个链接里找到可下载的视频。请确认它是视频播放页面或视频文件的地址；该网站也可能暂不支持，${LOCAL_UPLOAD_HINT}`,
  },
  {
    pattern: /video unavailable|is unavailable|not available|has been removed|no longer available|does not exist|HTTP Error 40[14]|HTTP Error 410/i,
    status: 404,
    code: 'VIDEO_UNAVAILABLE',
    message: '找不到该视频：链接可能有误，或视频已被删除 / 设为不公开。',
  },
  {
    pattern:
      /timed out|timeout|Connection (?:reset|refused|aborted)|Unable to download|Name or service not known|name resolution|getaddrinfo|Tunnel connection failed|ProxyError|HTTP Error 5\d\d|Network is unreachable|SSL/i,
    status: 502,
    code: 'VIDEO_SITE_UNREACHABLE',
    message: `服务器连接该链接所在的网站失败，请稍后重试；一直失败的话，${LOCAL_UPLOAD_HINT}`,
  },
];

/** 把 yt-dlp 的报错（stderr）归成一条给用户看的中文错误。 */
export function classifyYtDlpFailure(
  stderr: string,
  context: { blockedByGuard?: boolean } = {},
): AppError {
  if (context.blockedByGuard) {
    return new AppError(
      400,
      'VIDEO_URL_PRIVATE_HOST',
      '该链接指向（或跳转到了）本机 / 内网地址，本站不会访问。请使用公开可访问的视频链接。',
    );
  }
  const text = String(stderr || '');
  const rule = FAILURE_RULES.find((r) => r.pattern.test(text));
  if (rule) return new AppError(rule.status, rule.code, rule.message);
  return new AppError(502, 'VIDEO_URL_IMPORT_FAILED', `从该链接下载视频失败。${LOCAL_UPLOAD_HINT}`);
}

/** 导入后显示在面板上的文件名：视频标题（去掉不能做文件名的字符）+ 扩展名。 */
export function importedVideoFileName(title: unknown, ext: string): string {
  const cleanExt = /^[a-z0-9]{1,5}$/i.test(ext) ? ext.toLowerCase() : 'mp4';
  const base = (typeof title === 'string' ? title : '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  const short = Array.from(base).slice(0, 80).join('').trim();
  return `${short || '链接视频'}.${cleanExt}`;
}

/**
 * 每日（UTC）流量账本：链接导入的每个视频都要再由服务器发给浏览器一次，这是出站流量。
 * 账本存在 $DATA_DIR/state/，重启与停机唤醒都不清零；limitBytes = 0 表示不设上限。
 */
export class DailyByteBudget {
  private day = '';
  private used = 0;

  constructor(
    private readonly filePath: string | null,
    private readonly limitBytes: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!filePath) return;
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { day?: unknown; bytes?: unknown };
      if (typeof saved.day === 'string' && typeof saved.bytes === 'number' && saved.bytes >= 0) {
        this.day = saved.day;
        this.used = saved.bytes;
      }
    } catch {
      // 没有账本 = 今天还没用过
    }
  }

  private roll() {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.used = 0;
    }
  }

  usedBytes(): number {
    this.roll();
    return this.used;
  }

  exhausted(): boolean {
    return this.limitBytes > 0 && this.usedBytes() >= this.limitBytes;
  }

  add(bytes: number): void {
    this.roll();
    this.used += Math.max(0, Math.round(bytes));
    if (!this.filePath) return;
    try {
      fs.writeFileSync(this.filePath, JSON.stringify({ day: this.day, bytes: this.used }));
    } catch {
      // 账本写不了不影响这次导入
    }
  }
}

// ---------------------------------------------------------------------------
// 运行
// ---------------------------------------------------------------------------

export type UrlImportStage = 'resolving' | 'downloading' | 'processing';

export interface UrlImportOptions {
  url: string;
  ytdlpPath: string;
  nodePath: string;
  ffmpegPath: string | null;
  /** 下载目录（放在数据盘的临时目录里；必须是空目录，调用方负责删除） */
  workDir: string;
  maxBytes: number;
  maxSeconds: number;
  timeoutMs: number;
  /** 仅测试 / 本地开发 */
  allowPrivateHosts?: boolean;
  upstreamProxy?: string | null;
  signal: AbortSignal;
  onProgress?: (stage: UrlImportStage, ratio: number) => void;
  /** 知道大概要占多少盘之后调用；放不下时应抛 AppError */
  ensureDiskSpace?: (bytes: number) => void;
  /** 排查用：收到 yt-dlp 失败时的原始报错（可能含链接与标题，默认不接） */
  onDiagnostic?: (phase: 'probe' | 'download', stderr: string) => void;
}

export interface UrlImportResult {
  filePath: string;
  ext: string;
  sizeBytes: number;
  title: string;
  extractor: string;
  durationSec: number | null;
  res: number | null;
}

class RunAborted extends Error {}
class RunTimedOut extends Error {}

const CA_ENV_NAMES = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE'] as const;

/** 子进程的环境变量：只有 PATH、临时目录与系统证书位置，绝不带上本进程的密钥。 */
export function childEnv(scratchDir: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: scratchDir,
    TMPDIR: scratchDir,
    LANG: 'C.UTF-8',
  };
  for (const name of CA_ENV_NAMES) {
    const value = source[name];
    if (value) env[name] = value;
  }
  return env;
}

interface RunOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runYtDlp(
  binary: string,
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    deadline: number;
    signal: AbortSignal;
    captureStdout: boolean;
    onStdoutLine?: (line: string) => void;
    /** 每秒调用一次；返回 true 时中止（体积超限等） */
    shouldStop?: () => boolean;
  },
): Promise<RunOutput & { stopped: boolean }> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) return reject(new RunAborted());
    const remaining = options.deadline - Date.now();
    if (remaining <= 0) return reject(new RunTimedOut());

    // 独立进程组：中止时连同它启动的 ffmpeg 一起结束
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    try {
      if (child.pid) os.setPriority(child.pid, 10);
    } catch {
      // 调不了优先级不影响下载
    }

    let stdout = '';
    let stderr = '';
    let pendingLine = '';
    let outcome: 'aborted' | 'timeout' | 'stopped' | null = null;
    let settled = false;
    let hardKill: NodeJS.Timeout | null = null;

    const signalGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    const stop = (why: 'aborted' | 'timeout' | 'stopped') => {
      if (outcome) return;
      outcome = why;
      // 先 SIGTERM（yt-dlp 的启动器会清理自己解包的临时文件），几秒后还在就强杀
      signalGroup('SIGTERM');
      hardKill = setTimeout(() => signalGroup('SIGKILL'), 3000);
    };
    const killNow = () => signalGroup('SIGKILL');
    const onAbort = () => stop('aborted');
    const timer = setTimeout(() => stop('timeout'), remaining);
    const watcher = options.shouldStop
      ? setInterval(() => {
          if (options.shouldStop?.()) stop('stopped');
        }, 1000)
      : null;
    options.signal.addEventListener('abort', onAbort, { once: true });
    process.once('exit', killNow);

    const finish = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      if (watcher) clearInterval(watcher);
      options.signal.removeEventListener('abort', onAbort);
      process.removeListener('exit', killNow);
      if (outcome === 'aborted') return reject(new RunAborted());
      if (outcome === 'timeout') return reject(new RunTimedOut());
      if (err) return reject(err);
      resolve({ code, stdout, stderr, stopped: outcome === 'stopped' });
    };

    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      if (options.captureStdout) {
        if (stdout.length < 64 * 1024 * 1024) stdout += chunk;
        return;
      }
      pendingLine += chunk;
      const lines = pendingLine.split(/\r?\n/);
      pendingLine = lines.pop() ?? '';
      for (const line of lines) options.onStdoutLine?.(line);
    });
    child.stderr?.setEncoding('utf-8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => {
      if (pendingLine) options.onStdoutLine?.(pendingLine);
      finish(code);
    });
  });
}

function directorySize(dir: string): number {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) total += st.size;
      } catch {
        // 文件刚被改名 / 删除
      }
    }
  } catch {
    // ignore
  }
  return total;
}

/** 下载完成后的那个文件：yt-dlp 报告的路径优先，否则取目录里最大的成品文件（不算下载中的半成品）。 */
function pickDownloadedFile(dir: string, reported: string | null): { path: string; size: number } | null {
  const candidates: Array<{ path: string; size: number }> = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    if (/\.(part|ytdl|tmp)$/i.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) candidates.push({ path: full, size: st.size });
    } catch {
      // ignore
    }
  }
  const resolved = reported ? path.resolve(reported) : null;
  return (
    candidates.find((c) => path.resolve(c.path) === resolved) ??
    candidates.sort((a, b) => b.size - a.size)[0] ??
    null
  );
}

function emptyDirectory(dir: string): void {
  try {
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  } catch {
    // ignore
  }
}

/** 被视频网站拒绝（偶发的机器人验证 / 403）时，整个导入最多尝试几次 */
export const SITE_REFUSED_MAX_TRIES = 3;

function mb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(0);
}

/**
 * 解析链接并下载视频。成功时文件在 options.workDir 里；失败抛 AppError（消息可直接给用户看）。
 * options.signal 中止时抛 AppError('VIDEO_URL_IMPORT_CANCELLED')。
 */
export async function importVideoFromUrl(options: UrlImportOptions): Promise<UrlImportResult> {
  const { maxBytes, maxSeconds } = options;
  const deadline = Date.now() + options.timeoutMs;
  // yt-dlp 自己的临时文件（单文件可执行程序每次运行要解包）放在系统临时目录，用完即删，不占数据盘
  // 目录名里带本进程的 pid：启动时的清理据此只删“主人已经不在”的目录
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${SCRATCH_PREFIX}${process.pid}-`));
  const guard = await startEgressGuard({
    allowPrivate: options.allowPrivateHosts,
    upstream: parseUpstreamProxy(options.upstreamProxy),
  });
  const common: YtDlpCommonOptions = {
    nodePath: options.nodePath,
    proxyUrl: guard.proxyUrl,
    ffmpegPath: options.ffmpegPath,
  };
  const env = childEnv(scratchDir);
  const infoPath = path.join(scratchDir, 'info.json');
  const run = (args: string[], extra: Partial<Parameters<typeof runYtDlp>[2]> = {}) =>
    runYtDlp(options.ytdlpPath, args, {
      cwd: scratchDir,
      env,
      deadline,
      signal: options.signal,
      captureStdout: true,
      ...extra,
    });
  const tooLarge = (bytes: number | null) =>
    new AppError(
      413,
      'VIDEO_TOO_LARGE',
      `该链接的视频${bytes ? `约 ${mb(bytes)} MB` : '体积'}，降到 360p 后仍超过本站上限 ${mb(
        maxBytes,
      )} MB。请换一个更短的视频，或自行下载并压缩后用「选择本地视频」上传。`,
    );

  const attempt = async (): Promise<UrlImportResult> => {
    options.onProgress?.('resolving', 0);
    let res = URL_IMPORT_RES_STEPS[0];
    const probed = await run(buildProbeArgs(options.url, res, common));
    let info = probed.code === 0 ? parseYtDlpInfo(probed.stdout) : null;
    if (!info) {
      options.onDiagnostic?.('probe', probed.stderr);
      throw classifyYtDlpFailure(probed.stderr, { blockedByGuard: guard.blockedCount() > 0 });
    }
    if (info.isLive) {
      throw new AppError(422, 'VIDEO_IS_LIVE', '暂不支持直播或尚未开始的首映，请换一个已发布的视频链接。');
    }
    if (info.durationSec !== null && info.durationSec > maxSeconds) {
      throw new AppError(
        422,
        'VIDEO_TOO_LONG',
        `该视频约 ${Math.round(info.durationSec / 60)} 分钟，超过链接导入的时长上限 ${Math.round(
          maxSeconds / 60,
        )} 分钟。请换一个更短的视频，或自行下载并截短后用「选择本地视频」上传。`,
      );
    }
    fs.writeFileSync(infoPath, JSON.stringify(info.raw));

    // 估算体积超限：依次降到 480p / 360p 再估
    for (const lower of URL_IMPORT_RES_STEPS.slice(1)) {
      if (info.estimatedBytes === null || info.estimatedBytes <= maxBytes) break;
      const reselected = await run(buildReselectArgs(infoPath, lower, common));
      const next = reselected.code === 0 ? parseYtDlpInfo(reselected.stdout) : null;
      if (!next) break;
      res = lower;
      info = { ...next, raw: info.raw };
    }
    if (info.estimatedBytes !== null && info.estimatedBytes > maxBytes) throw tooLarge(info.estimatedBytes);

    // 音视频分开下载再合并时，合并期间两份都在盘上
    const expectedBytes = info.estimatedBytes ?? maxBytes;
    options.ensureDiskSpace?.(expectedBytes * 2);

    options.onProgress?.('downloading', 0);
    const tracker = new DownloadProgressTracker();
    let donePath: string | null = null;
    let overLimit = false;
    const download = await run(buildDownloadArgs(infoPath, options.workDir, res, maxBytes, common), {
      captureStdout: false,
      onStdoutLine: (line) => {
        const downloaded = tracker.feed(line);
        if (downloaded !== null) {
          options.onProgress?.('downloading', Math.min(0.99, downloaded / Math.max(1, expectedBytes)));
          return;
        }
        donePath = parseDonePath(line) ?? donePath;
      },
      shouldStop: () => {
        // 网站报的体积可能不准或没有：按实际下载量再卡一次
        overLimit =
          tracker.total() > maxBytes * 1.02 + 1024 * 1024 ||
          directorySize(options.workDir) > maxBytes * 2.2 + 8 * 1024 * 1024;
        return overLimit;
      },
    });
    if (overLimit) throw tooLarge(null);
    options.onProgress?.('processing', 1);

    const finalPath = pickDownloadedFile(options.workDir, donePath);
    if (download.code !== 0 || !finalPath || finalPath.size < 1024) {
      options.onDiagnostic?.('download', download.stderr);
      throw classifyYtDlpFailure(download.stderr, { blockedByGuard: guard.blockedCount() > 0 });
    }
    if (finalPath.size > maxBytes) throw tooLarge(finalPath.size);

    return {
      filePath: finalPath.path,
      ext: path.extname(finalPath.path).slice(1).toLowerCase() || 'mp4',
      sizeBytes: finalPath.size,
      title: info.title,
      extractor: info.extractor,
      durationSec: info.durationSec,
      res: info.res,
    };
  };

  try {
    // 视频网站对机房地址的拦截（“确认不是机器人”、403）常常是偶发的：整个流程重来，最多 3 次
    for (let tries = 1; ; tries += 1) {
      try {
        return await attempt();
      } catch (err) {
        const retryable = err instanceof AppError && err.code === 'VIDEO_SITE_REFUSED';
        const waitMs = 1500 * tries;
        if (!retryable || tries >= SITE_REFUSED_MAX_TRIES || Date.now() + waitMs + 15_000 > deadline) {
          throw err;
        }
        emptyDirectory(options.workDir);
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            options.signal.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, waitMs);
          options.signal.addEventListener('abort', done, { once: true });
        });
      }
    }
  } catch (err) {
    if (err instanceof RunAborted) {
      throw new AppError(499, 'VIDEO_URL_IMPORT_CANCELLED', '已取消导入。');
    }
    if (err instanceof RunTimedOut) {
      throw new AppError(
        504,
        'VIDEO_URL_IMPORT_TIMEOUT',
        `从该链接下载视频超时（上限 ${Math.round(options.timeoutMs / 60000)} 分钟）。请换一个更短的视频，或自行下载后用「选择本地视频」上传。`,
      );
    }
    throw err;
  } finally {
    await guard.close().catch(() => {});
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

const SCRATCH_PREFIX = 'lyricstage-ytdlp-';

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但不是我们的
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 启动时清理上次运行（被强行结束时）留下的 yt-dlp 临时目录。
 * 只删主人已经不在的：另一个仍在运行的实例（本地同时开两个服务、并行跑的测试）正在用的目录不动。
 * 与本进程同 pid 的目录一定是上一次运行留下的（容器里重启后 pid 往往相同），照删。
 */
export function cleanupStaleImportScratch(tmpRoot: string = os.tmpdir(), ownPid: number = process.pid): void {
  try {
    for (const name of fs.readdirSync(tmpRoot)) {
      if (!name.startsWith(SCRATCH_PREFIX)) continue;
      const pid = Number(/^(\d+)-/.exec(name.slice(SCRATCH_PREFIX.length))?.[1]);
      if (Number.isInteger(pid) && pid !== ownPid && processIsAlive(pid)) continue;
      fs.rmSync(path.join(tmpRoot, name), { recursive: true, force: true });
    }
  } catch {
    // ignore
  }
}
