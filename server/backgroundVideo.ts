/**
 * 视频背景的服务端辅助逻辑（纯函数，便于测试）：文件类型白名单、ffprobe 结果解析、
 * 转码码率预算与 ffmpeg 参数。路由在 server.ts。
 */
import path from 'node:path';

/** 浏览器可能直接播放的视频类型；分享里的视频只会以这些 Content-Type 之一发出 */
const PLAYABLE_VIDEO_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/ogg',
]);

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
};

/**
 * 上传文件的类型：只认白名单里的视频类型（先看浏览器报的 MIME，再看扩展名），
 * 其余一律按 application/octet-stream 存（只能作为转码源，不会被当成网页内容发出去）。
 */
export function normalizeVideoMimeType(mimeType: unknown, fileName?: unknown): string {
  const lower = typeof mimeType === 'string' ? mimeType.toLowerCase().split(';')[0].trim() : '';
  if (lower === 'video/x-m4v') return 'video/mp4';
  if (PLAYABLE_VIDEO_TYPES.has(lower)) return lower;
  const ext = typeof fileName === 'string' ? path.extname(fileName).toLowerCase() : '';
  return EXTENSION_TYPES[ext] ?? 'application/octet-stream';
}

/** 分享视频发出时的 Content-Type：白名单之外的按 video/mp4。 */
export function playableVideoMimeType(mimeType: unknown): string {
  const lower = typeof mimeType === 'string' ? mimeType.toLowerCase() : '';
  return PLAYABLE_VIDEO_TYPES.has(lower) ? lower : 'video/mp4';
}

export interface VideoProbeInfo {
  hasVideo: boolean;
  hasAudio: boolean;
  durationSec: number | null;
  fps: number | null;
}

function parseRate(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const [num, den] = value.split('/').map(Number);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (den === undefined) return num;
  if (!Number.isFinite(den) || den <= 0) return null;
  return num / den;
}

/** 解析 `ffprobe -show_entries stream=codec_type,avg_frame_rate,duration:format=duration -of json` 的输出。 */
export function parseFfprobeJson(stdout: string): VideoProbeInfo {
  let data: { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  try {
    data = JSON.parse(stdout);
  } catch {
    return { hasVideo: false, hasAudio: false, durationSec: null, fps: null };
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  // 封面图（attached_pic）也是 video 流，但不是视频画面
  const video = streams.find(
    (s) =>
      s.codec_type === 'video' &&
      !((s.disposition as { attached_pic?: number } | undefined)?.attached_pic === 1),
  );
  const hasAudio = streams.some((s) => s.codec_type === 'audio');
  const durations = [data.format?.duration, video?.duration]
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0);
  return {
    hasVideo: Boolean(video),
    hasAudio,
    durationSec: durations.length > 0 ? durations[0] : null,
    fps: video ? parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate) : null,
  };
}

export const TRANSCODE_LONG_SIDE = 1280;
export const TRANSCODE_MAX_FPS = 30;
export const TRANSCODE_AUDIO_KBPS = 128;
export const TRANSCODE_MAX_VIDEO_KBPS = 2500;
export const TRANSCODE_MIN_VIDEO_KBPS = 250;
/** 转码输出最长保留多少秒（与 AI 对齐的音频时长上限同一量级；更长的视频只取开头这一段） */
export const TRANSCODE_MAX_SECONDS = 600;

export type TranscodePlan =
  | { ok: true; videoKbps: number; audioKbps: number; limitFps: boolean; maxSeconds: number }
  | { ok: false; reason: 'too_long'; minutes: number };

/**
 * 码率预算：输出必须落在 maxBytes 以内（留 7% 给容器开销与码率波动），画质最高不超过 720p 常用的 2.5 Mbps。
 * 时长太长、压到上限内画质会低得不能看时，直接拒绝并让用户先截短。
 */
export function planVideoTranscode(input: {
  durationSec: number | null;
  fps: number | null;
  hasAudio: boolean;
  maxBytes: number;
}): TranscodePlan {
  const audioKbps = input.hasAudio ? TRANSCODE_AUDIO_KBPS : 0;
  const limitFps = input.fps === null || input.fps > TRANSCODE_MAX_FPS + 0.5;
  const duration =
    input.durationSec && input.durationSec > 0
      ? Math.min(input.durationSec, TRANSCODE_MAX_SECONDS)
      : TRANSCODE_MAX_SECONDS;
  const totalKbps = Math.floor(((input.maxBytes * 8) / 1000 / duration) * 0.93);
  const videoKbps = Math.min(TRANSCODE_MAX_VIDEO_KBPS, totalKbps - audioKbps);
  if (videoKbps < TRANSCODE_MIN_VIDEO_KBPS) {
    return { ok: false, reason: 'too_long', minutes: Math.round((duration / 60) * 10) / 10 };
  }
  return { ok: true, videoKbps, audioKbps, limitFps, maxSeconds: TRANSCODE_MAX_SECONDS };
}

/**
 * 转码输出的体积上限：客户端可以要求压得更小（播放列表里每条视频按时长分摊分享的总上限），
 * 但不能超过站点上限；没给 / 给的不是正数时就用站点上限。
 */
export function resolveTranscodeTargetBytes(requested: unknown, maxBytes: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return maxBytes;
  return Math.min(maxBytes, Math.floor(requested));
}

/**
 * 统一转成浏览器都能播、也都能导出的 MP4：H.264（yuv420p）+ AAC，长边不超过 1280、不放大，
 * 最多 30fps，2 秒一个关键帧（循环回到开头与对时 seek 更快），moov 前置便于边下边播。
 */
export function buildTranscodeArgs(
  inputPath: string,
  outputPath: string,
  plan: Extract<TranscodePlan, { ok: true }>,
): string[] {
  const long = TRANSCODE_LONG_SIDE;
  const scale =
    `scale=w='if(gte(iw,ih),2*trunc(min(${long},iw)/2),-2)'` +
    `:h='if(gte(iw,ih),-2,2*trunc(min(${long},ih)/2))'`;
  const args = [
    '-y',
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-nostats',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-sn',
    '-dn',
    '-map_metadata', '-1',
    '-t', String(plan.maxSeconds),
    '-vf', `${scale},setsar=1,format=yuv420p`,
  ];
  if (plan.limitFps) args.push('-r', String(TRANSCODE_MAX_FPS));
  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '26',
    '-maxrate', `${plan.videoKbps}k`,
    '-bufsize', `${plan.videoKbps * 2}k`,
    '-g', '60',
    '-pix_fmt', 'yuv420p',
  );
  if (plan.audioKbps > 0) {
    args.push('-c:a', 'aac', '-b:a', `${plan.audioKbps}k`, '-ac', '2', '-ar', '48000');
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', '-f', 'mp4', outputPath);
  return args;
}

/** 从 `-progress pipe:1` 的输出里取已编码到的时间（秒）；这一段里没有则返回 null。 */
export function parseFfmpegProgressSeconds(chunk: string): number | null {
  let latest: number | null = null;
  for (const line of chunk.split(/\r?\n/)) {
    const m = /^out_time_(?:us|ms)=(\d+)/.exec(line.trim());
    // out_time_ms 在 ffmpeg 里实际也是微秒
    if (m) latest = Number(m[1]) / 1_000_000;
  }
  return latest;
}

/** 转码后的文件名：原名换成 .mp4。 */
export function transcodedFileName(fileName: unknown): string {
  const base = typeof fileName === 'string' ? path.basename(fileName).replace(/\.[^.]*$/, '').trim() : '';
  return `${(base || 'background').slice(0, 120)}.mp4`;
}
