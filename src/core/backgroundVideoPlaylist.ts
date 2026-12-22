/**
 * 视频背景播放列表的纯逻辑：歌曲时间 → 第几条第几秒、预载哪一条、列表增删排序、总时长与循环说明、
 * 分享上限检查、压缩份额、原音混音。预览、分享页、导出与服务端共用，不引用任何浏览器全局对象。
 *
 * 播放规则（三处一致）：按列表顺序依次播放，条与条之间直接硬切；每一条自己不循环；
 * 列表总时长短于歌曲时整表从头循环，长于歌曲时在歌曲结束处截断（MV 的长度始终由歌曲决定）。
 */
import type { BackgroundVideoItem } from '../types/lyricVideo';

function safeDuration(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 列表播一遍的总时长（秒）：时长无效（≤ 0）的条目不占时间。 */
export function getVideoPlaylistDuration(durations: readonly number[]): number {
  let total = 0;
  for (const d of durations) total += safeDuration(d);
  return total;
}

export interface VideoPlaylistPosition {
  /** 这一刻该播列表里的第几条（从 0 开始） */
  index: number;
  /** 这一条自己的时间（秒） */
  videoTime: number;
  /** 整个列表已经播完了几遍（从 0 开始） */
  cycle: number;
}

/**
 * 歌曲时间 → 播放列表里的位置。seek 到任意时刻都由它算出该播第几条第几秒。
 * - 列表为空返回 null；
 * - 时长无效的条目被跳过；全部无效时停在第一条的开头；
 * - 只有一条时与 `mapSongTimeToVideoTime` 的结果逐位相同（单条视频的显示与以前一致）。
 */
export function mapSongTimeToVideoPlaylist(
  songTime: number,
  durations: readonly number[],
): VideoPlaylistPosition | null {
  if (durations.length === 0) return null;
  const total = getVideoPlaylistDuration(durations);
  if (total <= 0) return { index: 0, videoTime: 0, cycle: 0 };
  const t = Number.isFinite(songTime) ? Math.max(0, songTime) : 0;
  let local = t % total;
  // 浮点误差可能让结果贴着 total，夹回合法范围
  if (local >= total) local = 0;
  const cycle = Math.max(0, Math.round((t - local) / total));
  let acc = 0;
  let last = -1;
  for (let i = 0; i < durations.length; i += 1) {
    const d = safeDuration(durations[i]);
    if (d <= 0) continue;
    last = i;
    if (local < acc + d) return { index: i, videoTime: Math.max(0, local - acc), cycle };
    acc += d;
  }
  // 理论上到不了这里（local < total = 各条之和）；保险起见停在最后一条的开头
  return { index: Math.max(0, last), videoTime: 0, cycle };
}

/**
 * 当前这一条播完后接着播哪一条（用来预载）：往后找第一条时长有效的，到末尾绕回开头。
 * 列表里只有这一条能播时返回 null（它自己循环，不需要预载别的）。
 */
export function getNextVideoPlaylistIndex(index: number, durations: readonly number[]): number | null {
  const count = durations.length;
  for (let step = 1; step < count; step += 1) {
    const candidate = (index + step) % count;
    if (safeDuration(durations[candidate]) > 0) return candidate;
  }
  return null;
}

/** 每一条在列表时间线上的起点（秒）；时长无效的条目起点与下一条相同。 */
export function getVideoPlaylistOffsets(durations: readonly number[]): number[] {
  const offsets: number[] = [];
  let acc = 0;
  for (const d of durations) {
    offsets.push(acc);
    acc += safeDuration(d);
  }
  return offsets;
}

export interface VideoSlotPlan {
  /** 两个播放槽各自应该装哪一条（key 由调用方定，通常是 videoId）；null = 空着 */
  keys: [string | null, string | null];
  /** 哪个槽在出画面 */
  active: 0 | 1;
}

/**
 * 预览 / 实时录制只开两个 <video>：一个播当前这一条，一个预载下一条（多条视频不全部常驻解码）。
 * 这里决定两个槽该装什么：已经装着的不动（硬切时预载好的那个直接转正，不重新加载），
 * 另一个槽换成下一条；没有下一条（列表只有一条）时另一个槽清空。
 */
export function planVideoPlaylistSlots(
  loaded: readonly [string | null, string | null],
  currentKey: string | null,
  nextKey: string | null,
): VideoSlotPlan {
  const wantNext = nextKey !== null && nextKey !== currentKey ? nextKey : null;
  let active: 0 | 1;
  if (currentKey !== null && loaded[0] === currentKey) active = 0;
  else if (currentKey !== null && loaded[1] === currentKey) active = 1;
  else active = wantNext !== null && loaded[0] === wantNext ? 1 : 0;
  const keys: [string | null, string | null] = [null, null];
  keys[active] = currentKey;
  keys[active === 0 ? 1 : 0] = wantNext;
  return { keys, active };
}

// ---------------------------------------------------------------------------
// 列表操作（面板用）：都返回新数组，不改原数组
// ---------------------------------------------------------------------------

export function appendVideoItems(
  items: readonly BackgroundVideoItem[],
  added: readonly BackgroundVideoItem[],
): BackgroundVideoItem[] {
  return [...items, ...added];
}

export function removeVideoItem(items: readonly BackgroundVideoItem[], id: string): BackgroundVideoItem[] {
  return items.filter((item) => item.id !== id);
}

/** 把第 from 条挪到第 to 条的位置（拖动排序 / 前移后移）；越界或原地不动时返回原顺序的副本。 */
export function moveVideoItem(
  items: readonly BackgroundVideoItem[],
  from: number,
  to: number,
): BackgroundVideoItem[] {
  const copy = [...items];
  if (!Number.isInteger(from) || !Number.isInteger(to)) return copy;
  if (from < 0 || from >= copy.length || to < 0 || to >= copy.length || from === to) return copy;
  const [moved] = copy.splice(from, 1);
  copy.splice(to, 0, moved);
  return copy;
}

/** 把列表里某一条换成另一份数据（服务器压缩后换文件）；位置与 id 不变。 */
export function replaceVideoItem(
  items: readonly BackgroundVideoItem[],
  id: string,
  next: BackgroundVideoItem,
): BackgroundVideoItem[] {
  return items.map((item) => (item.id === id ? { ...next, id } : item));
}

/**
 * 删除一条之后该选中谁：删的不是选中项就不变；删的是选中项就选它后面那一条，没有则选前面那一条。
 * 列表删空返回 null。
 */
export function pickSelectionAfterRemove(
  items: readonly BackgroundVideoItem[],
  removedId: string,
  selectedId: string | null,
): string | null {
  const remaining = items.filter((item) => item.id !== removedId);
  if (remaining.length === 0) return null;
  if (selectedId && selectedId !== removedId && remaining.some((item) => item.id === selectedId)) {
    return selectedId;
  }
  const removedIndex = items.findIndex((item) => item.id === removedId);
  return remaining[Math.min(Math.max(0, removedIndex), remaining.length - 1)].id;
}

// ---------------------------------------------------------------------------
// 总时长与「循环 N 遍」说明
// ---------------------------------------------------------------------------

export type VideoPlaylistTimingMode = 'unknown' | 'loop' | 'fit' | 'cut';

export interface VideoPlaylistTiming {
  /** 列表播一遍的总时长（秒） */
  totalDuration: number;
  /**
   * - loop：比歌曲短，整表循环；
   * - cut：比歌曲长，在歌曲结束处截断；
   * - fit：与歌曲差不多一样长（相差不到 0.25 秒）；
   * - unknown：不知道歌曲时长或列表没有可播的视频。
   */
  mode: VideoPlaylistTimingMode;
  /** 整首歌里列表一共播几遍（歌曲时长 ÷ 列表总时长），保留一位小数；mode 不是 loop 时为 1 或更小 */
  loops: number;
  /** cut 时：歌曲结束时停在第几条（从 0 开始）、那一条播到第几秒；其后的条目不会出现 */
  cutIndex?: number;
  cutVideoTime?: number;
  /** cut 时：完全不会出现的条数 */
  unusedCount?: number;
}

export function getVideoPlaylistTiming(
  durations: readonly number[],
  songDuration: number | null | undefined,
): VideoPlaylistTiming {
  const totalDuration = getVideoPlaylistDuration(durations);
  const song = safeDuration(songDuration);
  if (totalDuration <= 0 || song <= 0) return { totalDuration, mode: 'unknown', loops: 0 };
  const loops = Math.round((song / totalDuration) * 10) / 10;
  if (totalDuration < song - 0.25) return { totalDuration, mode: 'loop', loops };
  if (totalDuration <= song + 0.25) return { totalDuration, mode: 'fit', loops: 1 };
  // 歌曲最后一刻（略早于结束）落在哪一条
  const end = mapSongTimeToVideoPlaylist(Math.max(0, song - 1e-6), durations);
  const cutIndex = end?.index ?? 0;
  let unusedCount = 0;
  for (let i = cutIndex + 1; i < durations.length; i += 1) {
    if (safeDuration(durations[i]) > 0) unusedCount += 1;
  }
  return {
    totalDuration,
    mode: 'cut',
    loops,
    cutIndex,
    cutVideoTime: end?.videoTime ?? 0,
    unusedCount,
  };
}

/** “3.5” / “4” 这样的遍数文字（整数不带小数）。 */
export function formatVideoPlaylistLoops(loops: number): string {
  const rounded = Math.round((Number.isFinite(loops) ? loops : 0) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

// ---------------------------------------------------------------------------
// 分享上限（条数与合计体积）
// ---------------------------------------------------------------------------

export interface VideoShareLimits {
  /** 一个分享最多带几条视频 */
  maxCount: number;
  /** 一个分享里所有视频文件的合计体积上限（字节） */
  maxTotalBytes: number;
}

export interface VideoShareUsage {
  count: number;
  totalBytes: number;
  overCount: boolean;
  overBytes: boolean;
}

/** 列表占了多少分享额度；limits 里缺的那一项不检查。前端提示、提交前预检与服务端校验同一口径。 */
export function getVideoShareUsage(
  sizes: ReadonlyArray<number | null | undefined>,
  limits: Partial<VideoShareLimits> | null | undefined,
): VideoShareUsage {
  let totalBytes = 0;
  for (const size of sizes) totalBytes += safeDuration(size);
  const maxCount = limits?.maxCount;
  const maxTotalBytes = limits?.maxTotalBytes;
  return {
    count: sizes.length,
    totalBytes,
    overCount: typeof maxCount === 'number' && maxCount > 0 && sizes.length > maxCount,
    overBytes: typeof maxTotalBytes === 'number' && maxTotalBytes > 0 && totalBytes > maxTotalBytes,
  };
}

/**
 * 合计体积超过分享上限时，每一条按时长占比分到的体积份额（字节）：把超出自己份额的那几条压到份额以内，
 * 合计就一定落回上限内。时长未知的条目按 0 处理（份额为 0，由调用方决定要不要压）。
 */
export function getVideoShareBudgets(durations: readonly number[], maxTotalBytes: number): number[] {
  const total = getVideoPlaylistDuration(durations);
  const cap = safeDuration(maxTotalBytes);
  if (total <= 0 || cap <= 0) return durations.map(() => 0);
  return durations.map((d) => Math.floor((cap * safeDuration(d)) / total));
}

// ---------------------------------------------------------------------------
// 导出：把一条视频的原音混进歌曲音轨（按播放列表的时间线，整表循环）
// ---------------------------------------------------------------------------

/**
 * 把列表里某一条视频的原音叠加到歌曲上（就地修改 song）。这一条在每一遍里占
 * [offsetSamples, offsetSamples + itemSamples) 这一段，整个列表每 cycleSamples 重复一遍，直到歌曲结束。
 * - 音轨比这一条的时长短的部分按静音处理，长出来的部分不用；
 * - gain 是原音的线性增益（见 getVideoAudioGain）；叠加后夹到 [-1, 1]；
 * - 两路采样率必须已经一致（调用方负责重采样）。
 * 只有一条视频时（offset = 0，itemSamples = cycleSamples）结果与 `mixLoopedOverlayAudio` 相同。
 */
export function mixPlaylistItemAudio(
  song: Float32Array[],
  overlay: readonly Float32Array[],
  placement: { offsetSamples: number; itemSamples: number; cycleSamples: number },
  gain: number,
): void {
  const safeGain = Number.isFinite(gain) ? Math.max(0, gain) : 0;
  if (song.length === 0 || overlay.length === 0 || safeGain <= 0) return;
  const overlayLength = overlay[0].length;
  if (overlayLength === 0) return;
  const offset = Math.max(0, Math.floor(Number.isFinite(placement.offsetSamples) ? placement.offsetSamples : 0));
  const cycle = Math.max(1, Math.floor(Number.isFinite(placement.cycleSamples) ? placement.cycleSamples : 0) || overlayLength);
  const itemSamples = Math.max(
    0,
    Math.min(cycle - Math.min(offset, cycle), Math.floor(Number.isFinite(placement.itemSamples) ? placement.itemSamples : 0)),
  );
  const usable = Math.min(itemSamples, overlayLength);
  if (usable <= 0) return;

  for (let ch = 0; ch < song.length; ch += 1) {
    const target = song[ch];
    // 歌曲单声道、原音立体声：两路取平均；歌曲立体声、原音单声道：两个声道都用同一路
    const sources =
      song.length === 1 && overlay.length > 1 ? overlay.slice(0, 2) : [overlay[Math.min(ch, overlay.length - 1)]];
    const scale = safeGain / sources.length;
    for (let base = offset; base < target.length; base += cycle) {
      const end = Math.min(usable, target.length - base);
      for (let i = 0; i < end; i += 1) {
        let sample = 0;
        for (let s = 0; s < sources.length; s += 1) sample += sources[s][i];
        const mixed = target[base + i] + sample * scale;
        target[base + i] = mixed > 1 ? 1 : mixed < -1 ? -1 : mixed;
      }
    }
  }
}

/**
 * 各条在音轨上的采样位置：起点按累计时长取整，长度 = 下一条的起点 − 自己的起点，
 * 所以条与条之间既不重叠也不留缝；cycleSamples 是整个列表一遍的采样数。
 */
export function getVideoPlaylistSamplePlan(
  durations: readonly number[],
  sampleRate: number,
): { cycleSamples: number; items: Array<{ offsetSamples: number; itemSamples: number }> } {
  const rate = safeDuration(sampleRate);
  const offsets = getVideoPlaylistOffsets(durations);
  const total = getVideoPlaylistDuration(durations);
  const cycleSamples = Math.max(1, Math.round(total * rate));
  const starts = offsets.map((sec) => Math.min(cycleSamples, Math.round(sec * rate)));
  return {
    cycleSamples,
    items: starts.map((start, i) => ({
      offsetSamples: start,
      itemSamples: Math.max(0, (i + 1 < starts.length ? starts[i + 1] : cycleSamples) - start),
    })),
  };
}
