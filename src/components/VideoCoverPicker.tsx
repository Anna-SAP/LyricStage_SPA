import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Eye, ImageIcon, RotateCcw } from 'lucide-react';
import {
  clampVideoCoverTime,
  formatVideoCoverTime,
  formatVideoDuration,
  readVideoCover,
  VIDEO_COVER_FRAME_STEP_SEC,
  type VideoCoverSelection,
} from '../core/backgroundVideo';
import type { BackgroundVideoItem } from '../types/lyricVideo';
import { captureVideoCoverFrame } from '../video/videoCover';

interface VideoCoverPickerProps {
  /** 播放列表里正在编辑的那一条 */
  video: BackgroundVideoItem;
  /**
   * 这一条是不是列表的第一条。整个背景的封面取第一条的（未播放时的画面、导出视频的第一帧）；
   * 其余各条选的封面只用作列表里的缩略图。缺省 true（只有一条视频时）。
   */
  isFirst?: boolean;
  /** 浏览器里这份视频的地址（本地上传与从链接导入的都是同一种） */
  src: string | null;
  disabled?: boolean;
  /** 选定一帧（或 null = 恢复默认）。拖动停下后才调用，不会每一格都触发。 */
  onCommit: (cover: VideoCoverSelection | null) => void;
  /** 让上方的预览回到开头并暂停：封面就是那时的画面 */
  onShowInPreview?: () => void;
}

/** 拖动停下多久后把这一帧存成封面（毫秒）：拖动途中只换小窗里的画面，不反复截图 */
const COMMIT_DELAY_MS = 160;
/** 实际停住的位置与想要的位置相差在这个范围内就算到位（秒） */
const SEEK_TOLERANCE_SEC = 0.02;
/** 同一个位置最多重新对几次：个别视频停不到精确的位置，对不上就用实际停住的那一帧 */
const MAX_SEEK_RETRIES = 2;

/**
 * 视频封面选择：在整条视频的时间线上拖动，小窗实时显示那一帧；停下后把这一帧存为封面。
 * 封面是歌词 MV 未播放时的画面，也是导出视频的第一帧（见 core/backgroundVideo.ts 的 isVideoCoverMoment）。
 */
export function VideoCoverPicker({
  video,
  isFirst = true,
  src,
  disabled,
  onCommit,
  onShowInPreview,
}: VideoCoverPickerProps) {
  const saved = useMemo(
    () => readVideoCover(video),
    [video.coverDataUrl, video.coverTimeSec, video.duration],
  );
  const [time, setTime] = useState(saved?.coverTimeSec ?? 0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const targetRef = useRef(time);
  /** 用户动过、还没存下来 */
  const dirtyRef = useRef(false);
  const commitTimerRef = useRef<number | undefined>(undefined);
  const retryRef = useRef(0);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const [elementDuration, setElementDuration] = useState(0);

  // 时间线以浏览器实际读到的时长为准；最后留一点余量，避免停在结尾之后拿不到画面
  const duration = elementDuration > 0 ? elementDuration : video.duration;
  const maxTime = Math.max(0, Math.floor((duration - 0.05) * 100) / 100);

  const scheduleCommit = () => {
    window.clearTimeout(commitTimerRef.current);
    commitTimerRef.current = window.setTimeout(() => {
      const el = videoRef.current;
      if (!el || !dirtyRef.current || el.seeking) return;
      const offTarget = Math.abs(el.currentTime - targetRef.current) > SEEK_TOLERANCE_SEC;
      if (offTarget && retryRef.current < MAX_SEEK_RETRIES) return;
      const dataUrl = captureVideoCoverFrame(el);
      if (!dataUrl) {
        setFailed(true);
        return;
      }
      dirtyRef.current = false;
      setFailed(false);
      // 没停准时记下实际停住的位置：封面是哪一帧，时间就写哪一帧
      onCommitRef.current({ coverTimeSec: offTarget ? el.currentTime : targetRef.current, coverDataUrl: dataUrl });
    }, COMMIT_DELAY_MS);
  };

  /** 让小窗停到 targetRef 指的那一帧；已经在那儿且有待保存的改动时直接安排保存。 */
  const seekToTarget = () => {
    const el = videoRef.current;
    if (!el || el.readyState < 1 || el.seeking) return; // 正在 seek：完成后（seeked）会再对一次
    if (Math.abs(el.currentTime - targetRef.current) > 0.004) {
      try {
        el.currentTime = targetRef.current;
      } catch {
        // 还不能 seek：loadeddata 之后会再对一次
      }
    } else if (dirtyRef.current) {
      scheduleCommit();
    }
  };

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !src) return;
    setReady(false);
    const onLoaded = () => {
      setReady(true);
      if (Number.isFinite(el.duration) && el.duration > 0) setElementDuration(el.duration);
      seekToTarget();
    };
    const onSeeked = () => {
      if (
        Math.abs(el.currentTime - targetRef.current) > SEEK_TOLERANCE_SEC &&
        retryRef.current < MAX_SEEK_RETRIES
      ) {
        retryRef.current += 1;
        seekToTarget(); // 拖动途中又换了位置（或这一次没停准）
        return;
      }
      if (dirtyRef.current) scheduleCommit();
    };
    el.addEventListener('loadeddata', onLoaded);
    el.addEventListener('seeked', onSeeked);
    if (el.readyState >= 2) onLoaded();
    return () => {
      el.removeEventListener('loadeddata', onLoaded);
      el.removeEventListener('seeked', onSeeked);
      window.clearTimeout(commitTimerRef.current);
    };
  }, [src]);

  const pick = (value: number) => {
    const next = Math.min(maxTime, clampVideoCoverTime(value, duration));
    setTime(next);
    targetRef.current = next;
    retryRef.current = 0;
    dirtyRef.current = true;
    seekToTarget();
  };

  const reset = () => {
    window.clearTimeout(commitTimerRef.current);
    dirtyRef.current = false;
    setFailed(false);
    setTime(0);
    targetRef.current = 0;
    retryRef.current = 0;
    seekToTarget();
    onCommitRef.current(null);
  };

  const inactive = Boolean(disabled) || !src || !ready;
  const buttonClass =
    'inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-[11px] text-[#D4D4D8] transition-colors hover:bg-white/10 disabled:cursor-default disabled:opacity-40 cursor-pointer';

  return (
    <section
      aria-label="视频封面"
      data-testid="bg-video-cover"
      className="col-span-2 rounded-lg border border-white/10 bg-[#0A0A0C] p-3 md:col-span-3"
    >
      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="relative aspect-video w-full shrink-0 overflow-hidden rounded-md bg-black sm:w-52">
          {src ? (
            <video
              ref={videoRef}
              src={src}
              muted
              playsInline
              preload="auto"
              tabIndex={-1}
              aria-label="封面画面"
              data-testid="bg-video-cover-frame"
              className="h-full w-full object-contain"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[#71717A]">
              <ImageIcon className="h-6 w-6" />
            </div>
          )}
          <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-[#F4F2ED] tabular-nums">
            {formatVideoCoverTime(time)}
          </span>
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[#F4F2ED]">
              <ImageIcon className="h-3.5 w-3.5 text-[#E04F33]" />
              <span>视频封面</span>
            </h3>
            <span className="text-[11px] text-[#A1A1AA]" data-testid="bg-video-cover-status">
              {saved ? `当前封面：视频 ${formatVideoCoverTime(saved.coverTimeSec)} 处的画面` : '当前封面：默认（视频开头）'}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-[#A1A1AA]" data-testid="bg-video-cover-hint">
            {isFirst
              ? '拖动选择视频里的任意一帧：它是歌词 MV 未播放时显示的画面，也是导出视频的第一帧。'
              : '拖动选择这条视频里的任意一帧作为它在列表里的缩略图。歌词 MV 未播放时显示的画面、导出视频的第一帧取的是列表第一条的封面；把这一条排到最前面，它的封面就会生效。'}
          </p>

          <input
            id="bg-video-cover-range"
            type="range"
            aria-label="封面在视频中的位置"
            min={0}
            max={maxTime}
            step={0.01}
            value={Math.min(time, maxTime)}
            disabled={inactive}
            onChange={(e) => pick(Number(e.target.value))}
            className="mt-2 w-full accent-[#E04F33] cursor-pointer disabled:cursor-default disabled:opacity-50"
          />
          <div className="flex justify-between font-mono text-[10px] text-[#71717A] tabular-nums">
            <span>0:00</span>
            <span>{formatVideoDuration(duration)}</span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              className={buttonClass}
              disabled={inactive || time <= 0}
              onClick={() => pick(time - VIDEO_COVER_FRAME_STEP_SEC)}
            >
              <ChevronLeft className="h-3 w-3" />
              <span>上一帧</span>
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={inactive || time >= maxTime}
              onClick={() => pick(time + VIDEO_COVER_FRAME_STEP_SEC)}
            >
              <span>下一帧</span>
              <ChevronRight className="h-3 w-3" />
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={inactive || !saved}
              onClick={reset}
              data-testid="bg-video-cover-reset"
            >
              <RotateCcw className="h-3 w-3" />
              <span>恢复默认</span>
            </button>
            {onShowInPreview && isFirst && (
              <button
                type="button"
                className={buttonClass}
                onClick={onShowInPreview}
                data-testid="bg-video-cover-show"
                title="把上方的预览回到开头并暂停"
              >
                <Eye className="h-3 w-3" />
                <span>在预览中查看封面</span>
              </button>
            )}
          </div>
          {failed && (
            <p className="mt-1.5 text-[11px] text-red-300" role="alert">
              没能截取这一帧，请换一个位置再试。
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
