/**
 * 导出时段的纯逻辑：mm:ss 的解析与显示、钳制与校验、成片时间 ↔ 歌曲时间、音频取样范围、文件名后缀。
 * 弹窗、逐帧 MP4、实时录制与 MP3 都用它。不引用浏览器全局对象。
 *
 * 时段用歌曲自己的绝对时间表示；null = 完整时长（默认）。歌词、背景图片与视频播放列表一律按绝对时间取，
 * 只有写进文件的时间戳从 0 开始。
 */

/** 时段（歌曲绝对时间，秒） */
export interface ExportRange {
  start: number;
  end: number;
}

/** 结束至少要比开始晚这么多（秒） */
export const MIN_EXPORT_RANGE_SEC = 1;

/** 导出弹窗里的选择。输入框里的文字原样留着，是否可用由 `resolveExportRange` 判断。 */
export interface ExportOptions {
  /** 同时导出 MP3 */
  includeMp3: boolean;
  rangeMode: 'full' | 'custom';
  startText: string;
  endText: string;
}

const safeDuration = (duration: number) => (Number.isFinite(duration) ? Math.max(0, duration) : 0);

/** 秒 → mm:ss（四舍五入到整秒；超过一小时时分钟继续往上加） */
export function formatRangeTime(seconds: number): string {
  const total = Math.round(safeDuration(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** mm:ss → 秒；写法不对返回 null。分钟可以写一位，冒号中英文都认。 */
export function parseRangeTime(text: string): number | null {
  const match = /^(\d{1,3})[:：]([0-5]\d)$/.exec(text.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * 把输入的秒数钳制到 [0, 歌曲总时长]。写成界面上显示的总时长（四舍五入到整秒）就是“到歌曲结束”，
 * 不会因为总时长带小数而少掉最后不到半秒。
 */
export function clampRangeTime(seconds: number, duration: number): number {
  const total = safeDuration(duration);
  return seconds >= Math.round(total) ? total : Math.max(0, seconds);
}

export function getDefaultExportOptions(duration: number): ExportOptions {
  return { includeMp3: true, rangeMode: 'full', startText: '00:00', endText: formatRangeTime(duration) };
}

export type ResolvedExportRange = { ok: true; range: ExportRange | null } | { ok: false; error: string };

/** 弹窗里的选择 → 实际导出的时段。选了自定义但正好是整首歌时，等同完整时长。 */
export function resolveExportRange(
  options: Pick<ExportOptions, 'rangeMode' | 'startText' | 'endText'>,
  duration: number,
): ResolvedExportRange {
  if (options.rangeMode === 'full') return { ok: true, range: null };
  const startInput = parseRangeTime(options.startText);
  const endInput = parseRangeTime(options.endText);
  if (startInput === null || endInput === null) {
    const which = startInput === null ? (endInput === null ? '开始和结束' : '开始') : '结束';
    return { ok: false, error: `${which}时间请按 mm:ss 填写，例如 01:23。` };
  }
  const start = clampRangeTime(startInput, duration);
  const end = clampRangeTime(endInput, duration);
  if (end - start < MIN_EXPORT_RANGE_SEC) {
    return {
      ok: false,
      error: `结束必须比开始晚至少 ${MIN_EXPORT_RANGE_SEC} 秒（歌曲全长 ${formatRangeTime(duration)}）。`,
    };
  }
  if (start === 0 && end === safeDuration(duration)) return { ok: true, range: null };
  return { ok: true, range: { start, end } };
}

/** 01:23–02:05 */
export function formatExportRange(range: ExportRange): string {
  return `${formatRangeTime(range.start)}–${formatRangeTime(range.end)}`;
}

/** 成片时长（秒） */
export function getExportSpan(range: ExportRange | null | undefined, duration: number): number {
  return range ? range.end - range.start : safeDuration(duration);
}

/** 文件名的时段后缀：_01-23-02-05；完整时长没有后缀 */
export function getExportRangeSuffix(range: ExportRange | null | undefined): string {
  if (!range) return '';
  const part = (seconds: number) => formatRangeTime(seconds).replace(':', '-');
  return `_${part(range.start)}-${part(range.end)}`;
}

/** 逐帧导出的总帧数 */
export function getExportFrameCount(range: ExportRange | null | undefined, duration: number, fps: number): number {
  if (!range) return Math.ceil(duration * fps);
  // 减去一点容差：浮点误差不应多出一帧
  return Math.max(1, Math.ceil((range.end - range.start) * fps - 1e-6));
}

/** 成片里的时间 → 歌曲时间：不超过时段的结尾 */
export function mapExportTimeToSongTime(
  exportTime: number,
  range: ExportRange | null | undefined,
  duration: number,
): number {
  return range ? Math.min(range.end, range.start + exportTime) : Math.min(duration, exportTime);
}

/** 这一段在音轨里的取样范围 [from, to)；完整时长 = 整条音轨 */
export function getExportSampleRange(
  range: ExportRange | null | undefined,
  sampleRate: number,
  length: number,
): { from: number; to: number } {
  if (!range) return { from: 0, to: length };
  const from = Math.min(length, Math.max(0, Math.round(range.start * sampleRate)));
  return { from, to: Math.min(length, Math.max(from, Math.round(range.end * sampleRate))) };
}

/** 成片是否从歌曲开头开始：只有这时第一帧才画封面 */
export function startsAtSongBeginning(range: ExportRange | null | undefined): boolean {
  return !range || range.start <= 0;
}
