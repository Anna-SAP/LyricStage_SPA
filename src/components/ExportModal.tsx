import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Loader2, X, CheckCircle2, AlertCircle, TriangleAlert } from 'lucide-react';
import { getAudioEnergyAtTime } from '../audio/audioUtils';
import { normalizeBackgroundImages } from '../core/backgroundCarousel';
import {
  findHeavilyCroppedImages,
  getFrameSizeForAspect,
  updateBackgroundImageFraming,
} from '../core/backgroundFraming';
import {
  getBackgroundVideos,
  getVideoAudioGain,
  getVideoBackgroundCover,
  getVideoCropWarning,
  isVideoBackground,
  updateBackgroundVideoFraming,
} from '../core/backgroundVideo';
import { mapSongTimeToVideoPlaylist } from '../core/backgroundVideoPlaylist';
import {
  clampRangeTime,
  formatExportRange,
  formatRangeTime,
  getExportSpan,
  parseRangeTime,
  resolveExportRange,
  type ExportOptions,
  type ExportRange,
} from '../core/exportRange';
import type { AudioExportResult } from '../export/audioMp3Exporter';
import type { VideoExportResult } from '../export/videoExporter';
import { useLoadedImages } from '../hooks/useLoadedImages';
import { renderLyricVideoFrame } from '../renderer/lyricVideoRenderer';
import type { LyricVideoProject } from '../types/lyricVideo';
import { getBackgroundVideo } from '../video/backgroundVideoStore';

/** 预览默认停在第一句歌词的中间，能同时看到背景构图与歌词排版 */
function getDefaultPreviewTime(project: LyricVideoProject): number {
  const first = project.lines.find(
    (l) => !l.isBlank && !l.isDirective && l.tokens.some((t) => t.isSpeakable),
  );
  const duration = Math.max(0, project.duration);
  if (!first) return Math.min(duration, 1);
  const t = (first.start + first.end) / 2 + (project.timingOffset || 0);
  return Math.max(0, Math.min(duration, t));
}

function formatSeconds(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * 预览用的视频背景帧：一个不进页面的静音 <video>，装的是预览时间点所在的那一条视频（src），
 * 跟着预览时间点 seek 到它自己时间轴上的对应画面（videoTime）。
 * 返回值里的 version 在画面就绪 / seek 完成时递增，用来触发重画。
 */
function usePreviewVideoFrame(src: string | null, videoTime: number) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const targetRef = useRef(videoTime);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!src) {
      videoRef.current = null;
      return;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    const settle = () => {
      // 拖动时间滑块会连续 seek：上一次完成后再对一次，保证停在最后要的那一帧
      if (!video.seeking && Math.abs(video.currentTime - targetRef.current) > 0.04) {
        video.currentTime = targetRef.current;
        return;
      }
      setVersion((v) => v + 1);
    };
    video.addEventListener('loadeddata', settle);
    video.addEventListener('seeked', settle);
    video.src = src;
    videoRef.current = video;
    return () => {
      video.removeEventListener('loadeddata', settle);
      video.removeEventListener('seeked', settle);
      video.removeAttribute('src');
      video.load();
      videoRef.current = null;
    };
  }, [src]);

  useEffect(() => {
    targetRef.current = videoTime;
    const video = videoRef.current;
    if (!video || video.readyState < 1 || video.seeking) return;
    if (Math.abs(video.currentTime - videoTime) > 0.04) video.currentTime = videoTime;
  }, [videoTime, src]);

  return { videoRef, version };
}

function ExportFramePreview({
  project,
  peaks,
  aspect,
  images,
  range,
  jumpTo,
}: {
  project: LyricVideoProject;
  peaks: number[];
  aspect: '16:9' | '9:16';
  images: Array<HTMLImageElement | null>;
  /** 当前选择的时段；null = 完整时长，undefined = 时段还没填对 */
  range: ExportRange | null | undefined;
  /** 刚填好的开始 / 结束时间：预览跟着跳过去看那一帧 */
  jumpTo: number | null;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [time, setTime] = useState(() => getDefaultPreviewTime(project));
  useEffect(() => {
    if (jumpTo !== null) setTime(jumpTo);
  }, [jumpTo]);
  const frame = getFrameSizeForAspect(aspect);
  const duration = Math.max(0.1, project.duration);

  const videoBg = isVideoBackground(project.customBackground) ? project.customBackground : null;
  // 播放列表：预览时间点落在第几条、那一条的第几秒，与导出逐帧用的是同一个映射
  const videoItems = getBackgroundVideos(project.customBackground);
  const videoPos = mapSongTimeToVideoPlaylist(
    time,
    videoItems.map((item) => item.duration),
  );
  const videoIndex = videoPos?.index ?? 0;
  const videoSrc = videoBg ? (getBackgroundVideo(videoItems[videoIndex]?.videoId)?.url ?? null) : null;
  const videoCoverUrl = useMemo(
    () => getVideoBackgroundCover(project.customBackground)?.coverDataUrl,
    [videoItems[0]?.coverDataUrl, videoItems[0]?.coverTimeSec, videoItems[0]?.duration],
  );
  const [videoCover] = useLoadedImages(videoCoverUrl ? [videoCoverUrl] : []);
  const { videoRef, version: videoVersion } = usePreviewVideoFrame(videoSrc, videoPos?.videoTime ?? 0);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    // 按导出分辨率渲染，与导出时逐帧调用的是同一个渲染函数
    canvas.width = frame.width;
    canvas.height = frame.height;
    renderLyricVideoFrame({
      ctx,
      width: frame.width,
      height: frame.height,
      project,
      currentTime: time,
      audioEnergy: getAudioEnergyAtTime(peaks, duration, time),
      peaks,
      backgroundImages: images,
      // 视频背景：images 是各条的首帧小图（下标 = 列表序号），视频帧就绪前先用它；
      // 预览只开一个 <video>，装的是预览时间点所在的那一条（换到另一条时上面的 hook 已经先换好了）
      backgroundVideoPosters: videoBg ? images : undefined,
      backgroundVideoFrames: videoBg
        ? videoItems.map((_, i) => (i === videoIndex ? videoRef.current : null))
        : undefined,
      // 拖到开头时看到的就是导出文件的第一帧：用户选定的封面
      backgroundVideoCover: videoBg ? videoCover : undefined,
    });
  }, [project, peaks, images, videoCover, time, frame.width, frame.height, duration, videoBg, videoRef, videoVersion, videoSrc]);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-xs text-[#A1A1AA]">
        <span className="font-medium">成片预览（{frame.width}×{frame.height}）</span>
        <span className="font-mono tabular-nums">{formatSeconds(time)}</span>
      </div>
      <div className="flex justify-center rounded-lg bg-[#0A0A0C] p-2">
        <canvas
          ref={canvasRef}
          data-testid="export-frame-preview"
          data-aspect={aspect}
          aria-label={`导出画面预览，${aspect === '9:16' ? '9:16 竖屏' : '16:9 横屏'}`}
          className={aspect === '9:16' ? 'block h-[300px] w-auto rounded' : 'block h-auto w-full rounded'}
        />
      </div>
      <label htmlFor="export-preview-time" className="sr-only">
        预览时间点
      </label>
      <input
        id="export-preview-time"
        type="range"
        min={0}
        max={duration}
        step={0.1}
        value={Math.min(duration, time)}
        onChange={(e) => setTime(Number(e.target.value))}
        className="w-full accent-[#E04F33] cursor-pointer"
      />
      <div
        data-testid="export-range-summary"
        className="flex items-center justify-between text-xs text-[#A1A1AA] tabular-nums"
      >
        <span>{range === undefined ? '时段未填好' : range ? `导出 ${formatExportRange(range)}` : '导出完整时长'}</span>
        <span>时长 {range === undefined ? '--:--' : formatRangeTime(getExportSpan(range, project.duration))}</span>
      </div>
    </div>
  );
}

/** 时段的一个输入框（mm:ss）。离开时把超出歌曲的时间钳回来，并让预览跳到那一刻。 */
function RangeTimeInput({
  id,
  label,
  value,
  duration,
  invalid,
  onChange,
  onCommit,
}: {
  id: string;
  label: string;
  value: string;
  duration: number;
  invalid: boolean;
  onChange: (text: string) => void;
  onCommit: (seconds: number) => void;
}) {
  const commit = () => {
    const parsed = parseRangeTime(value);
    if (parsed === null) return;
    const clamped = clampRangeTime(parsed, duration);
    onChange(formatRangeTime(clamped));
    onCommit(clamped);
  };
  return (
    <label htmlFor={id} className="flex flex-1 items-center gap-2 text-xs text-[#A1A1AA]">
      <span className="shrink-0">{label}</span>
      <input
        id={id}
        type="text"
        autoComplete="off"
        maxLength={6}
        placeholder="mm:ss"
        value={value}
        aria-invalid={invalid}
        aria-describedby={invalid ? 'export-range-error' : undefined}
        onChange={(e) => onChange(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
        }}
        className={`w-full min-w-0 rounded-lg border bg-[#0A0A0C] px-3 py-2 text-center font-mono text-sm tabular-nums text-[#F4F2ED] outline-none focus:border-[#E04F33] ${
          invalid ? 'border-red-500/60' : 'border-white/10'
        }`}
      />
    </label>
  );
}

interface ExportModalProps {
  open: boolean;
  isExporting: boolean;
  progress: number;
  stageLabel: string;
  aspect: '16:9' | '9:16';
  /** 用于导出前的单帧预览与裁切检查；为空时不显示预览 */
  project?: LyricVideoProject | null;
  peaks?: number[];
  onUpdateProject?: (updated: LyricVideoProject) => void;
  result: VideoExportResult | null;
  audioResult?: AudioExportResult | null;
  error: string | null;
  /** 是否同时导出 MP3、导出哪一段 */
  options: ExportOptions;
  onChangeOptions: (options: ExportOptions) => void;
  onChangeAspect: (aspect: '16:9' | '9:16') => void;
  onStartExport: () => void;
  onCancelExport: () => void;
  onDownloadResult: () => void;
  onClose: () => void;
}

export function ExportModal({
  open,
  isExporting,
  progress,
  stageLabel,
  aspect,
  project,
  peaks,
  onUpdateProject,
  result,
  audioResult,
  error,
  options,
  onChangeOptions,
  onChangeAspect,
  onStartExport,
  onCancelExport,
  onDownloadResult,
  onClose,
}: ExportModalProps) {
  const bgItems = open && project ? normalizeBackgroundImages(project.customBackground) : [];
  const videoBg = open && project && isVideoBackground(project.customBackground) ? project.customBackground : null;
  // 视频背景没有图片列表：预览用各条视频的首帧小图兜底（下标 = 播放列表里的序号）
  const bgImages = useLoadedImages(
    videoBg
      ? getBackgroundVideos(videoBg).map((item) => item.posterDataUrl ?? '')
      : bgItems.map((item) => item.dataUrl),
  );

  const [previewJump, setPreviewJump] = useState<number | null>(null);

  if (!open) return null;

  const songDuration = Math.max(0, project?.duration ?? 0);
  const resolvedRange = resolveExportRange(options, songDuration);
  const rangeError = resolvedRange.ok ? null : resolvedRange.error;
  const range = resolvedRange.ok ? resolvedRange.range : undefined;
  const { includeMp3 } = options;
  const changeOptions = (patch: Partial<ExportOptions>) => onChangeOptions({ ...options, ...patch });
  const intro =
    range === null
      ? `将在本地浏览器把逐字动态画面与完整音轨合成为视频文件${
          includeMp3 ? '，并同步导出一份完整 MP3 音频。' : '，不导出 MP3。'
        }`
      : `将在本地浏览器把${range ? ` ${formatExportRange(range)} ` : '所选时段'}的逐字动态画面与同一段音频合成为视频文件${
          includeMp3 ? '，并同步导出这一段的 MP3 音频。' : '，不导出 MP3。'
        }`;
  const resultRangeLabel = result?.range
    ? `（${formatExportRange(result.range)}，时长 ${formatRangeTime(getExportSpan(result.range, songDuration))}）`
    : '';

  const showPreview = Boolean(project) && !isExporting && !result;
  const cropWarnings =
    project && showPreview
      ? findHeavilyCroppedImages(
          project.customBackground,
          bgImages.map((img) => (img ? { width: img.naturalWidth, height: img.naturalHeight } : null)),
          aspect,
        )
      : [];
  const aspectName = aspect === '9:16' ? '9:16 竖屏' : '16:9 横屏';
  const videoCropWarning = project && showPreview ? getVideoCropWarning(project.customBackground, aspect) : null;
  const videoCount = getBackgroundVideos(videoBg).length;
  const keepsVideoAudio = getBackgroundVideos(videoBg).some((item) => getVideoAudioGain(item) > 0);

  const percent = Math.round(progress * 100);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="max-h-[94vh] w-full max-w-md overflow-y-auto rounded-xl border border-white/15 bg-[#121216] p-6 shadow-2xl">
        <div className="flex items-center justify-between">
          <h2 id="export-dialog-title" className="font-display text-lg font-semibold text-[#F4F2ED]">
            导出视频文件
          </h2>
          <button
            type="button"
            aria-label="关闭导出窗口"
            onClick={() => {
              if (isExporting) onCancelExport();
              onClose();
            }}
            className="rounded-lg p-1.5 text-[#A1A1AA] hover:bg-white/10 hover:text-white cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p data-testid="export-intro" className="mt-2 text-sm text-[#A1A1AA]">
          {intro}
        </p>

        {!isExporting && !result && (
          <div className="mt-5 space-y-4">
            <div className="space-y-2">
              <div className="text-xs font-medium text-[#A1A1AA]">画幅比例</div>
              <div className="grid grid-cols-2 gap-2 rounded-lg bg-[#0A0A0C] p-1">
                <button
                  type="button"
                  onClick={() => onChangeAspect('16:9')}
                  className={`rounded-md py-2 text-xs font-medium transition-colors cursor-pointer ${
                    aspect === '16:9'
                      ? 'bg-[#1D1D22] text-[#F4F2ED]'
                      : 'text-[#A1A1AA] hover:text-white'
                  }`}
                >
                  16:9 横屏（1280×720）
                </button>
                <button
                  type="button"
                  onClick={() => onChangeAspect('9:16')}
                  className={`rounded-md py-2 text-xs font-medium transition-colors cursor-pointer ${
                    aspect === '9:16'
                      ? 'bg-[#1D1D22] text-[#F4F2ED]'
                      : 'text-[#A1A1AA] hover:text-white'
                  }`}
                >
                  9:16 竖屏（720×1280）
                </button>
              </div>
            </div>

            <div role="radiogroup" aria-labelledby="export-range-label" className="space-y-2">
              <div id="export-range-label" className="text-xs font-medium text-[#A1A1AA]">
                导出时段
              </div>
              <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-[#F4F2ED]">
                {(
                  [
                    ['full', '完整时长'],
                    ['custom', '自定义时段'],
                  ] as const
                ).map(([mode, label]) => (
                  <label key={mode} className="inline-flex cursor-pointer items-center gap-2">
                    <input
                      type="radio"
                      name="export-range-mode"
                      value={mode}
                      checked={options.rangeMode === mode}
                      onChange={() => changeOptions({ rangeMode: mode })}
                      className="accent-[#E04F33]"
                    />
                    {label}
                  </label>
                ))}
              </div>
              {options.rangeMode === 'custom' && (
                <>
                  <div className="flex items-center gap-4">
                    <RangeTimeInput
                      id="export-range-start"
                      label="开始"
                      value={options.startText}
                      duration={songDuration}
                      invalid={Boolean(rangeError)}
                      onChange={(startText) => changeOptions({ startText })}
                      onCommit={setPreviewJump}
                    />
                    <RangeTimeInput
                      id="export-range-end"
                      label="结束"
                      value={options.endText}
                      duration={songDuration}
                      invalid={Boolean(rangeError)}
                      onChange={(endText) => changeOptions({ endText })}
                      onCommit={setPreviewJump}
                    />
                  </div>
                  {rangeError && (
                    <p id="export-range-error" role="alert" className="text-xs text-red-400">
                      {rangeError}
                    </p>
                  )}
                </>
              )}
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-[#F4F2ED]">
              <input
                type="checkbox"
                role="switch"
                data-testid="export-include-mp3"
                checked={includeMp3}
                onChange={(e) => changeOptions({ includeMp3: e.target.checked })}
                className="accent-[#E04F33]"
              />
              同时导出 MP3
            </label>

            {project && showPreview && (
              <ExportFramePreview
                project={project}
                peaks={peaks ?? []}
                aspect={aspect}
                images={bgImages}
                range={range}
                jumpTo={previewJump}
              />
            )}

            {project && cropWarnings.length > 0 && (
              <div
                role="alert"
                data-testid="export-crop-warning"
                className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/25 p-3 text-xs text-amber-100"
              >
                <div className="flex items-start gap-2">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div className="space-y-1">
                    <div>
                      {aspectName}下有 {cropWarnings.length} 张背景图会被裁掉超过 40%，画面主体可能出框：
                    </div>
                    <ul className="list-disc pl-4 text-amber-200/85">
                      {cropWarnings.map((w) => (
                        <li key={w.id} className="truncate">
                          #{w.index + 1} {w.label} · 裁掉 {Math.round(w.cropFraction * 100)}%
                        </li>
                      ))}
                    </ul>
                    <div className="text-amber-200/70">
                      可在“更换背景”里拖动焦点，或改用模糊填充完整保留整张图。
                    </div>
                  </div>
                </div>
                {onUpdateProject && project.customBackground && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() =>
                        project.customBackground &&
                        onUpdateProject({
                          ...project,
                          customBackground: updateBackgroundImageFraming(
                            project.customBackground,
                            cropWarnings.map((w) => w.id),
                            { fit: 'contain_blur' },
                          ),
                        })
                      }
                      className="rounded-lg bg-amber-500/90 px-3 py-1.5 text-xs font-semibold text-[#1A1206] hover:bg-amber-400 cursor-pointer"
                    >
                      一键改用模糊填充
                    </button>
                  </div>
                )}
              </div>
            )}

            {project && videoBg && videoCropWarning !== null && (
              <div
                role="alert"
                data-testid="export-video-crop-warning"
                className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-950/25 p-3 text-xs text-amber-100"
              >
                <div className="flex items-start gap-2">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div className="space-y-1">
                    <div>
                      {videoCount > 1
                        ? `${aspectName}下有 ${videoCropWarning.itemIds.length} 条背景视频会被裁掉较多（最多 ${Math.round(
                            videoCropWarning.cropFraction * 100,
                          )}%），画面主体可能出框。`
                        : `${aspectName}下背景视频会被裁掉 ${Math.round(videoCropWarning.cropFraction * 100)}%，画面主体可能出框。`}
                    </div>
                    <div className="text-amber-200/70">
                      可在“更换背景”里拖动焦点，或改用模糊填充完整显示画面。
                    </div>
                  </div>
                </div>
                {onUpdateProject && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateProject({
                          ...project,
                          customBackground: updateBackgroundVideoFraming(videoBg, videoCropWarning.itemIds, {
                            fit: 'contain_blur',
                          }),
                        })
                      }
                      className="rounded-lg bg-amber-500/90 px-3 py-1.5 text-xs font-semibold text-[#1A1206] hover:bg-amber-400 cursor-pointer"
                    >
                      一键改用模糊填充
                    </button>
                  </div>
                )}
              </div>
            )}

            {keepsVideoAudio && (
              <p data-testid="export-video-audio-note" className="text-xs text-[#A1A1AA]">
                已选择保留视频原音：视频文件的音轨是歌曲 + 视频原音{includeMp3 ? '；同步导出的 MP3 仍只有歌曲。' : '。'}
              </p>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-950/30 p-3 text-xs text-red-200">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-white/10 px-4 py-2 text-xs font-medium text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={onStartExport}
                disabled={Boolean(rangeError)}
                className="inline-flex items-center gap-2 rounded-lg bg-[#E04F33] px-5 py-2 text-xs font-semibold text-white hover:bg-[#C94329] cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-[#E04F33]"
              >
                <Download className="h-3.5 w-3.5" />
                <span>开始合成并下载</span>
              </button>
            </div>
          </div>
        )}

        {isExporting && (
          <div className="mt-6 space-y-4">
            <div className="flex items-center justify-between text-xs text-[#D4D4D8]">
              <span className="inline-flex items-center gap-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E04F33]" />
                {stageLabel || '正在生成视频...'}
              </span>
              <span className="font-mono tabular-nums">{percent}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full bg-[#E04F33] transition-all duration-150"
                style={{ width: `${Math.max(4, percent)}%` }}
              />
            </div>
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={onCancelExport}
                className="rounded-lg border border-white/10 px-4 py-2 text-xs font-medium text-[#A1A1AA] hover:text-white cursor-pointer"
              >
                中止导出
              </button>
            </div>
          </div>
        )}

        {result && !isExporting && (
          <div className="mt-6 space-y-4">
            <div className="flex items-start gap-3 rounded-lg border border-emerald-500/30 bg-emerald-950/25 p-3.5 text-sm text-emerald-100">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <div className="min-w-0 space-y-1">
                <div className="font-medium">
                  {audioResult ? '视频与 MP3 音频已准备就绪' : '视频文件已准备就绪'}
                  {resultRangeLabel}
                </div>
                <div className="truncate text-xs text-emerald-200/80 tabular-nums">
                  {result.fileName} · {(result.blob.size / (1024 * 1024)).toFixed(2)} MB
                </div>
                {audioResult && (
                  <div className="truncate text-xs text-emerald-200/80 tabular-nums">
                    {audioResult.fileName} · {(audioResult.blob.size / (1024 * 1024)).toFixed(2)} MB
                  </div>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-white/10 px-4 py-2 text-xs font-medium text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
              >
                完成
              </button>
              <button
                type="button"
                onClick={onDownloadResult}
                className="inline-flex items-center gap-2 rounded-lg bg-[#E04F33] px-5 py-2 text-xs font-semibold text-white hover:bg-[#C94329] cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                <span>{audioResult ? '下载视频与 MP3' : '下载视频文件'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
