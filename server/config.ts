import path from 'node:path';
import { DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS, MAX_VIDEO_PLAYLIST_ITEMS } from '../src/core/backgroundVideo.ts';
import { parseUpstreamProxy } from './egressGuard.ts';

/**
 * 服务端配置：全部来自环境变量（部署平台 Secrets / 环境变量，本地用 .env）。
 * 默认值的取舍见 README「环境变量」与「AI 访问模式与额度保护」。
 */

export type AccessMode = 'byok' | 'invite' | 'hybrid';

export interface AccessCodeEntry {
  /** 日志与限额统计用的标签；绝不记录 code 本身 */
  label: string;
  code: string;
}

export interface ModelConfig {
  /** 主模型：对齐（thinking low）、听写兜底（medium）、翻译（low） */
  primary: string;
  /** 兜底模型（thinking minimal） */
  fallback: string;
  /** 无歌词时的专用听写模型 */
  transcribe: string;
}

export interface LimitConfig {
  aiDisabled: boolean;
  aiPerIpPerHour: number;
  aiPerCodePerDay: number;
  /** 所有者 Key 每日（UTC）模型调用次数上限；0 表示不限（不推荐） */
  dailyBudgetCalls: number;
  /** 所有者 Key 每日（UTC）token 上限；0 表示不按 token 熔断 */
  dailyBudgetTokens: number;
  maxAudioBytes: number;
  maxAudioSeconds: number;
  sunoPerIpPerHour: number;
  uploadChunksPerIpPerHour: number;
  sharesPerIpPerHour: number;
  shareMaxBytes: number;
  jsonBodyLimitBytes: number;
  /** 视频背景：上传到服务端（转码源文件）的单个文件上限 */
  maxVideoUploadBytes: number;
  /** 视频背景：一个分享里全部视频文件合计的上限（也是转码输出的目标体积上限） */
  shareVideoMaxBytes: number;
  /** 视频背景：播放列表最多几条（一个分享最多保存几个视频文件） */
  shareVideoMaxCount: number;
  videoChunksPerIpPerHour: number;
  videoTranscodesPerIpPerHour: number;
  /** 接收视频（上传 / 转码 / 分享）后数据盘至少要剩下的空间，保证普通分享与临时音频还有地方写 */
  videoDiskReserveBytes: number;
  /** 是否允许用服务器上的 ffmpeg 转码浏览器解不了 / 超过分享上限的视频（还需要镜像里有 ffmpeg） */
  videoTranscodeEnabled: boolean;
  videoTranscodeTimeoutSec: number;
  /** 是否允许「从链接导入视频」（还需要镜像里有 yt-dlp） */
  videoUrlImportEnabled: boolean;
  videoUrlImportsPerIpPerHour: number;
  /** 链接导入的视频时长上限（秒）；体积上限沿用 maxVideoUploadBytes */
  videoUrlMaxSeconds: number;
  videoUrlImportTimeoutSec: number;
  /** 链接导入每天（UTC）最多经服务器中转多少字节；0 = 不限 */
  videoUrlDailyBudgetBytes: number;
  /** 仅测试 / 本地开发：允许链接指向本机与内网地址。生产环境不要设置。 */
  videoUrlAllowPrivateHosts: boolean;
}

export interface TimeoutConfig {
  sunoPageMs: number;
  sunoAudioMs: number;
  sunoRightsMs: number;
  sunoCoverMs: number;
  sunoMaxAudioBytes: number;
}

export interface ServerConfig {
  isProduction: boolean;
  port: number;
  appUrl: string | null;
  appVersion: string;
  appCommit: string;
  trustProxy: boolean | number | string;
  dataDir: string;
  sharesDir: string;
  tempDir: string;
  stateDir: string;
  staticDir: string;
  ffmpegPath: string;
  ffprobePath: string;
  ytdlpPath: string;
  /** 链接导入的上游 HTTP 代理（可能带账号密码，按密钥对待：只放部署平台 Secrets，不进日志） */
  videoUrlProxy: string | null;
  geminiApiKey: string;
  /** 仅用于测试：把 Gemini 请求指向本地 mock 服务。生产环境不要设置。 */
  geminiBaseUrl: string | null;
  models: ModelConfig;
  accessMode: AccessMode;
  accessCodes: AccessCodeEntry[];
  limits: LimitConfig;
  timeouts: TimeoutConfig;
  lifecycle: LifecycleConfig;
  warnings: string[];
}

export interface LifecycleConfig {
  /** 连续空闲多少分钟后进程自行退出（Fly.io 上 Machine 随之停止）；0 = 不自动退出 */
  idleShutdownMinutes: number;
  /** 收到停机信号后，最多等待进行中的对齐任务多少秒；0 = 立即停 */
  shutdownGraceSeconds: number;
}

export const DEFAULT_MODELS: Readonly<ModelConfig> = Object.freeze({
  primary: 'gemini-4-hydrogen',
  fallback: 'gemini-3.5-flash-lite',
  transcribe: 'gemini-3.5-transcribe',
});

type Env = Record<string, string | undefined>;

function readString(env: Env, name: string, fallback = ''): string {
  const raw = env[name];
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function readNumber(
  env: Env,
  name: string,
  fallback: number,
  warnings: string[],
  opts: { min?: number; max?: number } = {},
): number {
  const raw = readString(env, name);
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    warnings.push(`${name} 不是数字，已使用默认值 ${fallback}`);
    return fallback;
  }
  let value = parsed;
  if (typeof opts.min === 'number' && value < opts.min) value = opts.min;
  if (typeof opts.max === 'number' && value > opts.max) value = opts.max;
  return value;
}

function readBool(env: Env, name: string, fallback: boolean): boolean {
  const raw = readString(env, name).toLowerCase();
  if (!raw) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw);
}

/** 把 "alice:code1,bob:code2,code3" 解析为邀请码表。标签只用于日志与限额统计。 */
export function parseAccessCodes(raw: string | undefined): AccessCodeEntry[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const entries: AccessCodeEntry[] = [];
  raw
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .forEach((part, idx) => {
      const sep = part.indexOf(':');
      const label = sep > 0 ? part.slice(0, sep).trim() : `code${idx + 1}`;
      const code = sep > 0 ? part.slice(sep + 1).trim() : part;
      if (code.length < 4 || seen.has(code)) return;
      seen.add(code);
      entries.push({ label: label.replace(/[^\w.-]/g, '_').slice(0, 32) || `code${idx + 1}`, code });
    });
  return entries;
}

export function parseAccessMode(raw: string | undefined, warnings: string[] = []): AccessMode {
  const value = (raw || '').trim().toLowerCase();
  if (!value) return 'byok';
  if (value === 'byok' || value === 'invite' || value === 'hybrid') return value;
  warnings.push(`ACCESS_MODE=${value} 无效，已回退为最安全的 byok`);
  return 'byok';
}

function parseTrustProxy(raw: string): boolean | number | string {
  if (!raw) return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 0) return n;
  return raw;
}

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): ServerConfig {
  const warnings: string[] = [];
  const dataDir = path.resolve(cwd, readString(env, 'DATA_DIR', '.data'));
  const accessMode = parseAccessMode(env.ACCESS_MODE, warnings);
  const accessCodes = parseAccessCodes(env.ACCESS_CODES);
  const geminiApiKey = readString(env, 'GEMINI_API_KEY');
  const ownerKeyUsable = geminiApiKey.length > 0 && geminiApiKey !== 'MY_GEMINI_API_KEY';

  if ((accessMode === 'invite' || accessMode === 'hybrid') && accessCodes.length === 0) {
    warnings.push(
      `ACCESS_MODE=${accessMode} 但未配置 ACCESS_CODES：所有者 Key 不会对任何访客开放${
        accessMode === 'hybrid' ? '（访客只能自带 Key）' : ''
      }`,
    );
  }
  if ((accessMode === 'invite' || accessMode === 'hybrid') && !ownerKeyUsable) {
    warnings.push(`ACCESS_MODE=${accessMode} 但未配置 GEMINI_API_KEY：邀请码通道不可用`);
  }

  const videoUrlProxy = readString(env, 'VIDEO_URL_PROXY');
  if (videoUrlProxy && !parseUpstreamProxy(videoUrlProxy)) {
    // 不回显取值：代理地址里可能带账号密码
    warnings.push('VIDEO_URL_PROXY 不是有效的 http:// 代理地址，链接导入将不经代理直接连接');
  }
  if (env.NODE_ENV === 'production' && readBool(env, 'VIDEO_URL_ALLOW_PRIVATE_HOSTS', false)) {
    warnings.push('VIDEO_URL_ALLOW_PRIVATE_HOSTS=true：链接导入可以访问本机与内网地址，只应在测试环境使用');
  }

  const shareMaxMb = readNumber(env, 'SHARE_MAX_MB', 24, warnings, { min: 1, max: 30 });
  const jsonBodyLimitMb = readNumber(env, 'JSON_BODY_LIMIT_MB', 30, warnings, { min: 2, max: 50 });

  return {
    isProduction: env.NODE_ENV === 'production',
    port: readNumber(env, 'PORT', 3000, warnings, { min: 1, max: 65535 }),
    appUrl: (() => {
      const v = readString(env, 'APP_URL');
      return v && v !== 'MY_APP_URL' ? v.replace(/\/$/, '') : null;
    })(),
    appVersion: readString(env, 'APP_VERSION', '1.0.0'),
    appCommit: readString(env, 'APP_COMMIT', 'dev'),
    trustProxy: parseTrustProxy(readString(env, 'TRUST_PROXY')),
    dataDir,
    sharesDir: path.join(dataDir, 'shares'),
    tempDir: path.resolve(cwd, readString(env, 'TEMP_DIR', path.join(dataDir, 'temp'))),
    stateDir: path.join(dataDir, 'state'),
    staticDir: path.resolve(cwd, readString(env, 'STATIC_DIR', 'dist')),
    ffmpegPath: readString(env, 'FFMPEG_PATH', '/usr/bin/ffmpeg'),
    ffprobePath: readString(env, 'FFPROBE_PATH', '/usr/bin/ffprobe'),
    ytdlpPath: readString(env, 'YTDLP_PATH', '/usr/local/bin/yt-dlp'),
    videoUrlProxy: parseUpstreamProxy(videoUrlProxy) ? videoUrlProxy : null,
    geminiApiKey: ownerKeyUsable ? geminiApiKey : '',
    geminiBaseUrl: readString(env, 'GEMINI_BASE_URL') || null,
    models: {
      primary: readString(env, 'GEMINI_MODEL_PRIMARY', DEFAULT_MODELS.primary),
      fallback: readString(env, 'GEMINI_MODEL_FALLBACK', DEFAULT_MODELS.fallback),
      transcribe: readString(env, 'GEMINI_MODEL_TRANSCRIBE', DEFAULT_MODELS.transcribe),
    },
    accessMode,
    accessCodes,
    limits: {
      aiDisabled: readBool(env, 'AI_DISABLED', false),
      aiPerIpPerHour: readNumber(env, 'AI_RATE_LIMIT_PER_IP_PER_HOUR', 30, warnings, { min: 1 }),
      aiPerCodePerDay: readNumber(env, 'AI_DAILY_LIMIT_PER_CODE', 60, warnings, { min: 1 }),
      dailyBudgetCalls: readNumber(env, 'AI_DAILY_BUDGET_CALLS', 300, warnings, { min: 0 }),
      dailyBudgetTokens: readNumber(env, 'AI_DAILY_BUDGET_TOKENS', 0, warnings, { min: 0 }),
      maxAudioBytes: Math.round(readNumber(env, 'MAX_AUDIO_MB', 30, warnings, { min: 1, max: 200 }) * 1024 * 1024),
      maxAudioSeconds: Math.round(readNumber(env, 'MAX_AUDIO_MINUTES', 10, warnings, { min: 1, max: 60 }) * 60),
      sunoPerIpPerHour: readNumber(env, 'SUNO_RATE_LIMIT_PER_IP_PER_HOUR', 20, warnings, { min: 1 }),
      uploadChunksPerIpPerHour: readNumber(env, 'UPLOAD_CHUNKS_PER_IP_PER_HOUR', 600, warnings, { min: 10 }),
      sharesPerIpPerHour: readNumber(env, 'SHARE_RATE_LIMIT_PER_IP_PER_HOUR', 30, warnings, { min: 1 }),
      shareMaxBytes: Math.round(shareMaxMb * 1024 * 1024),
      jsonBodyLimitBytes: Math.round(jsonBodyLimitMb * 1024 * 1024),
      maxVideoUploadBytes: Math.round(
        readNumber(env, 'MAX_VIDEO_UPLOAD_MB', 100, warnings, { min: 1, max: 500 }) * 1024 * 1024,
      ),
      shareVideoMaxBytes: Math.round(
        readNumber(env, 'SHARE_VIDEO_MAX_MB', 30, warnings, { min: 1, max: 200 }) * 1024 * 1024,
      ),
      shareVideoMaxCount: Math.round(
        readNumber(env, 'SHARE_VIDEO_MAX_COUNT', DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS, warnings, {
          min: 1,
          max: MAX_VIDEO_PLAYLIST_ITEMS,
        }),
      ),
      videoChunksPerIpPerHour: readNumber(env, 'VIDEO_UPLOAD_CHUNKS_PER_IP_PER_HOUR', 400, warnings, { min: 10 }),
      videoTranscodesPerIpPerHour: readNumber(env, 'VIDEO_TRANSCODE_PER_IP_PER_HOUR', 6, warnings, { min: 1 }),
      videoDiskReserveBytes: Math.round(
        readNumber(env, 'VIDEO_DISK_RESERVE_MB', 200, warnings, { min: 0, max: 100_000 }) * 1024 * 1024,
      ),
      videoTranscodeEnabled: readBool(env, 'VIDEO_TRANSCODE_ENABLED', true),
      videoTranscodeTimeoutSec: readNumber(env, 'VIDEO_TRANSCODE_TIMEOUT_SECONDS', 600, warnings, {
        min: 30,
        max: 3600,
      }),
      videoUrlImportEnabled: readBool(env, 'VIDEO_URL_IMPORT_ENABLED', true),
      videoUrlImportsPerIpPerHour: readNumber(env, 'VIDEO_URL_IMPORT_PER_IP_PER_HOUR', 6, warnings, { min: 1 }),
      videoUrlMaxSeconds: Math.round(
        readNumber(env, 'VIDEO_URL_MAX_MINUTES', 15, warnings, { min: 1, max: 120 }) * 60,
      ),
      videoUrlImportTimeoutSec: readNumber(env, 'VIDEO_URL_IMPORT_TIMEOUT_SECONDS', 300, warnings, {
        min: 30,
        max: 1800,
      }),
      videoUrlDailyBudgetBytes: Math.round(
        readNumber(env, 'VIDEO_URL_IMPORT_DAILY_MB', 500, warnings, { min: 0, max: 1_000_000 }) * 1024 * 1024,
      ),
      videoUrlAllowPrivateHosts: readBool(env, 'VIDEO_URL_ALLOW_PRIVATE_HOSTS', false),
    },
    lifecycle: {
      idleShutdownMinutes: readNumber(env, 'IDLE_SHUTDOWN_MINUTES', 0, warnings, { min: 0, max: 24 * 60 }),
      shutdownGraceSeconds: readNumber(env, 'SHUTDOWN_GRACE_SECONDS', 0, warnings, { min: 0, max: 3600 }),
    },
    timeouts: {
      sunoPageMs: 15_000,
      sunoAudioMs: 60_000,
      sunoRightsMs: 15_000,
      sunoCoverMs: 10_000,
      sunoMaxAudioBytes: 60 * 1024 * 1024,
    },
    warnings,
  };
}

/** 给前端的公开配置：不含任何密钥、邀请码或预算余量。runtime = 服务器上实际有没有 ffmpeg / yt-dlp。 */
export function publicConfig(config: ServerConfig, runtime: { ffmpeg?: boolean; ytdlp?: boolean } = {}) {
  const inviteEnabled =
    (config.accessMode === 'invite' || config.accessMode === 'hybrid') &&
    config.accessCodes.length > 0 &&
    config.geminiApiKey.length > 0;
  return {
    accessMode: config.accessMode,
    byokEnabled: config.accessMode === 'byok' || config.accessMode === 'hybrid',
    inviteEnabled,
    aiDisabled: config.limits.aiDisabled,
    /** 浏览器解不了 / 超过分享上限的背景视频能否交给服务器转码 */
    videoTranscode: config.limits.videoTranscodeEnabled && Boolean(runtime.ffmpeg),
    /** 背景视频能否从链接导入（视频网站页面或视频文件直链，由服务器下载） */
    videoUrlImport: config.limits.videoUrlImportEnabled && Boolean(runtime.ytdlp),
    limits: {
      maxAudioMb: Math.round((config.limits.maxAudioBytes / 1024 / 1024) * 10) / 10,
      maxAudioMinutes: Math.round((config.limits.maxAudioSeconds / 60) * 10) / 10,
      shareMaxMb: Math.round((config.limits.shareMaxBytes / 1024 / 1024) * 10) / 10,
      shareMaxBytes: config.limits.shareMaxBytes,
      maxVideoUploadMb: Math.round((config.limits.maxVideoUploadBytes / 1024 / 1024) * 10) / 10,
      maxVideoUploadBytes: config.limits.maxVideoUploadBytes,
      shareVideoMaxMb: Math.round((config.limits.shareVideoMaxBytes / 1024 / 1024) * 10) / 10,
      shareVideoMaxBytes: config.limits.shareVideoMaxBytes,
      shareVideoMaxCount: config.limits.shareVideoMaxCount,
      videoUrlMaxMinutes: Math.round((config.limits.videoUrlMaxSeconds / 60) * 10) / 10,
      aiPerIpPerHour: config.limits.aiPerIpPerHour,
      aiPerCodePerDay: config.limits.aiPerCodePerDay,
    },
  };
}
