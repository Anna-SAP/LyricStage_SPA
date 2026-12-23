import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { ArrowLeft, ArrowRight, Crosshair, RotateCcw } from 'lucide-react';
import {
  CROP_WARNING_THRESHOLD,
  estimateCoverCropFraction,
  getFramedImagePlacement,
  getFrameSizeForAspect,
  getVisibleImageRegion,
  resolveImageFraming,
  type FrameAspect,
  type ResolvedImageFraming,
} from '../core/backgroundFraming';
import { getImageNavState, stepImageIndex, type ImageNavDirection } from '../core/backgroundImageNav';
import { getCroppedSize } from '../core/sourceCrop';
import { renderBackgroundImagePreview } from '../renderer/lyricVideoRenderer';
import type { BackgroundFitMode, BackgroundImageItem, SourceCropRect } from '../types/lyricVideo';

export type FramingPatch = Partial<Pick<BackgroundImageItem, 'focalX' | 'focalY' | 'fit'>>;

/** 构图面板里的一项：视频可以带画面裁切，焦点与填充方式都作用在保留的那一块上 */
type FramingEditorItem = BackgroundImageItem & { crop?: SourceCropRect };

/**
 * 带画面裁切的缩略图 / 焦点面板用：把整张图摆到画框里该在的位置，并剪掉保留区域以外的部分。
 * 画框需要 relative + overflow-hidden。
 */
export function getFramedImageStyle(
  framing: ResolvedImageFraming,
  source: { width: number; height: number },
  frame: { width: number; height: number },
): CSSProperties {
  const place = getFramedImagePlacement(source.width, source.height, frame.width, frame.height, framing);
  const pct = (v: number) => `${v * 100}%`;
  const { crop } = framing;
  return {
    position: 'absolute',
    left: pct(place.x),
    top: pct(place.y),
    width: pct(place.width),
    height: pct(place.height),
    maxWidth: 'none',
    maxHeight: 'none',
    clipPath: crop
      ? `inset(${pct(crop.y)} ${pct(1 - crop.x - crop.width)} ${pct(1 - crop.y - crop.height)} ${pct(crop.x)})`
      : undefined,
  };
}

export const FIT_MODE_OPTIONS: ReadonlyArray<{ id: BackgroundFitMode; label: string; hint: string }> = [
  { id: 'cover', label: '裁切铺满', hint: '按焦点裁切并铺满画面' },
  { id: 'contain_blur', label: '模糊填充', hint: '完整显示整张图，留边用同一张图放大模糊压暗填充' },
  { id: 'contain_solid', label: '纯色留边', hint: '完整显示整张图，留边为深色' },
];

/** 视频背景用同一个构图面板（画的是视频的封面帧），只有说明文字不同 */
const VIDEO_FIT_HINTS: Readonly<Record<BackgroundFitMode, string>> = {
  cover: '按焦点裁切并铺满画面',
  contain_blur: '完整显示整个视频画面，留边用同一画面放大模糊压暗填充',
  contain_solid: '完整显示整个视频画面，留边为深色',
};

const ASPECTS: ReadonlyArray<{ aspect: FrameAspect; label: string; cssWidth: number }> = [
  { aspect: '9:16', label: '9:16 竖屏', cssWidth: 117 },
  { aspect: '16:9', label: '16:9 横屏', cssWidth: 256 },
];

function roundFocal(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
}

/**
 * 解码当前这一张图给两个画幅预览用。切到另一张时编辑器不重新挂载（导航按钮要留住键盘焦点），
 * 所以这里按 URL 对账：新图解码完成前返回 null，不会把上一张图配上这一张的构图画出来。
 */
function useDecodedImage(url: string): HTMLImageElement | null {
  const [loaded, setLoaded] = useState<{ url: string; image: HTMLImageElement } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      if (!cancelled) setLoaded({ url, image });
    };
    image.src = url;
    return () => {
      cancelled = true;
    };
  }, [url]);

  return loaded && loaded.url === url ? loaded.image : null;
}

const NAV_BUTTON_CLASS =
  'inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/10 bg-[#111114] px-4 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 hover:text-white cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#E04F33] aria-disabled:cursor-default aria-disabled:opacity-35 aria-disabled:hover:bg-[#111114] aria-disabled:hover:text-[#D4D4D8] sm:min-h-8 sm:px-3';

function FramePreview({
  aspect,
  label,
  cssWidth,
  image,
  item,
  scrimOpacity,
  blurPx,
}: {
  aspect: FrameAspect;
  label: string;
  cssWidth: number;
  image: HTMLImageElement | null;
  item: FramingEditorItem;
  scrimOpacity: number;
  blurPx: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frame = getFrameSizeForAspect(aspect);
  const cssHeight = Math.round((cssWidth * frame.height) / frame.width);
  const framing = resolveImageFraming(item);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderBackgroundImagePreview({
      ctx,
      width: cssWidth,
      height: cssHeight,
      image,
      item: framing,
      scrimOpacity,
      // 虚化半径按导出分辨率换算，小预览里看到的程度与成片一致
      blurPx: (blurPx * cssWidth) / frame.width,
    });
  }, [
    image,
    framing.focalX,
    framing.focalY,
    framing.fit,
    framing.crop?.x,
    framing.crop?.y,
    framing.crop?.width,
    framing.crop?.height,
    scrimOpacity,
    blurPx,
    cssWidth,
    cssHeight,
    frame.width,
  ]);

  const kept = image ? getCroppedSize(image.naturalWidth, image.naturalHeight, framing.crop) : null;
  const crop =
    kept && framing.fit === 'cover'
      ? estimateCoverCropFraction(kept.width, kept.height, frame.width, frame.height)
      : 0;
  const heavy = crop > CROP_WARNING_THRESHOLD;

  return (
    <figure className="flex flex-col items-center gap-1.5">
      <canvas
        ref={canvasRef}
        data-testid={`bg-framing-preview-${aspect === '9:16' ? 'portrait' : 'landscape'}`}
        aria-label={`${label}背景预览`}
        style={{ width: cssWidth, height: cssHeight }}
        className="rounded-md border border-white/10 bg-[#09090B]"
      />
      <figcaption className={`text-[11px] tabular-nums ${heavy ? 'text-amber-300' : 'text-[#A1A1AA]'}`}>
        {label}
        {' · '}
        {framing.fit !== 'cover'
          ? '完整显示'
          : crop < 0.005
            ? framing.crop
              ? '正好铺满'
              : '无裁切'
            : `${framing.crop ? '再裁掉' : '裁掉'} ${Math.round(crop * 100)}%`}
      </figcaption>
    </figure>
  );
}

export function BackgroundFramingEditor({
  kind = 'image',
  item,
  index,
  imageCount,
  scrimOpacity,
  blurPx,
  onCommit,
  onApplyFitToAll,
  onNavigate,
}: {
  /** image：背景图（缺省）；video：视频背景播放列表里的一条，item.dataUrl 是它的首帧小图 */
  kind?: 'image' | 'video';
  item: FramingEditorItem;
  index: number;
  imageCount: number;
  scrimOpacity: number;
  blurPx: number;
  /** 修改当前这一张（或这个视频）的焦点 / 填充方式 */
  onCommit: (patch: FramingPatch) => void;
  /** 把填充方式应用到全部图片 / 全部视频（多于一项时才有） */
  onApplyFitToAll?: (fit: BackgroundFitMode) => void;
  /** 切到第 nextIndex 张（从 0 开始）来调构图；只换当前调整对象，不改任何背景数据 */
  onNavigate?: (nextIndex: number) => void;
}) {
  const isVideo = kind === 'video';
  // 视频背景是播放列表：导航与提示里说“条”，背景图说“张”
  const unit = isVideo ? '条' : '张';
  const image = useDecodedImage(item.dataUrl);
  const padRef = useRef<HTMLDivElement | null>(null);
  const framing = resolveImageFraming(item);
  const labelName = item.fileName || (isVideo ? '背景视频' : `图片 ${index + 1}`);
  const nav = getImageNavState(index, imageCount);

  const navigate = (direction: ImageNavDirection) => {
    const target = stepImageIndex(index, imageCount, direction);
    if (target !== null) onNavigate?.(target);
  };

  const commit = onCommit;

  const setFocalFromPointer = (e: PointerEvent<HTMLDivElement>) => {
    const rect = padRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    commit({
      focalX: roundFocal((e.clientX - rect.left) / rect.width),
      focalY: roundFocal((e.clientY - rect.top) / rect.height),
    });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else if (e.key === 'Home') {
      e.preventDefault();
      commit({ focalX: 0.5, focalY: 0.5 });
      return;
    } else return;
    e.preventDefault();
    commit({ focalX: roundFocal(framing.focalX + dx), focalY: roundFocal(framing.focalY + dy) });
  };

  const isCover = framing.fit === 'cover';
  const focalText = `水平 ${Math.round(framing.focalX * 100)}%，垂直 ${Math.round(framing.focalY * 100)}%`;
  // 有画面裁切时，下面的焦点面板只显示保留的那一块：焦点与两个画幅的取景框都以它为准
  const { width: imgW, height: imgH } = getCroppedSize(
    image?.naturalWidth ?? 0,
    image?.naturalHeight ?? 0,
    framing.crop,
  );

  return (
    <section
      aria-label={`背景构图：${labelName}`}
      data-testid="bg-framing-editor"
      className="rounded-lg border border-white/10 bg-[#0A0A0C] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[#F4F2ED]">
            <Crosshair className="h-3.5 w-3.5 text-[#E04F33]" />
            <span className="truncate">
              {isVideo && imageCount <= 1 ? `构图 · ${labelName}` : `构图 · #${index + 1} ${labelName}`}
            </span>
          </h3>
          <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
            {isCover
              ? '拖动圆点标记画面主体，竖屏与横屏都会尽量让它留在画面中央'
              : framing.crop
                ? '完整显示框选保留的画面，不再裁切'
                : isVideo
                  ? '完整显示整个视频画面，不做裁切'
                  : '完整显示整张图片，不做裁切'}
          </p>
        </div>

        <div role="radiogroup" aria-label="背景填充方式" className="flex items-center rounded-lg border border-white/10 bg-[#111114] p-0.5">
          {FIT_MODE_OPTIONS.map((opt) => {
            const selected = framing.fit === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={selected}
                title={isVideo ? VIDEO_FIT_HINTS[opt.id] : opt.hint}
                onClick={() => commit({ fit: opt.id })}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  selected ? 'bg-[#E04F33] text-white' : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-4 flex flex-col gap-5 md:flex-row md:items-start">
        <div className="flex min-w-0 flex-1 flex-col items-center gap-2">
          {/* 固定高度（图片最高 14rem + 上下边框）：横图竖图来回切时，下面的「前一张 / 后一张」不会上下跳 */}
          <div className="flex min-h-[calc(14rem+2px)] w-full items-center justify-center">
            <div
              ref={padRef}
              data-testid="bg-focal-pad"
              className={`relative inline-block max-w-full overflow-hidden rounded-md border border-white/10 select-none ${
                isCover ? 'cursor-crosshair touch-none' : ''
              }`}
              // 不裁切时由图片撑开；有画面裁切时画框就是保留的那一块，图片在里面绝对定位
              style={
                framing.crop && imgW > 0 && imgH > 0
                  ? { width: `min(100%, ${(14 * imgW) / imgH}rem)`, aspectRatio: `${imgW} / ${imgH}` }
                  : undefined
              }
              onPointerDown={(e) => {
                if (!isCover || e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setFocalFromPointer(e);
              }}
              onPointerMove={(e) => {
                if (!isCover || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
                setFocalFromPointer(e);
              }}
            >
              {!framing.crop ? (
                <img
                  src={item.dataUrl}
                  alt={labelName}
                  draggable={false}
                  className="block h-auto max-h-56 w-auto max-w-full"
                />
              ) : (
                image && (
                  <img
                    src={item.dataUrl}
                    alt={labelName}
                    draggable={false}
                    style={getFramedImageStyle(
                      { ...framing, fit: 'contain_solid' },
                      { width: image.naturalWidth, height: image.naturalHeight },
                      { width: imgW, height: imgH },
                    )}
                  />
                )
              )}
              {isCover && imgW > 0 && imgH > 0 &&
                ASPECTS.map(({ aspect, label }) => {
                  const frame = getFrameSizeForAspect(aspect);
                  const r = getVisibleImageRegion(imgW, imgH, frame.width, frame.height, framing.focalX, framing.focalY);
                  if (r.width > 0.995 && r.height > 0.995) return null;
                  return (
                    <div
                      key={aspect}
                      aria-hidden="true"
                      className={`pointer-events-none absolute ${
                        aspect === '9:16' ? 'border-2 border-[#E04F33]' : 'border border-dashed border-white/80'
                      }`}
                      style={{
                        left: `${r.x * 100}%`,
                        top: `${r.y * 100}%`,
                        width: `${r.width * 100}%`,
                        height: `${r.height * 100}%`,
                      }}
                    >
                      <span
                        className={`absolute left-0.5 top-0.5 rounded px-1 text-[9px] font-mono leading-tight text-white ${
                          aspect === '9:16' ? 'bg-[#E04F33]/90' : 'bg-black/70'
                        }`}
                      >
                        {label}
                      </span>
                    </div>
                  );
                })}
              {isCover && (
                <button
                  type="button"
                  data-testid="bg-focal-handle"
                  data-arrow-keys="own"
                  aria-label={`画面焦点：${focalText}。方向键移动，Shift 加大步长，Home 回到居中`}
                  onKeyDown={handleKeyDown}
                  className="absolute h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-[#E04F33]/80 shadow-[0_0_0_2px_rgba(0,0,0,0.55)] focus:outline-none focus-visible:ring-2 focus-visible:ring-white cursor-grab"
                  style={{ left: `${framing.focalX * 100}%`, top: `${framing.focalY * 100}%` }}
                />
              )}
            </div>
          </div>

          {nav.count > 1 && (
            <nav
              aria-label={isVideo ? '切换要调整构图的视频' : '切换要调整构图的图片'}
              data-testid="bg-framing-nav"
              className="flex items-center justify-center gap-3"
            >
              {/* 到头用 aria-disabled 而不是 disabled：按钮不会丢焦点，键盘还能往回切 */}
              <button
                type="button"
                data-testid="bg-framing-prev"
                aria-disabled={!nav.canPrev}
                aria-keyshortcuts="ArrowLeft"
                title={nav.canPrev ? `前一${unit}（键盘 ←）` : `已经是第一${unit}`}
                onClick={() => navigate(-1)}
                className={NAV_BUTTON_CLASS}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>前一{unit}</span>
              </button>
              <span
                data-testid="bg-framing-counter"
                aria-live="polite"
                aria-label={`第 ${nav.position} ${unit}，共 ${nav.count} ${unit}`}
                className="min-w-[4.5rem] text-center font-mono text-xs tabular-nums text-[#F4F2ED]"
              >
                #{nav.position} / {nav.count}
              </span>
              <button
                type="button"
                data-testid="bg-framing-next"
                aria-disabled={!nav.canNext}
                aria-keyshortcuts="ArrowRight"
                title={nav.canNext ? `后一${unit}（键盘 →）` : `已经是最后一${unit}`}
                onClick={() => navigate(1)}
                className={NAV_BUTTON_CLASS}
              >
                <span>后一{unit}</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </nav>
          )}

          <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] text-[#A1A1AA]">
            {isCover && <span className="tabular-nums">焦点：{focalText}</span>}
            {isCover && (framing.focalX !== 0.5 || framing.focalY !== 0.5) && (
              <button
                type="button"
                onClick={() => commit({ focalX: 0.5, focalY: 0.5 })}
                className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-0.5 text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                <span>焦点回到居中</span>
              </button>
            )}
            {imageCount > 1 && onApplyFitToAll && (
              <button
                type="button"
                onClick={() => onApplyFitToAll(framing.fit)}
                className="rounded border border-white/10 px-2 py-0.5 text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
              >
                “{FIT_MODE_OPTIONS.find((o) => o.id === framing.fit)?.label}”应用到全部 {imageCount} {unit}
              </button>
            )}
          </div>
        </div>

        <div className="flex items-end justify-center gap-4">
          {ASPECTS.map(({ aspect, label, cssWidth }) => (
            <FramePreview
              key={aspect}
              aspect={aspect}
              label={label}
              cssWidth={cssWidth}
              image={image}
              item={item}
              scrimOpacity={scrimOpacity}
              blurPx={blurPx}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
