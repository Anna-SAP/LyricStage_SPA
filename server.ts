import 'dotenv/config';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  buildIndexedLyricsPromptPayload,
  formatRecognizedLyricsText,
  parseLyrics,
} from './src/core/lyrics.ts';
import {
  TRANSLATION_LANGUAGES,
  sanitizeTranslatedLine,
  type KnownTranslationPair,
  type TranslatableLineTarget,
  type TranslationTargetLanguage,
} from './src/core/bilingualTranslate.ts';
import {
  SONG_TITLE_SOURCE_MAX_LENGTH,
  getEffectiveTitleTranslation,
  normalizeTitleTranslation,
  sanitizeTranslatedTitle,
} from './src/core/songTitle.ts';
import { readTitleCardControls } from './src/core/titleCard.ts';
import { readLyricColor } from './src/core/lyricColor.ts';
import {
  ALIGN_SERVER_STAGE,
  classifyServerStage,
  type AlignServerPhase,
  describeOverloadRetryStage,
  describeRateLimitWaitStage,
} from './src/core/alignProgress.ts';
import {
  extractSunoTrackFromHtml,
  isAllowedSunoMediaUrl,
  validateSunoShareUrl,
} from './src/core/sunoParser.ts';
import { loadConfig, publicConfig } from './server/config.ts';
import {
  AppError,
  WindowRateLimiter,
  budgetExhaustedError,
  createAccessGuards,
  formatRetryAfter,
  isAppError,
  keyFingerprint,
  peekAiCredential,
  resolveAiAccess,
  resolveTranslateAccess,
  type AiCredential,
} from './server/accessControl.ts';
import { classifyError, logEvent, redactSecrets } from './server/logger.ts';
import {
  CooldownRegistry,
  PoolExhaustedError,
  buildLimitedError,
  describeGeminiSpend,
  runModelPool,
  type LimitedMessageContext,
  type PoolCandidate,
  type PoolEvent,
} from './server/modelPool.ts';
import { describeUpstreamFailure } from './server/upstreamErrors.ts';
import { collectAlignStream, type AlignStreamResult } from './server/alignStream.ts';
import { EngineOutputError, translateWithClaude, translateWithOpenAi } from './server/translateEngines.ts';
import {
  AI_ENGINE_IDS,
  AI_ENGINE_LABELS,
  AI_RUN_HEADER,
  describeLimitDimension,
  encodeAiRunHeader,
  type AiEngineId,
  type AiFeature,
  type AiRunInfo,
} from './src/core/aiRun.ts';
import { ActivityTracker, startIdleMonitor, waitUntilQuiet } from './server/lifecycle.ts';
import { estimateSharePayload } from './src/core/shareLimits.ts';
import { MAX_VIDEO_PLAYLIST_ITEMS, sanitizeVideoBackgroundForShare } from './src/core/backgroundVideo.ts';
import {
  buildTranscodeArgs,
  normalizeVideoMimeType,
  parseFfmpegProgressSeconds,
  parseFfprobeJson,
  planVideoTranscode,
  playableVideoMimeType,
  resolveTranscodeTargetBytes,
  transcodedFileName,
  type VideoProbeInfo,
} from './server/backgroundVideo.ts';
import { describeVideoUrlRejection, parseVideoImportUrl } from './src/core/videoUrl.ts';
import {
  DailyByteBudget,
  cleanupStaleImportScratch,
  importVideoFromUrl,
  importedVideoFileName,
  type UrlImportStage,
} from './server/videoUrlImport.ts';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// 配置与目录（迁移后由环境变量决定，见 README「环境变量」）
// ---------------------------------------------------------------------------

const config = loadConfig();
const { models } = config;

const PORT = config.port;
const SHARES_DIR = config.sharesDir;
const TEMP_AUDIO_DIR = config.tempDir;
fs.mkdirSync(SHARES_DIR, { recursive: true });
fs.mkdirSync(TEMP_AUDIO_DIR, { recursive: true });
fs.mkdirSync(config.stateDir, { recursive: true });

const guards = createAccessGuards(config);
const BYOK_ALLOWED = config.accessMode === 'byok' || config.accessMode === 'hybrid';

function hasBinary(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}
const HAS_FFMPEG = hasBinary(config.ffmpegPath);
const HAS_FFPROBE = hasBinary(config.ffprobePath);
const HAS_YTDLP = hasBinary(config.ytdlpPath);
const VIDEO_URL_IMPORT_AVAILABLE = config.limits.videoUrlImportEnabled && HAS_YTDLP;
const VIDEO_URL_IMPORT_DEBUG = ['1', 'true'].includes((process.env.VIDEO_URL_IMPORT_DEBUG || '').toLowerCase());
cleanupStaleImportScratch();

// ---------------------------------------------------------------------------
// Gemini 会话：所有者 Key（邀请码通道）或访客自带 Key（BYOK，仅存在于本次请求的内存中）
// ---------------------------------------------------------------------------

interface GeminiSession {
  client: GoogleGenAI;
  kind: 'owner' | 'byok';
  /** 冷却分桶用的不可逆指纹，替代 baseline 的“Key 变化时重置冷却” */
  fingerprint: string;
  /** 用于从错误消息中脱敏 */
  secret: string;
}

const ownerClients = new Map<string, GoogleGenAI>();

function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      ...(config.geminiBaseUrl ? { baseUrl: config.geminiBaseUrl } : {}),
      headers: {
        'User-Agent': 'lyricstage-server',
      },
    },
  });
}

function createGeminiSession(credential: AiCredential): GeminiSession {
  if (credential.kind === 'owner') {
    let client = ownerClients.get(credential.apiKey);
    if (!client) {
      ownerClients.clear();
      client = createGeminiClient(credential.apiKey);
      ownerClients.set(credential.apiKey, client);
    }
    return {
      client,
      kind: 'owner',
      fingerprint: keyFingerprint(credential.apiKey),
      secret: credential.apiKey,
    };
  }
  return {
    client: createGeminiClient(credential.apiKey),
    kind: 'byok',
    fingerprint: keyFingerprint(credential.apiKey),
    secret: credential.apiKey,
  };
}

/** 模型冷却：被限流的模型在冷却期内直接跳过（按 Key 指纹 + 引擎 + 模型分桶，只在内存里）。 */
const cooldowns = new CooldownRegistry(config.aiRetry.backoffBaseMs);

/** 翻译是同步 HTTP 请求：在服务器里最多等这么久，再长就交给浏览器等（反向代理 60 秒没有数据会断开） */
const TRANSLATE_MAX_WAIT_MS = 30_000;

type GeminiThinking = 'low' | 'medium' | 'minimal';

interface AiCandidate extends PoolCandidate {
  thinking?: GeminiThinking;
}

const THINKING_LEVELS: Readonly<Record<GeminiThinking, ThinkingLevel>> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  minimal: ThinkingLevel.MINIMAL,
};

/** Gemini 模型池，按 429 时的降级顺序排列：主模型 → 中间档（默认 gemini-helium）→ 兜底模型（thinking minimal） */
function geminiPool(session: GeminiSession, thinking: 'low' | 'medium' = 'low'): AiCandidate[] {
  const base = { engine: 'gemini' as const, fingerprint: session.fingerprint };
  const pool: AiCandidate[] = [
    { ...base, model: models.primary, thinking },
    ...config.geminiSecondaryModels.map((model) => ({ ...base, model, thinking })),
  ];
  if (models.fallback !== models.primary) pool.push({ ...base, model: models.fallback, thinking: 'minimal' });
  return pool;
}

/** 降级、切换与等待也写安全日志，下次遇到 429 可以直接从日志里看出是哪一项限额 */
function logPoolEvent(feature: AiFeature, event: PoolEvent<AiCandidate>) {
  if (event.type === 'switch') {
    logEvent(
      'ai_switch',
      {
        feature,
        fromEngine: event.from.engine,
        fromModel: event.from.model,
        toEngine: event.to.engine,
        toModel: event.to.model,
        reason: event.kind,
        limit: event.dimension,
      },
      'WARNING',
    );
  } else if (event.type === 'wait') {
    logEvent('ai_wait', { feature, round: event.round, waitMs: event.waitMs }, 'WARNING');
  }
}

/** 池内模型都没能给出结果时要抛出的错误：有限流的写明哪家哪模型、多久恢复；单纯服务繁忙沿用原文案 */
function poolFailure(err: unknown, ctx: LimitedMessageContext): unknown {
  if (!(err instanceof PoolExhaustedError)) return err;
  return err.isPlainOverload ? err.lastError : buildLimitedError(err, ctx);
}

function extractTokenCount(resp: unknown): number {
  const r = resp as {
    usageMetadata?: { totalTokenCount?: number };
    usage?: { total_tokens?: number };
  };
  const n = r?.usageMetadata?.totalTokenCount ?? r?.usage?.total_tokens;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

/**
 * 每一次模型调用都经过这里：所有者 Key 先检查每日熔断，调用后记账并写安全日志
 * （功能、模型、成功/失败类别、用量类别、耗时、token 数）。
 */
async function trackAiCall<T>(
  meta: { engine: AiEngineId; kind: 'owner' | 'byok'; feature: string; model: string },
  fn: () => Promise<T>,
): Promise<T> {
  const { engine, kind, feature, model } = meta;
  if (kind === 'owner' && guards.ledger.ownerBudgetExhausted(config.limits)) {
    throw budgetExhaustedError(BYOK_ALLOWED);
  }
  const started = Date.now();
  try {
    const result = await fn();
    const tokens = extractTokenCount(result);
    guards.ledger.recordModelCall(kind, tokens);
    logEvent('ai_call', { feature, engine, model, outcome: 'ok', usage: kind, ms: Date.now() - started, tokens });
    return result;
  } catch (err) {
    guards.ledger.recordModelCall(kind, 0);
    const failure = describeUpstreamFailure(err, engine);
    logEvent(
      'ai_call',
      {
        feature,
        engine,
        model,
        outcome: 'error',
        errorKind: classifyError(err),
        // 429 时记下是哪一项限额（Google 的 quotaId 是固定的枚举名，不含用户内容）
        limit: failure.dimension,
        spendScope: failure.spendScope,
        httpStatus: failure.status,
        quotaId: failure.quotaId,
        retryAfterSec: failure.retryAfterMs ? Math.ceil(failure.retryAfterMs / 1000) : undefined,
        usage: kind,
        ms: Date.now() - started,
      },
      'WARNING',
    );
    throw err;
  }
}

function callGemini<T>(session: GeminiSession, feature: string, model: string, fn: () => Promise<T>): Promise<T> {
  return trackAiCall({ engine: 'gemini', kind: session.kind, feature, model }, fn);
}

const VALID_DIRECTIONS = new Set([
  'nocturne_editorial',
  'kinetic_brutalism',
  'solaris_dreamscape',
  'chrome_pulse',
  'ink_monograph',
  'velvet_cinema',
]);

function normalizeAudioMimeType(mimeType?: string): string {
  if (!mimeType) return 'audio/mp3';
  const lower = mimeType.toLowerCase();
  if (lower === 'audio/mpeg' || lower === 'audio/mp3') return 'audio/mp3';
  if (lower === 'audio/wav' || lower === 'audio/x-wav') return 'audio/wav';
  if (lower === 'audio/mp4' || lower === 'audio/m4a' || lower === 'audio/x-m4a') return 'audio/mp4';
  if (lower === 'audio/ogg') return 'audio/ogg';
  if (lower === 'audio/webm') return 'audio/webm';
  return 'audio/mp3';
}

function sanitizeShareId(id: string): string | null {
  if (/^[A-Za-z0-9_-]{6,32}$/.test(id)) {
    return id;
  }
  return null;
}

function formatMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

// ---------------------------------------------------------------------------
// 临时音频（6 小时清理，与 baseline 一致；另外定时清理残留分片与中间文件）
// ---------------------------------------------------------------------------

const TEMP_AUDIO_TTL_MS = 6 * 3600 * 1000;
const TEMP_SCRATCH_TTL_MS = 3600 * 1000;

function cleanupTempDir() {
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(TEMP_AUDIO_DIR)) {
      const fullPath = path.join(TEMP_AUDIO_DIR, entry);
      let st: fs.Stats;
      try {
        st = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (entry.endsWith('.json')) {
        if (st.mtimeMs < now - TEMP_AUDIO_TTL_MS) {
          const base = entry.slice(0, -5);
          fs.rmSync(fullPath, { force: true });
          fs.rmSync(path.join(TEMP_AUDIO_DIR, `${base}.bin`), { force: true });
        }
      } else if (/^(part_|ds_|suno_|gemini_)/.test(entry)) {
        // 链接导入的下载目录（ds_url_<任务>）是文件夹，其余是单个文件
        if (st.mtimeMs < now - TEMP_SCRATCH_TTL_MS) {
          fs.rmSync(fullPath, { force: true, recursive: true });
        }
      } else if (entry.endsWith('.bin')) {
        const metaPath = path.join(TEMP_AUDIO_DIR, `${entry.slice(0, -4)}.json`);
        if (!fs.existsSync(metaPath) && st.mtimeMs < now - TEMP_SCRATCH_TTL_MS) {
          fs.rmSync(fullPath, { force: true });
        }
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

function saveTempAudio(buffer: Buffer, mimeType: string, fileName: string): string {
  const id = crypto.randomBytes(8).toString('base64url');
  fs.writeFileSync(path.join(TEMP_AUDIO_DIR, `${id}.bin`), buffer);
  fs.writeFileSync(
    path.join(TEMP_AUDIO_DIR, `${id}.json`),
    JSON.stringify({
      id,
      mimeType: normalizeAudioMimeType(mimeType),
      fileName,
      createdAt: Date.now(),
    }),
  );
  // Opportunistically clean temp audio older than 6 hours
  cleanupTempDir();
  return id;
}

function readTempAudio(serverAudioId: unknown): { buffer: Buffer; mimeType?: string } | null {
  if (typeof serverAudioId !== 'string') return null;
  const safeId = sanitizeShareId(serverAudioId);
  if (!safeId) return null;
  const binPath = path.join(TEMP_AUDIO_DIR, `${safeId}.bin`);
  const metaPath = path.join(TEMP_AUDIO_DIR, `${safeId}.json`);
  if (!fs.existsSync(binPath)) return null;
  let mimeType: string | undefined;
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      // 视频背景的临时文件也放在同一个目录，但不能被当成音频拿去对齐或分享
      if (meta.kind === 'video') return null;
      mimeType = meta.mimeType;
    } catch {
      mimeType = undefined;
    }
  }
  const buffer = fs.readFileSync(binPath);
  return { buffer, mimeType };
}

// ---------------------------------------------------------------------------
// 视频背景的临时文件：与临时音频同目录、同命名（<id>.bin + <id>.json，meta 里 kind = 'video'），
// 所以沿用同一套 6 小时清理。视频只按路径流式读写，不整个读进内存。
// ---------------------------------------------------------------------------

interface TempVideoMeta {
  id: string;
  kind: 'video';
  mimeType: string;
  fileName: string;
  sizeBytes: number;
  createdAt: number;
  transcoded?: boolean;
}

interface TempVideoFile {
  id: string;
  binPath: string;
  sizeBytes: number;
  meta: TempVideoMeta;
}

function readTempVideo(serverVideoId: unknown): TempVideoFile | null {
  if (typeof serverVideoId !== 'string') return null;
  const safeId = sanitizeShareId(serverVideoId);
  if (!safeId) return null;
  const binPath = path.join(TEMP_AUDIO_DIR, `${safeId}.bin`);
  const metaPath = path.join(TEMP_AUDIO_DIR, `${safeId}.json`);
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as TempVideoMeta;
    if (meta.kind !== 'video') return null;
    return { id: safeId, binPath, sizeBytes: fs.statSync(binPath).size, meta };
  } catch {
    return null;
  }
}

/** 把已经写好的文件登记为临时视频（改名，不复制），返回它的 id。 */
function adoptTempVideo(
  sourcePath: string,
  mimeType: string,
  fileName: string,
  extra: { transcoded?: boolean } = {},
): TempVideoFile {
  const id = crypto.randomBytes(8).toString('base64url');
  const binPath = path.join(TEMP_AUDIO_DIR, `${id}.bin`);
  fs.renameSync(sourcePath, binPath);
  const meta: TempVideoMeta = {
    id,
    kind: 'video',
    mimeType,
    fileName: fileName.slice(0, 200),
    sizeBytes: fs.statSync(binPath).size,
    createdAt: Date.now(),
    ...(extra.transcoded ? { transcoded: true } : {}),
  };
  fs.writeFileSync(path.join(TEMP_AUDIO_DIR, `${id}.json`), JSON.stringify(meta));
  cleanupTempDir();
  return { id, binPath, sizeBytes: meta.sizeBytes, meta };
}

function removeTempVideo(id: string) {
  fs.rmSync(path.join(TEMP_AUDIO_DIR, `${id}.bin`), { force: true });
  fs.rmSync(path.join(TEMP_AUDIO_DIR, `${id}.json`), { force: true });
}

/** 分享里第 index 条背景视频的文件名（播放列表：video-0.bin、video-1.bin…） */
function shareVideoFileName(index: number): string {
  return `video-${index}.bin`;
}

/**
 * 分享里第 index 条背景视频的文件路径；不存在返回 null。
 * 改成播放列表之前的分享只有一个 video.bin，它就是第 0 条。
 */
function resolveShareVideoPath(shareFolder: string, index: number): string | null {
  const listed = path.join(shareFolder, shareVideoFileName(index));
  if (fs.existsSync(listed)) return listed;
  if (index === 0) {
    const legacy = path.join(shareFolder, 'video.bin');
    if (fs.existsSync(legacy)) return legacy;
  }
  return null;
}

/**
 * 接收一个视频之前先看数据盘：写完之后剩余空间必须不少于 VIDEO_DISK_RESERVE_MB，
 * 否则拒绝（507）。视频比其他数据大得多，不能让它把普通分享、临时音频和账本的空间挤掉。
 */
function ensureDiskSpaceForVideo(bytes: number, what: string) {
  let freeBytes: number;
  try {
    const st = fs.statfsSync(config.dataDir);
    freeBytes = st.bavail * st.bsize;
  } catch {
    return;
  }
  if (freeBytes - bytes < config.limits.videoDiskReserveBytes) {
    logEvent('video_storage_full', { freeMb: Math.round(freeBytes / 1024 / 1024) }, 'WARNING');
    throw new AppError(507, 'STORAGE_FULL', `服务器存储空间不足，暂时无法${what}。预览与导出不受影响。`);
  }
}

async function probeVideoFile(filePath: string): Promise<VideoProbeInfo> {
  if (!HAS_FFPROBE) return { hasVideo: true, hasAudio: true, durationSec: null, fps: null };
  try {
    const { stdout } = await execFileAsync(
      config.ffprobePath,
      [
        '-v', 'error',
        '-show_entries',
        'stream=codec_type,avg_frame_rate,r_frame_rate,duration:stream_disposition=attached_pic:format=duration',
        '-of', 'json',
        filePath,
      ],
      { timeout: 20000, maxBuffer: 1024 * 1024 },
    );
    return parseFfprobeJson(String(stdout));
  } catch {
    return { hasVideo: false, hasAudio: false, durationSec: null, fps: null };
  }
}

class TranscodeTimeoutError extends Error {}

/** 运行 ffmpeg 转码：低优先级（不跟对齐请求抢 CPU）、带超时、进程退出时一并结束。 */
function runFfmpegTranscode(
  args: string[],
  timeoutMs: number,
  onProgressSeconds: (sec: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let timedOut = false;
    let settled = false;
    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    try {
      if (child.pid) os.setPriority(child.pid, 10);
    } catch {
      // 调不了优先级不影响转码
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    process.once('exit', killChild);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener('exit', killChild);
      if (err) reject(err);
      else resolve();
    };
    child.stdout?.on('data', (chunk) => {
      const sec = parseFfmpegProgressSeconds(String(chunk));
      if (sec !== null) onProgressSeconds(sec);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (timedOut) finish(new TranscodeTimeoutError('ffmpeg timed out'));
      else if (code === 0) finish();
      else finish(new Error(`ffmpeg exited with code ${code}`));
    });
  });
}

interface VideoTranscodeJob {
  id: string;
  status: 'pending' | 'completed' | 'failed';
  progress: number;
  createdAt: number;
  /** 输出体积上限（字节）：缺省是分享的视频总上限；播放列表里按份额压缩时更小 */
  maxBytes: number;
  result?: { serverVideoId: string; sizeBytes: number };
  error?: string;
  errorCode?: string;
}

interface VideoUrlImportJob {
  id: string;
  status: 'pending' | 'completed' | 'failed';
  stage: UrlImportStage;
  progress: number;
  createdAt: number;
  abort: AbortController;
  result?: { serverVideoId: string; sizeBytes: number; mimeType: string; fileName: string };
  error?: string;
  errorCode?: string;
}

function streamAudioFileWithRange(
  req: express.Request,
  res: express.Response,
  filePath: string,
  contentType: string,
) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start >= total || end >= total) {
      return res.status(416).set('Content-Range', `bytes */${total}`).end();
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

/** 用 ffprobe 测量音频时长（秒）；不可用时返回 null，由调用方回退到客户端上报值。 */
async function probeAudioDurationSec(buffer: Buffer): Promise<number | null> {
  if (!HAS_FFPROBE) return null;
  const tmp = path.join(TEMP_AUDIO_DIR, `ds_probe_${crypto.randomBytes(6).toString('hex')}.bin`);
  try {
    fs.writeFileSync(tmp, buffer);
    const { stdout } = await execFileAsync(
      config.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', tmp],
      { timeout: 15000 },
    );
    const sec = Number(String(stdout).trim());
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function assertAudioWithinLimits(buffer: Buffer, clientDuration: unknown) {
  if (buffer.byteLength > config.limits.maxAudioBytes) {
    throw new AppError(
      413,
      'AUDIO_TOO_LARGE',
      `音频文件过大（${formatMb(buffer.byteLength)} MB），本站上限为 ${formatMb(config.limits.maxAudioBytes)} MB，请压缩或截取后再试。`,
    );
  }
  const probed = await probeAudioDurationSec(buffer);
  const reported = Number(clientDuration);
  const duration = probed ?? (Number.isFinite(reported) && reported > 0 ? reported : 0);
  if (duration > config.limits.maxAudioSeconds) {
    throw new AppError(
      413,
      'AUDIO_TOO_LONG',
      `音频时长约 ${(duration / 60).toFixed(1)} 分钟，超过本站 AI 对齐上限 ${(config.limits.maxAudioSeconds / 60).toFixed(0)} 分钟，请截取后再试。`,
    );
  }
}

// ---------------------------------------------------------------------------
// Suno（非 AI 接口）：带超时与体积上限的请求
// ---------------------------------------------------------------------------

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

async function readBodyWithLimit(resp: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(resp.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AppError(
      413,
      'SUNO_AUDIO_TOO_LARGE',
      `Suno 音频过大（约 ${formatMb(declared)} MB），超过本站上限 ${formatMb(maxBytes)} MB，可下载后截取再上传。`,
    );
  }
  if (!resp.body) return Buffer.from(await resp.arrayBuffer());
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AppError(
        413,
        'SUNO_AUDIO_TOO_LARGE',
        `Suno 音频过大（超过本站上限 ${formatMb(maxBytes)} MB），可下载后截取再上传。`,
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function hasKnownAudioContainerHeader(buf: Buffer): boolean {
  if (buf.byteLength < 12) return false;
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return true;
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  const sig = buf.subarray(0, 4).toString('ascii');
  if (sig === 'OggS' || sig === 'RIFF' || sig === 'fLaC') return true;
  return false;
}

async function decryptSunoMediaBuffer(encrypted: Buffer, clipId: string): Promise<Buffer> {
  const rightsResp = await fetchWithTimeout(
    'https://studio-api.prod.suno.com/api/mango/rights',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://suno.com',
        Referer: 'https://suno.com/',
        'User-Agent': BROWSER_UA,
      },
      body: JSON.stringify({
        content_params: { content_id: clipId, content_type: 'clip' },
      }),
    },
    config.timeouts.sunoRightsMs,
  );
  if (!rightsResp.ok) {
    throw new Error(`Suno rights request failed with HTTP ${rightsResp.status}`);
  }
  const rights = (await rightsResp.json()) as { key?: string; iv?: string; glt?: string };
  if (!rights.key || !rights.iv || !rights.glt) {
    throw new Error('Suno rights response missing key/iv/glt');
  }

  const gltHash = crypto.createHash('sha256').update(rights.glt, 'utf8').digest();
  const decryptField = (b64: string) => {
    const buf = Buffer.from(b64, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(buf.length - 16);
    const ct = buf.subarray(12, buf.length - 16);
    const dec = crypto.createDecipheriv('aes-256-gcm', gltHash, iv);
    dec.setAAD(Buffer.from(clipId, 'utf8'));
    dec.setAuthTag(tag);
    return Buffer.concat([dec.update(ct), dec.final()]);
  };

  const aesKey = decryptField(rights.key);
  const aesIv = decryptField(rights.iv);
  const algo =
    aesKey.length === 16 ? 'aes-128-ctr' : aesKey.length === 32 ? 'aes-256-ctr' : 'aes-192-ctr';
  const decipher = crypto.createDecipheriv(algo, aesKey, aesIv);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

async function downsampleAudioForAlignment(
  inputBuffer: Buffer,
  inputMime: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!HAS_FFMPEG || inputBuffer.byteLength < 600 * 1024) {
    return { buffer: inputBuffer, mimeType: inputMime };
  }
  const id = crypto.randomBytes(6).toString('hex');
  const tmpIn = path.join(TEMP_AUDIO_DIR, `ds_in_${id}.bin`);
  const tmpOut = path.join(TEMP_AUDIO_DIR, `ds_out_${id}.mp3`);
  try {
    fs.writeFileSync(tmpIn, inputBuffer);
    await execFileAsync(
      config.ffmpegPath,
      ['-y', '-i', tmpIn, '-vn', '-ac', '1', '-ar', '24000', '-b:a', '64k', tmpOut],
      { timeout: 30000 },
    );
    const outBuf = fs.readFileSync(tmpOut);
    if (outBuf.byteLength > 1024) {
      return { buffer: outBuf, mimeType: 'audio/mp3' };
    }
    return { buffer: inputBuffer, mimeType: inputMime };
  } catch {
    return { buffer: inputBuffer, mimeType: inputMime };
  } finally {
    fs.rmSync(tmpIn, { force: true });
    fs.rmSync(tmpOut, { force: true });
  }
}

interface AlignJobState {
  id: string;
  status: 'pending' | 'completed' | 'failed';
  stage: string;
  /** 任务走到哪一步（准备音频 / 听写 / 对齐）。换模型、重试的文案不改变它：浏览器每秒才查一次，单看文案分不清 */
  phase: AlignServerPhase;
  /** 对齐这一步的进度（0–1，模型已经返回的句子数 / 总句数）；还量不出来时没有 */
  progress?: number;
  result?: unknown;
  error?: string;
  errorCode?: string;
  statusCode?: number;
  createdAt: number;
  finishedAt?: number;
  /** 任务结束后结果是否已被客户端取走（停机前会等它被取走） */
  delivered?: boolean;
  /** 同一凭证 + 同一音频 + 同一歌词的不可逆指纹：重复提交时返回同一个任务，不再调用一次模型 */
  signature: string;
  /** 正在等限流恢复：到这个时刻自动重试（状态接口据此给出倒计时） */
  waitUntil?: number;
  waitLabel?: string;
  /** 累计花在等待限流恢复上的时间；浏览器据此顺延自己的超时 */
  waitedMs: number;
  retryAfterSec?: number;
}

/** 已完成但结果没被取走的任务（浏览器超时、断网），多久之内再次提交可以直接取走结果 */
const UNDELIVERED_REUSE_MS = 30 * 60_000;
/** 进行中的任务超过这么久（不含等限流恢复的时间）还没结果，多半是上游卡住了：再次提交就新开一个，不陪它一起等 */
const PENDING_REUSE_MS = 5 * 60_000;

const alignJobs = new Map<string, AlignJobState>();

function sha256(...parts: Array<string | Buffer>): string {
  const hash = crypto.createHash('sha256');
  for (const part of parts) hash.update(part).update('\0');
  return hash.digest('hex');
}

/** 正在进行、或已完成但结果还没被取走的同一个任务 */
function findReusableAlignJob(signature: string): AlignJobState | null {
  const now = Date.now();
  for (const job of alignJobs.values()) {
    if (job.signature !== signature) continue;
    if (job.status === 'pending' && now - job.createdAt < PENDING_REUSE_MS + job.waitedMs) return job;
    if (job.status === 'completed' && !job.delivered && now - (job.finishedAt ?? 0) < UNDELIVERED_REUSE_MS) return job;
  }
  return null;
}

/**
 * 自动听写成功、但随后的对齐失败（例如被限流）时，把识别出的歌词留在内存里一小会儿：
 * 用户重试时不必再为同一段音频付一次听写的费用。不落盘、不写日志。
 */
const recognizedLyrics = new Map<string, { text: string; at: number }>();
const RECOGNIZED_LYRICS_TTL_MS = 30 * 60_000;

function rememberRecognizedLyrics(key: string, text: string) {
  const now = Date.now();
  for (const [k, v] of recognizedLyrics) if (now - v.at > RECOGNIZED_LYRICS_TTL_MS) recognizedLyrics.delete(k);
  recognizedLyrics.set(key, { text, at: now });
}

function recallRecognizedLyrics(key: string): string | null {
  const hit = recognizedLyrics.get(key);
  return hit && Date.now() - hit.at <= RECOGNIZED_LYRICS_TTL_MS ? hit.text : null;
}

/**
 * 把错误转换为面向用户的中文提示。AppError（鉴权/限流/熔断/上限，以及「全部模型都被限流」）原样透传；
 * 其余 Gemini 错误沿用 baseline 文案，只把指向 AI Studio「Settings > Secrets」的部分换成迁移后的入口。
 */
function formatFriendlyAiError(
  err: unknown,
  ctx: {
    feature: 'align' | 'translate';
    kind?: 'owner' | 'byok' | null;
    secrets?: Array<string | undefined>;
    engine?: AiEngineId;
  },
): { status: number; message: string; code?: string; retryAfterSec?: number } {
  const { feature, kind = null, secrets = [], engine = 'gemini' } = ctx;
  if (isAppError(err)) {
    return { status: err.status, message: err.message, code: err.code, retryAfterSec: err.retryAfterSec };
  }
  if (err instanceof EngineOutputError) {
    return { status: 502, message: err.message };
  }
  const errObj = err as { status?: number; message?: string };
  const rawMsg = redactSecrets(String(errObj?.message || err || ''), secrets);
  const status = typeof errObj?.status === 'number' ? errObj.status : 500;
  const failure = describeUpstreamFailure(err, engine);
  const label = AI_ENGINE_LABELS[engine];
  const switchKeyHint =
    kind === 'byok'
      ? '或在右上角「AI 访问」中换用已开启计费的 Gemini API Key'
      : BYOK_ALLOWED
        ? '或在右上角「AI 访问」中改用你自己的（已开启计费的）Gemini API Key'
        : '或联系站点管理员';

  if (engine !== 'gemini') {
    if (failure.kind === 'auth') {
      return {
        status: 403,
        code: 'BYOK_KEY_INVALID',
        message: `你填写的 ${label} API Key 无效或没有权限，请在右上角「AI 访问」中检查后重试。`,
      };
    }
    if (failure.kind === 'overloaded' || failure.kind === 'network') {
      return {
        status: 503,
        message: `${label} 当前服务繁忙或连接失败，请稍后重试，或在右上角「AI 访问」中换用其他翻译引擎。`,
      };
    }
    return {
      status: status >= 400 && status < 600 ? status : 500,
      message: `${label} 翻译失败：${rawMsg.slice(0, 280) || '未知错误，请重试。'}`,
    };
  }

  if (failure.kind === 'overloaded' && errObj?.status !== 500) {
    return {
      status: 503,
      message:
        feature === 'translate'
          ? `AI 翻译模型当前处于请求高峰期（503），请稍等几秒后重试；${switchKeyHint}以获得更稳定的通道。`
          : `AI 语音对齐模型当前处于请求高峰期（503），请稍等几秒后再次点击“生成歌词视频”；${switchKeyHint}以获得更稳定的通道。`,
    };
  }
  if (failure.kind === 'rate_limited') {
    // 模型调用的 429 由模型池处理；走到这里的是上传音频文件之类的辅助请求
    if (failure.dimension === 'spend') {
      const spend = describeGeminiSpend(failure.spendScope, { geminiKeyKind: kind, byokAllowed: BYOK_ALLOWED });
      return {
        status: 429,
        code: 'UPSTREAM_RATE_LIMITED',
        message: `Google 拒绝了这次请求：${spend.reason}。建议：${spend.advice.join('；或')}。`,
      };
    }
    const wait = failure.retryAfterMs ? formatRetryAfter(failure.retryAfterMs / 1000) : '1 分钟左右';
    return {
      status: 429,
      code: 'UPSTREAM_RATE_LIMITED',
      retryAfterSec: failure.retryAfterMs ? Math.ceil(failure.retryAfterMs / 1000) : undefined,
      message: `Gemini 被限流（429）：${describeLimitDimension(failure.dimension)}。建议：等 ${wait}后再试；${switchKeyHint}。`,
    };
  }
  if (failure.kind === 'auth') {
    return kind === 'byok'
      ? {
          status: 403,
          code: 'BYOK_KEY_INVALID',
          message: '你填写的 Gemini API Key 无效或权限不足，请在右上角「AI 访问」中检查后重试。',
        }
      : {
          status: 403,
          message: '服务器配置的 Gemini API Key 无效或权限不足，请联系站点管理员检查部署环境变量 GEMINI_API_KEY。',
        };
  }
  return {
    status: status >= 400 && status < 600 ? status : 500,
    message: rawMsg ? rawMsg.slice(0, 300) : '音频对齐服务暂时不可用，请重试。',
  };
}

interface IndexedPromptLineInput {
  lineIndex: number;
  sectionHint?: string;
  text: string;
  tokens?: Array<{ tokenIndex: number; token: string }>;
}

async function buildAudioPart(
  session: GeminiSession,
  compactBuffer: Buffer,
  safeMime: string,
): Promise<{
  audioPart: Record<string, unknown>;
  uploadedFileName: string | null;
}> {
  if (compactBuffer.byteLength > 14 * 1024 * 1024) {
    const tempPath = path.join(TEMP_AUDIO_DIR, `gemini_${crypto.randomBytes(6).toString('hex')}.mp3`);
    fs.writeFileSync(tempPath, compactBuffer);
    try {
      const uploadResult = await session.client.files.upload({
        file: tempPath,
        config: { mimeType: safeMime },
      });
      return {
        audioPart: {
          fileData: {
            fileUri: uploadResult.uri,
            mimeType: uploadResult.mimeType || safeMime,
          },
        },
        uploadedFileName: uploadResult.name ?? null,
      };
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  }

  return {
    audioPart: {
      inlineData: {
        mimeType: safeMime,
        data: compactBuffer.toString('base64'),
      },
    },
    uploadedFileName: null,
  };
}

async function transcribeLyricsFromAudio(params: {
  session: GeminiSession;
  audioPart: Record<string, unknown>;
  duration: number;
  fileName?: string;
  onStage?: (stage: string) => void;
  onWait?: AlignWaitHandler;
}): Promise<{ text: string; run: AiRunInfo }> {
  const { session, audioPart, duration, fileName, onStage, onWait } = params;
  const safeDuration =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 180;

  onStage?.(ALIGN_SERVER_STAGE.transcribe);

  const transcribePrompt = [
    `Song filename: ${typeof fileName === 'string' ? fileName : 'untitled.mp3'}`,
    `Audio duration: ${safeDuration.toFixed(2)} seconds.`,
    '',
    'Listen closely to the sung vocals in this song and transcribe ONLY the sung lyrics verbatim in their original language (Simplified Chinese, English, Japanese, Korean, or mixed).',
    'Output one musical phrase / lyric line per line separated by newlines.',
    'Rules:',
    '1. Transcribe every sung line as accurately as possible, including repeated choruses and clear backing vocals.',
    '2. Keep the original sung language and natural punctuation; do NOT translate or paraphrase.',
    '3. Do NOT output timestamps, [Verse]/[Chorus] headers, speaker labels, markdown code fences, or descriptions of instruments.',
    '4. If the track is purely instrumental with no intelligible sung lyrics, output exactly [[NO_LYRICS]].',
  ].join('\n');

  const noLyricsError = () => {
    const err = new Error(
      '未能从音频中识别出清晰人声歌词（可能是纯音乐或人声过轻），建议上传 .txt 歌词文件后再试。',
    ) as Error & { status?: number };
    err.status = 422;
    return err;
  };

  // 专用听写模型优先；不可用时用模型池里的多模态模型听写（主模型与中间档 medium，兜底 minimal）
  const pool = geminiPool(session, 'medium');
  const candidates: AiCandidate[] = [
    { engine: 'gemini', fingerprint: session.fingerprint, model: models.transcribe },
    ...pool.filter((c) => c.model !== models.transcribe),
  ];

  try {
    const { value, run } = await runModelPool({
      feature: 'transcribe',
      candidates,
      cooldowns,
      // 听写沿用迁移前的行为：任何错误（含空结果）都直接换下一个模型；确认没有人声则立即结束
      advanceOnAnyError: true,
      backoffBaseMs: config.aiRetry.backoffBaseMs,
      maxWaitMs: config.aiRetry.maxWaitMs,
      onEvent: (event) => {
        logPoolEvent('transcribe', event);
        if (event.type === 'switch') onStage?.(describeSwitchStage(event));
        else if (event.type === 'wait') onWait?.(event);
      },
      call: async (candidate) => {
        if (!candidate.thinking) {
          const resp = await callGemini(session, 'transcribe', candidate.model, () =>
            session.client.models.generateContent({
              model: candidate.model,
              contents: { parts: [audioPart as never, { text: transcribePrompt }] },
            }),
          );
          const formatted = formatRecognizedLyricsText(resp.text ?? '');
          if (formatted) return formatted;
          if ((resp.text ?? '').includes('[[NO_LYRICS]]')) return null;
          throw new Error('empty transcription');
        }

        const resp = await callGemini(session, 'transcribe', candidate.model, () =>
          session.client.models.generateContent({
            model: candidate.model,
            contents: { parts: [audioPart as never, { text: transcribePrompt }] },
            config: {
              systemInstruction:
                'You are an accurate music lyric transcriber. Output strict JSON containing only the sung vocal lines in their original language.',
              thinkingConfig: { thinkingLevel: THINKING_LEVELS[candidate.thinking!] },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  hasVocals: { type: Type.BOOLEAN },
                  lines: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                },
                required: ['hasVocals', 'lines'],
              },
            },
          }),
        );
        const parsed = JSON.parse((resp.text ?? '{}').trim()) as {
          hasVocals?: boolean;
          lines?: string[];
        };
        if (parsed.hasVocals === false || !Array.isArray(parsed.lines)) return null;
        const formatted = formatRecognizedLyricsText(parsed.lines.join('\n'));
        if (formatted) return formatted;
        throw new Error('empty transcription');
      },
    });
    // 模型明确说没有人声：不是失败，不必再换模型重听一遍
    if (value === null) throw noLyricsError();
    logEvent('ai_feature', {
      feature: 'transcribe',
      model: run.model,
      outcome: run.switched ? 'fallback_success' : 'success',
      usage: session.kind,
    });
    return { text: value, run };
  } catch (err) {
    if (err instanceof PoolExhaustedError && err.failures.every((f) => f.kind === 'fatal')) {
      // 每个模型都有应答，但都没有识别出歌词
      throw (err.lastError as Error)?.message === 'empty transcription' ? noLyricsError() : err.lastError;
    }
    throw poolFailure(err, limitedContext('transcribe', session.kind));
  }
}

type AlignWaitHandler = (event: { waitMs: number; until: number; round: number; maxRounds: number }) => void;

function limitedContext(feature: AiFeature, geminiKeyKind: 'owner' | 'byok'): LimitedMessageContext {
  return { feature, geminiKeyKind, byokAllowed: BYOK_ALLOWED };
}

function describeSwitchStage(event: Extract<PoolEvent<AiCandidate>, { type: 'switch' }>): string {
  const reason =
    event.kind === 'rate_limited'
      ? `被限流（${describeLimitDimension(event.dimension)}）`
      : event.kind === 'overloaded'
        ? '服务繁忙'
        : '暂时不可用';
  return `${event.from.model} ${reason}，已自动改用 ${event.to.model}...`;
}

async function performAlignment(params: {
  session: GeminiSession;
  audioBuffer: Buffer;
  mimeType: string;
  duration: number;
  indexedLyrics: IndexedPromptLineInput[];
  fileName?: string;
  onStage?: (stage: string) => void;
  onWait?: AlignWaitHandler;
  /**
   * 对齐这一步的进度（0–1）；null = 新的一次尝试刚开始，还量不出来。
   * 给了它（且没有关掉 ALIGN_STREAM_PROGRESS）才用流式接口，同步兜底接口仍是一次性返回。
   */
  onAlignProgress?: (fraction: number | null) => void;
}) {
  const { session, audioBuffer, mimeType, duration, indexedLyrics, fileName, onStage, onWait, onAlignProgress } =
    params;

  const hasUserLyrics = Array.isArray(indexedLyrics) && indexedLyrics.length > 0;
  onStage?.(hasUserLyrics ? ALIGN_SERVER_STAGE.prepareWithLyrics : ALIGN_SERVER_STAGE.prepareAuto);
  const compact = await downsampleAudioForAlignment(audioBuffer, mimeType);
  const safeMime = normalizeAudioMimeType(compact.mimeType);

  const safeDuration =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : 180;

  const { audioPart, uploadedFileName } = await buildAudioPart(session, compact.buffer, safeMime);

  let effectiveIndexedLyrics = indexedLyrics;
  let recognizedRawLyrics: string | undefined;
  const lyricsSource: 'user' | 'auto' = hasUserLyrics ? 'user' : 'auto';
  const aiRuns: AiRunInfo[] = [];
  const recognizedKey = hasUserLyrics ? '' : sha256(session.fingerprint, audioBuffer);

  try {
    if (!hasUserLyrics) {
      const recalled = recallRecognizedLyrics(recognizedKey);
      if (recalled !== null) {
        recognizedRawLyrics = recalled;
      } else {
        const transcribed = await transcribeLyricsFromAudio({
          session,
          audioPart,
          duration: safeDuration,
          fileName,
          onStage,
          onWait,
        });
        recognizedRawLyrics = transcribed.text;
        aiRuns.push(transcribed.run);
        rememberRecognizedLyrics(recognizedKey, transcribed.text);
      }
      const parsedAuto = parseLyrics(recognizedRawLyrics);
      effectiveIndexedLyrics = buildIndexedLyricsPromptPayload(parsedAuto);
      if (effectiveIndexedLyrics.length === 0) {
        const noLyricsErr = new Error(
          '未能从音频中识别出清晰人声歌词，建议上传 .txt 歌词文件后再试。',
        ) as Error & { status?: number };
        noLyricsErr.status = 422;
        throw noLyricsErr;
      }
    }

    const compactInputLines = effectiveIndexedLyrics.map((l) => ({
      lineIndex: l.lineIndex,
      sectionHint: l.sectionHint,
      text: l.text,
      tokenCount: Array.isArray(l.tokens) ? l.tokens.length : 0,
    }));

    const tokensByLineIndex = new Map<number, Array<{ tokenIndex: number; token: string }>>();
    for (const l of effectiveIndexedLyrics) {
      if (Array.isArray(l.tokens)) {
        tokensByLineIndex.set(l.lineIndex, l.tokens);
      }
    }

    const promptText = [
      `Song filename: ${typeof fileName === 'string' ? fileName : 'untitled.mp3'}`,
      `Exact audio duration: ${safeDuration.toFixed(2)} seconds.`,
      `Total sung lyric lines: ${compactInputLines.length}.`,
      '',
      'Below are the EXACT, IMMUTABLE indexed lines for this song.',
      'Note: Bracketed production/arrangement notes ([Intro ...], [Verse ...], [Break ...]) have ALREADY been excluded from the displayed lyrics and are passed only as optional `sectionHint` metadata.',
      'Your ONLY job is to listen closely to the vocals in the audio and assign precise start/end timestamps (in seconds, 0.00 to ' +
        safeDuration.toFixed(2) +
        ') for EVERY lineIndex in the input, plus `tokenStarts` (one monotonic start timestamp per speakable unit inside [start, end], matching `tokenCount`), and analyze the song mood/visual direction.',
      '',
      'CRITICAL RULES:',
      `1. Return an entry in \`lines\` for ALL ${compactInputLines.length} lines from start to finish of the song.`,
      '2. NEVER alter, add, remove, or substitute any lyric text. Return numerical timestamps only.',
      '3. Use `sectionHint` to locate musical intros, breaks, energy surges, and vocal entries accurately.',
      '4. Every timestamp in `tokenStarts` must stay within [line.start, line.end] and progress monotonically.',
      '5. Choose directionId from: nocturne_editorial, kinetic_brutalism, solaris_dreamscape, chrome_pulse, ink_monograph, velvet_cinema.',
      '',
      'Indexed Lyrics JSON:',
      JSON.stringify(compactInputLines),
    ].join('\n');

    const contentsParts: Array<Record<string, unknown>> = [audioPart, { text: promptText }];

    const { value, run } = await runModelPool({
      feature: 'align',
      candidates: geminiPool(session),
      cooldowns,
      // 503 时的重试序列与迁移前一致；走完仍不行再试池里还没试过的模型
      overloadPlan: () => [
        { model: models.fallback, delayMs: 1200 },
        { model: models.fallback, delayMs: 3000 },
        { model: models.primary, delayMs: 4500 },
      ],
      backoffBaseMs: config.aiRetry.backoffBaseMs,
      maxWaitMs: config.aiRetry.maxWaitMs,
      onEvent: (event) => {
        logPoolEvent('align', event);
        if (event.type === 'overload_retry') {
          onStage?.(describeOverloadRetryStage(event.attempt));
        } else if (event.type === 'switch') {
          onStage?.(describeSwitchStage(event));
        } else if (event.type === 'wait') {
          onWait?.(event);
        } else {
          onStage?.(hasUserLyrics ? ALIGN_SERVER_STAGE.alignWithLyrics : ALIGN_SERVER_STAGE.alignAuto);
        }
      },
      call: async (candidate, attempt) => {
        // 换了模型或重试：之前那次的进度不算数
        onAlignProgress?.(null);
        const streamed = Boolean(onAlignProgress) && config.alignStreamProgress;
        const response = await callGemini(session, 'align', candidate.model, async (): Promise<Partial<AlignStreamResult>> => {
          const request = {
            model: candidate.model,
            contents: { parts: contentsParts as never },
            config: {
              systemInstruction:
                'You are a precision vocal forced-alignment and music-video art direction engine. Output strict JSON matching the schema. All timestamps are in seconds as floating-point numbers. Return entries for ALL input lines.',
              thinkingConfig: { thinkingLevel: THINKING_LEVELS[candidate.thinking ?? 'low'] },
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  analysis: {
                    type: Type.OBJECT,
                    properties: {
                      directionId: {
                        type: Type.STRING,
                        description:
                          'One of: nocturne_editorial, kinetic_brutalism, solaris_dreamscape, chrome_pulse, ink_monograph, velvet_cinema',
                      },
                      moodLabelZh: {
                        type: Type.STRING,
                        description: 'Short 2-6 Chinese character mood summary, e.g. 午夜倾诉',
                      },
                      visualRationaleZh: {
                        type: Type.STRING,
                        description:
                          'One concise Chinese sentence explaining why this visual design matches the lyrics and melody.',
                      },
                      bpmEstimate: {
                        type: Type.NUMBER,
                        description: 'Estimated tempo in BPM.',
                      },
                      genreFeelZh: {
                        type: Type.STRING,
                        description: 'Short Chinese genre descriptor, e.g. 独立流行 / 抒情民谣',
                      },
                      songTitleGuess: {
                        type: Type.STRING,
                        description:
                          'Clean song title inferred from the lyric content and chorus theme (never copy filenames or production tags).',
                      },
                    },
                    required: [
                      'directionId',
                      'moodLabelZh',
                      'visualRationaleZh',
                      'bpmEstimate',
                      'genreFeelZh',
                      'songTitleGuess',
                    ],
                  },
                  lines: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        lineIndex: { type: Type.INTEGER },
                        start: { type: Type.NUMBER },
                        end: { type: Type.NUMBER },
                        energyLevel: { type: Type.NUMBER },
                        tokenStarts: {
                          type: Type.ARRAY,
                          items: { type: Type.NUMBER },
                        },
                      },
                      required: ['lineIndex', 'start', 'end', 'tokenStarts'],
                    },
                  },
                },
                required: ['analysis', 'lines'],
              },
            },
          };
          if (!streamed) {
            const whole = await session.client.models.generateContent(request);
            return { text: whole.text, usageMetadata: whole.usageMetadata };
          }
          // 同一个请求、同一份回答，只是边生成边返回：数已经返回的句子当进度
          // 连不上、被限流这类在开始返回之前就出的错，和一次性返回时是同一种错误，原样抛出
          const stream = await session.client.models.generateContentStream(request);
          try {
            return await collectAlignStream(stream, compactInputLines.length, (fraction) => onAlignProgress?.(fraction));
          } catch (err) {
            // 中途失败：这一次的进度作废，等重试 / 换模型期间不再显示它
            onAlignProgress?.(null);
            // 供应商在流里报的错（429 / 503…）带着状态码，照旧交给模型池；
            // 没有状态码的是连接断了：与一次性返回时一样不重发，但把话说清楚（原始报错只有一个 "terminated"）
            if (typeof (err as { status?: unknown })?.status === 'number' || isAppError(err)) throw err;
            throw Object.assign(new EngineOutputError('与 Gemini 的连接在返回对齐结果的途中断开了，这一次没有完成。请直接重试。'), {
              code: 'STREAM_INTERRUPTED',
            });
          }
        });

        const rawJson = (response.text ?? '{}').trim();
        const parsed = JSON.parse(rawJson);
        const dirId = VALID_DIRECTIONS.has(parsed?.analysis?.directionId)
          ? parsed.analysis.directionId
          : 'nocturne_editorial';

        const rawLines = Array.isArray(parsed?.lines) ? parsed.lines : [];
        const normalizedLines = rawLines.map(
          (line: {
            lineIndex: number;
            start: number;
            end: number;
            energyLevel?: number;
            tokenStarts?: number[];
            tokens?: Array<{ tokenIndex: number; start: number; end: number }>;
          }) => {
            if (Array.isArray(line.tokens) && line.tokens.length > 0) {
              return line;
            }
            const refTokens = tokensByLineIndex.get(line.lineIndex) || [];
            const starts = Array.isArray(line.tokenStarts) ? line.tokenStarts : [];
            const lineStart = Number(line.start) || 0;
            const lineEnd = Math.max(lineStart + 0.25, Number(line.end) || lineStart + 0.25);

            const mappedTokens = refTokens
              .slice(0, starts.length)
              .map((ref, idx) => {
                const tokStart = Number(starts[idx]);
                const nextStart =
                  idx + 1 < starts.length ? Number(starts[idx + 1]) : lineEnd;
                const tokEnd =
                  Number.isFinite(nextStart) && nextStart > tokStart
                    ? nextStart
                    : tokStart + 0.08;
                return {
                  tokenIndex: ref.tokenIndex,
                  start: tokStart,
                  end: tokEnd,
                };
              });

            return {
              lineIndex: line.lineIndex,
              start: lineStart,
              end: lineEnd,
              energyLevel: line.energyLevel,
              tokens: mappedTokens,
            };
          },
        );

        logEvent('ai_feature', {
          feature: 'align',
          model: candidate.model,
          attempt,
          outcome: attempt === 1 && candidate.model === models.primary ? 'success' : 'fallback_success',
          usage: session.kind,
          lyricsSource,
          lineCount: compactInputLines.length,
        });

        return {
          analysis: {
            directionId: dirId,
            moodLabelZh: parsed?.analysis?.moodLabelZh || '情绪共鸣',
            visualRationaleZh:
              parsed?.analysis?.visualRationaleZh ||
              '依据歌词意境与人声律动自动匹配的动态视觉编排。',
            bpmEstimate: Number(parsed?.analysis?.bpmEstimate) || 88,
            genreFeelZh: parsed?.analysis?.genreFeelZh || '原创音乐',
            songTitleGuess: parsed?.analysis?.songTitleGuess || '未命名作品',
          },
          lines: normalizedLines,
        };
      },
    });
    aiRuns.push(run);
    if (recognizedKey) recognizedLyrics.delete(recognizedKey);
    return { ...value, recognizedRawLyrics, lyricsSource, aiRuns };
  } catch (err) {
    throw poolFailure(err, limitedContext('align', session.kind));
  } finally {
    if (uploadedFileName) {
      session.client.files.delete({ name: uploadedFileName }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------

function clientIp(req: express.Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function sendAppError(res: express.Response, err: AppError) {
  return sendFriendlyError(res, {
    status: err.status,
    message: err.message,
    code: err.code,
    retryAfterSec: err.retryAfterSec,
  });
}

function sendFriendlyError(
  res: express.Response,
  friendly: { status: number; message: string; code?: string; retryAfterSec?: number },
) {
  if (friendly.retryAfterSec) {
    res.set('Retry-After', String(friendly.retryAfterSec));
  }
  return res.status(friendly.status).json({
    error: friendly.message,
    code: friendly.code,
    ...(friendly.retryAfterSec ? { retryAfterSec: friendly.retryAfterSec } : {}),
  });
}

function rateLimitOrThrow(
  limiter: WindowRateLimiter,
  key: string,
  limit: number,
  what: string,
  cost = 1,
) {
  const decision = limiter.hit(key, cost);
  if (!decision.allowed) {
    throw new AppError(
      429,
      'RATE_LIMITED',
      `${what}过于频繁：每个网络地址每小时最多 ${limit} 次，请 ${formatRetryAfter(decision.retryAfterSec)}后再试。`,
      decision.retryAfterSec,
    );
  }
}

function parseIndexedLyrics(indexedLyrics: unknown): IndexedPromptLineInput[] {
  return Array.isArray(indexedLyrics) ? (indexedLyrics as IndexedPromptLineInput[]) : [];
}

const healthCache: { at: number; data: boolean; temp: boolean } = { at: 0, data: false, temp: false };

function probeWritable(dir: string): boolean {
  const probe = path.join(dir, '.healthcheck');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const token = `${Date.now()}`;
    fs.writeFileSync(probe, token);
    return fs.readFileSync(probe, 'utf-8') === token;
  } catch {
    return false;
  }
}

/** 数据盘（Fly Volume）剩余空间，只用于部署检查里的容量提示；拿不到时返回 null。 */
function diskUsage(dir: string): { freeMb: number; totalMb: number } | null {
  try {
    const st = fs.statfsSync(dir);
    const mb = (blocks: number) => Math.round((blocks * st.bsize) / (1024 * 1024));
    return { freeMb: mb(st.bavail), totalMb: mb(st.blocks) };
  } catch {
    return null;
  }
}

/** 深度健康检查：数据目录（分享、账本）与临时音频目录都必须可写。结果缓存 30 秒。 */
function checkStorageWritable(): { data: boolean; temp: boolean } {
  if (Date.now() - healthCache.at >= 30_000) {
    healthCache.data = probeWritable(config.stateDir);
    healthCache.temp = probeWritable(config.tempDir);
    healthCache.at = Date.now();
  }
  return { data: healthCache.data, temp: healthCache.temp };
}

export async function startServer(): Promise<Server> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  // 生命周期：进行中的请求与对齐任务都算“有活”，有活时不会因空闲退出；健康检查不算活动。
  const activity = new ActivityTracker();
  let draining = false;
  app.use(activity.middleware());

  const uploadLimiter = new WindowRateLimiter(config.limits.uploadChunksPerIpPerHour, 3600_000);
  const sunoLimiter = new WindowRateLimiter(config.limits.sunoPerIpPerHour, 3600_000);
  const shareLimiter = new WindowRateLimiter(config.limits.sharesPerIpPerHour, 3600_000);
  const videoUploadLimiter = new WindowRateLimiter(config.limits.videoChunksPerIpPerHour, 3600_000);
  const videoTranscodeLimiter = new WindowRateLimiter(config.limits.videoTranscodesPerIpPerHour, 3600_000);
  const videoUrlImportLimiter = new WindowRateLimiter(config.limits.videoUrlImportsPerIpPerHour, 3600_000);

  app.use(express.json({ limit: config.limits.jsonBodyLimitBytes }));

  app.get('/api/health', (req, res) => {
    const deep = req.query.deep === '1';
    const storage = deep ? checkStorageWritable() : undefined;
    const storageOk = storage ? storage.data && storage.temp : undefined;
    const ok = deep ? Boolean(storageOk) : true;
    res.set('Cache-Control', 'no-store');
    res.status(ok ? 200 : 503).json({
      ok,
      version: config.appVersion,
      commit: config.appCommit,
      accessMode: config.accessMode,
      storage: deep ? (storageOk ? 'writable' : 'unavailable') : undefined,
      dataDir: storage ? (storage.data ? 'writable' : 'unavailable') : undefined,
      tempDir: storage ? (storage.temp ? 'writable' : 'unavailable') : undefined,
      disk: deep ? diskUsage(config.dataDir) ?? undefined : undefined,
      ffmpeg: HAS_FFMPEG,
      ytdlp: HAS_YTDLP,
    });
  });

  app.get('/api/config', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(publicConfig(config, { ffmpeg: HAS_FFMPEG, ytdlp: HAS_YTDLP }));
  });

  // Chunked binary-safe upload (< 750KB per request) so proxies never hit 413 payload limits
  app.post('/api/upload-audio/chunk', (req, res) => {
    try {
      const { uploadId, chunkIndex, totalChunks, chunkBase64, mimeType, fileName } = req.body ?? {};
      const safeId = sanitizeShareId(String(uploadId || ''));
      if (
        !safeId ||
        typeof chunkIndex !== 'number' ||
        typeof totalChunks !== 'number' ||
        !Number.isInteger(chunkIndex) ||
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        chunkIndex < 0 ||
        chunkIndex >= totalChunks ||
        typeof chunkBase64 !== 'string'
      ) {
        return res.status(400).json({ error: '音频分片参数无效。' });
      }

      rateLimitOrThrow(
        uploadLimiter,
        `upload:${clientIp(req)}`,
        config.limits.uploadChunksPerIpPerHour,
        '音频上传',
      );

      // 每片约 512 KB；按分片数提前拒绝明显超限的文件，避免接收完整文件
      const MAX_CHUNK_BYTES = 1024 * 1024;
      if (totalChunks * 512 * 1024 > config.limits.maxAudioBytes + 512 * 1024) {
        throw new AppError(
          413,
          'AUDIO_TOO_LARGE',
          `音频文件过大（约 ${formatMb(totalChunks * 512 * 1024)} MB），本站上限为 ${formatMb(config.limits.maxAudioBytes)} MB，请压缩或截取后再试。`,
        );
      }
      const chunkBuffer = Buffer.from(chunkBase64, 'base64');
      if (chunkBuffer.byteLength > MAX_CHUNK_BYTES) {
        return res.status(400).json({ error: '音频分片过大，请刷新页面后重试。' });
      }

      const partPath = path.join(TEMP_AUDIO_DIR, `part_${safeId}_${chunkIndex}.bin`);
      fs.writeFileSync(partPath, chunkBuffer);

      if (chunkIndex < totalChunks - 1) {
        return res.json({ complete: false, chunkIndex });
      }

      const chunks: Buffer[] = [];
      for (let i = 0; i < totalChunks; i += 1) {
        const p = path.join(TEMP_AUDIO_DIR, `part_${safeId}_${i}.bin`);
        if (!fs.existsSync(p)) {
          return res.status(400).json({ error: '部分音频分片丢失，请重新选择文件。' });
        }
        chunks.push(fs.readFileSync(p));
        fs.rmSync(p, { force: true });
      }

      const merged = Buffer.concat(chunks);
      if (merged.byteLength > config.limits.maxAudioBytes) {
        throw new AppError(
          413,
          'AUDIO_TOO_LARGE',
          `音频文件过大（${formatMb(merged.byteLength)} MB），本站上限为 ${formatMb(config.limits.maxAudioBytes)} MB，请压缩或截取后再试。`,
        );
      }
      const serverAudioId = saveTempAudio(
        merged,
        typeof mimeType === 'string' ? mimeType : 'audio/mp3',
        typeof fileName === 'string' ? fileName : 'audio.mp3',
      );

      return res.json({
        complete: true,
        serverAudioId,
        serverAudioUrl: `/api/temp-audio/${serverAudioId}`,
      });
    } catch (err) {
      if (isAppError(err)) return sendAppError(res, err);
      logEvent('upload_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '音频分片上传失败，请重试。' });
    }
  });

  app.get('/api/temp-audio/:id', (req, res) => {
    const id = sanitizeShareId(req.params.id);
    if (!id) return res.status(400).send('Invalid audio ID');
    const metaPath = path.join(TEMP_AUDIO_DIR, `${id}.json`);
    const binPath = path.join(TEMP_AUDIO_DIR, `${id}.bin`);
    if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) {
      return res.status(404).send('Not found');
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    if (meta.kind === 'video') return res.status(404).send('Not found');
    streamAudioFileWithRange(req, res, binPath, meta.mimeType || 'audio/mp3');
  });

  // -------------------------------------------------------------------------
  // 视频背景：分片上传（生成分享链接 / 转码前用）、临时文件读取、ffmpeg 转码任务。
  // 预览与导出都在浏览器里用本地文件完成，不经过这里。
  // -------------------------------------------------------------------------

  const VIDEO_CHUNK_MAX_BYTES = 2 * 1024 * 1024;
  const videoUploads = new Map<
    string,
    { next: number; bytes: number; totalChunks: number; startedAt: number }
  >();

  app.post('/api/upload-video/chunk', (req, res) => {
    try {
      const { uploadId, chunkIndex, totalChunks, totalBytes, chunkBase64, mimeType, fileName } =
        req.body ?? {};
      const safeId = sanitizeShareId(String(uploadId || ''));
      const maxBytes = config.limits.maxVideoUploadBytes;
      if (
        !safeId ||
        !Number.isInteger(chunkIndex) ||
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        totalChunks > Math.ceil(maxBytes / (128 * 1024)) + 1 ||
        chunkIndex < 0 ||
        chunkIndex >= totalChunks ||
        typeof totalBytes !== 'number' ||
        !Number.isFinite(totalBytes) ||
        totalBytes <= 0 ||
        typeof chunkBase64 !== 'string'
      ) {
        return res.status(400).json({ error: '视频分片参数无效。' });
      }

      rateLimitOrThrow(
        videoUploadLimiter,
        `vupload:${clientIp(req)}`,
        config.limits.videoChunksPerIpPerHour,
        '视频上传',
      );

      const tooLarge = (bytes: number) =>
        new AppError(
          413,
          'VIDEO_TOO_LARGE',
          `视频文件过大（${formatMb(bytes)} MB），本站上传上限为 ${formatMb(maxBytes)} MB，请压缩或截短后再试。`,
        );
      if (totalBytes > maxBytes) throw tooLarge(totalBytes);

      const partPath = path.join(TEMP_AUDIO_DIR, `part_v_${safeId}.bin`);
      if (chunkIndex === 0) {
        // 第一片：先确认盘上放得下整个文件，再开始接收
        ensureDiskSpaceForVideo(totalBytes, '上传视频');
        const cutoff = Date.now() - TEMP_SCRATCH_TTL_MS;
        for (const [key, value] of videoUploads.entries()) {
          if (value.startedAt < cutoff) videoUploads.delete(key);
        }
        fs.writeFileSync(partPath, Buffer.alloc(0));
        videoUploads.set(safeId, { next: 0, bytes: 0, totalChunks, startedAt: Date.now() });
      }
      const state = videoUploads.get(safeId);
      if (!state || state.next !== chunkIndex || state.totalChunks !== totalChunks) {
        throw new AppError(409, 'UPLOAD_OUT_OF_ORDER', '视频分片顺序不一致（服务器可能刚重启），请重新上传。');
      }

      const chunkBuffer = Buffer.from(chunkBase64, 'base64');
      if (chunkBuffer.byteLength === 0 || chunkBuffer.byteLength > VIDEO_CHUNK_MAX_BYTES) {
        return res.status(400).json({ error: '视频分片大小无效，请刷新页面后重试。' });
      }
      if (state.bytes + chunkBuffer.byteLength > maxBytes) {
        videoUploads.delete(safeId);
        fs.rmSync(partPath, { force: true });
        throw tooLarge(state.bytes + chunkBuffer.byteLength);
      }
      if (chunkIndex > 0) {
        // 多个上传同时进行时，开头那次检查可能都通过了：每片再看一眼余量，不够就中止并清掉半成品
        try {
          ensureDiskSpaceForVideo(chunkBuffer.byteLength, '上传视频');
        } catch (err) {
          videoUploads.delete(safeId);
          fs.rmSync(partPath, { force: true });
          throw err;
        }
      }
      fs.appendFileSync(partPath, chunkBuffer);
      state.next += 1;
      state.bytes += chunkBuffer.byteLength;

      if (chunkIndex < totalChunks - 1) {
        return res.json({ complete: false, chunkIndex });
      }

      videoUploads.delete(safeId);
      const saved = adoptTempVideo(
        partPath,
        normalizeVideoMimeType(mimeType, fileName),
        typeof fileName === 'string' && fileName.trim() ? fileName.trim() : 'video',
      );
      return res.json({
        complete: true,
        serverVideoId: saved.id,
        serverVideoUrl: `/api/temp-video/${saved.id}`,
        sizeBytes: saved.sizeBytes,
      });
    } catch (err) {
      if (isAppError(err)) return sendAppError(res, err);
      logEvent('video_upload_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '视频分片上传失败，请重试。' });
    }
  });

  app.get('/api/temp-video/:id', (req, res) => {
    const video = readTempVideo(req.params.id);
    if (!video) return res.status(404).send('Not found');
    res.set('X-Content-Type-Options', 'nosniff');
    streamAudioFileWithRange(req, res, video.binPath, video.meta.mimeType);
  });

  const videoTranscodeJobs = new Map<string, VideoTranscodeJob>();
  // 单机 shared-cpu：同一时间只转一个，其余请求直接告知稍后再试
  let activeVideoTranscodes = 0;
  // 链接导入（yt-dlp + ffmpeg 合并）与转码都吃 CPU 和内存：1 GB 的单机上两者不同时进行
  let activeVideoUrlImports = 0;

  const runVideoTranscode = async (job: VideoTranscodeJob, source: TempVideoFile) => {
    const started = Date.now();
    const outPath = path.join(TEMP_AUDIO_DIR, `ds_vt_${job.id}.mp4`);
    try {
      const probe = await probeVideoFile(source.binPath);
      if (!probe.hasVideo) {
        throw new AppError(422, 'NOT_A_VIDEO', '服务器无法从该文件里读出视频画面，请换一个视频文件。');
      }
      const plan = planVideoTranscode({ ...probe, maxBytes: job.maxBytes });
      if (!plan.ok) {
        throw new AppError(
          422,
          'VIDEO_TOO_LONG',
          job.maxBytes < config.limits.shareVideoMaxBytes
            ? `视频约 ${plan.minutes} 分钟，在播放列表里分到的体积约 ${formatMb(job.maxBytes)} MB（全部视频合计上限 ${formatMb(
                config.limits.shareVideoMaxBytes,
              )} MB），压到这个体积画质会过低。请截短这条视频，或减少列表里的视频。`
            : `视频约 ${plan.minutes} 分钟，压到本站上限 ${formatMb(config.limits.shareVideoMaxBytes)} MB 以内画质会过低，请先截短后再上传。`,
        );
      }
      const expectedSec = Math.min(probe.durationSec ?? plan.maxSeconds, plan.maxSeconds);
      await runFfmpegTranscode(
        buildTranscodeArgs(source.binPath, outPath, plan),
        config.limits.videoTranscodeTimeoutSec * 1000,
        (sec) => {
          job.progress = Math.max(job.progress, Math.min(0.99, sec / Math.max(0.1, expectedSec)));
        },
      );
      if (fs.statSync(outPath).size < 1024) throw new Error('empty transcode output');
      const saved = adoptTempVideo(outPath, 'video/mp4', transcodedFileName(source.meta.fileName), {
        transcoded: true,
      });
      // 源文件只为这次转码而传，用完即删，尽快把盘腾出来
      removeTempVideo(source.id);
      job.status = 'completed';
      job.progress = 1;
      job.result = { serverVideoId: saved.id, sizeBytes: saved.sizeBytes };
      logEvent('video_transcode', {
        outcome: 'ok',
        ms: Date.now() - started,
        inKb: Math.round(source.sizeBytes / 1024),
        outKb: Math.round(saved.sizeBytes / 1024),
        durationSec: probe.durationSec ? Math.round(probe.durationSec) : undefined,
      });
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      job.status = 'failed';
      if (isAppError(err)) {
        job.error = err.message;
        job.errorCode = err.code;
      } else if (err instanceof TranscodeTimeoutError) {
        job.error = '视频转码超时（服务器性能有限）。请换一段更短的视频，或先在本地转成 MP4（H.264）后再上传。';
        job.errorCode = 'TRANSCODE_TIMEOUT';
      } else {
        job.error = '视频转码失败：服务器无法解码该文件。请先在本地转成 MP4（H.264）后再上传。';
        job.errorCode = 'TRANSCODE_FAILED';
      }
      logEvent(
        'video_transcode',
        { outcome: 'failed', code: job.errorCode, ms: Date.now() - started, errorKind: classifyError(err) },
        'WARNING',
      );
    }
  };

  app.post('/api/video/transcode', (req, res) => {
    try {
      if (!config.limits.videoTranscodeEnabled || !HAS_FFMPEG) {
        throw new AppError(
          503,
          'TRANSCODE_UNAVAILABLE',
          '本站未开启视频转码，请先在本地把视频转成 MP4（H.264）后再上传。',
        );
      }
      if (draining) {
        throw new AppError(503, 'SERVER_RESTARTING', '服务正在更新或进入休眠，请几秒后重试。', 5);
      }
      const source = readTempVideo(req.body?.serverVideoId);
      if (!source) {
        throw new AppError(410, 'VIDEO_EXPIRED', '上传的视频在服务器上已过期，请重新上传。');
      }
      if (activeVideoTranscodes >= 1) {
        throw new AppError(503, 'TRANSCODE_BUSY', '服务器正在转码另一个视频，请稍等一会儿再试。', 20);
      }
      if (activeVideoUrlImports >= 1) {
        throw new AppError(503, 'TRANSCODE_BUSY', '服务器正在下载一个链接的视频，请稍等一会儿再试。', 20);
      }
      rateLimitOrThrow(
        videoTranscodeLimiter,
        `vtranscode:${clientIp(req)}`,
        config.limits.videoTranscodesPerIpPerHour,
        '视频转码',
      );
      ensureDiskSpaceForVideo(config.limits.shareVideoMaxBytes, '转码视频');

      const cutoff = Date.now() - 3600 * 1000;
      for (const [key, value] of videoTranscodeJobs.entries()) {
        if (value.createdAt < cutoff) videoTranscodeJobs.delete(key);
      }
      const job: VideoTranscodeJob = {
        id: crypto.randomBytes(8).toString('hex'),
        status: 'pending',
        progress: 0,
        createdAt: Date.now(),
        maxBytes: resolveTranscodeTargetBytes(req.body?.targetBytes, config.limits.shareVideoMaxBytes),
      };
      videoTranscodeJobs.set(job.id, job);

      // 转码期间不许空闲停机；停机信号到来时也会等它（见 hasUnfinishedWork）
      activeVideoTranscodes += 1;
      const endWork = activity.beginWork();
      void runVideoTranscode(job, source).finally(() => {
        activeVideoTranscodes -= 1;
        endWork();
      });
      return res.status(202).json({ jobId: job.id });
    } catch (err) {
      if (isAppError(err)) return sendAppError(res, err);
      logEvent('video_transcode_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '发起视频转码失败，请重试。' });
    }
  });

  app.get('/api/video/transcode/:jobId', (req, res) => {
    const job = videoTranscodeJobs.get(String(req.params.jobId));
    res.set('Cache-Control', 'no-store');
    if (!job) {
      return res.status(404).json({ error: '转码任务不存在或已过期，请重新上传视频。' });
    }
    return res.json({
      status: job.status,
      progress: Math.round(job.progress * 1000) / 1000,
      ...(job.result
        ? {
            serverVideoId: job.result.serverVideoId,
            serverVideoUrl: `/api/temp-video/${job.result.serverVideoId}`,
            sizeBytes: job.result.sizeBytes,
            mimeType: 'video/mp4',
          }
        : {}),
      ...(job.error ? { error: job.error, code: job.errorCode } : {}),
    });
  });

  // -------------------------------------------------------------------------
  // 视频背景：从链接导入（视频网站页面或视频文件直链）。服务器用 yt-dlp 下载成临时视频，
  // 浏览器再把它取回去，之后与本地上传的视频走完全相同的路径（预览 / 导出 / 分享 / 转码）。
  // -------------------------------------------------------------------------

  const videoUrlImportJobs = new Map<string, VideoUrlImportJob>();
  const videoUrlBudget = new DailyByteBudget(
    path.join(config.stateDir, 'video-url-import.json'),
    config.limits.videoUrlDailyBudgetBytes,
  );

  const runVideoUrlImport = async (job: VideoUrlImportJob, url: string) => {
    const started = Date.now();
    const workDir = path.join(TEMP_AUDIO_DIR, `ds_url_${job.id}`);
    let extractor: string | undefined;
    try {
      fs.mkdirSync(workDir, { recursive: true });
      const imported = await importVideoFromUrl({
        url,
        ytdlpPath: config.ytdlpPath,
        nodePath: process.execPath,
        ffmpegPath: HAS_FFMPEG ? config.ffmpegPath : null,
        workDir,
        maxBytes: config.limits.maxVideoUploadBytes,
        maxSeconds: config.limits.videoUrlMaxSeconds,
        timeoutMs: config.limits.videoUrlImportTimeoutSec * 1000,
        allowPrivateHosts: config.limits.videoUrlAllowPrivateHosts,
        upstreamProxy: config.videoUrlProxy,
        signal: job.abort.signal,
        onProgress: (stage, ratio) => {
          job.stage = stage;
          job.progress = Math.max(0, Math.min(1, ratio));
        },
        ensureDiskSpace: (bytes) => ensureDiskSpaceForVideo(bytes, '从链接导入视频'),
        // 排查开关（默认关）：把 yt-dlp 的原始报错打到 stderr。报错里可能带链接与视频标题，查完即关。
        onDiagnostic: VIDEO_URL_IMPORT_DEBUG
          ? (phase, stderr) => console.error(`[video_url_import:${phase}] ${stderr.trim().slice(-2000)}`)
          : undefined,
      });
      extractor = imported.extractor;
      const probe = await probeVideoFile(imported.filePath);
      if (!probe.hasVideo) {
        throw new AppError(
          422,
          'NOT_A_VIDEO',
          '该链接下载到的文件里没有视频画面（可能只有音频），请换一个视频链接。',
        );
      }
      const fileName = importedVideoFileName(imported.title, imported.ext);
      const saved = adoptTempVideo(imported.filePath, normalizeVideoMimeType('', fileName), fileName);
      videoUrlBudget.add(saved.sizeBytes);
      job.status = 'completed';
      job.progress = 1;
      job.result = {
        serverVideoId: saved.id,
        sizeBytes: saved.sizeBytes,
        mimeType: saved.meta.mimeType,
        fileName,
      };
      // 只记录来源网站的类别、清晰度、大小与耗时；不记录链接、标题
      logEvent('video_url_import', {
        outcome: 'ok',
        ms: Date.now() - started,
        extractor,
        res: imported.res ?? undefined,
        outKb: Math.round(saved.sizeBytes / 1024),
        durationSec: imported.durationSec ? Math.round(imported.durationSec) : undefined,
      });
    } catch (err) {
      job.status = 'failed';
      if (isAppError(err)) {
        job.error = err.message;
        job.errorCode = err.code;
      } else {
        job.error = '从该链接下载视频失败，请稍后重试，或自行下载后用「选择本地视频」上传。';
        job.errorCode = 'VIDEO_URL_IMPORT_FAILED';
      }
      const cancelled = job.errorCode === 'VIDEO_URL_IMPORT_CANCELLED';
      logEvent(
        'video_url_import',
        {
          outcome: cancelled ? 'cancelled' : 'failed',
          code: job.errorCode,
          ms: Date.now() - started,
          extractor,
          errorKind: isAppError(err) ? undefined : classifyError(err),
        },
        cancelled ? 'INFO' : 'WARNING',
      );
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  };

  app.post('/api/video/import-url', (req, res) => {
    try {
      if (!VIDEO_URL_IMPORT_AVAILABLE) {
        throw new AppError(
          503,
          'VIDEO_URL_IMPORT_UNAVAILABLE',
          '本站未开启从链接导入视频，请先自行下载视频，再用「选择本地视频」上传。',
        );
      }
      if (draining) {
        throw new AppError(503, 'SERVER_RESTARTING', '服务正在更新或进入休眠，请几秒后重试。', 5);
      }
      const parsed = parseVideoImportUrl(req.body?.url);
      if (!parsed.ok) {
        throw new AppError(
          400,
          parsed.reason === 'private_host' ? 'VIDEO_URL_PRIVATE_HOST' : 'VIDEO_URL_INVALID',
          describeVideoUrlRejection(parsed.reason),
        );
      }
      if (activeVideoUrlImports >= 1) {
        throw new AppError(503, 'VIDEO_URL_IMPORT_BUSY', '服务器正在下载另一个链接的视频，请稍等一会儿再试。', 20);
      }
      if (activeVideoTranscodes >= 1) {
        throw new AppError(503, 'VIDEO_URL_IMPORT_BUSY', '服务器正在转码一个视频，请稍等一会儿再试。', 20);
      }
      if (videoUrlBudget.exhausted()) {
        throw new AppError(
          429,
          'VIDEO_URL_IMPORT_BUDGET',
          '本站今日从链接导入视频的流量额度已用完（UTC 0 点恢复）。请先自行下载视频，再用「选择本地视频」上传。',
        );
      }
      rateLimitOrThrow(
        videoUrlImportLimiter,
        `vurl:${clientIp(req)}`,
        config.limits.videoUrlImportsPerIpPerHour,
        '从链接导入视频',
      );
      ensureDiskSpaceForVideo(0, '从链接导入视频');

      const cutoff = Date.now() - 3600 * 1000;
      for (const [key, value] of videoUrlImportJobs.entries()) {
        if (value.createdAt < cutoff && value.status !== 'pending') videoUrlImportJobs.delete(key);
      }
      const job: VideoUrlImportJob = {
        id: crypto.randomBytes(8).toString('hex'),
        status: 'pending',
        stage: 'resolving',
        progress: 0,
        createdAt: Date.now(),
        abort: new AbortController(),
      };
      videoUrlImportJobs.set(job.id, job);

      // 下载期间不许空闲停机；停机信号到来时也会等它（见 hasUnfinishedWork）
      activeVideoUrlImports += 1;
      const endWork = activity.beginWork();
      void runVideoUrlImport(job, parsed.url).finally(() => {
        activeVideoUrlImports -= 1;
        endWork();
      });
      return res.status(202).json({ jobId: job.id });
    } catch (err) {
      if (isAppError(err)) return sendAppError(res, err);
      logEvent('video_url_import_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '发起链接导入失败，请重试。' });
    }
  });

  app.get('/api/video/import-url/:jobId', (req, res) => {
    const job = videoUrlImportJobs.get(String(req.params.jobId));
    res.set('Cache-Control', 'no-store');
    if (!job) {
      return res.status(404).json({ error: '导入任务不存在或已过期，请重新导入链接。' });
    }
    return res.json({
      status: job.status,
      stage: job.stage,
      progress: Math.round(job.progress * 1000) / 1000,
      ...(job.result
        ? {
            serverVideoId: job.result.serverVideoId,
            serverVideoUrl: `/api/temp-video/${job.result.serverVideoId}`,
            sizeBytes: job.result.sizeBytes,
            mimeType: job.result.mimeType,
            fileName: job.result.fileName,
          }
        : {}),
      ...(job.error ? { error: job.error, code: job.errorCode } : {}),
    });
  });

  // 用户点了取消：停掉下载，把唯一的下载名额让出来
  app.delete('/api/video/import-url/:jobId', (req, res) => {
    const job = videoUrlImportJobs.get(String(req.params.jobId));
    if (job?.status === 'pending') job.abort.abort();
    return res.status(204).end();
  });

  app.post('/api/import-suno', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url : '';
    const validatedUrl = validateSunoShareUrl(rawUrl);
    if (!validatedUrl) {
      return res.status(400).json({
        error: '请输入有效的 Suno 分享链接（例如 https://suno.com/s/... 或 https://suno.com/song/...）。',
      });
    }

    const started = Date.now();
    try {
      rateLimitOrThrow(
        sunoLimiter,
        `suno:${clientIp(req)}`,
        config.limits.sunoPerIpPerHour,
        'Suno 链接解析',
      );

      const pageResp = await fetchWithTimeout(
        validatedUrl.toString(),
        {
          redirect: 'follow',
          headers: {
            'User-Agent': BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml',
          },
        },
        config.timeouts.sunoPageMs,
      );
      if (!pageResp.ok) {
        return res.status(502).json({ error: `读取 Suno 页面失败（HTTP ${pageResp.status}）。` });
      }

      const html = (await readBodyWithLimit(pageResp, 8 * 1024 * 1024)).toString('utf-8');
      const extracted = extractSunoTrackFromHtml(html, pageResp.url);

      if (!extracted.audioUrl || !isAllowedSunoMediaUrl(extracted.audioUrl)) {
        return res.status(404).json({
          error: '未能从该 Suno 链接中解析出可播放音频，请确认作品为公开分享状态。',
        });
      }

      const audioResp = await fetchWithTimeout(
        extracted.audioUrl,
        {
          headers: {
            'User-Agent': BROWSER_UA,
          },
        },
        config.timeouts.sunoAudioMs,
      );
      if (!audioResp.ok) {
        return res.status(502).json({
          error: `拉取 Suno 音频流失败（HTTP ${audioResp.status}），可尝试下载 MP3 后本地上传。`,
        });
      }

      let rawBuffer: Buffer = await readBodyWithLimit(
        audioResp,
        Math.min(config.timeouts.sunoMaxAudioBytes, config.limits.maxAudioBytes),
      );
      if (
        extracted.clipId &&
        (extracted.audioEncoding || !hasKnownAudioContainerHeader(rawBuffer))
      ) {
        rawBuffer = await decryptSunoMediaBuffer(rawBuffer, extracted.clipId);
      }

      const respContentType = (audioResp.headers.get('content-type') || '').toLowerCase();
      const needsTranscode =
        extracted.audioUrl.endsWith('.m4a') ||
        respContentType.includes('mp4') ||
        extracted.audioMimeHint?.includes('opus');

      let finalAudioBuffer = rawBuffer;
      let finalMimeType = 'audio/mp3';
      let finalExt = 'mp3';

      if (needsTranscode && HAS_FFMPEG) {
        const tmpId = crypto.randomBytes(6).toString('hex');
        const tmpIn = path.join(TEMP_AUDIO_DIR, `suno_in_${tmpId}.m4a`);
        const tmpOut = path.join(TEMP_AUDIO_DIR, `suno_out_${tmpId}.mp3`);
        try {
          fs.writeFileSync(tmpIn, rawBuffer);
          await execFileAsync(
            config.ffmpegPath,
            ['-y', '-i', tmpIn, '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', tmpOut],
            { timeout: 45000 },
          );
          finalAudioBuffer = fs.readFileSync(tmpOut);
          finalMimeType = 'audio/mp3';
          finalExt = 'mp3';
        } finally {
          fs.rmSync(tmpIn, { force: true });
          fs.rmSync(tmpOut, { force: true });
        }
      } else if (!extracted.audioUrl.endsWith('.mp3')) {
        finalMimeType = respContentType || 'audio/mp4';
        finalExt = 'm4a';
      }

      const fileName = `suno-${extracted.clipId || 'track'}.${finalExt}`;
      const serverAudioId = saveTempAudio(finalAudioBuffer, finalMimeType, fileName);

      let coverDataUrl: string | null = null;
      if (extracted.imageUrl && isAllowedSunoMediaUrl(extracted.imageUrl)) {
        try {
          const imgResp = await fetchWithTimeout(extracted.imageUrl, {}, config.timeouts.sunoCoverMs);
          if (imgResp.ok) {
            const imgBuf = await readBodyWithLimit(imgResp, 2 * 1024 * 1024);
            const imgMime = imgResp.headers.get('content-type') || 'image/jpeg';
            if (imgBuf.byteLength < 2 * 1024 * 1024) {
              coverDataUrl = `data:${imgMime};base64,${imgBuf.toString('base64')}`;
            }
          }
        } catch {
          // Non-fatal
        }
      }

      logEvent('suno_import', { outcome: 'ok', ms: Date.now() - started, transcoded: Boolean(needsTranscode && HAS_FFMPEG) });

      return res.json({
        clipId: extracted.clipId,
        sunoTitle: extracted.title,
        durationHint: extracted.duration,
        fileName,
        mimeType: finalMimeType,
        sizeBytes: finalAudioBuffer.byteLength,
        serverAudioId,
        serverAudioUrl: `/api/temp-audio/${serverAudioId}`,
        coverDataUrl,
      });
    } catch (err: unknown) {
      if (isAppError(err)) return sendAppError(res, err);
      const kind = classifyError(err);
      logEvent('suno_import', { outcome: 'error', errorKind: kind, ms: Date.now() - started }, 'WARNING');
      if (kind === 'timeout') {
        return res.status(504).json({
          error: '连接 Suno 超时，请稍后重试或直接上传 MP3 文件。',
        });
      }
      return res.status(500).json({
        error: '解析 Suno 链接时发生网络或转码异常，请稍后重试或直接上传 MP3 文件。',
      });
    }
  });

  // Non-blocking async alignment job starter (avoids reverse-proxy 30-60s HTTP timeout HTML errors)
  app.post('/api/align/start', async (req, res) => {
    try {
      if (draining) {
        throw new AppError(503, 'SERVER_RESTARTING', '服务正在更新或进入休眠，请几秒后重新点击生成。', 5);
      }
      const { serverAudioId, audioBase64, mimeType, duration, indexedLyrics, fileName } =
        req.body ?? {};

      const safeIndexedLyrics = parseIndexedLyrics(indexedLyrics);

      let audioBuffer: Buffer | null = null;
      let resolvedMime = typeof mimeType === 'string' ? mimeType : 'audio/mp3';

      const temp = readTempAudio(serverAudioId);
      if (temp) {
        audioBuffer = temp.buffer;
        resolvedMime = temp.mimeType || resolvedMime;
      }

      if (!audioBuffer && typeof audioBase64 === 'string' && audioBase64.length >= 16) {
        audioBuffer = Buffer.from(audioBase64, 'base64');
      }

      if (!audioBuffer) {
        return res.status(serverAudioId ? 410 : 400).json({
          code: serverAudioId ? 'AUDIO_EXPIRED' : 'AUDIO_MISSING',
          error: '音频未就绪或已过期，请重新选择音频后再试。',
        });
      }

      // 幂等：同一凭证对同一音频 + 同一歌词的任务还在进行（或已完成但结果没被取走）时直接返回它，
      // 不再调用一次模型，也不再扣一次额度。连点、断网重试、浏览器超时后重新点击都走这里。
      const headers = req.headers as Record<string, unknown>;
      const safeFileName = typeof fileName === 'string' ? fileName : undefined;
      const audioHash = sha256(audioBuffer);
      const signatureFor = (credential: AiCredential) =>
        sha256(
          credential.kind === 'owner' ? `owner:${credential.codeLabel}` : 'byok',
          keyFingerprint(credential.apiKey),
          audioHash,
          JSON.stringify([Number(duration) || 180, safeFileName ?? '', safeIndexedLyrics]),
        );
      const reuse = (signature: string) => {
        const existing = findReusableAlignJob(signature);
        if (!existing) return false;
        logEvent('align_job_reused', { status: existing.status });
        res.status(202).json({ jobId: existing.id, stage: existing.stage, phase: existing.phase, reused: true });
        return true;
      };
      const known = peekAiCredential(config, headers);
      if (known && reuse(signatureFor(known))) return;

      // 额度保护：先鉴权/限流/熔断，再检查音频上限，最后才创建任务
      const credential = resolveAiAccess({ config, guards, headers, ip: clientIp(req) });
      await assertAudioWithinLimits(audioBuffer, duration);
      const session = createGeminiSession(credential);
      const signature = signatureFor(credential);
      // 上面有一次 await：几乎同时到达的重复请求可能已经建好了任务
      if (reuse(signature)) return;

      const jobId = crypto.randomBytes(8).toString('base64url');
      const job: AlignJobState = {
        id: jobId,
        status: 'pending',
        stage:
          safeIndexedLyrics.length > 0
            ? ALIGN_SERVER_STAGE.prepareWithLyrics
            : ALIGN_SERVER_STAGE.prepareAuto,
        phase: 'prepare',
        createdAt: Date.now(),
        signature,
        waitedMs: 0,
      };
      alignJobs.set(jobId, job);

      // Clean old jobs > 1 hour
      const cutoff = Date.now() - 3600 * 1000;
      for (const [k, v] of alignJobs.entries()) {
        if (v.createdAt < cutoff) alignJobs.delete(k);
      }

      const endWork = activity.beginWork();
      void performAlignment({
        session,
        audioBuffer,
        mimeType: resolvedMime,
        duration: Number(duration) || 180,
        indexedLyrics: safeIndexedLyrics,
        fileName: safeFileName,
        onStage: (stage) => {
          job.stage = stage;
          job.phase = classifyServerStage(stage).phase ?? job.phase;
          job.waitUntil = undefined;
        },
        onAlignProgress: (fraction) => {
          job.progress = fraction ?? undefined;
        },
        onWait: ({ waitMs, until, round, maxRounds }) => {
          job.waitUntil = until;
          job.waitLabel = `第 ${round}/${maxRounds} 次`;
          job.waitedMs += waitMs;
        },
      })
        .then((result) => {
          job.status = 'completed';
          job.stage = ALIGN_SERVER_STAGE.done;
          job.result = result;
          job.finishedAt = Date.now();
        })
        .catch((err) => {
          const friendly = formatFriendlyAiError(err, {
            feature: 'align',
            kind: session.kind,
            secrets: [session.secret],
          });
          logEvent(
            'ai_feature',
            { feature: 'align', outcome: 'failed', errorKind: classifyError(err), usage: session.kind },
            'WARNING',
          );
          job.status = 'failed';
          job.statusCode = friendly.status;
          job.errorCode = friendly.code;
          job.error = friendly.message;
          job.retryAfterSec = friendly.retryAfterSec;
          job.finishedAt = Date.now();
        })
        .finally(endWork);

      return res.status(202).json({ jobId, stage: job.stage, phase: job.phase });
    } catch (err) {
      if (isAppError(err)) return sendAppError(res, err);
      logEvent('align_start_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '创建对齐任务失败，请重试。' });
    }
  });

  app.get('/api/align/status/:jobId', (req, res) => {
    const jobId = sanitizeShareId(req.params.jobId);
    if (!jobId) {
      return res.status(400).json({ error: '无效的任务标识。' });
    }
    const job = alignJobs.get(jobId);
    if (!job) {
      return res.status(404).json({ error: '对齐任务不存在或已过期，请重新生成。' });
    }
    if (job.status !== 'pending') job.delivered = true;
    const waitMs = job.status === 'pending' && job.waitUntil ? job.waitUntil - Date.now() : 0;
    return res.json({
      id: job.id,
      status: job.status,
      stage:
        waitMs > 0
          ? describeRateLimitWaitStage(Math.ceil(waitMs / 1000), job.waitLabel)
          : job.stage,
      phase: job.phase,
      progress: job.status === 'pending' && waitMs <= 0 ? job.progress : undefined,
      waitedMs: job.waitedMs,
      retryAfterSec: job.retryAfterSec,
      result: job.status === 'completed' ? job.result : undefined,
      error: job.status === 'failed' ? job.error : undefined,
      code: job.status === 'failed' ? job.errorCode : undefined,
      statusCode: job.statusCode,
    });
  });

  // Synchronous fallback endpoint (also uses audio downsampling + retry)
  app.post('/api/align', async (req, res) => {
    let session: GeminiSession | null = null;
    try {
      const { serverAudioId, audioBase64, mimeType, duration, indexedLyrics, fileName } =
        req.body ?? {};

      const safeIndexedLyrics = parseIndexedLyrics(indexedLyrics);

      let audioBuffer: Buffer | null = null;
      const resolvedMime = typeof mimeType === 'string' ? mimeType : 'audio/mp3';

      const temp = readTempAudio(serverAudioId);
      if (temp) audioBuffer = temp.buffer;
      if (!audioBuffer && typeof audioBase64 === 'string' && audioBase64.length >= 16) {
        audioBuffer = Buffer.from(audioBase64, 'base64');
      }
      if (!audioBuffer) {
        return res.status(400).json({ error: '缺少有效音频数据，请重新选择 MP3 文件。' });
      }

      const credential = resolveAiAccess({
        config,
        guards,
        headers: req.headers as Record<string, unknown>,
        ip: clientIp(req),
      });
      await assertAudioWithinLimits(audioBuffer, duration);
      session = createGeminiSession(credential);

      const result = await performAlignment({
        session,
        audioBuffer,
        mimeType: resolvedMime,
        duration: Number(duration) || 180,
        indexedLyrics: safeIndexedLyrics,
        fileName: typeof fileName === 'string' ? fileName : undefined,
      });

      return res.json(result);
    } catch (err: unknown) {
      const friendly = formatFriendlyAiError(err, {
        feature: 'align',
        kind: session?.kind ?? null,
        secrets: [session?.secret],
      });
      logEvent(
        'ai_feature',
        { feature: 'align_sync', outcome: 'failed', errorKind: classifyError(err), usage: session?.kind },
        'WARNING',
      );
      return sendFriendlyError(res, friendly);
    }
  });

  app.post('/api/translate-lyrics', async (req, res) => {
    let session: GeminiSession | null = null;
    /** 出错时正在用的引擎：错误文案要说清是哪一家 */
    let activeEngine: AiEngineId = 'gemini';
    const secrets: string[] = [];
    // 用户点了取消或关掉页面：不再继续重试，也不再等限流恢复
    const clientGone = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) clientGone.abort();
    });
    try {
      const { targetLanguage, fullLyricsContext, lines, knownTranslations, songTitle, translateTitle } =
        req.body ?? {};
      const langSpec =
        TRANSLATION_LANGUAGES.find((l) => l.id === targetLanguage) ?? TRANSLATION_LANGUAGES[0];
      const safeTargetLang: TranslationTargetLanguage = langSpec.id;

      // 歌名（可选，旧客户端不带）：作为全曲语境；translateTitle=true 时一并翻译
      const safeSongTitle =
        typeof songTitle === 'string'
          ? songTitle.replace(/\s+/g, ' ').trim().slice(0, SONG_TITLE_SOURCE_MAX_LENGTH)
          : '';
      const wantsTitle = translateTitle === true && safeSongTitle.length > 0;

      const hasLineInput = Array.isArray(lines) && lines.length > 0;
      if (!hasLineInput && !wantsTitle) {
        return res.status(400).json({ error: '缺少待翻译的歌词行。' });
      }
      const inputLines: unknown[] = hasLineInput ? lines : [];
      if (inputLines.length > 60) {
        return res.status(400).json({ error: '单批翻译行数过多，请分批提交。' });
      }

      const safeTargets: TranslatableLineTarget[] = inputLines
        .filter(
          (l: unknown): l is TranslatableLineTarget =>
            Boolean(l) &&
            typeof (l as TranslatableLineTarget).lineIndex === 'number' &&
            typeof (l as TranslatableLineTarget).originalText === 'string' &&
            (l as TranslatableLineTarget).originalText.trim().length > 0,
        )
        .map((l) => ({
          lineIndex: l.lineIndex,
          originalText: l.originalText.trim(),
          sectionHint: typeof l.sectionHint === 'string' ? l.sectionHint : undefined,
        }));

      if (safeTargets.length === 0 && !wantsTitle) {
        return res.status(400).json({ error: '没有可翻译的有效歌词行。' });
      }

      const access = resolveTranslateAccess({
        config,
        guards,
        headers: req.headers as Record<string, unknown>,
        ip: clientIp(req),
      });
      const geminiSession = access.gemini ? createGeminiSession(access.gemini) : null;
      session = geminiSession;
      secrets.push(...[geminiSession?.secret, access.claudeKey, access.openaiKey].filter((k): k is string => Boolean(k)));

      const safeKnown: KnownTranslationPair[] = Array.isArray(knownTranslations)
        ? knownTranslations
            .filter(
              (k: unknown): k is KnownTranslationPair =>
                Boolean(k) &&
                typeof (k as KnownTranslationPair).originalText === 'string' &&
                typeof (k as KnownTranslationPair).translation === 'string' &&
                (k as KnownTranslationPair).translation.trim().length > 0,
            )
            .slice(0, 120)
        : [];

      const safeContext =
        typeof fullLyricsContext === 'string' && fullLyricsContext.trim()
          ? fullLyricsContext.trim().slice(0, 16_000)
          : safeTargets.map((t) => t.originalText).join('\n');

      const systemInstructionLines = [
        'You are a literary song-lyric translator adhering strictly to 信、达、雅 (faithfulness, expressiveness, elegance).',
        `Your task is to detect the original language automatically and translate ONLY the requested batch lines into ${langSpec.promptName}.`,
        'Rules you MUST follow:',
        '1. Read the entire song context first to understand the narrative arc, speaker perspective, emotional restraint, tense, imagery, and proper nouns before translating any line.',
        '2. Keep exact 1-to-1 line correspondence: return exactly one translation string for every requested `lineIndex`, preserving order and count.',
        '3. Preserve concrete imagery and details (e.g., porch light -> 门廊的灯, chipped coffee cup -> 磕缺的咖啡杯); never omit visual details or invent ideas absent from the original.',
        '4. Natural, restrained, poetic phrasing suitable as a clean lyric-video subtitle sub-line — concise, no wordy padding, no footnotes, no parentheses explanations, no wrapping quotes, and never repeat the original text or " / ".',
        '5. Keep proper nouns unified across the whole song using conventional translations (e.g., Miller -> 米勒), keep pronouns and tense consistent throughout, and keep repeated chorus/refrain lines strictly identical to the reference translations provided.',
      ];
      if (wantsTitle) {
        systemInstructionLines.push(
          `6. Also translate the SONG TITLE into ${langSpec.promptName} and return it in \`titleTranslation\`. Translate it as a title, with the whole song in mind: concise and evocative, faithful to the song's theme, no trailing punctuation, no wrapping quotes or book-title marks (《》), no explanation, and never repeat the original title. If the title phrase also appears in the lyrics, keep its wording consistent with how that phrase is translated there.`,
        );
      }
      const systemInstruction = systemInstructionLines.join('\n');

      const promptParts = [`Target language: ${langSpec.promptName} (${safeTargetLang})`];
      if (safeSongTitle) {
        promptParts.push('', '=== SONG TITLE ===', safeSongTitle);
      }
      promptParts.push(
        '',
        '=== FULL SONG LYRICS CONTEXT (read completely first for tone, imagery, pronouns, and proper nouns) ===',
        safeContext || '(no lyrics provided)',
      );

      if (safeKnown.length > 0) {
        promptParts.push(
          '',
          '=== ALREADY TRANSLATED / CONSISTENCY GLOSSARY (reuse exact wording for repeated lines & keep proper nouns/style unified) ===',
          JSON.stringify(safeKnown),
        );
      }

      if (safeTargets.length > 0) {
        promptParts.push(
          '',
          `=== BATCH LINES TO TRANSLATE (${safeTargets.length} lines — output strictly matching lineIndex) ===`,
          JSON.stringify(safeTargets),
        );
      } else {
        promptParts.push(
          '',
          '=== BATCH LINES TO TRANSLATE (0 lines — return an empty `translations` array) ===',
          '[]',
        );
      }
      if (wantsTitle) {
        promptParts.push(
          '',
          '=== SONG TITLE TO TRANSLATE (return it in `titleTranslation`) ===',
          JSON.stringify({ songTitle: safeSongTitle }),
        );
      }

      const promptInput = promptParts.join('\n');
      const responseProperties: Record<string, unknown> = {
        detectedSourceLanguage: {
          type: 'string',
          description: 'Detected source language of the lyrics, e.g. English, Japanese, Chinese.',
        },
        translations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              lineIndex: { type: 'integer' },
              translation: { type: 'string' },
            },
            required: ['lineIndex', 'translation'],
          },
        },
      };
      const responseRequired = ['detectedSourceLanguage', 'translations'];
      if (wantsTitle) {
        responseProperties.titleTranslation = {
          type: 'string',
          description: `The song title translated into ${langSpec.promptName}: concise, title-like, no quotes.`,
        };
        responseRequired.push('titleTranslation');
      }
      const responseSchema = {
        type: 'object',
        properties: responseProperties,
        required: responseRequired,
      };

      const { claudeModel, openaiModel, claudeBaseUrl, openaiBaseUrl } = config.translateEngines;
      const candidatesByEngine: Record<AiEngineId, () => AiCandidate[]> = {
        gemini: () => (geminiSession ? geminiPool(geminiSession) : []),
        claude: () => [{ engine: 'claude', model: claudeModel, fingerprint: keyFingerprint(access.claudeKey) }],
        openai: () => [{ engine: 'openai', model: openaiModel, fingerprint: keyFingerprint(access.openaiKey) }],
      };
      // 首选引擎在前，其余已填 Key 的引擎在后：首选引擎的模型都被限流时自动切过去
      const candidates = access.engines.flatMap((engine) => candidatesByEngine[engine]());

      const requestTranslation = async (candidate: AiCandidate): Promise<string> => {
        const { engine, model } = candidate;
        if (engine === 'gemini') {
          const gemini = geminiSession as GeminiSession;
          access.consumeGemini();
          const interaction = await callGemini(gemini, 'translate', model, () =>
            gemini.client.interactions.create(
              {
                model,
                input: promptInput,
                system_instruction: systemInstruction,
                generation_config: {
                  thinking_level: candidate.thinking,
                },
                store: false,
                response_format: {
                  type: 'text',
                  mime_type: 'application/json',
                  schema: responseSchema,
                },
              },
              // Interactions SDK 默认会对 429 / 5xx 再悄悄重试 4 次（一批翻译最多放大成 15 次请求，
              // 自己就能把每分钟配额打爆）：重试统一交给模型池
              { maxRetries: 0, signal: clientGone.signal },
            ),
          );
          return interaction.output_text ?? '';
        }
        const isClaude = engine === 'claude';
        const translate = isClaude ? translateWithClaude : translateWithOpenAi;
        const result = await trackAiCall({ engine, kind: 'byok', feature: 'translate', model }, () =>
          translate({
            apiKey: isClaude ? access.claudeKey : access.openaiKey,
            baseUrl: isClaude ? claudeBaseUrl : openaiBaseUrl,
            model,
            systemInstruction,
            input: promptInput,
            schema: responseSchema,
            signal: clientGone.signal,
          }),
        );
        return result.text;
      };

      const { value, run } = await runModelPool({
        feature: 'translate',
        candidates,
        cooldowns,
        overloadPlan: (engine) =>
          engine === 'gemini'
            ? [
                { model: models.fallback, delayMs: 900 },
                { model: models.primary, delayMs: 2500 },
              ]
            : [{ model: engine === 'claude' ? claudeModel : openaiModel, delayMs: 1500 }],
        // 迁移前由 SDK 在背后重试连接失败；关掉 SDK 重试后由这里接手
        retryNetworkErrors: true,
        backoffBaseMs: config.aiRetry.backoffBaseMs,
        maxWaitMs: Math.min(TRANSLATE_MAX_WAIT_MS, config.aiRetry.maxWaitMs),
        signal: clientGone.signal,
        onEvent: (event) => logPoolEvent('translate', event),
        call: async (candidate) => {
          activeEngine = candidate.engine;
          const jsonText = (await requestTranslation(candidate)).trim() || '{}';
          const parsed = JSON.parse(jsonText) as {
            detectedSourceLanguage?: string;
            translations?: Array<{ lineIndex: number; translation: string }>;
            titleTranslation?: string;
          };

          const rawMap = new Map<number, string>();
          for (const item of Array.isArray(parsed?.translations) ? parsed.translations : []) {
            if (typeof item?.lineIndex === 'number' && typeof item?.translation === 'string') {
              const cleaned = sanitizeTranslatedLine(
                item.translation,
                safeTargets.find((t) => t.lineIndex === item.lineIndex)?.originalText,
              );
              if (cleaned) {
                rawMap.set(item.lineIndex, cleaned);
              }
            }
          }

          const orderedTranslations = safeTargets.map((t) => ({
            lineIndex: t.lineIndex,
            translation: rawMap.get(t.lineIndex) || '',
          }));

          const missing = orderedTranslations.filter((x) => !x.translation);
          if (missing.length > 0) {
            throw new Error(`翻译返回缺少 ${missing.length} 行译文，请重试。`);
          }

          // 歌名译文与歌词行一起校验。缺失 / 无效时：有歌词行则歌词照常返回、歌名留空（前端提示可重试）；
          // 只译歌名的请求没有别的可返回，按缺行同样的方式报错。
          const titleTranslation = wantsTitle
            ? sanitizeTranslatedTitle(parsed?.titleTranslation, safeSongTitle)
            : '';
          if (wantsTitle && !titleTranslation && safeTargets.length === 0) {
            throw new Error('翻译返回缺少歌名译文，请重试。');
          }

          return {
            detectedSourceLanguage:
              typeof parsed?.detectedSourceLanguage === 'string' ? parsed.detectedSourceLanguage : '',
            translations: orderedTranslations,
            ...(wantsTitle ? { titleTranslation } : {}),
          };
        },
      }).catch((err: unknown) => {
        throw poolFailure(err, {
          feature: 'translate',
          geminiKeyKind: geminiSession?.kind ?? null,
          byokAllowed: BYOK_ALLOWED,
          unusedEngines: AI_ENGINE_IDS.filter((e) => e !== 'gemini' && !access.engines.includes(e)),
        });
      });

      logEvent('ai_feature', {
        feature: 'translate',
        engine: run.engine,
        model: run.model,
        attempt: run.attempts.filter((a) => a.outcome !== 'skipped').length,
        outcome: run.switched || run.attempts.length > 1 ? 'fallback_success' : 'success',
        usage: run.engine === 'gemini' ? geminiSession?.kind : 'byok',
        targetLanguage: safeTargetLang,
        lineCount: safeTargets.length,
        ...(wantsTitle ? { titleOutcome: value.titleTranslation ? 'translated' : 'missing' } : {}),
      });
      // 实际用的引擎 / 模型与降级经过放在响应头里：响应体的字段与旧客户端约定的完全一样
      res.set(AI_RUN_HEADER, encodeAiRunHeader(run));
      return res.json(value);
    } catch (err: unknown) {
      if (clientGone.signal.aborted) {
        logEvent('ai_feature', { feature: 'translate', outcome: 'cancelled' });
        return;
      }
      const friendly = formatFriendlyAiError(err, {
        feature: 'translate',
        kind: session?.kind ?? null,
        secrets,
        engine: activeEngine,
      });
      logEvent(
        'ai_feature',
        {
          feature: 'translate',
          engine: activeEngine,
          outcome: 'failed',
          errorKind: classifyError(err),
          usage: activeEngine === 'gemini' ? session?.kind : 'byok',
        },
        'WARNING',
      );
      return sendFriendlyError(res, friendly);
    }
  });

  app.post('/api/shares', (req, res) => {
    try {
      const {
        title,
        titleTranslation,
        artist,
        rawLyrics,
        lyricsSource,
        duration,
        lines,
        analysis,
        timingOffset,
        lyricPosition,
        lyricColor,
        bilingualDisplayMode,
        customBackground,
        moodLabel,
        showMoodLabel,
        showTitleCard,
        titleCardPosition,
        serverAudioId,
        audioBase64,
        mimeType,
        serverVideoId,
        serverVideoIds,
      } = req.body ?? {};

      if (typeof rawLyrics !== 'string' || !Array.isArray(lines)) {
        return res.status(400).json({ error: '分享数据不完整。' });
      }

      rateLimitOrThrow(
        shareLimiter,
        `share:${clientIp(req)}`,
        config.limits.sharesPerIpPerHour,
        '生成分享链接',
      );

      let audioBuffer: Buffer | null = null;
      let resolvedMime = normalizeAudioMimeType(mimeType);

      const temp = readTempAudio(serverAudioId);
      if (temp) {
        audioBuffer = temp.buffer;
        resolvedMime = temp.mimeType || resolvedMime;
      }

      if (!audioBuffer && typeof audioBase64 === 'string') {
        audioBuffer = Buffer.from(audioBase64, 'base64');
      }

      if (!audioBuffer) {
        return res.status(400).json({ error: '缺少音频文件，无法生成分享链接。' });
      }

      // 视频背景：设置走白名单（统一存成播放列表）；每条视频的文件来自先前分片上传的临时文件，
      // 稍后按列表顺序另存为 video-0.bin、video-1.bin…
      let safeBackground: unknown = customBackground || { type: 'theme' };
      const shareVideos: TempVideoFile[] = [];
      if (customBackground?.type === 'video') {
        const videoBackground = sanitizeVideoBackgroundForShare(customBackground);
        if (!videoBackground) {
          return res.status(400).json({ error: '视频背景设置无效，请重新选择背景视频后再试。' });
        }
        const videoItems = videoBackground.videos ?? [];
        // 新客户端按列表顺序给出每条视频的临时文件 id；旧客户端只有一条，用 serverVideoId
        const videoIds: unknown[] = Array.isArray(serverVideoIds)
          ? serverVideoIds
          : serverVideoId !== undefined
            ? [serverVideoId]
            : [];
        if (videoItems.length > config.limits.shareVideoMaxCount) {
          throw new AppError(
            413,
            'SHARE_VIDEO_TOO_MANY',
            `背景视频有 ${videoItems.length} 条，超过本站分享上限 ${config.limits.shareVideoMaxCount} 条。请在「更换背景 → 上传视频」中移除几条后重试。`,
          );
        }
        if (videoIds.length !== videoItems.length) {
          return res.status(400).json({ error: '视频背景数据不完整，请重新点击「生成分享链接」。' });
        }
        for (const videoId of videoIds) {
          const file = readTempVideo(videoId);
          if (!file) {
            throw new AppError(
              410,
              'VIDEO_EXPIRED',
              '背景视频在服务器上的临时文件已过期，请重新点击「生成分享链接」。',
            );
          }
          shareVideos.push(file);
        }
        // 上限按一个分享里全部视频合计：多条视频分摊同一份额度，单个分享占用的磁盘与以前一样有界
        const totalVideoBytes = shareVideos.reduce((sum, file) => sum + file.sizeBytes, 0);
        if (totalVideoBytes > config.limits.shareVideoMaxBytes) {
          throw new AppError(
            413,
            'SHARE_VIDEO_TOO_LARGE',
            `${shareVideos.length > 1 ? `${shareVideos.length} 条背景视频合计` : '背景视频'} ${formatMb(
              totalVideoBytes,
            )} MB，超过本站分享上限 ${formatMb(
              config.limits.shareVideoMaxBytes,
            )} MB。请在「更换背景 → 上传视频」中压缩、移除几条或换用更短的视频后重试。`,
          );
        }
        ensureDiskSpaceForVideo(totalVideoBytes, '保存带视频背景的分享');
        safeBackground = {
          ...videoBackground,
          videos: videoItems.map((item, i) => ({ ...item, sizeBytes: shareVideos[i].sizeBytes })),
        };
      }

      const allowedPositions = new Set([
        'center',
        'bottom_left',
        'bottom_right',
        'bottom_center',
        'top_left',
        'top_right',
        'top_center',
      ]);
      const safeLyricPosition =
        typeof lyricPosition === 'string' && allowedPositions.has(lyricPosition)
          ? lyricPosition
          : 'center';

      const safeTitle = typeof title === 'string' && title.trim() ? title.trim() : '未命名作品';
      // 歌名译文（新字段，只追加）：没有时存空字符串；旧分享没有该字段，读取端按仅原文显示
      const safeTitleTranslation = normalizeTitleTranslation(titleTranslation) ?? '';

      const hasAnyTranslation =
        Boolean(getEffectiveTitleTranslation(safeTitle, safeTitleTranslation)) ||
        lines.some(
          (l: { isBlank?: boolean; isDirective?: boolean; translation?: unknown }) =>
            !l?.isBlank &&
            !l?.isDirective &&
            typeof l?.translation === 'string' &&
            l.translation.trim().length > 0,
        );
      const allowedDisplayModes = new Set(['bilingual', 'original', 'translation']);
      const safeBilingualDisplayMode = !hasAnyTranslation
        ? 'original'
        : typeof bilingualDisplayMode === 'string' && allowedDisplayModes.has(bilingualDisplayMode)
          ? bilingualDisplayMode
          : 'bilingual';

      const id = crypto.randomBytes(6).toString('base64url');
      const meta = {
        id,
        title: safeTitle,
        titleTranslation: safeTitleTranslation,
        artist: typeof artist === 'string' ? artist.trim() : '',
        rawLyrics,
        lyricsSource: lyricsSource === 'auto' ? 'auto' : 'user',
        duration: Number(duration) || 0,
        lines,
        analysis,
        timingOffset: Number(timingOffset) || 0,
        lyricPosition: safeLyricPosition,
        // 歌词颜色（新字段，只追加）：色板 id，只在选过颜色时才写；旧分享没有该字段，按默认字色显示
        ...readLyricColor({ lyricColor }),
        bilingualDisplayMode: safeBilingualDisplayMode,
        customBackground: safeBackground as { type?: unknown },
        // 显示控制（新字段，只追加）：手动改过的情绪标签（没改过时不写该字段）、情绪标签与
        // 中央歌名卡的显隐、歌名卡纵向位置。旧分享没有这些字段，读取端按默认值显示
        ...readTitleCardControls({ moodLabel, showMoodLabel, showTitleCard, titleCardPosition }),
        audioMimeType: resolvedMime,
        // 视频背景文件的类型（新字段，只追加）：只有 customBackground.type === 'video' 的分享才有，
        // 与 customBackground.videos 按序号一一对应（video-<n>.bin）。
        // 改成播放列表之前的分享存的是单个 videoMimeType + video.bin，读取端两种都认
        ...(shareVideos.length > 0
          ? { videoMimeTypes: shareVideos.map((file) => playableVideoMimeType(file.meta.mimeType)) }
          : {}),
        createdAt: new Date().toISOString(),
      };

      // 多图分享体积上限：超限返回 413 与明确的中文提示，而不是 500
      const metaJson = JSON.stringify(meta);
      const estimate = estimateSharePayload(metaJson, meta.customBackground);
      if (estimate.metaBytes > config.limits.shareMaxBytes) {
        throw new AppError(
          413,
          'SHARE_TOO_LARGE',
          `分享数据约 ${formatMb(estimate.metaBytes)} MB（其中 ${estimate.imageCount} 张背景图约 ${formatMb(
            estimate.imageBytes,
          )} MB），超过本站上限 ${formatMb(config.limits.shareMaxBytes)} MB。请在「更换背景」中减少轮播图片数量后重试。`,
        );
      }

      const shareFolder = path.join(SHARES_DIR, id);
      fs.mkdirSync(shareFolder, { recursive: true });
      try {
        fs.writeFileSync(path.join(shareFolder, 'audio.bin'), audioBuffer);
        shareVideos.forEach((file, index) => {
          // 同一块盘上用硬链接（不占第二份空间，临时文件过期清理后这一份仍在）；跨盘时复制
          const videoPath = path.join(shareFolder, shareVideoFileName(index));
          try {
            fs.linkSync(file.binPath, videoPath);
          } catch {
            fs.copyFileSync(file.binPath, videoPath);
          }
        });
        // meta.json 最后写：读取端以它为准，写到一半失败不会留下打得开的半个分享
        fs.writeFileSync(path.join(shareFolder, 'meta.json'), metaJson);
      } catch (writeErr) {
        fs.rmSync(shareFolder, { recursive: true, force: true });
        throw writeErr;
      }

      logEvent('share_created', {
        imageCount: estimate.imageCount,
        metaKb: Math.round(estimate.metaBytes / 1024),
        audioKb: Math.round(audioBuffer.byteLength / 1024),
        ...(shareVideos.length > 0
          ? {
              videoCount: shareVideos.length,
              videoKb: Math.round(shareVideos.reduce((sum, file) => sum + file.sizeBytes, 0) / 1024),
            }
          : {}),
      });

      const baseUrl = config.appUrl ?? `${req.protocol}://${req.get('host')}`;

      return res.json({
        id,
        sharePath: `/?share=${id}`,
        shareUrl: `${baseUrl}/?share=${id}`,
      });
    } catch (err) {
      if (isAppError(err)) return sendAppError(res, err);
      logEvent('share_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '生成分享链接失败，请重试。' });
    }
  });

  app.get('/api/shares/:id', (req, res) => {
    const id = sanitizeShareId(req.params.id);
    if (!id) {
      return res.status(400).json({ error: '无效的分享链接标识。' });
    }
    const metaPath = path.join(SHARES_DIR, id, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      return res.status(404).json({ error: '该分享作品不存在或已过期。' });
    }
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      // 视频背景的分享：视频文件在才给出地址；文件不在（被手动清理）就跳过那一条，
      // 一条都不剩时退回情绪动态背景，其余照常播放
      const background = meta?.customBackground;
      const isVideoShare = background?.type === 'video';
      const shareFolder = path.join(SHARES_DIR, id);
      if (isVideoShare && Array.isArray(background.videos)) {
        // 播放列表：videoUrls 与返回的 customBackground.videos 按位置一一对应
        const videos: unknown[] = [];
        const videoUrls: string[] = [];
        background.videos.forEach((item: unknown, index: number) => {
          if (!resolveShareVideoPath(shareFolder, index)) return;
          videos.push(item);
          videoUrls.push(`/api/shares/${id}/video/${index}`);
        });
        return res.json({
          ...meta,
          customBackground: videos.length > 0 ? { ...background, videos } : { type: 'theme' },
          audioUrl: `/api/shares/${id}/audio`,
          // videoUrl：只认单个视频的旧页面仍能拿到第一条
          ...(videoUrls.length > 0 ? { videoUrl: videoUrls[0], videoUrls } : {}),
        });
      }
      // 改成播放列表之前的分享：一个 video.bin，设置直接写在 customBackground 上
      const hasVideoFile = isVideoShare && Boolean(resolveShareVideoPath(shareFolder, 0));
      return res.json({
        ...meta,
        ...(isVideoShare && !hasVideoFile ? { customBackground: { type: 'theme' } } : {}),
        audioUrl: `/api/shares/${id}/audio`,
        ...(hasVideoFile
          ? { videoUrl: `/api/shares/${id}/video`, videoUrls: [`/api/shares/${id}/video`] }
          : {}),
      });
    } catch (err) {
      logEvent('share_read_error', { errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '读取分享作品失败，请稍后重试。' });
    }
  });

  app.get('/api/shares/:id/audio', (req, res) => {
    const id = sanitizeShareId(req.params.id);
    if (!id) {
      return res.status(400).send('Invalid share ID');
    }
    const shareFolder = path.join(SHARES_DIR, id);
    const metaPath = path.join(shareFolder, 'meta.json');
    const audioPath = path.join(shareFolder, 'audio.bin');
    if (!fs.existsSync(metaPath) || !fs.existsSync(audioPath)) {
      return res.status(404).send('Not found');
    }

    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    streamAudioFileWithRange(req, res, audioPath, meta.audioMimeType || 'audio/mp3');
  });

  const sendShareVideo = (req: express.Request, res: express.Response, index: number) => {
    const id = sanitizeShareId(req.params.id);
    if (!id) {
      return res.status(400).send('Invalid share ID');
    }
    const shareFolder = path.join(SHARES_DIR, id);
    const metaPath = path.join(shareFolder, 'meta.json');
    const videoPath = resolveShareVideoPath(shareFolder, index);
    if (!fs.existsSync(metaPath) || !videoPath) {
      return res.status(404).send('Not found');
    }
    let videoMimeType: unknown;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      const listed = Array.isArray(meta.videoMimeTypes) ? meta.videoMimeTypes[index] : undefined;
      videoMimeType = listed ?? meta.videoMimeType;
    } catch {
      videoMimeType = undefined;
    }
    // 分享内容不会再变：让浏览器缓存，重复播放不再重新下载
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=3600');
    return streamAudioFileWithRange(req, res, videoPath, playableVideoMimeType(videoMimeType));
  };

  // 单个视频的旧路径：改成播放列表之前生成的分享一直用它（= 第一条）
  app.get('/api/shares/:id/video', (req, res) => sendShareVideo(req, res, 0));

  // 播放列表：按序号取第 n 条视频
  app.get('/api/shares/:id/video/:index', (req, res) => {
    const raw = String(req.params.index);
    const index = /^\d{1,2}$/.test(raw) ? Number(raw) : -1;
    if (index < 0 || index >= MAX_VIDEO_PLAYLIST_ITEMS) {
      return res.status(404).send('Not found');
    }
    return sendShareVideo(req, res, index);
  });

  // 未知的 /api 路径返回 JSON 404，而不是落到前端 index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: '接口不存在。' });
  });

  // body 解析错误（如超过 JSON 上限）返回 JSON，而不是 Express 默认的 HTML 错误页
  app.use(
    (
      err: { type?: string; status?: number },
      req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (!err) return next();
      if (err.type === 'entity.too.large' || err.status === 413) {
        const isShare = req.path.startsWith('/api/shares');
        return res.status(413).json({
          code: isShare ? 'SHARE_TOO_LARGE' : 'PAYLOAD_TOO_LARGE',
          error: isShare
            ? `分享数据超过本站上限 ${formatMb(config.limits.shareMaxBytes)} MB。请在「更换背景」中减少轮播图片数量后重试。`
            : `请求数据过大（上限 ${formatMb(config.limits.jsonBodyLimitBytes)} MB），请减小文件后重试。`,
        });
      }
      if (err.type === 'entity.parse.failed') {
        return res.status(400).json({ code: 'BAD_JSON', error: '请求格式无效。' });
      }
      logEvent('http_error', { path: req.path, errorKind: classifyError(err) }, 'ERROR');
      return res.status(500).json({ error: '服务器内部错误，请稍后重试。' });
    },
  );

  if (!config.isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = config.staticDir;
    app.use(
      '/assets',
      express.static(path.join(distDir, 'assets'), { immutable: true, maxAge: '365d', fallthrough: false }),
    );
    app.use(express.static(distDir, { index: false }));
    app.get('*', (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const cleanupTimer = setInterval(cleanupTempDir, 30 * 60 * 1000);
  cleanupTimer.unref();

  return new Promise((resolve) => {
    const server = app.listen(PORT, '0.0.0.0', () => {
      logEvent('server_started', {
        port: PORT,
        mode: config.isProduction ? 'production' : 'development',
        version: config.appVersion,
        commit: config.appCommit,
        accessMode: config.accessMode,
        accessCodes: config.accessCodes.length,
        ownerKey: config.geminiApiKey ? 'configured' : 'missing',
        aiDisabled: config.limits.aiDisabled,
        modelPrimary: models.primary,
        modelFallback: models.fallback,
        modelTranscribe: models.transcribe,
        ffmpeg: HAS_FFMPEG,
        ytdlp: HAS_YTDLP,
        videoUrlImport: VIDEO_URL_IMPORT_AVAILABLE,
        dataDir: config.dataDir,
      });
      for (const warning of config.warnings) {
        logEvent('config_warning', { message: warning }, 'WARNING');
      }
      console.log(`LyricStage server listening on http://0.0.0.0:${PORT}`);
      resolve(server);
    });

    // 停机前要等的工作：进行中的对齐任务，以及 2 分钟内结束但结果还没被取走的任务
    const hasUnfinishedWork = () => {
      if (activity.snapshot().backgroundWork > 0) return true;
      const recent = Date.now() - 120_000;
      for (const job of alignJobs.values()) {
        if (job.status !== 'pending' && !job.delivered && (job.finishedAt ?? 0) > recent) return true;
      }
      return false;
    };

    const shutdown = async (reason: string) => {
      if (draining) return;
      draining = true;
      const snap = activity.snapshot();
      logEvent('server_stopping', {
        signal: reason,
        inFlight: snap.inFlight,
        backgroundWork: snap.backgroundWork,
      });
      if (config.lifecycle.shutdownGraceSeconds > 0 && hasUnfinishedWork()) {
        const quiet = await waitUntilQuiet(
          () => !hasUnfinishedWork(),
          config.lifecycle.shutdownGraceSeconds * 1000,
        );
        logEvent(
          'server_drained',
          { waitedForJobs: true, completed: quiet },
          quiet ? 'INFO' : 'WARNING',
        );
      }
      guards.ledger.flush();
      server.close(() => process.exit(0));
      server.closeIdleConnections();
      setTimeout(() => process.exit(0), 8000).unref();
    };
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('SIGINT', () => void shutdown('SIGINT'));

    if (config.lifecycle.idleShutdownMinutes > 0) {
      startIdleMonitor({
        tracker: activity,
        idleMs: config.lifecycle.idleShutdownMinutes * 60_000,
        onIdle: (snapshot) => {
          logEvent('idle_shutdown', {
            idleMinutes: Math.round((snapshot.idleMs / 60_000) * 10) / 10,
          });
          void shutdown('idle');
        },
      });
    }
  });
}

startServer();
