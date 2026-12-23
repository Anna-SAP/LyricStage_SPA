import { getActiveLyricState } from '../core/alignment';
import { getCarouselSlideState, normalizeBackgroundImages } from '../core/backgroundCarousel';
import {
  computeContainRect,
  computeCoverRect,
  CONTAIN_SOLID_COLOR,
  resolveImageFraming,
  type FramingFields,
  type ResolvedImageFraming,
} from '../core/backgroundFraming';
import {
  computeLyricFontMetrics,
  computeLyricStageLayout,
  normalizeLyricPosition,
} from '../core/lyricPosition';
import {
  layoutLyricBlock,
  type LyricTextMeasurer,
  type WrappedVisualLine,
} from '../core/lyricLineLayout';
import { getBackgroundVideos, isVideoCoverMoment } from '../core/backgroundVideo';
import { mapSongTimeToVideoPlaylist } from '../core/backgroundVideoPlaylist';
import { applyLyricColor } from '../core/lyricColor';
import { resolveBilingualDisplayMode, tokenizeLine } from '../core/lyrics';
import { getEffectiveTitleTranslation, resolveTitleDisplay } from '../core/songTitle';
import {
  computeTitleCardLayout,
  normalizeTitleCardPosition,
  placePreviewClearOfTitleCard,
  resolveMoodLabel,
} from '../core/titleCard';
import {
  applySolidBackgroundContrast,
  getVisualTheme,
  type VisualThemeSpec,
} from '../core/themes';
import type {
  AlignedLine,
  AlignedToken,
  BilingualDisplayMode,
  LyricVideoProject,
  SourceCropRect,
} from '../types/lyricVideo';

export interface RenderFrameParams {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  project: LyricVideoProject;
  currentTime: number;
  audioEnergy: number; // 0..1
  peaks?: number[];
  backgroundImage?: CanvasImageSource | null;
  backgroundImages?: Array<CanvasImageSource | null>;
  /**
   * 视频背景：播放列表里各条视频此刻的画面（<video> 元素、解码出的帧或画布），下标 = 列表里的序号。
   * 这一刻该画第几条由渲染器自己按 currentTime 算（`mapSongTimeToVideoPlaylist`），调用方只管把手上有的
   * 画面放进对应的位置（通常只有当前这一条和预载的下一条），其余位置留空。当前这一条的画面尚未就绪时
   * 退回 `backgroundVideoPosters` 里同一序号的首帧小图；两者都没有时只画底色与遮罩。
   */
  backgroundVideoFrames?: ReadonlyArray<CanvasImageSource | null | undefined>;
  /** 视频背景：各条视频的首帧小图（`posterDataUrl`），下标 = 列表里的序号。 */
  backgroundVideoPosters?: ReadonlyArray<CanvasImageSource | null | undefined>;
  /**
   * 视频背景只有一条（或调用方已经自己按时间选好画面）时的简写：当前这一条的画面。
   * 给了 `backgroundVideoFrames` 时不看它；同样地，没给 `backgroundVideoPosters` 时首帧小图取 `backgroundImage`。
   */
  backgroundVideoFrame?: CanvasImageSource | null;
  /**
   * 视频背景的封面帧（列表第一条选定的那一帧，见 `getVideoBackgroundCover`）。歌曲还没开始播放时
   * （`isVideoCoverMoment(currentTime)`）背景画它而不是视频帧；没有 / 未就绪时照常画视频帧。
   */
  backgroundVideoCover?: CanvasImageSource | null;
}

let cachedGrainCanvas: HTMLCanvasElement | null = null;

function getGrainPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
  if (typeof document === 'undefined') return null;
  if (!cachedGrainCanvas) {
    cachedGrainCanvas = document.createElement('canvas');
    cachedGrainCanvas.width = 128;
    cachedGrainCanvas.height = 128;
    const gctx = cachedGrainCanvas.getContext('2d');
    if (gctx) {
      const img = gctx.createImageData(128, 128);
      for (let i = 0; i < img.data.length; i += 4) {
        const shade = (Math.random() * 255) | 0;
        img.data[i] = shade;
        img.data[i + 1] = shade;
        img.data[i + 2] = shade;
        img.data[i + 3] = 255;
      }
      gctx.putImageData(img, 0, 0);
    }
  }
  return ctx.createPattern(cachedGrainCanvas, 'repeat');
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function easeOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return 1 - Math.pow(1 - x, 3);
}

function createCanvasTextMeasurer(
  ctx: CanvasRenderingContext2D,
  fontWeight: number,
  fontFamily: string,
): LyricTextMeasurer {
  let cachedSize = -1;
  return (text: string, fontSize: number): number => {
    if (fontSize !== cachedSize) {
      cachedSize = fontSize;
      ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
    }
    return ctx.measureText(text).width;
  };
}

function drawWaveformAndGrain(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: VisualThemeSpec,
  t: number,
  energy: number,
  peaks?: number[],
  duration?: number,
) {
  const unit = Math.min(width, height) / 720;

  // Subtle bottom audio-reactive waveform horizon
  if (peaks && peaks.length > 0 && duration && duration > 0) {
    ctx.save();
    const barCount = 64;
    const barZoneWidth = Math.min(width * 0.52, 560 * unit);
    const startX = (width - barZoneWidth) / 2;
    const baseY = theme.letterbox ? height - 74 * unit : height - 42 * unit;
    const step = barZoneWidth / barCount;
    const progressRatio = clamp(t / duration, 0, 1);

    for (let i = 0; i < barCount; i += 1) {
      const idx = Math.min(peaks.length - 1, Math.floor((i / barCount) * peaks.length));
      const amp = peaks[idx] ?? 0.2;
      const barH = (3 + amp * 16 * (0.75 + energy * 0.5)) * unit;
      const x = startX + i * step;
      const played = i / barCount <= progressRatio;
      ctx.fillStyle = played
        ? theme.accent
        : theme.isLight
          ? 'rgba(20,20,24,0.18)'
          : 'rgba(255,255,255,0.18)';
      ctx.globalAlpha = played ? 0.78 : 0.44;
      ctx.fillRect(x, baseY - barH / 2, Math.max(1.5 * unit, step * 0.45), barH);
    }
    ctx.restore();
  }

  // Film grain overlay
  const grain = getGrainPattern(ctx);
  if (grain) {
    ctx.save();
    ctx.globalAlpha = theme.grainOpacity;
    ctx.fillStyle = grain;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  }

  // Anamorphic cinema letterbox bars
  if (theme.letterbox) {
    const barH = height * 0.078;
    ctx.fillStyle = '#040405';
    ctx.fillRect(0, 0, width, barH);
    ctx.fillRect(0, height - barH, width, barH);
  }
}

function getSourceImageDimensions(img: CanvasImageSource): { w: number; h: number } {
  if ('naturalWidth' in img && typeof img.naturalWidth === 'number' && img.naturalWidth > 0) {
    return { w: img.naturalWidth, h: img.naturalHeight };
  }
  if ('videoWidth' in img && typeof img.videoWidth === 'number' && img.videoWidth > 0) {
    return { w: img.videoWidth, h: img.videoHeight };
  }
  if ('displayWidth' in img && typeof img.displayWidth === 'number' && img.displayWidth > 0) {
    return { w: img.displayWidth, h: img.displayHeight };
  }
  const w = typeof (img as { width?: number }).width === 'number' ? (img as { width: number }).width : 1280;
  const h = typeof (img as { height?: number }).height === 'number' ? (img as { height: number }).height : 720;
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

/** 背景图层的取景：完整画面，或画面裁切后保留的那一块（像素坐标） */
interface SourceRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 没有裁切：整张画上去，与没有裁切功能时的调用逐项相同 */
  full: boolean;
}

function getSourceRegion(img: CanvasImageSource, crop: SourceCropRect | undefined): SourceRegion {
  const { w, h } = getSourceImageDimensions(img);
  if (!crop) return { x: 0, y: 0, w, h, full: true };
  return { x: crop.x * w, y: crop.y * h, w: crop.width * w, h: crop.height * h, full: false };
}

/** 把取景区域画到目标矩形；区域之外的像素不会被采样到。 */
function drawSourceRegion(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  img: CanvasImageSource,
  region: SourceRegion,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
) {
  if (region.full) ctx.drawImage(img, dx, dy, dw, dh);
  else ctx.drawImage(img, region.x, region.y, region.w, region.h, dx, dy, dw, dh);
}

interface BackgroundLayerOptions {
  offsetX?: number;
  scale?: number;
  alpha?: number;
}

function createScratchCanvas(
  width: number,
  height: number,
): HTMLCanvasElement | OffscreenCanvas | null {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  return null;
}

function isImageSourceReady(img: CanvasImageSource): boolean {
  if ('complete' in img && 'naturalWidth' in img) {
    return Boolean(img.complete) && img.naturalWidth > 0;
  }
  // <video>：至少解码出当前帧（HAVE_CURRENT_DATA）才能画
  if ('readyState' in img && 'videoWidth' in img) {
    return img.readyState >= 2 && img.videoWidth > 0;
  }
  return true;
}

// 模糊填充的底图：每张图只生成一次的小尺寸预模糊副本，逐帧放大绘制，避免每帧大半径滤镜的开销。
// 底图只取保留区域的画面，换了裁切就重新生成（regionKey）。
const BLURRED_BACKDROP_LONG_SIDE = 96;
const blurredBackdropCache = new WeakMap<
  object,
  { regionKey: string; canvas: HTMLCanvasElement | OffscreenCanvas | null }
>();
// 视频帧每一帧内容都在变，不能按对象缓存：共用一张小画布，每次重画（96px 长边，开销很小）
let dynamicBackdropCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;

function getBlurredBackdrop(
  img: CanvasImageSource,
  region: SourceRegion,
  dynamic = false,
): HTMLCanvasElement | OffscreenCanvas | null {
  const key = img as unknown as object;
  const regionKey = region.full ? '' : `${region.x},${region.y},${region.w},${region.h}`;
  const cached = dynamic ? undefined : blurredBackdropCache.get(key);
  if (cached && cached.regionKey === regionKey) return cached.canvas;
  if (!isImageSourceReady(img)) return null;
  const { w, h } = region;
  const s = BLURRED_BACKDROP_LONG_SIDE / Math.max(w, h);
  const bw = Math.max(8, Math.round(w * s));
  const bh = Math.max(8, Math.round(h * s));
  let canvas: HTMLCanvasElement | OffscreenCanvas | null;
  if (dynamic) {
    if (!dynamicBackdropCanvas) dynamicBackdropCanvas = createScratchCanvas(bw, bh);
    canvas = dynamicBackdropCanvas;
    if (canvas && (canvas.width !== bw || canvas.height !== bh)) {
      canvas.width = bw;
      canvas.height = bh;
    }
  } else {
    canvas = createScratchCanvas(bw, bh);
  }
  const bctx = canvas?.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null
    | undefined;
  if (!canvas || !bctx) {
    if (!dynamic) blurredBackdropCache.set(key, { regionKey, canvas: null });
    return null;
  }
  const blur = 4;
  const pad = blur * 3;
  if ('filter' in bctx) bctx.filter = `blur(${blur}px)`;
  // 向外多画一圈，避免模糊把透明边缘吸进来形成暗角
  drawSourceRegion(bctx, img, region, -pad, -pad, bw + pad * 2, bh + pad * 2);
  if (!dynamic) blurredBackdropCache.set(key, { regionKey, canvas });
  return canvas;
}

/**
 * 绘制一张背景图层（覆盖整个画面，可整体平移/缩放/淡入），按该图的构图设置：
 * - cover：按焦点裁切铺满（焦点居中时与原版一致）
 * - contain_blur：完整显示，留边用同一张图放大模糊压暗填充
 * - contain_solid：完整显示，留边用纯色
 * 带画面裁切时先取出保留的那一块，上面三种方式（以及留边的模糊底图）都只看得到它。
 */
function drawBackgroundImageLayer(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  img: CanvasImageSource,
  framing: ResolvedImageFraming,
  blurPx: number,
  opts?: BackgroundLayerOptions,
  /** 画面内容逐帧变化（视频帧）：模糊填充的底图不走缓存 */
  dynamicSource = false,
) {
  const region = getSourceRegion(img, framing.crop);
  const { w: imgW, h: imgH } = region;
  const extraScale = opts?.scale ?? 1;
  const offsetX = opts?.offsetX ?? 0;

  ctx.save();
  if (typeof opts?.alpha === 'number') {
    ctx.globalAlpha = clamp(opts.alpha, 0, 1);
  }

  if (framing.fit === 'cover') {
    const rect = computeCoverRect(imgW, imgH, width, height, framing.focalX, framing.focalY, extraScale);
    const pad = blurPx > 0 ? blurPx * 2.2 : 0;
    if (blurPx > 0 && 'filter' in ctx) {
      ctx.filter = `blur(${blurPx}px)`;
    }
    drawSourceRegion(ctx, img, region, rect.x - pad + offsetX, rect.y - pad, rect.width + pad * 2, rect.height + pad * 2);
    ctx.restore();
    return;
  }

  // 留边区域：先铺满整个图层
  if (framing.fit === 'contain_blur') {
    const backdrop = getBlurredBackdrop(img, region, dynamicSource);
    const cover = computeCoverRect(imgW, imgH, width, height, framing.focalX, framing.focalY, extraScale * 1.08);
    if (backdrop) {
      ctx.drawImage(backdrop, cover.x + offsetX, cover.y, cover.width, cover.height);
    } else {
      ctx.fillStyle = CONTAIN_SOLID_COLOR;
      ctx.fillRect(offsetX, 0, width, height);
    }
    ctx.fillStyle = 'rgba(9, 9, 11, 0.42)';
    ctx.fillRect(offsetX, 0, width, height);
  } else {
    ctx.fillStyle = CONTAIN_SOLID_COLOR;
    ctx.fillRect(offsetX, 0, width, height);
  }

  const rect = computeContainRect(imgW, imgH, width, height, extraScale);
  if (blurPx > 0 && 'filter' in ctx) {
    ctx.filter = `blur(${blurPx}px)`;
  }
  drawSourceRegion(ctx, img, region, rect.x + offsetX, rect.y, rect.width, rect.height);
  ctx.restore();
}

export function drawImageBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  images: Array<CanvasImageSource | null>,
  framings: ResolvedImageFraming[],
  currentTime: number,
  intervalSec: number | undefined,
  transitionSeed: number | undefined,
  scrimOpacity: number,
  blurPx: number,
  /** images 是视频帧（内容逐帧变化）时传 true */
  dynamicSource = false,
) {
  ctx.fillStyle = '#09090B';
  ctx.fillRect(0, 0, width, height);

  if (images.length > 0) {
    const slideState = getCarouselSlideState({
      imageCount: images.length,
      currentTime,
      intervalSec,
      transitionSeed,
    });
    const fallbackIndex = images.findIndex((item) => Boolean(item));
    const pick = (index: number): { img: CanvasImageSource; framing: ResolvedImageFraming } | null => {
      const resolvedIndex = images[index] ? index : fallbackIndex;
      const img = resolvedIndex >= 0 ? images[resolvedIndex] : null;
      if (!img) return null;
      return { img, framing: framings[resolvedIndex] ?? resolveImageFraming(null) };
    };
    const current = pick(slideState.currentIndex);
    const next = images[slideState.nextIndex] ? pick(slideState.nextIndex) : current;
    const layer = (
      item: { img: CanvasImageSource; framing: ResolvedImageFraming },
      opts?: BackgroundLayerOptions,
    ) => drawBackgroundImageLayer(ctx, width, height, item.img, item.framing, blurPx, opts, dynamicSource);

    if (!slideState.isTransitioning || !current || !next || current.img === next.img) {
      if (current) {
        layer(current);
      }
    } else {
      const p = slideState.easedProgress;
      switch (slideState.transitionType) {
        case 'slide_left': {
          const splitX = width * (1 - p);
          layer(current, { offsetX: -width * p });
          ctx.save();
          ctx.beginPath();
          ctx.rect(splitX, 0, width - splitX, height);
          ctx.clip();
          layer(next, { offsetX: width * (1 - p) });
          ctx.restore();
          break;
        }
        case 'push_zoom': {
          layer(current, { scale: 1 + 0.14 * p });
          layer(next, { scale: 1.1 - 0.1 * p, alpha: p });
          break;
        }
        case 'center_split': {
          layer(next, { scale: 1.06 - 0.06 * p });
          const halfW = width / 2;
          const gapHalf = halfW * p;
          const curtainW = Math.max(0, halfW - gapHalf);
          if (curtainW > 0.5) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, curtainW, height);
            ctx.clip();
            layer(current, { offsetX: -gapHalf });
            ctx.restore();

            ctx.save();
            ctx.beginPath();
            ctx.rect(halfW + gapHalf, 0, curtainW, height);
            ctx.clip();
            layer(current, { offsetX: gapHalf });
            ctx.restore();
          }
          break;
        }
        case 'crossfade':
        default: {
          layer(current);
          layer(next, { alpha: p });
          break;
        }
      }
    }
  }

  const alpha = clamp(scrimOpacity, 0, 0.9);
  if (alpha > 0.005) {
    ctx.fillStyle = `rgba(8, 8, 12, ${alpha})`;
    ctx.fillRect(0, 0, width, height);
  }
}

/**
 * 只画一张背景图（含遮罩），供背景面板的焦点预览使用；与视频帧走同一套图层绘制。
 */
export function renderBackgroundImagePreview({
  ctx,
  width,
  height,
  image,
  item,
  scrimOpacity,
  blurPx,
}: {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  image: CanvasImageSource | null;
  item?: FramingFields | null;
  scrimOpacity: number;
  blurPx: number;
}): void {
  drawImageBackground(
    ctx,
    width,
    height,
    image ? [image] : [],
    [resolveImageFraming(item)],
    0,
    undefined,
    undefined,
    scrimOpacity,
    blurPx,
  );
}

function drawAmbientBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: VisualThemeSpec,
  t: number,
  energy: number,
  peaks?: number[],
  duration?: number,
) {
  // Base vertical gradient
  const baseGrad = ctx.createLinearGradient(0, 0, width * 0.25, height);
  baseGrad.addColorStop(0, theme.bgBase);
  baseGrad.addColorStop(1, theme.bgSecondary);
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, width, height);

  // Orbiting atmospheric mesh orbs driven by time + audio energy
  const pulse = 1 + energy * 0.22;
  const orbConfigs = [
    {
      x: width * (0.28 + 0.14 * Math.sin(t * 0.23)),
      y: height * (0.35 + 0.12 * Math.cos(t * 0.19)),
      r: Math.max(width, height) * 0.45 * pulse,
      color: theme.orbColors[0],
      alpha: theme.isLight ? 0.45 : 0.62,
    },
    {
      x: width * (0.72 + 0.15 * Math.cos(t * 0.17)),
      y: height * (0.62 + 0.14 * Math.sin(t * 0.21)),
      r: Math.max(width, height) * 0.42 * (1 + energy * 0.18),
      color: theme.orbColors[1],
      alpha: theme.isLight ? 0.35 : 0.55,
    },
    {
      x: width * (0.5 + 0.18 * Math.sin(t * 0.13 + 1.4)),
      y: height * (0.48 + 0.12 * Math.cos(t * 0.27)),
      r: Math.max(width, height) * 0.34 * pulse,
      color: theme.orbColors[2],
      alpha: theme.isLight ? 0.3 : 0.45,
    },
  ];

  ctx.save();
  for (const orb of orbConfigs) {
    const grad = ctx.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, orb.r);
    grad.addColorStop(0, orb.color);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.globalAlpha = orb.alpha;
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();

  // Theme-specific architectural / poetic motion motifs
  const unit = Math.min(width, height) / 720;

  if (theme.layoutMode === 'staggered_kinetic') {
    // Subtle brutalist architectural grid & rhythmic vertical guide
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = Math.max(1, unit);
    const cols = 6;
    for (let i = 1; i < cols; i += 1) {
      const gx = (width / cols) * i;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, height);
      ctx.stroke();
    }
    ctx.restore();
  } else if (theme.layoutMode === 'chrome_ribbon') {
    // Flowing translucent audio-reactive horizon ribbon
    ctx.save();
    ctx.strokeStyle = theme.accentSoft;
    ctx.lineWidth = 2 * unit;
    for (let layer = 0; layer < 2; layer += 1) {
      ctx.beginPath();
      const baseY = height * (0.52 + layer * 0.04);
      for (let x = 0; x <= width; x += 24 * unit) {
        const wave =
          Math.sin(x * 0.005 + t * (1.2 + layer * 0.4)) * (18 + energy * 34) * unit +
          Math.cos(x * 0.011 - t * 0.9) * (10 + energy * 18) * unit;
        if (x === 0) ctx.moveTo(x, baseY + wave);
        else ctx.lineTo(x, baseY + wave);
      }
      ctx.stroke();
    }
    ctx.restore();
  } else if (theme.layoutMode === 'monograph_print') {
    // Delicate ink-wash concentric ripple & thin editorial border
    ctx.save();
    ctx.strokeStyle = 'rgba(23, 23, 26, 0.07)';
    ctx.lineWidth = 1 * unit;
    const pad = 34 * unit;
    ctx.strokeRect(pad, pad, width - pad * 2, height - pad * 2);

    const ringRadius = (160 + energy * 55 + Math.sin(t * 0.8) * 12) * unit;
    ctx.beginPath();
    ctx.arc(width * 0.5, height * 0.5, ringRadius, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(201, 59, 43, 0.08)';
    ctx.stroke();
    ctx.restore();
  } else if (theme.layoutMode === 'anamorphic_cinema') {
    // Warm spotlight cone from top center
    ctx.save();
    const spot = ctx.createRadialGradient(
      width * 0.5,
      height * 0.1,
      20 * unit,
      width * 0.5,
      height * 0.52,
      height * 0.72,
    );
    spot.addColorStop(0, `rgba(226, 160, 78, ${0.14 + energy * 0.08})`);
    spot.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = spot;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  }

  drawWaveformAndGrain(ctx, width, height, theme, t, energy, peaks, duration);
}

function drawActiveToken(
  ctx: CanvasRenderingContext2D,
  metric: WrappedVisualLine['tokenMetrics'][number],
  x: number,
  y: number,
  fontSize: number,
  theme: VisualThemeSpec,
  tokenState: 'past' | 'active' | 'future',
  tokenProgress: number,
) {
  const { token, leadingWidth, sungWidth } = metric;

  if (tokenState === 'future') {
    ctx.fillStyle = theme.inkFuture;
    ctx.fillText(token.raw, x, y);
    return;
  }

  if (tokenState === 'past') {
    ctx.fillStyle = theme.inkPast;
    ctx.fillText(token.raw, x, y);
    return;
  }

  // Active token with progressive word-by-word kinetic motion
  const p = clamp(tokenProgress, 0, 1);
  const onset = easeOutCubic(Math.min(1, p * 2.4));

  let offsetY = 0;
  let scale = 1;

  if (theme.wordMotion === 'glide_fill' || theme.wordMotion === 'spotlight_rise') {
    offsetY = -Math.sin(p * Math.PI) * fontSize * 0.06;
    scale = 1 + Math.sin(p * Math.PI) * 0.025;
  } else if (theme.wordMotion === 'stamp_punch') {
    const kick = Math.exp(-p * 6);
    scale = 1 + 0.09 * kick;
    offsetY = -fontSize * 0.08 * kick;
  } else if (theme.wordMotion === 'bloom_drift') {
    offsetY = -fontSize * 0.05 * onset;
    scale = 1 + 0.03 * Math.sin(p * Math.PI);
  } else if (theme.wordMotion === 'specular_sweep') {
    scale = 1 + 0.025 * onset;
  } else if (theme.wordMotion === 'ink_reveal') {
    offsetY = -fontSize * 0.035 * Math.sin(p * Math.PI);
  }

  const sungStartX = x + leadingWidth;
  const centerX = sungStartX + sungWidth / 2;
  const centerY = y - fontSize * 0.3;

  ctx.save();
  ctx.translate(centerX, centerY + offsetY);
  ctx.scale(scale, scale);
  ctx.translate(-centerX, -centerY);

  // Subtle glow halo behind active word/character
  if (sungWidth > 0) {
    ctx.save();
    ctx.shadowColor = theme.accentSoft;
    ctx.shadowBlur = fontSize * 0.4;
    ctx.fillStyle = theme.accentSoft;
    ctx.globalAlpha = 0.28 * Math.sin(p * Math.PI);
    ctx.fillText(token.sungText, sungStartX, y);
    ctx.restore();
  }

  // Smooth feathered horizontal gradient sweep across the token (no harsh vertical seam)
  const litColor =
    theme.wordMotion === 'stamp_punch' && !theme.customInk ? theme.accent : theme.inkActive;
  if (sungWidth > 2) {
    const grad = ctx.createLinearGradient(sungStartX, 0, sungStartX + sungWidth, 0);
    const solidStop = clamp(p - 0.14, 0, 1);
    const fadeStop = clamp(p + 0.14, 0, 1);
    grad.addColorStop(0, litColor);
    if (solidStop > 0.001) grad.addColorStop(solidStop, litColor);
    if (fadeStop < 0.999) grad.addColorStop(fadeStop, theme.inkFuture);
    grad.addColorStop(1, p >= 0.92 ? litColor : theme.inkFuture);
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = litColor;
  }
  ctx.fillText(token.raw, x, y);

  // Signature subtle underline progress for monograph or editorial fill
  if (theme.wordMotion === 'ink_reveal' && sungWidth > 0) {
    ctx.fillStyle = theme.accent;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(sungStartX, y + fontSize * 0.16, sungWidth * p, Math.max(2, fontSize * 0.055));
  } else if (theme.wordMotion === 'glide_fill' && sungWidth > 0) {
    ctx.fillStyle = theme.accent;
    ctx.globalAlpha = 0.38 * Math.sin(p * Math.PI);
    ctx.fillRect(sungStartX, y + fontSize * 0.18, sungWidth * p, Math.max(1.5, fontSize * 0.04));
  }

  ctx.restore();
}

function drawLyricLineBlock(
  ctx: CanvasRenderingContext2D,
  line: AlignedLine,
  centerX: number,
  centerY: number,
  maxWidth: number,
  fontSize: number,
  theme: VisualThemeSpec,
  mode: 'active' | 'prev' | 'next',
  activeTokenIndex: number | null,
  tokenProgress: number,
  alpha: number,
  align: 'center' | 'left' | 'right' = 'center',
  displayMode: BilingualDisplayMode = 'original',
) {
  if (alpha <= 0.01 || line.isBlank || line.isDirective) return;

  const translationText = line.translation?.trim() || '';
  const hasTranslation = translationText.length > 0;
  const translationOnly = displayMode === 'translation' && hasTranslation;
  const showSubTranslation =
    displayMode === 'bilingual' && mode === 'active' && hasTranslation;

  const visibleTokens = line.tokens.filter((t) => !t.isDirectiveToken);
  if (!translationOnly && visibleTokens.length === 0) return;

  const fontWeight =
    mode === 'active'
      ? theme.layoutMode === 'staggered_kinetic'
        ? 800
        : 600
      : 500;

  ctx.save();
  ctx.textBaseline = 'alphabetic';
  ctx.globalAlpha = clamp(alpha, 0, 1);

  if (translationOnly) {
    const transTokens = tokenizeLine(translationText).map((t) => ({
      ...t,
      start: line.start,
      end: line.end,
    }));
    const measurer = createCanvasTextMeasurer(ctx, fontWeight, theme.fontLyric);
    const transLayout = layoutLyricBlock({
      tokens: transTokens,
      maxWidth,
      baseFontSize: fontSize,
      lineHeightMultiplier: 1.38,
      measureText: measurer,
    });
    const effFontSize = transLayout.fontSize;
    ctx.font = `${fontWeight} ${effFontSize}px ${theme.fontLyric}`;
    let cursorY = centerY - transLayout.totalHeight / 2 + effFontSize * 0.85;

    for (const row of transLayout.rows) {
      let cursorX = centerX - row.totalWidth / 2;
      if (align === 'left') cursorX = centerX - maxWidth / 2;
      if (align === 'right') cursorX = centerX + maxWidth / 2 - row.totalWidth;

      ctx.fillStyle = mode === 'active' ? theme.inkActive : theme.inkSecondary;
      for (const metric of row.tokenMetrics) {
        ctx.fillText(metric.token.raw, cursorX, cursorY);
        cursorX += metric.fullWidth;
      }
      cursorY += transLayout.rowHeight;
    }

    ctx.restore();
    return;
  }

  const origMeasurer = createCanvasTextMeasurer(ctx, fontWeight, theme.fontLyric);
  const origLayout = layoutLyricBlock({
    tokens: visibleTokens,
    maxWidth,
    baseFontSize: fontSize,
    lineHeightMultiplier: 1.38,
    measureText: origMeasurer,
  });
  const effectiveOrigFontSize = origLayout.fontSize;
  const origFont = `${fontWeight} ${effectiveOrigFontSize}px ${theme.fontLyric}`;

  const subBaseFontSize = Math.round(effectiveOrigFontSize * 0.58);
  const subMeasurer = createCanvasTextMeasurer(ctx, 500, theme.fontLyric);
  const subLayout = showSubTranslation
    ? layoutLyricBlock({
        tokens: tokenizeLine(translationText).map((t) => ({ ...t, start: line.start, end: line.end })),
        maxWidth,
        baseFontSize: subBaseFontSize,
        lineHeightMultiplier: 1.34,
        measureText: subMeasurer,
      })
    : null;

  const subGap = Math.round(effectiveOrigFontSize * 0.16);
  const subBlockHeight =
    subLayout && subLayout.rows.length > 0 ? subGap + subLayout.totalHeight : 0;

  const totalBlockHeight = origLayout.totalHeight + subBlockHeight;
  let cursorY = centerY - totalBlockHeight / 2 + effectiveOrigFontSize * 0.85;

  ctx.font = origFont;
  for (const row of origLayout.rows) {
    let cursorX = centerX - row.totalWidth / 2;
    if (align === 'left') cursorX = centerX - maxWidth / 2;
    if (align === 'right') cursorX = centerX + maxWidth / 2 - row.totalWidth;

    for (const metric of row.tokenMetrics) {
      if (mode === 'active') {
        let tokState: 'past' | 'active' | 'future' = 'future';
        if (activeTokenIndex !== null) {
          if (metric.token.tokenIndex < activeTokenIndex) tokState = 'past';
          else if (metric.token.tokenIndex === activeTokenIndex) tokState = 'active';
          else tokState = 'future';
        }
        drawActiveToken(
          ctx,
          metric,
          cursorX,
          cursorY,
          effectiveOrigFontSize,
          theme,
          tokState,
          tokState === 'active' ? tokenProgress : tokState === 'past' ? 1 : 0,
        );
      } else {
        ctx.fillStyle = theme.inkSecondary;
        ctx.fillText(metric.token.raw, cursorX, cursorY);
      }
      cursorX += metric.fullWidth;
    }
    cursorY += origLayout.rowHeight;
  }

  if (subLayout && subLayout.rows.length > 0) {
    ctx.font = `500 ${subLayout.fontSize}px ${theme.fontLyric}`;
    ctx.fillStyle = theme.inkPast;
    ctx.globalAlpha = clamp(alpha * 0.78, 0, 1);
    let subY = cursorY - effectiveOrigFontSize * 0.85 + subGap + subLayout.fontSize * 0.85;

    for (const row of subLayout.rows) {
      let cursorX = centerX - row.totalWidth / 2;
      if (align === 'left') cursorX = centerX - maxWidth / 2;
      if (align === 'right') cursorX = centerX + maxWidth / 2 - row.totalWidth;
      for (const metric of row.tokenMetrics) {
        ctx.fillText(metric.token.raw, cursorX, subY);
        cursorX += metric.fullWidth;
      }
      subY += subLayout.rowHeight;
    }
  }

  ctx.restore();
}

function measureLyricLineBlockHeight(
  ctx: CanvasRenderingContext2D,
  line: AlignedLine | undefined,
  maxWidth: number,
  fontSize: number,
  theme: VisualThemeSpec,
  mode: 'active' | 'prev' | 'next',
  displayMode: BilingualDisplayMode = 'original',
): number {
  if (!line || line.isBlank || line.isDirective) return 0;

  const translationText = line.translation?.trim() || '';
  const hasTranslation = translationText.length > 0;
  const translationOnly = displayMode === 'translation' && hasTranslation;
  const showSubTranslation =
    displayMode === 'bilingual' && mode === 'active' && hasTranslation;

  const fontWeight =
    mode === 'active'
      ? theme.layoutMode === 'staggered_kinetic'
        ? 800
        : 600
      : 500;

  ctx.save();
  if (translationOnly) {
    const measurer = createCanvasTextMeasurer(ctx, fontWeight, theme.fontLyric);
    const transLayout = layoutLyricBlock({
      tokens: tokenizeLine(translationText).map((t) => ({ ...t, start: line.start, end: line.end })),
      maxWidth,
      baseFontSize: fontSize,
      lineHeightMultiplier: 1.38,
      measureText: measurer,
    });
    ctx.restore();
    return transLayout.totalHeight;
  }

  const visibleTokens = line.tokens.filter((t) => !t.isDirectiveToken);
  if (visibleTokens.length === 0) {
    ctx.restore();
    return 0;
  }

  const origMeasurer = createCanvasTextMeasurer(ctx, fontWeight, theme.fontLyric);
  const origLayout = layoutLyricBlock({
    tokens: visibleTokens,
    maxWidth,
    baseFontSize: fontSize,
    lineHeightMultiplier: 1.38,
    measureText: origMeasurer,
  });
  let totalH = origLayout.totalHeight;

  if (showSubTranslation) {
    const subBaseFontSize = Math.round(origLayout.fontSize * 0.58);
    const subMeasurer = createCanvasTextMeasurer(ctx, 500, theme.fontLyric);
    const subLayout = layoutLyricBlock({
      tokens: tokenizeLine(translationText).map((t) => ({ ...t, start: line.start, end: line.end })),
      maxWidth,
      baseFontSize: subBaseFontSize,
      lineHeightMultiplier: 1.34,
      measureText: subMeasurer,
    });
    if (subLayout.rows.length > 0) {
      totalH += Math.round(origLayout.fontSize * 0.16) + subLayout.totalHeight;
    }
  }

  ctx.restore();
  return totalH;
}

export function renderLyricVideoFrame({
  ctx,
  width,
  height,
  project,
  currentTime,
  audioEnergy,
  peaks,
  backgroundImage,
  backgroundImages,
  backgroundVideoFrames,
  backgroundVideoPosters,
  backgroundVideoFrame,
  backgroundVideoCover,
}: RenderFrameParams): void {
  const baseTheme = getVisualTheme(project.analysis?.directionId);
  const customBg = project.customBackground;
  let theme = baseTheme;

  const unit = Math.min(width, height) / 720;
  const isPortrait = height > width;

  if (customBg?.type === 'solid') {
    theme = applySolidBackgroundContrast(baseTheme, customBg.color);
    ctx.fillStyle = customBg.color;
    ctx.fillRect(0, 0, width, height);
    drawWaveformAndGrain(
      ctx,
      width,
      height,
      theme,
      currentTime,
      audioEnergy,
      peaks,
      project.duration,
    );
  } else if (customBg?.type === 'video') {
    // 视频背景：与图片背景同一套字色、构图与遮罩，只是图层内容换成当前视频帧
    theme = {
      ...baseTheme,
      isLight: false,
      inkActive: '#F7F4EC',
      inkPast: 'rgba(247, 244, 236, 0.90)',
      inkFuture: 'rgba(247, 244, 236, 0.30)',
      inkSecondary: 'rgba(247, 244, 236, 0.56)',
    };
    // 播放列表：这一刻该画第几条只由歌曲时间决定（预览、分享页、导出因此一致），条与条之间硬切
    const videoItems = getBackgroundVideos(customBg);
    const videoIndex =
      mapSongTimeToVideoPlaylist(
        currentTime,
        videoItems.map((item) => item.duration),
      )?.index ?? 0;
    const liveSource = backgroundVideoFrames ? backgroundVideoFrames[videoIndex] : backgroundVideoFrame;
    const posterSource = backgroundVideoPosters ? backgroundVideoPosters[videoIndex] : backgroundImage;
    const liveFrame = liveSource && isImageSourceReady(liveSource) ? liveSource : null;
    const poster = posterSource && isImageSourceReady(posterSource) ? posterSource : null;
    // 未播放（歌曲时间在开头）：画用户选定的封面帧。构图、遮罩与虚化与视频帧完全相同
    const cover =
      backgroundVideoCover && isVideoCoverMoment(currentTime) && isImageSourceReady(backgroundVideoCover)
        ? backgroundVideoCover
        : null;
    const frame = cover ?? liveFrame ?? poster;
    drawImageBackground(
      ctx,
      width,
      height,
      frame ? [frame] : [],
      // 每一条用自己的画面裁切与构图（焦点 / 填充方式）；遮罩与虚化整个背景共用
      [resolveImageFraming(videoItems[videoIndex])],
      0,
      undefined,
      undefined,
      customBg.scrimOpacity,
      customBg.blurPx,
      Boolean(liveFrame) && !cover,
    );
    drawWaveformAndGrain(
      ctx,
      width,
      height,
      theme,
      currentTime,
      audioEnergy,
      peaks,
      project.duration,
    );
  } else if (customBg?.type === 'image') {
    theme = {
      ...baseTheme,
      isLight: false,
      inkActive: '#F7F4EC',
      inkPast: 'rgba(247, 244, 236, 0.90)',
      inkFuture: 'rgba(247, 244, 236, 0.30)',
      inkSecondary: 'rgba(247, 244, 236, 0.56)',
    };
    const resolvedImages =
      backgroundImages && backgroundImages.length > 0
        ? backgroundImages
        : backgroundImage
          ? [backgroundImage]
          : [];
    const imageItems = normalizeBackgroundImages(customBg);
    const framings = resolvedImages.map((_, i) => resolveImageFraming(imageItems[i]));
    drawImageBackground(
      ctx,
      width,
      height,
      resolvedImages,
      framings,
      currentTime,
      customBg.intervalSec,
      customBg.transitionSeed,
      customBg.scrimOpacity,
      customBg.blurPx,
    );
    drawWaveformAndGrain(
      ctx,
      width,
      height,
      theme,
      currentTime,
      audioEnergy,
      peaks,
      project.duration,
    );
  } else {
    drawAmbientBackground(
      ctx,
      width,
      height,
      theme,
      currentTime,
      audioEnergy,
      peaks,
      project.duration,
    );
  }

  // 用户选的歌词颜色：背景画完之后才套用，只换文字墨色（歌词、歌名、情绪标签），
  // 背景、声波条与强调色不受影响。没选过时 theme 原样不变。
  theme = applyLyricColor(theme, project.lyricColor);

  // Subtle editorial top header whisper (song title + artist) & optional auto-lyrics disclaimer
  ctx.save();
  const topPad = theme.letterbox ? height * 0.11 : 38 * unit;
  const sidePad = 48 * unit;
  const isAutoLyrics = project.lyricsSource === 'auto';
  const disclaimerText = '歌词仅供参考';
  let leftMaxWidth = width - sidePad * 2;

  if (isAutoLyrics) {
    ctx.save();
    ctx.font = `500 ${13 * unit}px ${theme.fontDisplay}`;
    const textWidth = ctx.measureText(disclaimerText).width;
    const padX = 11 * unit;
    const pillW = textWidth + padX * 2;
    const pillH = 24 * unit;
    const pillX = width - sidePad - pillW;
    const pillY = topPad - 17 * unit;
    leftMaxWidth = Math.max(80 * unit, pillX - sidePad - 16 * unit);

    ctx.fillStyle = theme.isLight ? 'rgba(20, 20, 24, 0.08)' : 'rgba(255, 255, 255, 0.10)';
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 999);
    ctx.fill();

    ctx.strokeStyle = theme.isLight ? 'rgba(20, 20, 24, 0.16)' : 'rgba(255, 255, 255, 0.18)';
    ctx.lineWidth = Math.max(1, unit);
    ctx.stroke();

    ctx.fillStyle = theme.inkSecondary;
    ctx.globalAlpha = 0.92;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(disclaimerText, pillX + pillW / 2, pillY + pillH / 2 + 0.5 * unit);
    ctx.restore();
  }

  // 标题跟随双语显示模式：双语 = 原文 + 译文（小一号），仅原文 / 仅译文各显示一种（无译文回退原文）
  const displayMode = resolveBilingualDisplayMode(
    project.bilingualDisplayMode,
    project.lines,
    getEffectiveTitleTranslation(project.title, project.titleTranslation),
  );
  const titleDisplay = resolveTitleDisplay(project.title, project.titleTranslation, displayMode);

  const headerFont = `500 ${15 * unit}px ${theme.fontDisplay}`;
  ctx.font = headerFont;
  ctx.fillStyle = theme.inkSecondary;
  ctx.globalAlpha = 0.72;
  if (!titleDisplay.secondary) {
    const headerLabel = project.artist
      ? `${titleDisplay.primary}  ·  ${project.artist}`
      : titleDisplay.primary;
    ctx.fillText(headerLabel, sidePad, topPad, leftMaxWidth);
  } else {
    // 「原文 / 译文  ·  歌手」同一行；译文小一号。超宽时各段按同一比例横向压缩（与单语标题的 maxWidth 行为一致）
    const segments: Array<{ text: string; font: string }> = [
      { text: `${titleDisplay.primary} / `, font: headerFont },
      { text: titleDisplay.secondary, font: `400 ${13 * unit}px ${theme.fontDisplay}` },
    ];
    if (project.artist) {
      segments.push({ text: `  ·  ${project.artist}`, font: headerFont });
    }
    const widths = segments.map((seg) => {
      ctx.font = seg.font;
      return ctx.measureText(seg.text).width;
    });
    const totalWidth = widths.reduce((acc, w) => acc + w, 0);
    const squeeze = totalWidth > leftMaxWidth && totalWidth > 0 ? leftMaxWidth / totalWidth : 1;
    let headerX = sidePad;
    segments.forEach((seg, i) => {
      const segWidth = widths[i] * squeeze;
      ctx.font = seg.font;
      if (squeeze < 1) {
        ctx.fillText(seg.text, headerX, topPad, segWidth);
      } else {
        ctx.fillText(seg.text, headerX, topPad);
      }
      headerX += segWidth;
    });
  }
  ctx.restore();

  const state = getActiveLyricState(project.lines, currentTime, project.timingOffset);
  const lyricPosition = normalizeLyricPosition(project.lyricPosition);
  const metrics = computeLyricFontMetrics({
    width,
    height,
    position: lyricPosition,
    fontScale: theme.fontScale,
  });

  // Instrumental intro / interlude / outro scene
  if (state.isInstrumentalGap && state.activeLineIndex === null) {
    ctx.save();
    const centerX = width / 2;
    const approachFade =
      state.nextEntryIn > 0 && state.nextEntryIn < 0.7 ? clamp(state.nextEntryIn / 0.7, 0.15, 1) : 1;

    // 片头 / 间奏 / 片尾大标题。双语时译文作为副行紧跟在原文下方（小一号，与歌词双语排版一致）；
    // 标题与呼吸圆环整体上移一个副行的高度，主题小字（情绪标签 / 开唱倒计时）位置保持不变，
    // 因此「原文 + 译文」是一组，主题小字仍是单独一行，两者不会混在一起。
    // 整张卡片可隐藏（showTitleCard）、可上 / 中 / 下移动（titleCardPosition）：排版集中在
    // computeTitleCardLayout，缺省值（显示、居中）下各元素位置与改动前逐项相同。
    const showTitleCard = project.showTitleCard !== false;
    const titleCardPosition = normalizeTitleCardPosition(project.titleCardPosition);
    const subTitleText = titleDisplay.secondary;
    const card = computeTitleCardLayout({
      width,
      height,
      position: titleCardPosition,
      letterbox: theme.letterbox,
      hasSubTitle: Boolean(subTitleText),
    });

    if (showTitleCard) {
      // Breathing kinetic pulse ring neatly positioned above title (never colliding with text)
      const ringY = card.ringY;
      const ringRadius = (20 + audioEnergy * 8 + Math.sin(currentTime * 2) * 2) * unit;
      ctx.globalAlpha = approachFade;

      ctx.beginPath();
      ctx.arc(centerX, ringY, ringRadius, 0, Math.PI * 2);
      ctx.strokeStyle = theme.accentSoft;
      ctx.lineWidth = 2 * unit;
      ctx.stroke();

      // Countdown entry arc in final 3.5 seconds before next lyric
      if (state.nextEntryIn > 0 && state.nextEntryIn <= 3.5) {
        const arcProgress = clamp(1 - state.nextEntryIn / 3.5, 0, 1);
        ctx.beginPath();
        ctx.arc(
          centerX,
          ringY,
          ringRadius,
          -Math.PI / 2,
          -Math.PI / 2 + arcProgress * Math.PI * 2,
        );
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = 2.5 * unit;
        ctx.stroke();
      }

      // Center title
      ctx.font = `700 ${card.titleFontPx}px ${theme.fontDisplay}`;
      ctx.fillStyle = theme.inkActive;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(titleDisplay.primary, centerX, card.titleY);

      if (subTitleText) {
        ctx.save();
        ctx.font = `500 ${card.subTitleFontPx}px ${theme.fontDisplay}`;
        ctx.fillStyle = theme.inkPast;
        ctx.globalAlpha = approachFade * 0.78;
        ctx.fillText(subTitleText, centerX, card.subTitleY, width - sidePad * 2);
        ctx.restore();
      }

      // 主题小字：最后 3.5 秒是开唱倒计时，其余时间是情绪标签（可手动编辑；关掉或清空则这一行留空）
      ctx.font = `400 ${card.subCopyFontPx}px ${theme.fontDisplay}`;
      ctx.fillStyle = theme.inkSecondary;
      const subCopy =
        state.nextEntryIn > 0 && state.nextEntryIn <= 3.5
          ? `即将开唱 · ${Math.ceil(state.nextEntryIn)}`
          : resolveMoodLabel(project, '纯音乐间奏');
      if (subCopy) {
        ctx.fillText(subCopy, centerX, card.subCopyY);
      }
    }
    ctx.globalAlpha = 1;

    // Preview upcoming line gliding smoothly toward its configured position in the final 2.5s
    if (state.nextLineIndex !== null && state.nextEntryIn > 0 && state.nextEntryIn <= 2.5) {
      const nextLine = project.lines.find((l) => l.lineIndex === state.nextLineIndex);
      if (nextLine) {
        ctx.textAlign = 'start';
        ctx.textBaseline = 'alphabetic';
        const approach = clamp(1 - state.nextEntryIn / 2.5, 0, 1);
        const fadeIn = 0.25 + easeOutCubic(approach) * 0.45;
        const previewFontSize =
          lyricPosition === 'center' ? Math.round(28 * unit) : metrics.secondaryFontSize;
        const previewH = measureLyricLineBlockHeight(
          ctx,
          nextLine,
          metrics.maxTextWidth,
          previewFontSize,
          theme,
          'next',
          displayMode,
        );
        const previewLayout = computeLyricStageLayout({
          width,
          height,
          position: lyricPosition,
          letterbox: theme.letterbox,
          fontScale: theme.fontScale,
          hasPrevLine: false,
          hasNextLine: false,
          prevHeight: 0,
          activeHeight: previewH,
          nextHeight: 0,
          entryEase: 1,
        });
        let previewY =
          lyricPosition === 'center'
            ? height * (0.69 - approach * 0.08)
            : previewLayout.activeCenterY;
        // 歌名卡移到上 / 下档后可能压到下一句预告：重叠时把预告固定放到卡片靠画面中间的一侧。
        // 居中档（缺省）不做避让，预告位置与改动前相同。
        if (showTitleCard && titleCardPosition !== 'center') {
          const sweepCenterTop = lyricPosition === 'center' ? height * 0.61 : previewY;
          const sweepCenterBottom = lyricPosition === 'center' ? height * 0.69 : previewY;
          const clearY = placePreviewClearOfTitleCard({
            sweepTop: sweepCenterTop - previewH / 2,
            sweepBottom: sweepCenterBottom + previewH / 2,
            blockHeight: previewH,
            card,
            frameHeight: height,
            safeTop: previewLayout.safeTop,
            safeBottom: previewLayout.safeBottom,
            gap: 14 * unit,
          });
          if (clearY !== null) previewY = clearY;
        }
        drawLyricLineBlock(
          ctx,
          nextLine,
          previewLayout.anchorCenterX,
          previewY,
          previewLayout.maxTextWidth,
          previewFontSize,
          theme,
          'next',
          null,
          0,
          fadeIn,
          previewLayout.align,
          displayMode,
        );
      }
    }

    ctx.restore();
    return;
  }

  // Active Lyric Stage (prev line + focal active line + next line preview)
  const activeLine = project.lines.find((l) => l.lineIndex === state.activeLineIndex);
  const prevLine =
    state.prevLineIndex !== null
      ? project.lines.find((l) => l.lineIndex === state.prevLineIndex)
      : undefined;
  const nextLine =
    state.nextLineIndex !== null
      ? project.lines.find((l) => l.lineIndex === state.nextLineIndex)
      : undefined;

  const staggeredSide: 'left' | 'right' | undefined =
    lyricPosition === 'center' && theme.layoutMode === 'staggered_kinetic' && activeLine
      ? activeLine.lineIndex % 2 === 0
        ? 'left'
        : 'right'
      : undefined;

  const entryEase = easeOutCubic(Math.min(1, state.lineProgress * 5));

  const prevHeight = measureLyricLineBlockHeight(
    ctx,
    prevLine,
    metrics.maxTextWidth,
    metrics.secondaryFontSize,
    theme,
    'prev',
    displayMode,
  );
  const activeHeight = measureLyricLineBlockHeight(
    ctx,
    activeLine,
    metrics.maxTextWidth,
    metrics.activeFontSize,
    theme,
    'active',
    displayMode,
  );
  const nextHeight = measureLyricLineBlockHeight(
    ctx,
    nextLine,
    metrics.maxTextWidth,
    metrics.secondaryFontSize,
    theme,
    'next',
    displayMode,
  );

  const stageLayout = computeLyricStageLayout({
    width,
    height,
    position: lyricPosition,
    letterbox: theme.letterbox,
    fontScale: theme.fontScale,
    staggeredSide,
    hasPrevLine: Boolean(prevLine && prevHeight > 0),
    hasNextLine: Boolean(nextLine && nextHeight > 0),
    prevHeight,
    activeHeight,
    nextHeight,
    entryEase,
  });

  if (prevLine) {
    drawLyricLineBlock(
      ctx,
      prevLine,
      stageLayout.anchorCenterX,
      stageLayout.prevCenterY,
      stageLayout.maxTextWidth,
      metrics.secondaryFontSize,
      theme,
      'prev',
      null,
      1,
      0.34 * (1 - entryEase * 0.45),
      stageLayout.align,
      displayMode,
    );
  }

  if (activeLine) {
    drawLyricLineBlock(
      ctx,
      activeLine,
      stageLayout.anchorCenterX,
      stageLayout.activeCenterY,
      stageLayout.maxTextWidth,
      metrics.activeFontSize,
      theme,
      'active',
      state.activeTokenIndex,
      state.tokenProgress,
      1,
      stageLayout.align,
      displayMode,
    );
  }

  if (nextLine) {
    drawLyricLineBlock(
      ctx,
      nextLine,
      stageLayout.anchorCenterX,
      stageLayout.nextCenterY,
      stageLayout.maxTextWidth,
      metrics.secondaryFontSize,
      theme,
      'next',
      null,
      0,
      0.42,
      stageLayout.align,
      displayMode,
    );
  }
}
