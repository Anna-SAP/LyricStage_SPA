import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Crop } from 'lucide-react';
import { formatVideoDuration, readVideoCover } from '../core/backgroundVideo';
import {
  applySourceCrop,
  drawSourceCrop,
  fitSourceCropToRatio,
  FULL_SOURCE_CROP,
  getEffectiveSourceCrop,
  getNormalizedCropRatio,
  moveSourceCrop,
  readSourceCrop,
  resizeSourceCrop,
  type CropHandle,
} from '../core/sourceCrop';
import type { BackgroundVideoItem, SourceCropRect } from '../types/lyricVideo';

/** 换保留区域时焦点跟着换算（仍指着同一个主体），所以三个字段一起提交 */
export type VideoCropPatch = Pick<BackgroundVideoItem, 'crop' | 'focalX' | 'focalY'>;

interface VideoCropEditorProps {
  /** 播放列表里正在编辑的那一条 */
  video: BackgroundVideoItem;
  index: number;
  count: number;
  /** 浏览器里这份视频的地址；没有时用首帧小图 */
  src: string | null;
  onCommit: (patch: VideoCropPatch) => void;
  /** 把同一个框应用到全部视频（多于一条时才有意义） */
  onApplyToAll: (crop: SourceCropRect | null) => void;
}

type CropRatioId = 'free' | '16:9' | '9:16';

const RATIO_OPTIONS: ReadonlyArray<{ id: CropRatioId; label: string; hint: string; aspect: number | null }> = [
  { id: 'free', label: '自由', hint: '宽高随意框选', aspect: null },
  { id: '16:9', label: '16:9', hint: '锁定 16:9：横屏画幅正好铺满，不会再裁', aspect: 16 / 9 },
  { id: '9:16', label: '9:16', hint: '锁定 9:16：竖屏画幅正好铺满，不会再裁', aspect: 9 / 16 },
];

const EDGES: ReadonlyArray<{ handle: CropHandle; className: string }> = [
  { handle: { x: 0, y: -1 }, className: '-top-2 left-0 h-4 w-full cursor-ns-resize' },
  { handle: { x: 0, y: 1 }, className: '-bottom-2 left-0 h-4 w-full cursor-ns-resize' },
  { handle: { x: -1, y: 0 }, className: '-left-2 top-0 h-full w-4 cursor-ew-resize' },
  { handle: { x: 1, y: 0 }, className: '-right-2 top-0 h-full w-4 cursor-ew-resize' },
];

const CORNERS: ReadonlyArray<{ handle: CropHandle; label: string; className: string }> = [
  { handle: { x: -1, y: -1 }, label: '左上角', className: '-left-3 -top-3 cursor-nwse-resize' },
  { handle: { x: 1, y: -1 }, label: '右上角', className: '-right-3 -top-3 cursor-nesw-resize' },
  { handle: { x: -1, y: 1 }, label: '左下角', className: '-bottom-3 -left-3 cursor-nesw-resize' },
  { handle: { x: 1, y: 1 }, label: '右下角', className: '-bottom-3 -right-3 cursor-nwse-resize' },
];

interface Gesture {
  kind: 'move' | 'draw' | CropHandle;
  /** 手势开始时的视频设置：每一步都从它算起，焦点换算不会随拖动累积误差 */
  start: BackgroundVideoItem;
  x: number;
  y: number;
}

/**
 * 画面裁切：在原视频画面上框出要保留的矩形，框外的内容（标题、水印等）被丢弃，
 * 保留的部分再交给下面的「构图」铺进两种画幅。算法都在 core/sourceCrop.ts。
 */
export function VideoCropEditor({ video, index, count, src, onCommit, onApplyToAll }: VideoCropEditorProps) {
  const crop = readSourceCrop(video.crop);
  const effective = getEffectiveSourceCrop(video.crop);
  const [ratioId, setRatioId] = useState<CropRatioId>('free');
  const padRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  /** 切回「完整画面」时记住框，再切过来还在（方便对比前后效果） */
  const lastCropRef = useRef<SourceCropRect | null>(null);
  /** 点比例按钮之前的框：来回换比例都从它算起，框不会越换越小；手动改过框就作废 */
  const ratioBaseRef = useRef<SourceCropRect | null>(null);

  // 底图显示视频的哪一刻：默认与封面 / 首帧小图同一处，不随项目保存
  const maxTime = Math.max(0, Math.floor((video.duration - 0.05) * 100) / 100);
  const [time, setTime] = useState(() =>
    Math.min(maxTime, readVideoCover(video)?.coverTimeSec ?? Math.min(video.duration / 2, 1)),
  );

  const sourceWidth = video.width > 0 ? video.width : 16;
  const sourceHeight = video.height > 0 ? video.height : 9;
  const getRatio = (id: CropRatioId) => {
    const aspect = RATIO_OPTIONS.find((opt) => opt.id === id)?.aspect ?? null;
    return aspect === null ? null : getNormalizedCropRatio(aspect, sourceWidth, sourceHeight);
  };
  const ratio = getRatio(ratioId);

  const commit = (next: SourceCropRect | null, from: BackgroundVideoItem = video) => {
    ratioBaseRef.current = null;
    const { crop: nextCrop, focalX, focalY } = applySourceCrop(from, next);
    onCommit({ crop: nextCrop, focalX, focalY });
  };

  const setEnabled = (enabled: boolean) => {
    if (enabled === Boolean(crop)) return;
    if (!enabled) lastCropRef.current = effective;
    commit(enabled ? (lastCropRef.current ?? { ...FULL_SOURCE_CROP }) : null);
  };

  const toPad = (e: PointerEvent) => {
    const rect = padRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
  };

  const beginGesture = (e: PointerEvent<HTMLElement>, kind: Gesture['kind']) => {
    const point = toPad(e);
    if (e.button !== 0 || !point) return;
    e.stopPropagation();
    // 指针统一由画面这一层接管：拖出画面之外也不会中断
    padRef.current?.setPointerCapture(e.pointerId);
    gestureRef.current = { kind, start: video, ...point };
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    const startCrop = gesture && readSourceCrop(gesture.start.crop);
    const point = toPad(e);
    if (!gesture || !startCrop || !point) return;
    const dx = point.x - gesture.x;
    const dy = point.y - gesture.y;
    const next =
      gesture.kind === 'move'
        ? moveSourceCrop(startCrop, dx, dy)
        : gesture.kind === 'draw'
          ? (drawSourceCrop(gesture.x, gesture.y, point.x, point.y, ratio) ?? startCrop)
          : resizeSourceCrop(startCrop, gesture.kind, dx, dy, ratio);
    commit(next, gesture.start);
  };

  const endGesture = () => {
    gestureRef.current = null;
  };

  /** 方向键：在框上是移动，在角上是缩放；Shift 加大步长 */
  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, handle: CropHandle | null) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    if (!crop || (dx === 0 && dy === 0)) return;
    e.preventDefault();
    commit(handle ? resizeSourceCrop(crop, handle, dx, dy, ratio) : moveSourceCrop(crop, dx, dy));
  };

  const pickRatio = (id: CropRatioId) => {
    setRatioId(id);
    if (!crop) return;
    const base = ratioBaseRef.current ?? crop;
    commit(fitSourceCropToRatio(base, getRatio(id)));
    ratioBaseRef.current = base;
  };

  const segmentClass = (selected: boolean) =>
    `rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
      selected ? 'bg-[#E04F33] text-white' : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
    }`;
  const pct = (v: number) => `${v * 100}%`;
  const sizeText = crop
    ? `${Math.round(crop.width * video.width)}×${Math.round(crop.height * video.height)}（宽 ${Math.round(
        crop.width * 100,
      )}% · 高 ${Math.round(crop.height * 100)}%）`
    : '';

  return (
    <section
      aria-label="画面裁切"
      data-testid="bg-video-crop"
      className="rounded-lg border border-white/10 bg-[#0A0A0C] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[#F4F2ED]">
            <Crop className="h-3.5 w-3.5 text-[#E04F33]" />
            <span>{count > 1 ? `画面裁切 · #${index + 1}` : '画面裁切'}</span>
          </h3>
          <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
            {!crop
              ? '保留完整画面；想去掉原视频自带的标题、水印等内容时，选「框选裁切」'
              : effective
                ? '框外的内容不会出现在预览、分享和导出里；框内的画面按下方「构图」铺满画幅'
                : '在画面上拖动，框出要保留的区域；也可以直接拖动四边和四角'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {count > 1 && (
            <button
              type="button"
              onClick={() => onApplyToAll(effective)}
              className="rounded border border-white/10 px-2 py-1 text-[11px] text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
            >
              裁切应用到全部 {count} 条
            </button>
          )}
          <div
            role="radiogroup"
            aria-label="画面裁切方式"
            className="flex items-center rounded-lg border border-white/10 bg-[#111114] p-0.5"
          >
            <button
              type="button"
              role="radio"
              aria-checked={!crop}
              title="保留原视频的完整画面"
              onClick={() => setEnabled(false)}
              className={segmentClass(!crop)}
            >
              完整画面
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={Boolean(crop)}
              title="只保留框选的那一块画面"
              onClick={() => setEnabled(true)}
              className={segmentClass(Boolean(crop))}
            >
              框选裁切
            </button>
          </div>
        </div>
      </div>

      {crop && (
        <div className="mt-4 flex flex-col items-center gap-3">
          <div
            ref={padRef}
            data-testid="bg-crop-pad"
            className="relative mx-3 my-1 cursor-crosshair touch-none select-none"
            style={{
              width: `min(calc(100% - 1.5rem), ${(20 * sourceWidth) / sourceHeight}rem)`,
              aspectRatio: `${sourceWidth} / ${sourceHeight}`,
            }}
            onPointerDown={(e) => beginGesture(e, 'draw')}
            onPointerMove={handlePointerMove}
            onPointerUp={endGesture}
            onPointerCancel={endGesture}
            onLostPointerCapture={endGesture}
          >
            <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-md bg-black">
              <CropSourceFrame src={src} poster={video.posterDataUrl} time={time} />
              {/* 框外压暗：用框自己的大阴影盖住其余部分 */}
              <div
                className="absolute shadow-[0_0_0_100vmax_rgba(0,0,0,0.65)]"
                style={{ left: pct(crop.x), top: pct(crop.y), width: pct(crop.width), height: pct(crop.height) }}
              />
            </div>

            <div
              data-testid="bg-crop-region"
              className="absolute"
              style={{ left: pct(crop.x), top: pct(crop.y), width: pct(crop.width), height: pct(crop.height) }}
            >
              <button
                type="button"
                data-testid="bg-crop-move"
                data-arrow-keys="own"
                aria-label={`保留区域 ${sizeText}。方向键移动，Shift 加大步长`}
                onPointerDown={(e) => beginGesture(e, effective ? 'move' : 'draw')}
                onKeyDown={(e) => handleKeyDown(e, null)}
                className={`absolute inset-0 touch-none border-2 border-[#E04F33] focus:outline-none focus-visible:ring-2 focus-visible:ring-white ${
                  effective ? 'cursor-move' : 'cursor-crosshair'
                }`}
              >
                {/* 三分线，方便对齐主体 */}
                <span aria-hidden="true" className="absolute inset-y-0 left-1/3 w-1/3 border-x border-white/25" />
                <span aria-hidden="true" className="absolute inset-x-0 top-1/3 h-1/3 border-y border-white/25" />
              </button>
              {EDGES.map(({ handle, className }) => (
                <div
                  key={`${handle.x},${handle.y}`}
                  aria-hidden="true"
                  data-crop-handle={`${handle.x},${handle.y}`}
                  onPointerDown={(e) => beginGesture(e, handle)}
                  className={`absolute touch-none ${className}`}
                />
              ))}
              {CORNERS.map(({ handle, label, className }) => (
                <button
                  key={label}
                  type="button"
                  data-arrow-keys="own"
                  data-crop-handle={`${handle.x},${handle.y}`}
                  aria-label={`保留区域${label}。方向键调整大小，Shift 加大步长`}
                  onPointerDown={(e) => beginGesture(e, handle)}
                  onKeyDown={(e) => handleKeyDown(e, handle)}
                  className={`group absolute flex h-6 w-6 touch-none items-center justify-center focus:outline-none ${className}`}
                >
                  <span className="h-3 w-3 rounded-sm border-2 border-white bg-[#E04F33] shadow-[0_0_0_1px_rgba(0,0,0,0.55)] group-focus-visible:ring-2 group-focus-visible:ring-white" />
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[11px] text-[#A1A1AA]">
            <div className="flex items-center gap-2">
              <span>框选比例</span>
              <div
                role="radiogroup"
                aria-label="框选比例"
                className="flex items-center rounded-lg border border-white/10 bg-[#111114] p-0.5"
              >
                {RATIO_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={ratioId === opt.id}
                    title={opt.hint}
                    onClick={() => pickRatio(opt.id)}
                    className={segmentClass(ratioId === opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <span data-testid="bg-crop-size" className="tabular-nums">
              {effective ? `保留 ${sizeText}` : '还没有裁掉任何内容'}
            </span>
          </div>

          {src && maxTime > 0 && (
            <div className="w-full">
              <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-[#A1A1AA]">
                <label htmlFor="bg-crop-time-range">换个时刻看看：确认不想要的内容始终在框外</label>
                <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
                  {formatVideoDuration(time)} / {formatVideoDuration(video.duration)}
                </span>
              </div>
              <input
                id="bg-crop-time-range"
                type="range"
                min={0}
                max={maxTime}
                step={0.01}
                value={Math.min(time, maxTime)}
                onChange={(e) => setTime(Number(e.target.value))}
                className="w-full accent-[#E04F33] cursor-pointer"
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * 框选用的底图：视频在 time 处的一帧（水印、标题不一定从头到尾都在，下面的滑杆可以换时刻）。
 * 画面解出来之前先显示首帧小图。只影响这里显示哪一帧，不改动任何设置。
 */
function CropSourceFrame({ src, poster, time }: { src: string | null; poster?: string; time: number }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const targetRef = useRef(time);
  const requestedRef = useRef(-1);
  const [ready, setReady] = useState(false);

  const seekToTarget = () => {
    const el = videoRef.current;
    // 正在 seek 时先不打断：完成后（seeked）发现位置又变了会再对一次
    if (!el || el.readyState < 1 || el.seeking || requestedRef.current === targetRef.current) return;
    requestedRef.current = targetRef.current;
    el.currentTime = targetRef.current;
  };

  useEffect(() => {
    targetRef.current = time;
    seekToTarget();
  }, [time]);

  // 换了文件（例如服务器压缩后）：重新停到当前时刻
  useEffect(() => {
    requestedRef.current = -1;
    setReady(false);
    seekToTarget();
  }, [src]);

  return (
    <>
      {poster && <img src={poster} alt="" draggable={false} className="absolute inset-0 h-full w-full" />}
      {src && (
        <video
          ref={videoRef}
          src={src}
          muted
          playsInline
          preload="auto"
          tabIndex={-1}
          aria-hidden="true"
          data-testid="bg-crop-frame"
          onLoadedMetadata={seekToTarget}
          onSeeked={() => {
            setReady(true);
            seekToTarget();
          }}
          className={`absolute inset-0 h-full w-full ${ready ? '' : 'opacity-0'}`}
        />
      )}
    </>
  );
}
