/**
 * 背景图构图（焦点裁切、完整显示）的纯计算，预览、分享页、导出与背景面板共用。
 * 不引用任何浏览器全局对象，可在服务端与测试中直接使用。
 */
import { normalizeBackgroundImages } from './backgroundCarousel.ts';
import { FULL_SOURCE_CROP, getCroppedSize, getEffectiveSourceCrop } from './sourceCrop.ts';
import type {
  BackgroundFitMode,
  BackgroundImageItem,
  CustomBackground,
  SourceCropRect,
} from '../types/lyricVideo';

export type FrameAspect = '16:9' | '9:16';

export const DEFAULT_FOCAL = 0.5;
export const DEFAULT_FIT_MODE: BackgroundFitMode = 'cover';
export const BACKGROUND_FIT_MODES: readonly BackgroundFitMode[] = ['cover', 'contain_blur', 'contain_solid'];
/** cover 模式下图片被裁掉的面积占比超过该值时，导出前提示改用模糊填充 */
export const CROP_WARNING_THRESHOLD = 0.4;
/** contain_solid 留边颜色（与画面底色一致） */
export const CONTAIN_SOLID_COLOR = '#09090B';

export interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolvedImageFraming {
  focalX: number;
  focalY: number;
  fit: BackgroundFitMode;
  /** 先从原画面取出的保留区域；没有裁切时不带这个字段。焦点是在它里面的位置 */
  crop?: SourceCropRect;
}

/** 导出分辨率，与视频导出一致 */
export function getFrameSizeForAspect(aspect: FrameAspect): { width: number; height: number } {
  return aspect === '9:16' ? { width: 720, height: 1280 } : { width: 1280, height: 720 };
}

export function clampFocal(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_FOCAL;
  return Math.max(0, Math.min(1, value));
}

export function isBackgroundFitMode(value: unknown): value is BackgroundFitMode {
  return typeof value === 'string' && (BACKGROUND_FIT_MODES as readonly string[]).includes(value);
}

/** 构图相关的字段：背景图只有前三项，视频还可以带画面裁切 */
export type FramingFields = Partial<Pick<BackgroundImageItem, 'focalX' | 'focalY' | 'fit'>> & {
  crop?: SourceCropRect;
};

/** 读取单张图 / 单条视频的构图设置；旧数据或非法值一律回退为不裁切、居中 + cover。 */
export function resolveImageFraming(item?: FramingFields | null): ResolvedImageFraming {
  const crop = getEffectiveSourceCrop(item?.crop);
  return {
    focalX: clampFocal(item?.focalX),
    focalY: clampFocal(item?.focalY),
    fit: isBackgroundFitMode(item?.fit) ? item.fit : DEFAULT_FIT_MODE,
    ...(crop ? { crop } : {}),
  };
}

function safeDim(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 1;
}

/**
 * cover：等比放大到铺满画面，再把焦点尽量移到画面中心；越界时夹紧到图片边缘，保证不露底。
 * 焦点为 (0.5, 0.5) 时与原版“居中裁切”完全一致。
 * extraScale > 1 用于转场时的推近效果（仍以焦点定位并夹紧）。
 */
export function computeCoverRect(
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number,
  focalX: number = DEFAULT_FOCAL,
  focalY: number = DEFAULT_FOCAL,
  extraScale = 1,
): FrameRect {
  const imgW = safeDim(imageWidth);
  const imgH = safeDim(imageHeight);
  const scale = Math.max(frameWidth / imgW, frameHeight / imgH) * Math.max(1, extraScale);
  const width = imgW * scale;
  const height = imgH * scale;
  const fx = clampFocal(focalX);
  const fy = clampFocal(focalY);
  const x = clampRange(frameWidth / 2 - fx * width, frameWidth - width, 0);
  const y = clampRange(frameHeight / 2 - fy * height, frameHeight - height, 0);
  return { x, y, width, height };
}

/** contain：等比缩放到完整放进画面并居中。extraScale 以画面中心为原点缩放（转场用）。 */
export function computeContainRect(
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number,
  extraScale = 1,
): FrameRect {
  const imgW = safeDim(imageWidth);
  const imgH = safeDim(imageHeight);
  const scale = Math.min(frameWidth / imgW, frameHeight / imgH) * Math.max(0, extraScale);
  const width = imgW * scale;
  const height = imgH * scale;
  return { x: (frameWidth - width) / 2, y: (frameHeight - height) / 2, width, height };
}

/** cover 模式下被裁掉的图片面积占比（0 = 不裁，0.68 = 裁掉 68%）。 */
export function estimateCoverCropFraction(
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number,
): number {
  const imageAspect = safeDim(imageWidth) / safeDim(imageHeight);
  const frameAspect = safeDim(frameWidth) / safeDim(frameHeight);
  const visible = imageAspect > frameAspect ? frameAspect / imageAspect : imageAspect / frameAspect;
  return Math.max(0, Math.min(1, 1 - visible));
}

/** cover 模式下画面里实际看到的图片区域（以图片宽高为 1 的归一化坐标），供背景面板示意。 */
export function getVisibleImageRegion(
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number,
  focalX: number = DEFAULT_FOCAL,
  focalY: number = DEFAULT_FOCAL,
): FrameRect {
  const rect = computeCoverRect(imageWidth, imageHeight, frameWidth, frameHeight, focalX, focalY);
  return {
    x: -rect.x / rect.width,
    y: -rect.y / rect.height,
    width: frameWidth / rect.width,
    height: frameHeight / rect.height,
  };
}

/**
 * 用 CSS 把一整张图按画面裁切与构图摆进一个画框（面板里的缩略图与焦点面板用）：
 * 返回整张图相对画框的位置与尺寸（画框宽高 = 1）。框外的部分由调用方按 framing.crop 用 clip-path 去掉。
 */
export function getFramedImagePlacement(
  imageWidth: number,
  imageHeight: number,
  frameWidth: number,
  frameHeight: number,
  framing: ResolvedImageFraming,
): FrameRect {
  const crop = framing.crop ?? FULL_SOURCE_CROP;
  const kept = getCroppedSize(safeDim(imageWidth), safeDim(imageHeight), crop);
  const rect =
    framing.fit === 'cover'
      ? computeCoverRect(kept.width, kept.height, frameWidth, frameHeight, framing.focalX, framing.focalY)
      : computeContainRect(kept.width, kept.height, frameWidth, frameHeight);
  const width = rect.width / crop.width;
  const height = rect.height / crop.height;
  return {
    x: (rect.x - crop.x * width) / frameWidth,
    y: (rect.y - crop.y * height) / frameHeight,
    width: width / frameWidth,
    height: height / frameHeight,
  };
}

export interface CropWarningItem {
  index: number;
  id: string;
  label: string;
  cropFraction: number;
}

/**
 * 找出在指定画幅下、以 cover 填充且裁切超过阈值的图片。
 * dimensions 与 normalizeBackgroundImages 的顺序一致；尚未加载完的图片传 null，会被跳过。
 */
export function findHeavilyCroppedImages(
  customBackground: CustomBackground | null | undefined,
  dimensions: Array<{ width: number; height: number } | null>,
  aspect: FrameAspect,
  threshold = CROP_WARNING_THRESHOLD,
): CropWarningItem[] {
  const frame = getFrameSizeForAspect(aspect);
  const items = normalizeBackgroundImages(customBackground);
  const out: CropWarningItem[] = [];
  items.forEach((item, index) => {
    const dim = dimensions[index];
    if (!dim) return;
    if (resolveImageFraming(item).fit !== 'cover') return;
    const cropFraction = estimateCoverCropFraction(dim.width, dim.height, frame.width, frame.height);
    if (cropFraction > threshold) {
      out.push({ index, id: item.id, label: item.fileName || `图片 ${index + 1}`, cropFraction });
    }
  });
  return out;
}

/**
 * 修改若干张图的构图设置，返回新的背景对象。旧数据（只有 imageDataUrl）会被展开成 images 数组，
 * 其余字段原样保留；不是图片背景时原样返回。
 */
export function updateBackgroundImageFraming(
  customBackground: CustomBackground,
  ids: readonly string[] | 'all',
  patch: Partial<Pick<BackgroundImageItem, 'focalX' | 'focalY' | 'fit'>>,
): CustomBackground {
  if (customBackground.type !== 'image') return customBackground;
  const items = normalizeBackgroundImages(customBackground);
  if (items.length === 0) return customBackground;
  const targets = ids === 'all' ? null : new Set(ids);
  const nextImages = items.map((item) => {
    if (targets && !targets.has(item.id)) return item;
    const next: BackgroundImageItem = { ...item };
    if (patch.focalX !== undefined) next.focalX = clampFocal(patch.focalX);
    if (patch.focalY !== undefined) next.focalY = clampFocal(patch.focalY);
    if (patch.fit !== undefined && isBackgroundFitMode(patch.fit)) next.fit = patch.fit;
    return next;
  });
  return {
    ...customBackground,
    imageDataUrl: nextImages[0].dataUrl,
    fileName: nextImages[0].fileName,
    images: nextImages,
  };
}

function clampRange(value: number, min: number, max: number): number {
  if (min > max) return (min + max) / 2;
  return Math.max(min, Math.min(max, value));
}
