/**
 * 画面裁切（框选保留区域）的纯计算：读取与校验、框的移动 / 缩放 / 重画、锁定比例、焦点换算。
 *
 * 裁切发生在构图之前：先从原画面里取出框选的那一块，再把这一块当作“原画面”交给构图
 * （焦点、三种填充方式、两种画幅都只看得到它），见 `backgroundFraming.ts` 与渲染器的背景图层。
 * 坐标一律以原画面宽高为 1 归一化，因此同一个框对视频帧、首帧小图、封面帧、转码后的文件都成立。
 * 不引用任何浏览器全局对象。
 */
import type { SourceCropRect } from '../types/lyricVideo';

/** 保留区域的最小边长（占原画面对应边的比例）：再小放大后只剩色块，框也没法操作 */
export const MIN_SOURCE_CROP_SIZE = 0.1;
/** 整个画面（没有裁掉任何内容） */
export const FULL_SOURCE_CROP: Readonly<SourceCropRect> = { x: 0, y: 0, width: 1, height: 1 };
/** 宽高都达到这个比例就算“没有裁切”，画面与没有该字段时逐项相同 */
const FULL_CROP_THRESHOLD = 0.999;
/** 拖动距离小于这个比例时不算重新框选（误点不会丢掉已有的框） */
const DRAW_THRESHOLD = 0.02;

/** 被拖动的边：-1 = 左 / 上，1 = 右 / 下，0 = 这个方向不动 */
export interface CropHandle {
  x: -1 | 0 | 1;
  y: -1 | 0 | 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function round(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

/** 收进画面范围并取整；宽高不足下限时补到下限。 */
function tidy(rect: SourceCropRect): SourceCropRect {
  const width = round(clamp(rect.width, MIN_SOURCE_CROP_SIZE, 1));
  const height = round(clamp(rect.height, MIN_SOURCE_CROP_SIZE, 1));
  return {
    x: round(clamp(rect.x, 0, 1 - width)),
    y: round(clamp(rect.y, 0, 1 - height)),
    width,
    height,
  };
}

/** 读取保留区域；没有该字段、缺项或不是数字时返回 null（= 没有裁切）。 */
export function readSourceCrop(raw: unknown): SourceCropRect | null {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y, width, height } = raw as Record<string, unknown>;
  for (const value of [x, y, width, height]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  }
  if ((width as number) <= 0 || (height as number) <= 0) return null;
  return tidy({ x, y, width, height } as SourceCropRect);
}

/** 真正会裁掉内容的保留区域；框住整个画面时返回 null，按没有裁切处理。 */
export function getEffectiveSourceCrop(raw: unknown): SourceCropRect | null {
  const crop = readSourceCrop(raw);
  if (!crop) return null;
  return crop.width >= FULL_CROP_THRESHOLD && crop.height >= FULL_CROP_THRESHOLD ? null : crop;
}

/** 裁切之后的画面尺寸（像素，不取整）；没有裁切时就是原尺寸。 */
export function getCroppedSize(
  width: number,
  height: number,
  crop: SourceCropRect | null | undefined,
): { width: number; height: number } {
  return crop ? { width: width * crop.width, height: height * crop.height } : { width, height };
}

/** 屏幕宽高比 → 归一化坐标里的宽高比（框的 width / height）。尺寸未知时返回 null（不锁比例）。 */
export function getNormalizedCropRatio(aspect: number, sourceWidth: number, sourceHeight: number): number | null {
  if (!(aspect > 0) || !(sourceWidth > 0) || !(sourceHeight > 0)) return null;
  return (aspect * sourceHeight) / sourceWidth;
}

export function moveSourceCrop(rect: SourceCropRect, dx: number, dy: number): SourceCropRect {
  return tidy({ ...rect, x: rect.x + dx, y: rect.y + dy });
}

/**
 * 从固定的一侧往外算出一个框：anchor 是不动的边（方向为 0 时是中心线），
 * 尺寸夹在下限与画面边缘之间；ratio 不为 null 时保持归一化宽高比，高度由宽度决定。
 */
function buildFromAnchor(
  anchorX: number,
  anchorY: number,
  handle: CropHandle,
  wantWidth: number,
  wantHeight: number,
  ratio: number | null,
): SourceCropRect {
  const room = (anchor: number, dir: -1 | 0 | 1) =>
    dir > 0 ? 1 - anchor : dir < 0 ? anchor : 2 * Math.min(anchor, 1 - anchor);
  const maxWidth = room(anchorX, handle.x);
  const maxHeight = room(anchorY, handle.y);
  let width: number;
  let height: number;
  if (ratio === null) {
    width = clamp(wantWidth, MIN_SOURCE_CROP_SIZE, Math.max(MIN_SOURCE_CROP_SIZE, maxWidth));
    height = clamp(wantHeight, MIN_SOURCE_CROP_SIZE, Math.max(MIN_SOURCE_CROP_SIZE, maxHeight));
  } else {
    const min = Math.max(MIN_SOURCE_CROP_SIZE, MIN_SOURCE_CROP_SIZE * ratio);
    width = clamp(wantWidth, min, Math.max(min, Math.min(maxWidth, maxHeight * ratio)));
    height = width / ratio;
  }
  const place = (anchor: number, dir: -1 | 0 | 1, size: number) =>
    dir > 0 ? anchor : dir < 0 ? anchor - size : anchor - size / 2;
  return tidy({ x: place(anchorX, handle.x, width), y: place(anchorY, handle.y, height), width, height });
}

/** 拖动一条边或一个角（dx / dy 是相对 rect 的位移）；对边不动，锁定比例时保持宽高比。 */
export function resizeSourceCrop(
  rect: SourceCropRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  ratio: number | null = null,
): SourceCropRect {
  const anchorX = handle.x > 0 ? rect.x : handle.x < 0 ? rect.x + rect.width : rect.x + rect.width / 2;
  const anchorY = handle.y > 0 ? rect.y : handle.y < 0 ? rect.y + rect.height : rect.y + rect.height / 2;
  let width = rect.width + handle.x * dx;
  const height = rect.height + handle.y * dy;
  if (ratio !== null) {
    // 拖上下边：宽度跟着高度算；拖角：两个方向折中，往任何方向拖都平滑地变大 / 变小
    if (handle.x === 0) width = height * ratio;
    else if (handle.y !== 0) width = (width + height * ratio) / 2;
  }
  return buildFromAnchor(anchorX, anchorY, handle, width, height, ratio);
}

/** 从按下的位置拖到当前位置，重新框出一块；拖动太短时返回 null（不改动已有的框）。 */
export function drawSourceCrop(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  ratio: number | null = null,
): SourceCropRect | null {
  const dx = clamp(toX, 0, 1) - fromX;
  const dy = clamp(toY, 0, 1) - fromY;
  if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAW_THRESHOLD) return null;
  const handle: CropHandle = { x: dx < 0 ? -1 : 1, y: dy < 0 ? -1 : 1 };
  const width = ratio === null ? Math.abs(dx) : Math.max(Math.abs(dx), Math.abs(dy) * ratio);
  return buildFromAnchor(fromX, fromY, handle, width, Math.abs(dy), ratio);
}

/** 换成指定比例：以原来的中心为准，在原框范围内取最大的一块。 */
export function fitSourceCropToRatio(rect: SourceCropRect, ratio: number | null): SourceCropRect {
  if (ratio === null) return rect;
  const width = Math.min(rect.width, rect.height * ratio);
  return buildFromAnchor(
    rect.x + rect.width / 2,
    rect.y + rect.height / 2,
    { x: 0, y: 0 },
    width,
    width / ratio,
    ratio,
  );
}

function remapFocalAxis(
  focal: number | undefined,
  fromStart: number,
  fromSize: number,
  toStart: number,
  toSize: number,
): number | undefined {
  // 没动过焦点（居中）：换了保留区域仍然居中，而不是停在原画面的正中
  if (typeof focal !== 'number' || !Number.isFinite(focal) || focal === 0.5) return focal;
  return clamp((fromStart + clamp(focal, 0, 1) * fromSize - toStart) / toSize, 0, 1);
}

/**
 * 焦点存的是在保留区域里的位置。换保留区域时换算一次，让它仍然指着原画面里的同一个主体
 * （主体被裁到框外时停在最近的边上）；从没调过焦点的保持居中。
 */
export function applySourceCrop<T extends { crop?: SourceCropRect; focalX?: number; focalY?: number }>(
  item: T,
  nextCrop: SourceCropRect | null,
): T {
  const from = readSourceCrop(item.crop) ?? FULL_SOURCE_CROP;
  const crop = readSourceCrop(nextCrop);
  const to = crop ?? FULL_SOURCE_CROP;
  const next: T = { ...item };
  if (crop) next.crop = crop;
  else delete next.crop;
  const focalX = remapFocalAxis(item.focalX, from.x, from.width, to.x, to.width);
  const focalY = remapFocalAxis(item.focalY, from.y, from.height, to.y, to.height);
  if (focalX !== undefined) next.focalX = focalX;
  if (focalY !== undefined) next.focalY = focalY;
  return next;
}

/**
 * 导出解码时整帧该缩到的长边：保留区域本身的长边不超过 maxLongSide，
 * 否则裁掉一大半的高清视频会先被缩小、再放大铺满而发虚。没有裁切时就是 maxLongSide。
 */
export function getDecodeLongSide(
  sourceWidth: number,
  sourceHeight: number,
  crop: SourceCropRect | null | undefined,
  maxLongSide: number,
): number {
  if (!crop) return maxLongSide;
  const kept = getCroppedSize(sourceWidth, sourceHeight, crop);
  const keptLongSide = Math.max(kept.width, kept.height);
  if (!(keptLongSide > 0)) return maxLongSide;
  return (Math.max(sourceWidth, sourceHeight) * maxLongSide) / keptLongSide;
}
