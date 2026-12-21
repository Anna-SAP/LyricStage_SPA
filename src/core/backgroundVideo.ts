/**
 * 视频背景的纯逻辑：默认值、循环时间映射、原音音量、分享数据白名单与混音。
 * 预览、分享页、导出与服务端共用，不引用任何浏览器全局对象。
 */
import {
  clampFocal,
  CROP_WARNING_THRESHOLD,
  estimateCoverCropFraction,
  getFrameSizeForAspect,
  isBackgroundFitMode,
  resolveImageFraming,
  type FrameAspect,
} from './backgroundFraming.ts';
import type {
  BackgroundFitMode,
  BackgroundVideoAudioMode,
  BackgroundVideoSettings,
  CustomBackground,
} from '../types/lyricVideo';

export const DEFAULT_VIDEO_AUDIO_MODE: BackgroundVideoAudioMode = 'mute';
export const DEFAULT_VIDEO_AUDIO_REDUCTION_PERCENT = 0;
export const DEFAULT_VIDEO_SCRIM_OPACITY = 0.48;
export const MAX_VIDEO_SCRIM_OPACITY = 0.85;
export const MAX_VIDEO_BLUR_PX = 16;
/** 预览里视频与歌曲时间相差超过这个秒数才重新对时，避免每帧 seek 造成卡顿 */
export const VIDEO_RESYNC_THRESHOLD_SEC = 0.3;
/** 分享数据里封面帧 dataUrl 的长度上限（字符），超过就不随分享保存 */
export const MAX_SHARED_POSTER_CHARS = 400_000;

export function isVideoBackground(
  customBackground?: CustomBackground | null,
): customBackground is BackgroundVideoSettings {
  return Boolean(customBackground && customBackground.type === 'video');
}

export function resolveVideoAudioMode(value: unknown): BackgroundVideoAudioMode {
  return value === 'keep' ? 'keep' : DEFAULT_VIDEO_AUDIO_MODE;
}

/** 音量降低幅度夹到 0–100 的整数；非法值按 0（不降低）处理。 */
export function clampAudioReductionPercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_VIDEO_AUDIO_REDUCTION_PERCENT;
  return Math.round(Math.max(0, Math.min(100, value)));
}

/**
 * 视频原音的线性增益：去除原音 = 0；保留原音时 0% → 1（等同原视频），100% → 0（完全消音）。
 * 视频没有音轨（hasAudio === false）时恒为 0。
 */
export function getVideoAudioGain(
  settings?: Pick<BackgroundVideoSettings, 'audioMode' | 'audioReductionPercent' | 'hasAudio'> | null,
): number {
  if (!settings || settings.hasAudio === false) return 0;
  if (resolveVideoAudioMode(settings.audioMode) !== 'keep') return 0;
  return 1 - clampAudioReductionPercent(settings.audioReductionPercent) / 100;
}

function safeDuration(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 歌曲时间 → 视频时间。MV 的长度始终由歌曲决定：视频比歌曲短就从头循环，
 * 比歌曲长则只用到歌曲结束的那一段（与多图轮播“按歌曲时间循环”一致）。
 */
export function mapSongTimeToVideoTime(songTime: number, videoDuration: number): number {
  const duration = safeDuration(videoDuration);
  if (duration <= 0) return 0;
  const t = Number.isFinite(songTime) ? Math.max(0, songTime) : 0;
  const wrapped = t % duration;
  // 浮点误差可能让结果贴着 duration，夹回合法范围
  return wrapped >= duration ? 0 : wrapped;
}

/** 循环时间轴上 actual 相对 expected 的偏差（秒，带符号，取最短的那一侧）。 */
export function getLoopedTimeDrift(actual: number, expected: number, videoDuration: number): number {
  const duration = safeDuration(videoDuration);
  const diff = (Number.isFinite(actual) ? actual : 0) - (Number.isFinite(expected) ? expected : 0);
  if (duration <= 0) return diff;
  let wrapped = diff % duration;
  if (wrapped > duration / 2) wrapped -= duration;
  else if (wrapped < -duration / 2) wrapped += duration;
  return wrapped;
}

export function shouldResyncVideo(
  actual: number,
  expected: number,
  videoDuration: number,
  threshold = VIDEO_RESYNC_THRESHOLD_SEC,
): boolean {
  return Math.abs(getLoopedTimeDrift(actual, expected, videoDuration)) > threshold;
}

/**
 * 小偏差用微调播放速度的方式追平（不 seek，画面与原音都不会顿一下）：
 * 偏差在 ±0.02 秒内返回 1；落后则略快、超前则略慢，幅度与偏差成正比，最多 ±8%。
 * 偏差超过 shouldResyncVideo 的阈值时由调用方直接 seek。
 */
export function getVideoCatchUpRate(actual: number, expected: number, videoDuration: number): number {
  const drift = getLoopedTimeDrift(actual, expected, videoDuration);
  if (Math.abs(drift) <= 0.02) return 1;
  const rate = 1 - Math.max(-0.08, Math.min(0.08, drift * 0.5));
  return Math.round(rate * 1000) / 1000;
}

/** 视频以 cover 填充时，在指定画幅下被裁掉的面积占比超过阈值则返回该占比，否则返回 null。 */
export function getVideoCropWarning(
  customBackground: CustomBackground | null | undefined,
  aspect: FrameAspect,
  threshold = CROP_WARNING_THRESHOLD,
): number | null {
  if (!isVideoBackground(customBackground)) return null;
  if (resolveImageFraming(customBackground).fit !== 'cover') return null;
  if (!(customBackground.width > 0) || !(customBackground.height > 0)) return null;
  const frame = getFrameSizeForAspect(aspect);
  const crop = estimateCoverCropFraction(
    customBackground.width,
    customBackground.height,
    frame.width,
    frame.height,
  );
  return crop > threshold ? crop : null;
}

/** 修改视频背景的构图设置（焦点 / 填充方式），其余字段原样保留。 */
export function updateBackgroundVideoFraming(
  customBackground: BackgroundVideoSettings,
  patch: { focalX?: number; focalY?: number; fit?: BackgroundFitMode },
): BackgroundVideoSettings {
  const next: BackgroundVideoSettings = { ...customBackground };
  if (patch.focalX !== undefined) next.focalX = clampFocal(patch.focalX);
  if (patch.focalY !== undefined) next.focalY = clampFocal(patch.focalY);
  if (patch.fit !== undefined && isBackgroundFitMode(patch.fit)) next.fit = patch.fit;
  return next;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function shortString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

/**
 * 随分享保存的视频背景字段白名单（前端提交前与服务端写 meta.json 前都走它）。
 * 会话句柄 `videoId` 不进分享；视频文件由服务端另存为 `shares/<id>/video.bin`。
 * 输入不是合法的视频背景时返回 null。
 */
export function sanitizeVideoBackgroundForShare(input: unknown): BackgroundVideoSettings | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  if (raw.type !== 'video') return null;
  const framing = resolveImageFraming(raw as { focalX?: number; focalY?: number; fit?: BackgroundFitMode });
  const out: BackgroundVideoSettings = {
    type: 'video',
    duration: Math.round(clampNumber(raw.duration, 0, 24 * 3600, 0) * 1000) / 1000,
    width: Math.round(clampNumber(raw.width, 0, 16384, 0)),
    height: Math.round(clampNumber(raw.height, 0, 16384, 0)),
    audioMode: resolveVideoAudioMode(raw.audioMode),
    audioReductionPercent: clampAudioReductionPercent(raw.audioReductionPercent),
    focalX: framing.focalX,
    focalY: framing.focalY,
    fit: framing.fit,
    scrimOpacity: clampNumber(raw.scrimOpacity, 0, MAX_VIDEO_SCRIM_OPACITY, DEFAULT_VIDEO_SCRIM_OPACITY),
    blurPx: Math.round(clampNumber(raw.blurPx, 0, MAX_VIDEO_BLUR_PX, 0)),
  };
  const fileName = shortString(raw.fileName, 200);
  if (fileName) out.fileName = fileName;
  const mimeType = shortString(raw.mimeType, 80);
  if (mimeType) out.mimeType = mimeType;
  if (typeof raw.sizeBytes === 'number' && Number.isFinite(raw.sizeBytes) && raw.sizeBytes > 0) {
    out.sizeBytes = Math.round(raw.sizeBytes);
  }
  if (typeof raw.hasAudio === 'boolean') out.hasAudio = raw.hasAudio;
  if (
    typeof raw.posterDataUrl === 'string' &&
    raw.posterDataUrl.startsWith('data:image/') &&
    raw.posterDataUrl.length <= MAX_SHARED_POSTER_CHARS
  ) {
    out.posterDataUrl = raw.posterDataUrl;
  }
  return out;
}

/**
 * 把视频原音叠加到歌曲上（导出用）。输出长度与声道数跟歌曲一致：
 * - 原音按 loopLengthSamples（= 视频时长）循环；音轨比视频短的部分按静音处理；
 * - gain 是原音的线性增益（见 getVideoAudioGain）；
 * - 叠加后夹到 [-1, 1]，避免编码时溢出。
 * 两路采样率必须已经一致（调用方负责重采样）。
 */
export function mixLoopedOverlayAudio(
  song: readonly Float32Array[],
  overlay: readonly Float32Array[],
  loopLengthSamples: number,
  gain: number,
): Float32Array[] {
  const out = song.map((channel) => new Float32Array(channel));
  const safeGain = Number.isFinite(gain) ? Math.max(0, gain) : 0;
  if (out.length === 0 || overlay.length === 0 || safeGain <= 0) return out;
  const overlayLength = overlay[0].length;
  const loop = Math.max(1, Math.floor(Number.isFinite(loopLengthSamples) ? loopLengthSamples : 0) || overlayLength);
  if (overlayLength === 0) return out;

  for (let ch = 0; ch < out.length; ch += 1) {
    const target = out[ch];
    // 歌曲单声道、原音立体声：两路取平均；歌曲立体声、原音单声道：两个声道都用同一路
    const sources =
      out.length === 1 && overlay.length > 1 ? overlay.slice(0, 2) : [overlay[Math.min(ch, overlay.length - 1)]];
    const scale = safeGain / sources.length;
    let pos = 0;
    for (let i = 0; i < target.length; i += 1) {
      if (pos < overlayLength) {
        let sample = 0;
        for (let s = 0; s < sources.length; s += 1) sample += sources[s][pos];
        const mixed = target[i] + sample * scale;
        target[i] = mixed > 1 ? 1 : mixed < -1 ? -1 : mixed;
      }
      pos += 1;
      if (pos >= loop) pos = 0;
    }
  }
  return out;
}

/** 页面信息行 / 面板里的原音状态文字。 */
export function describeVideoAudio(
  settings: Pick<BackgroundVideoSettings, 'audioMode' | 'audioReductionPercent' | 'hasAudio'>,
): string {
  if (settings.hasAudio === false) return '无原音';
  if (resolveVideoAudioMode(settings.audioMode) !== 'keep') return '已去除原音';
  const reduction = clampAudioReductionPercent(settings.audioReductionPercent);
  if (reduction <= 0) return '保留原音';
  if (reduction >= 100) return '原音已消音';
  return `保留原音（降低 ${reduction}%）`;
}

/** “0:12” / “1:05:03” 这样的时长文字。 */
export function formatVideoDuration(seconds: number): string {
  const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}
