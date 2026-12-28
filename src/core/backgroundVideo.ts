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
  type FramingFields,
} from './backgroundFraming.ts';
import { getCroppedSize } from './sourceCrop.ts';
import type {
  BackgroundFitMode,
  BackgroundVideoAudioMode,
  BackgroundVideoItem,
  BackgroundVideoSettings,
  CustomBackground,
} from '../types/lyricVideo';

export const DEFAULT_VIDEO_AUDIO_MODE: BackgroundVideoAudioMode = 'mute';
export const DEFAULT_VIDEO_AUDIO_REDUCTION_PERCENT = 0;
export const DEFAULT_VIDEO_SCRIM_OPACITY = 0.48;
export const MAX_VIDEO_SCRIM_OPACITY = 0.85;
export const MAX_VIDEO_BLUR_PX = 16;
/** 预览里视频与歌曲时间相差在这个秒数以内只微调速度；超过才等 / 追 / seek（见 planVideoFollow） */
export const VIDEO_RESYNC_THRESHOLD_SEC = 0.3;
/** 分享数据里封面帧 dataUrl 的长度上限（字符），超过就不随分享保存 */
export const MAX_SHARED_POSTER_CHARS = 400_000;
/** 用户选定的封面帧：截图的长边上限（像素），与导出分辨率 1280×720 / 720×1280 对应 */
export const VIDEO_COVER_LONG_SIDE = 1280;
/** 封面帧 dataUrl 的长度上限（字符，约 1 MB 的 JPEG）；截图时保证不超过，分享两端按它校验 */
export const MAX_VIDEO_COVER_CHARS = 1_400_000;
/**
 * 歌曲时间小于这个秒数时算“未播放”，背景画封面帧。略小于 1/30 秒：
 * 30 fps 的导出里恰好只有第一帧是封面；预览 / 分享页停在开头时显示封面，一开始播放就换成视频画面。
 */
export const VIDEO_COVER_HOLD_SEC = 0.03;

/**
 * 播放列表条数的硬上限（任何配置都不能超过）：分享白名单与服务端配置 `SHARE_VIDEO_MAX_COUNT` 都以它为顶。
 */
export const MAX_VIDEO_PLAYLIST_ITEMS = 20;
/** 读不到服务端配置时，面板按这个条数上限处理（与服务端 `SHARE_VIDEO_MAX_COUNT` 的默认值一致） */
export const DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS = 8;

export function isVideoBackground(
  customBackground?: CustomBackground | null,
): customBackground is BackgroundVideoSettings {
  return Boolean(customBackground && customBackground.type === 'video');
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 旧数据（字段直接写在背景这一层的单条视频）换成列表里的一条；同一个对象只换一次。 */
const legacyVideoItems = new WeakMap<object, BackgroundVideoItem[]>();
/** 旧数据换成列表后那一条的 id（旧数据里没有 id） */
export const LEGACY_VIDEO_ITEM_ID = 'video-1';

function legacyVideoItem(bg: BackgroundVideoSettings): BackgroundVideoItem {
  const item: BackgroundVideoItem = {
    id: LEGACY_VIDEO_ITEM_ID,
    duration: Math.max(0, finiteOr(bg.duration, 0)),
    width: Math.max(0, finiteOr(bg.width, 0)),
    height: Math.max(0, finiteOr(bg.height, 0)),
  };
  if (bg.videoId !== undefined) item.videoId = bg.videoId;
  if (bg.fileName !== undefined) item.fileName = bg.fileName;
  if (bg.mimeType !== undefined) item.mimeType = bg.mimeType;
  if (bg.sizeBytes !== undefined) item.sizeBytes = bg.sizeBytes;
  if (bg.hasAudio !== undefined) item.hasAudio = bg.hasAudio;
  if (bg.posterDataUrl !== undefined) item.posterDataUrl = bg.posterDataUrl;
  if (bg.coverTimeSec !== undefined) item.coverTimeSec = bg.coverTimeSec;
  if (bg.coverDataUrl !== undefined) item.coverDataUrl = bg.coverDataUrl;
  if (bg.audioMode !== undefined) item.audioMode = bg.audioMode;
  if (bg.audioReductionPercent !== undefined) item.audioReductionPercent = bg.audioReductionPercent;
  if (bg.focalX !== undefined) item.focalX = bg.focalX;
  if (bg.focalY !== undefined) item.focalY = bg.focalY;
  if (bg.fit !== undefined) item.fit = bg.fit;
  return item;
}

/**
 * 视频背景的播放列表（按播放顺序）。所有读取视频背景的地方都走它：
 * - 新数据：`videos` 数组原样返回；
 * - 旧项目 / 旧分享（单条视频，字段写在背景这一层）：视为只有一条的列表，显示与以前一致；
 * - 不是视频背景：空列表。
 */
export function getBackgroundVideos(customBackground?: CustomBackground | null): BackgroundVideoItem[] {
  if (!isVideoBackground(customBackground)) return [];
  if (Array.isArray(customBackground.videos)) return customBackground.videos;
  let items = legacyVideoItems.get(customBackground);
  if (!items) {
    items = [legacyVideoItem(customBackground)];
    legacyVideoItems.set(customBackground, items);
  }
  return items;
}

/** 用一份新的列表组出视频背景：只带 `videos` 与共用的遮罩 / 虚化，旧的单条字段不再写出。 */
export function buildVideoBackground(
  videos: BackgroundVideoItem[],
  shared: { scrimOpacity?: unknown; blurPx?: unknown } | null | undefined,
): BackgroundVideoSettings {
  return {
    type: 'video',
    videos,
    scrimOpacity: finiteOr(shared?.scrimOpacity, DEFAULT_VIDEO_SCRIM_OPACITY),
    blurPx: finiteOr(shared?.blurPx, 0),
  };
}

/** 把视频背景整理成列表形式（旧的单条数据升级为只有一条的列表）；已经是列表形式的原样返回。 */
export function normalizeVideoBackground(customBackground: BackgroundVideoSettings): BackgroundVideoSettings {
  if (Array.isArray(customBackground.videos)) return customBackground;
  return buildVideoBackground(getBackgroundVideos(customBackground), customBackground);
}

/** 逐条改写列表（fn 返回原对象表示不改）；其余设置原样保留。 */
export function mapBackgroundVideos(
  customBackground: BackgroundVideoSettings,
  fn: (item: BackgroundVideoItem, index: number) => BackgroundVideoItem,
): BackgroundVideoSettings {
  return buildVideoBackground(getBackgroundVideos(customBackground).map(fn), customBackground);
}

/** 只改指定的几条（itemIds 为 'all' 时改全部）。 */
export function patchBackgroundVideos(
  customBackground: BackgroundVideoSettings,
  itemIds: readonly string[] | 'all',
  fn: (item: BackgroundVideoItem) => BackgroundVideoItem,
): BackgroundVideoSettings {
  return mapBackgroundVideos(customBackground, (item) =>
    itemIds === 'all' || itemIds.includes(item.id) ? fn(item) : item,
  );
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
  settings?: Pick<BackgroundVideoItem, 'audioMode' | 'audioReductionPercent' | 'hasAudio'> | null,
): number {
  if (!settings || settings.hasAudio === false) return 0;
  if (resolveVideoAudioMode(settings.audioMode) !== 'keep') return 0;
  return 1 - clampAudioReductionPercent(settings.audioReductionPercent) / 100;
}

/**
 * 截封面帧时依次尝试的（长边, JPEG 质量）：画面细节很多、超过长度上限时逐步降低，保证总能存下来。
 */
export const VIDEO_COVER_CAPTURE_STEPS: ReadonlyArray<{ longSide: number; quality: number }> = [
  { longSide: VIDEO_COVER_LONG_SIDE, quality: 0.86 },
  { longSide: VIDEO_COVER_LONG_SIDE, quality: 0.74 },
  { longSide: 960, quality: 0.8 },
  { longSide: 960, quality: 0.66 },
  { longSide: 640, quality: 0.7 },
];

/** 封面选择里「上一帧 / 下一帧」的步长（秒）：按 30 fps 的一帧算 */
export const VIDEO_COVER_FRAME_STEP_SEC = 1 / 30;

/** 封面位置的显示：分:秒.百分秒（例如 1:09.81），比 formatVideoDuration 精细，够分辨相邻的帧。 */
export function formatVideoCoverTime(seconds: number): string {
  const total = Math.max(0, Math.round((Number.isFinite(seconds) ? seconds : 0) * 100));
  const m = Math.floor(total / 6000);
  const s = Math.floor((total % 6000) / 100);
  const cs = total % 100;
  return `${m}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/** 封面截图的像素尺寸：保持视频宽高比，长边不超过 longSide，不放大。 */
export function getVideoCoverSize(
  videoWidth: number,
  videoHeight: number,
  longSide: number = VIDEO_COVER_LONG_SIDE,
): { width: number; height: number } {
  const w = Number.isFinite(videoWidth) && videoWidth > 0 ? videoWidth : 0;
  const h = Number.isFinite(videoHeight) && videoHeight > 0 ? videoHeight : 0;
  if (!w || !h) return { width: 0, height: 0 };
  const scale = Math.min(1, longSide / Math.max(w, h));
  return { width: Math.max(2, Math.round(w * scale)), height: Math.max(2, Math.round(h * scale)) };
}

/** 这一刻（歌曲时间）背景该不该画封面帧：只看时间，预览、分享页与导出因此一致。 */
export function isVideoCoverMoment(songTimeSec: number): boolean {
  return !Number.isFinite(songTimeSec) || songTimeSec < VIDEO_COVER_HOLD_SEC;
}

export interface VideoCoverSelection {
  coverTimeSec: number;
  coverDataUrl: string;
}

const COVER_DATA_URL_PATTERN = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** 封面时间夹到视频时间线内；非法值按 0。duration 未知（≤ 0）时只保证不为负。 */
export function clampVideoCoverTime(value: unknown, duration: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  const max = Number.isFinite(duration) && duration > 0 ? duration : value;
  return Math.round(Math.min(value, max) * 1000) / 1000;
}

/**
 * 读出用户选定的封面（项目、分享提交前、服务端写 meta.json 前、分享页读回时都走它）。
 * 没选过、画面缺失 / 不是图片 / 超过上限时返回 null（= 没有封面，未播放时显示视频开头）。
 */
export function readVideoCover(
  raw: { coverTimeSec?: unknown; coverDataUrl?: unknown; duration?: unknown } | null | undefined,
): VideoCoverSelection | null {
  if (!raw) return null;
  const dataUrl = raw.coverDataUrl;
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_VIDEO_COVER_CHARS) return null;
  if (!COVER_DATA_URL_PATTERN.test(dataUrl)) return null;
  const duration = typeof raw.duration === 'number' ? raw.duration : 0;
  return { coverTimeSec: clampVideoCoverTime(raw.coverTimeSec, duration), coverDataUrl: dataUrl };
}

/** 设置 / 清除列表里某一条的封面（cover 为 null = 恢复默认）。不改它的其他设置。 */
export function setVideoCover(video: BackgroundVideoItem, cover: VideoCoverSelection | null): BackgroundVideoItem {
  const { coverTimeSec: _time, coverDataUrl: _dataUrl, ...rest } = video;
  const valid = cover ? readVideoCover({ ...cover, duration: video.duration }) : null;
  return valid ? { ...rest, ...valid } : rest;
}

/**
 * 整个视频背景的封面：列表第一条选定的封面（规则与单条视频时相同——它是歌词 MV 未播放时的画面，
 * 也是导出视频的第一帧）。其余各条的封面只用作列表缩略图。没有 / 无效时返回 null。
 */
export function getVideoBackgroundCover(customBackground?: CustomBackground | null): VideoCoverSelection | null {
  const first = getBackgroundVideos(customBackground)[0];
  return first ? readVideoCover(first) : null;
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

/**
 * 小偏差（秒，画面 − 歌曲）用微调播放速度的方式追平（不 seek，画面与原音都不会顿一下）：
 * 偏差在 ±0.02 秒内返回 1；落后则略快、超前则略慢，幅度与偏差成正比，最多 ±8%。
 * 偏差超过 VIDEO_RESYNC_THRESHOLD_SEC 时怎么办见 planVideoFollow。
 */
export function getCatchUpRateForDrift(drift: number): number {
  if (!Number.isFinite(drift) || Math.abs(drift) <= 0.02) return 1;
  const rate = 1 - Math.max(-0.08, Math.min(0.08, drift * 0.5));
  return Math.round(rate * 1000) / 1000;
}

/** 画面落后、又不值得 seek 时，加快播放追赶的最大幅度（25%） */
export const VIDEO_CHASE_MAX_SPEEDUP = 0.25;
/** 还没量过 seek 耗时的文件，画面超前不多于这么多秒时停下来等歌曲，不往回 seek */
export const VIDEO_HOLD_DEFAULT_SEC = 1.5;
/** 还没量过这个文件 seek 要多久时，先按这么久估（秒） */
export const VIDEO_SEEK_LEAD_DEFAULT_SEC = 0.15;
/** seek 提前量的上限（秒） */
export const VIDEO_SEEK_LEAD_MAX_SEC = 8;

/**
 * 播放中 seek 的提前量（秒）。seek 要花时间，这段时间里歌曲照常往前走：跳到“现在”的位置，
 * 跳完时已经落后了。所以跳到“跳完那一刻歌曲会走到的位置”，略微多给一点，早到了就停下来等。
 */
export function getVideoSeekLead(seekCostSec: number): number {
  if (!Number.isFinite(seekCostSec) || seekCostSec <= 0) return VIDEO_SEEK_LEAD_DEFAULT_SEC;
  return Math.min(VIDEO_SEEK_LEAD_MAX_SEC, seekCostSec * 1.2 + 0.05);
}

/**
 * 记下这一次 seek 的耗时。同一个文件每次 seek 的耗时差很多（取决于目标离前一个关键帧多远），
 * 取“这一次”与“以前的估计打折”里较大的那个：宁可早到，不可落后。
 */
export function updateVideoSeekCost(previousSec: number, measuredSec: number): number {
  const previous = safeDuration(previousSec);
  const measured = safeDuration(measuredSec);
  return Math.max(measured, previous * 0.7);
}

export type VideoFollowAction =
  /** 跳到 expected 之后 getVideoSeekLead 秒 */
  | { type: 'seek' }
  /** 停在当前这一帧，等歌曲追上来 */
  | { type: 'hold' }
  /** 按这个速度继续播 */
  | { type: 'play'; rate: number };

/**
 * 歌曲在播时，画面该怎么跟上（drift = 画面 − 歌曲，秒；seekCostSec = 这个文件实测的 seek 耗时，0 = 没量过）。
 *
 * 只看偏差、超过阈值就 seek 是不够的：seek 比阈值还慢的文件（关键帧稀疏、没有索引的录屏 WebM，网络慢的
 * 分享页），每次跳完都又落后超过阈值，于是一直在 seek、一帧也画不出来——画面看上去停在首帧。
 * - 偏差在阈值内：微调速度（与以前相同）；
 * - 超前（seek 的提前量给多了、歌曲起播慢了一拍）：停下来等，不往回 seek；
 * - 落后，但还没落后到一次 seek 的耗时：加快播放追上去，画面一直在动；
 * - 落后更多：seek（带提前量）。
 */
export function planVideoFollow(drift: number, seekCostSec: number, holding = false): VideoFollowAction {
  if (!Number.isFinite(drift)) return { type: 'seek' };
  const cost = safeDuration(seekCostSec);
  if (drift > VIDEO_RESYNC_THRESHOLD_SEC || (holding && drift > 0.02)) {
    // 等的时间明显比再 seek 一次还长（用户往回跳了一大段）才往回 seek
    const holdLimit = cost > 0 ? cost * 1.8 + VIDEO_RESYNC_THRESHOLD_SEC : VIDEO_HOLD_DEFAULT_SEC;
    return drift <= holdLimit ? { type: 'hold' } : { type: 'seek' };
  }
  const behind = -drift;
  if (behind > VIDEO_RESYNC_THRESHOLD_SEC) {
    if (behind >= cost) return { type: 'seek' };
    return { type: 'play', rate: 1 + Math.min(VIDEO_CHASE_MAX_SPEEDUP, Math.round(behind * 500) / 1000) };
  }
  return { type: 'play', rate: getCatchUpRateForDrift(drift) };
}

export interface VideoCropWarning {
  /** 被裁得最多的那一条被裁掉的面积占比 */
  cropFraction: number;
  /** 超过阈值的各条的 id（“一键改用模糊填充”只改这几条） */
  itemIds: string[];
}

/**
 * 以 cover 填充的视频里，在指定画幅下被裁掉的面积占比超过阈值的那些；一条都没有时返回 null。
 */
export function getVideoCropWarning(
  customBackground: CustomBackground | null | undefined,
  aspect: FrameAspect,
  threshold = CROP_WARNING_THRESHOLD,
): VideoCropWarning | null {
  const frame = getFrameSizeForAspect(aspect);
  let worst = 0;
  const itemIds: string[] = [];
  for (const item of getBackgroundVideos(customBackground)) {
    const framing = resolveImageFraming(item);
    if (framing.fit !== 'cover') continue;
    if (!(item.width > 0) || !(item.height > 0)) continue;
    // 用户自己框掉的部分不算：只看保留下来的画面还会被画幅裁掉多少
    const kept = getCroppedSize(item.width, item.height, framing.crop);
    const crop = estimateCoverCropFraction(kept.width, kept.height, frame.width, frame.height);
    if (crop > threshold) {
      itemIds.push(item.id);
      worst = Math.max(worst, crop);
    }
  }
  return itemIds.length > 0 ? { cropFraction: worst, itemIds } : null;
}

/** 修改列表里指定几条（或全部）的构图设置（焦点 / 填充方式），其余字段原样保留。 */
export function updateBackgroundVideoFraming(
  customBackground: BackgroundVideoSettings,
  itemIds: readonly string[] | 'all',
  patch: { focalX?: number; focalY?: number; fit?: BackgroundFitMode },
): BackgroundVideoSettings {
  return patchBackgroundVideos(customBackground, itemIds, (item) => {
    const next: BackgroundVideoItem = { ...item };
    if (patch.focalX !== undefined) next.focalX = clampFocal(patch.focalX);
    if (patch.focalY !== undefined) next.focalY = clampFocal(patch.focalY);
    if (patch.fit !== undefined && isBackgroundFitMode(patch.fit)) next.fit = patch.fit;
    return next;
  });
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

const SHARED_ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

function sanitizeVideoItemForShare(
  raw: Record<string, unknown>,
  id: string,
  keepCover: boolean,
): BackgroundVideoItem {
  const framing = resolveImageFraming(raw as FramingFields);
  const out: BackgroundVideoItem = {
    id,
    duration: Math.round(clampNumber(raw.duration, 0, 24 * 3600, 0) * 1000) / 1000,
    width: Math.round(clampNumber(raw.width, 0, 16384, 0)),
    height: Math.round(clampNumber(raw.height, 0, 16384, 0)),
    audioMode: resolveVideoAudioMode(raw.audioMode),
    audioReductionPercent: clampAudioReductionPercent(raw.audioReductionPercent),
    focalX: framing.focalX,
    focalY: framing.focalY,
    fit: framing.fit,
  };
  if (framing.crop) out.crop = framing.crop;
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
  const cover = keepCover ? readVideoCover({ ...raw, duration: out.duration }) : null;
  if (cover) {
    out.coverTimeSec = cover.coverTimeSec;
    out.coverDataUrl = cover.coverDataUrl;
  }
  return out;
}

/**
 * 随分享保存的视频背景字段白名单（前端提交前与服务端写 meta.json 前都走它）。
 * - 输出一律是列表形式（`videos`）；旧的单条数据升级为只有一条的列表。
 * - 会话句柄 `videoId` 不进分享；视频文件由服务端另存为 `shares/<id>/video-<序号>.bin`，序号 = 列表里的位置。
 * - 封面只保留第一条的：分享页不能编辑背景，只有它会被画出来（未播放时的画面），其余各条的封面
 *   只是编辑面板里的缩略图，存进去只会白占持久化磁盘。
 * 输入不是合法的视频背景（不是视频、列表为空、条数超过硬上限、某一条不是对象）时返回 null。
 */
export function sanitizeVideoBackgroundForShare(input: unknown): BackgroundVideoSettings | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  if (raw.type !== 'video') return null;
  const rawItems: unknown[] = Array.isArray(raw.videos) ? raw.videos : [raw];
  if (rawItems.length === 0 || rawItems.length > MAX_VIDEO_PLAYLIST_ITEMS) return null;
  const usedIds = new Set<string>();
  const videos: BackgroundVideoItem[] = [];
  for (let index = 0; index < rawItems.length; index += 1) {
    const rawItem = rawItems[index];
    if (!rawItem || typeof rawItem !== 'object') return null;
    const record = rawItem as Record<string, unknown>;
    // 列表项自己的 id：合法且不重复才沿用（旧的单条数据没有，背景对象上的其他 id 也不算）
    const given = Array.isArray(raw.videos) && typeof record.id === 'string' ? record.id : '';
    const id =
      SHARED_ITEM_ID_PATTERN.test(given) && !usedIds.has(given) ? given : `video-${index + 1}`;
    usedIds.add(id);
    videos.push(sanitizeVideoItemForShare(record, id, index === 0));
  }
  return {
    type: 'video',
    videos,
    scrimOpacity: clampNumber(raw.scrimOpacity, 0, MAX_VIDEO_SCRIM_OPACITY, DEFAULT_VIDEO_SCRIM_OPACITY),
    blurPx: Math.round(clampNumber(raw.blurPx, 0, MAX_VIDEO_BLUR_PX, 0)),
  };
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

/** 页面信息行 / 面板里的原音状态文字（针对一条视频）。 */
export function describeVideoAudio(
  settings: Pick<BackgroundVideoItem, 'audioMode' | 'audioReductionPercent' | 'hasAudio'>,
): string {
  if (settings.hasAudio === false) return '无原音';
  if (resolveVideoAudioMode(settings.audioMode) !== 'keep') return '已去除原音';
  const reduction = clampAudioReductionPercent(settings.audioReductionPercent);
  if (reduction <= 0) return '保留原音';
  if (reduction >= 100) return '原音已消音';
  return `保留原音（降低 ${reduction}%）`;
}

/**
 * 页面信息行里整个视频背景的说明：只有一条时与以前相同（原音状态）；多条时带上条数，
 * 各条原音设置一致就直接写，不一致写“部分保留原音”。
 */
export function describeVideoBackground(customBackground?: CustomBackground | null): string {
  const items = getBackgroundVideos(customBackground);
  if (items.length === 0) return '';
  if (items.length === 1) return describeVideoAudio(items[0]);
  const texts = new Set(items.map((item) => describeVideoAudio(item)));
  const audible = items.filter((item) => getVideoAudioGain(item) > 0).length;
  const audio =
    texts.size === 1 ? [...texts][0] : audible === 0 ? '已去除原音' : audible === items.length ? '保留原音' : '部分保留原音';
  return `${items.length} 条 · ${audio}`;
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
