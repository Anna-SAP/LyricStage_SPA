import { useEffect, useRef, useState } from 'react';
import { Film, Link2, Loader2, Trash2, TriangleAlert, Upload, Volume2, VolumeX } from 'lucide-react';
import { getCachedServerConfig } from '../api/aiAccess';
import { importBackgroundVideoFromUrl, transcodeBackgroundVideo } from '../api/backgroundVideoApi';
import {
  clampAudioReductionPercent,
  DEFAULT_VIDEO_SCRIM_OPACITY,
  formatVideoDuration,
  isVideoBackground,
  MAX_VIDEO_BLUR_PX,
  MAX_VIDEO_SCRIM_OPACITY,
  readVideoCover,
  resolveVideoAudioMode,
  setVideoCover,
  updateBackgroundVideoFraming,
} from '../core/backgroundVideo';
import { describeVideoUrlRejection, parseVideoImportUrl } from '../core/videoUrl';
import type {
  BackgroundVideoAudioMode,
  BackgroundVideoSettings,
  CustomBackground,
} from '../types/lyricVideo';
import {
  getBackgroundVideo,
  registerBackgroundVideoBlob,
  releaseBackgroundVideo,
} from '../video/backgroundVideoStore';
import { probeVideoBlob, UnsupportedVideoError, type VideoProbeResult } from '../video/probeVideo';
import { BackgroundFramingEditor } from './BackgroundFramingEditor';
import { VideoCoverPicker } from './VideoCoverPicker';

/** 选文件时不按格式拦：浏览器能解的直接用，解不了的交给服务器转码 */
const VIDEO_ACCEPT =
  'video/*,.mp4,.m4v,.mov,.webm,.mkv,.avi,.wmv,.flv,.mpg,.mpeg,.ts,.m2ts,.mts,.3gp,.ogv,.vob,.rm,.rmvb';

const AUDIO_MODE_OPTIONS: ReadonlyArray<{ id: BackgroundVideoAudioMode; label: string; hint: string }> = [
  { id: 'mute', label: '去除原音', hint: '去除视频原音，只保留歌曲，形成歌词 MV' },
  { id: 'keep', label: '保留原音', hint: '保留视频原音，与歌曲叠加，形成带歌词的 MV' },
];

function formatMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

interface BackgroundVideoPanelProps {
  customBackground: CustomBackground;
  /** 歌曲时长（秒），用来说明视频会循环还是被截断 */
  songDuration?: number;
  onChange: (next: CustomBackground) => void;
  /** 移除视频后背景回到情绪动态默认，但面板要留在“上传视频”这一页 */
  onRemove: () => void;
  /** 让预览回到开头并暂停（封面就是那时的画面） */
  onShowCoverInPreview?: () => void;
}

export function BackgroundVideoPanel({
  customBackground,
  songDuration,
  onChange,
  onRemove,
  onShowCoverInPreview,
}: BackgroundVideoPanelProps) {
  const video = isVideoBackground(customBackground) ? customBackground : null;
  const [busy, setBusy] = useState<{ label: string; ratio?: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  // 读文件 / 转码是异步的：完成时按最新的背景设置接上（期间用户可能已经调过音量等）
  const latestRef = useRef(customBackground);
  latestRef.current = customBackground;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const config = getCachedServerConfig();
  const canTranscode = Boolean(config?.videoTranscode);
  const maxUploadBytes = config?.limits.maxVideoUploadBytes;
  const shareVideoMaxBytes = config?.limits.shareVideoMaxBytes;
  const canImportUrl = Boolean(config?.videoUrlImport);
  const urlMaxMinutes = config?.limits.videoUrlMaxMinutes;

  const applyVideo = (
    blob: Blob,
    probe: VideoProbeResult,
    meta: { fileName: string; serverVideoId?: string; keepFraming: boolean },
  ) => {
    const prev = isVideoBackground(latestRef.current) ? latestRef.current : null;
    const prevImage = latestRef.current.type === 'image' ? latestRef.current : null;
    const videoId = registerBackgroundVideoBlob(blob, meta.serverVideoId);
    onChange({
      type: 'video',
      videoId,
      fileName: meta.fileName,
      mimeType: blob.type || undefined,
      duration: probe.duration,
      width: probe.width,
      height: probe.height,
      sizeBytes: blob.size,
      hasAudio: probe.hasAudio,
      posterDataUrl: probe.posterDataUrl,
      // 换一个视频时沿用已经调好的原音、遮罩与填充方式；焦点跟画面走，换了视频就回到居中
      audioMode: probe.hasAudio === false ? 'mute' : resolveVideoAudioMode(prev?.audioMode),
      audioReductionPercent: clampAudioReductionPercent(prev?.audioReductionPercent),
      fit: prev?.fit,
      focalX: meta.keepFraming ? prev?.focalX : undefined,
      focalY: meta.keepFraming ? prev?.focalY : undefined,
      // 封面是某一帧画面：同一段视频（服务器压缩后）沿用，换了视频就回到默认
      ...(meta.keepFraming && prev ? (readVideoCover({ ...prev, duration: probe.duration }) ?? {}) : {}),
      scrimOpacity: prev?.scrimOpacity ?? prevImage?.scrimOpacity ?? DEFAULT_VIDEO_SCRIM_OPACITY,
      blurPx: prev?.blurPx ?? prevImage?.blurPx ?? 0,
    });
    // 等播放器换到新地址之后再释放旧文件
    const previousId = prev?.videoId;
    if (previousId) window.setTimeout(() => releaseBackgroundVideo(previousId), 2000);
  };

  const runTask = async (task: (signal: AbortSignal) => Promise<void>) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setNotice(null);
    try {
      await task(controller.signal);
    } catch (err) {
      if ((err as { name?: string })?.name !== 'AbortError' && mountedRef.current) {
        setError((err as Error)?.message || '处理视频失败，请重试。');
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  };

  const handleSelectFile = (file: File | undefined) => {
    if (!file) return;
    void runTask(async (signal) => {
      setBusy({ label: '正在读取视频...' });
      let blob: Blob = file;
      let serverVideoId: string | undefined;
      let probe: VideoProbeResult;
      let transcoded = false;
      try {
        probe = await probeVideoBlob(file);
      } catch (err) {
        if (!(err instanceof UnsupportedVideoError)) throw err;
        // 浏览器解不了这个格式 / 编码：交给服务器转成 MP4 再用
        if (!canTranscode) {
          throw new Error(
            '浏览器无法解码该视频格式，本站也未开启服务器转码。请先在本地转成 MP4（H.264）或 WebM 后再上传。',
          );
        }
        if (maxUploadBytes && file.size > maxUploadBytes) {
          throw new Error(
            `浏览器无法直接解码该视频格式；文件 ${formatMb(file.size)} MB 超过服务器转码上限 ${formatMb(
              maxUploadBytes,
            )} MB，请先在本地转成 MP4（H.264）后再上传。`,
          );
        }
        const result = await transcodeBackgroundVideo(file, {
          fileName: file.name,
          mimeType: file.type,
          signal,
          onProgress: (ratio, label) =>
            mountedRef.current && setBusy({ label: `浏览器无法直接播放该格式，${label}`, ratio }),
        });
        blob = result.blob;
        serverVideoId = result.serverVideoId;
        transcoded = true;
        try {
          probe = await probeVideoBlob(blob);
        } catch {
          throw new Error('服务器转码后的视频仍无法在本浏览器播放，请换一个视频文件。');
        }
      }
      if (signal.aborted || !mountedRef.current) return;
      applyVideo(blob, probe, { fileName: file.name, serverVideoId, keepFraming: false });
      if (transcoded) {
        setNotice(`该格式浏览器无法直接播放，已由服务器转码为 MP4（${formatMb(blob.size)} MB）。`);
      }
    });
  };

  const handleImportUrl = () => {
    if (busy) return;
    const parsed = parseVideoImportUrl(urlInput);
    if (!parsed.ok) {
      setNotice(null);
      setError(describeVideoUrlRejection(parsed.reason));
      return;
    }
    void runTask(async (signal) => {
      setBusy({ label: '正在解析视频链接...' });
      const imported = await importBackgroundVideoFromUrl(parsed.url, {
        signal,
        onProgress: (ratio, label) => mountedRef.current && setBusy({ label, ratio }),
      });
      // 取回来之后它就是一个普通的视频文件：与「选择本地视频」走同一条路
      let blob = imported.blob;
      let serverVideoId = imported.serverVideoId;
      let fileName = imported.fileName;
      let probe: VideoProbeResult;
      let transcoded = false;
      try {
        probe = await probeVideoBlob(blob);
      } catch (err) {
        if (!(err instanceof UnsupportedVideoError)) throw err;
        if (!canTranscode) {
          throw new Error(
            '该链接的视频编码浏览器无法播放，本站也未开启服务器转码。请先自行下载并转成 MP4（H.264），再用「选择本地视频」上传。',
          );
        }
        // 文件已经在服务器上，不用再传一遍
        const result = await transcodeBackgroundVideo(blob, {
          fileName,
          mimeType: blob.type,
          serverVideoId,
          signal,
          onProgress: (ratio, label) =>
            mountedRef.current && setBusy({ label: `浏览器无法直接播放该视频的编码，${label}`, ratio }),
        });
        blob = result.blob;
        serverVideoId = result.serverVideoId;
        fileName = fileName.replace(/\.[^.]*$/, '') + '.mp4';
        transcoded = true;
        try {
          probe = await probeVideoBlob(blob);
        } catch {
          throw new Error('服务器转码后的视频仍无法在本浏览器播放，请换一个视频链接。');
        }
      }
      if (signal.aborted || !mountedRef.current) return;
      applyVideo(blob, probe, { fileName, serverVideoId, keepFraming: false });
      setUrlInput('');
      setNotice(
        `已从链接导入视频（${probe.width}×${probe.height}，${formatMb(blob.size)} MB）${
          transcoded ? '，并由服务器转码为 MP4' : ''
        }。`,
      );
    });
  };

  const handleCompress = () => {
    const entry = getBackgroundVideo(video?.videoId);
    if (!video || !entry?.blob) return;
    const source = entry.blob;
    void runTask(async (signal) => {
      const result = await transcodeBackgroundVideo(source, {
        fileName: video.fileName,
        mimeType: video.mimeType,
        // 从链接导入 / 上传过的视频服务器上已有一份，不必再传
        serverVideoId: entry.serverVideoId,
        signal,
        onProgress: (ratio, label) => mountedRef.current && setBusy({ label, ratio }),
      });
      const probe = await probeVideoBlob(result.blob);
      if (signal.aborted || !mountedRef.current) return;
      applyVideo(result.blob, probe, {
        fileName: video.fileName || '背景视频',
        serverVideoId: result.serverVideoId,
        keepFraming: true,
      });
      setNotice(`已压缩为 ${formatMb(result.blob.size)} MB（原 ${formatMb(source.size)} MB）。`);
    });
  };

  const handleRemove = () => {
    abortRef.current?.abort();
    setError(null);
    setNotice(null);
    const previousId = video?.videoId;
    onRemove();
    if (previousId) window.setTimeout(() => releaseBackgroundVideo(previousId), 2000);
  };

  const patch = (next: Partial<BackgroundVideoSettings>) => {
    if (video) onChange({ ...video, ...next });
  };

  const audioMode = resolveVideoAudioMode(video?.audioMode);
  const reduction = clampAudioReductionPercent(video?.audioReductionPercent);
  const noAudioTrack = video?.hasAudio === false;
  const oversizeForShare = Boolean(
    video && shareVideoMaxBytes && (video.sizeBytes ?? 0) > shareVideoMaxBytes,
  );
  const canCompress =
    oversizeForShare &&
    canTranscode &&
    Boolean(getBackgroundVideo(video?.videoId)?.blob) &&
    (!maxUploadBytes || (video?.sizeBytes ?? 0) <= maxUploadBytes);

  const durationNote = (() => {
    if (!video || !(songDuration && songDuration > 0) || !(video.duration > 0)) return null;
    if (video.duration < songDuration - 0.25) return '比歌曲短，将循环播放';
    if (video.duration > songDuration + 0.25) {
      return `比歌曲长，只使用前 ${formatVideoDuration(songDuration)}`;
    }
    return null;
  })();

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input
          id="bg-video-upload-input"
          type="file"
          accept={VIDEO_ACCEPT}
          className="sr-only"
          disabled={Boolean(busy)}
          onChange={(e) => {
            handleSelectFile(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <label
          htmlFor="bg-video-upload-input"
          aria-disabled={Boolean(busy)}
          className={`inline-flex items-center gap-2 rounded-lg bg-[#E04F33] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#C94329] ${
            busy ? 'cursor-default opacity-70' : 'cursor-pointer'
          }`}
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          <span>{busy ? '正在处理视频...' : video ? '更换背景视频' : '选择本地视频'}</span>
        </label>

        {video && !busy && (
          <span className="min-w-0 max-w-xl truncate text-xs text-[#A1A1AA]" data-testid="bg-video-summary">
            当前视频：{video.fileName || '自定义视频'} · {formatVideoDuration(video.duration)} ·{' '}
            {video.width}×{video.height}
            {video.sizeBytes ? ` · ${formatMb(video.sizeBytes)} MB` : ''}
            {durationNote ? ` · ${durationNote}` : ''}
          </span>
        )}

        {!video && !busy && (
          <span className="text-xs text-[#A1A1AA]">
            支持 MP4、MOV、WebM 等常见格式；浏览器无法直接播放的格式
            {canTranscode ? '会自动由服务器转码为 MP4' : '请先转成 MP4（H.264）'}
          </span>
        )}

        {video && !busy && (
          <button
            type="button"
            onClick={handleRemove}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-1.5 text-xs text-[#A1A1AA] transition-colors hover:border-red-400/40 hover:text-red-300 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>移除视频</span>
          </button>
        )}
      </div>

      {canImportUrl && (
        <div className="space-y-1.5" data-testid="bg-video-url-import">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="bg-video-url-input" className="sr-only">
              视频链接
            </label>
            <input
              id="bg-video-url-input"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={urlInput}
              disabled={Boolean(busy)}
              onChange={(e) => {
                setUrlInput(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && urlInput.trim() && !busy) {
                  e.preventDefault();
                  handleImportUrl();
                }
              }}
              placeholder="或粘贴视频链接，例如 https://www.youtube.com/watch?v=..."
              className="min-w-[200px] flex-1 rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-2 text-xs text-[#F4F2ED] placeholder:text-[#71717A] focus:border-[#E04F33] focus:outline-none disabled:opacity-60"
            />
            <button
              type="button"
              disabled={!urlInput.trim() || Boolean(busy)}
              onClick={handleImportUrl}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#E04F33] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#C94329] disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-white/40"
            >
              <Link2 className="h-3.5 w-3.5" />
              <span>{video ? '用链接视频替换' : '从链接导入'}</span>
            </button>
          </div>
          <p className="text-[11px] leading-relaxed text-[#71717A]">
            支持 YouTube、哔哩哔哩等视频网站的播放页链接，或直接指向视频文件的链接。视频由服务器下载（最高
            720p{urlMaxMinutes ? `，时长不超过 ${urlMaxMinutes} 分钟` : ''}
            {maxUploadBytes ? `，体积不超过 ${Math.round(maxUploadBytes / 1024 / 1024)} MB` : ''}
            ）后作为背景，之后与本地上传的视频用法相同。请确认你有权使用该视频。
          </p>
        </div>
      )}

      {busy && (
        <div className="space-y-2" role="status" aria-live="polite" data-testid="bg-video-progress">
          <div className="flex items-center justify-between gap-3 text-xs text-[#D4D4D8]">
            <span>{busy.label}</span>
            <span className="flex items-center gap-3">
              {typeof busy.ratio === 'number' && (
                <span className="font-mono tabular-nums text-[#A1A1AA]">{Math.round(busy.ratio * 100)}%</span>
              )}
              <button
                type="button"
                onClick={() => abortRef.current?.abort()}
                className="rounded border border-white/10 px-2 py-0.5 text-[11px] text-[#A1A1AA] hover:text-white cursor-pointer"
              >
                取消
              </button>
            </span>
          </div>
          {typeof busy.ratio === 'number' && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full bg-[#E04F33] transition-all duration-150"
                style={{ width: `${Math.max(3, Math.round(busy.ratio * 100))}%` }}
              />
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="text-xs text-red-300" role="alert" data-testid="bg-video-error">
          {error}
        </p>
      )}
      {notice && !error && <p className="text-xs text-[#A1A1AA]">{notice}</p>}

      {video && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          <div className="overflow-hidden rounded-lg border border-[#E04F33] bg-[#0A0A0C]" data-testid="bg-video-thumb">
            <div className="relative aspect-video w-full overflow-hidden bg-black/40">
              {(video.coverDataUrl ?? video.posterDataUrl) ? (
                <img
                  src={video.coverDataUrl ?? video.posterDataUrl}
                  alt={video.fileName || '背景视频封面'}
                  className={`h-full w-full ${video.fit && video.fit !== 'cover' ? 'object-contain' : 'object-cover'}`}
                  style={
                    !video.fit || video.fit === 'cover'
                      ? { objectPosition: `${(video.focalX ?? 0.5) * 100}% ${(video.focalY ?? 0.5) * 100}%` }
                      : undefined
                  }
                />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-[#71717A]">
                  <Film className="h-6 w-6" />
                </div>
              )}
              <span className="pointer-events-none absolute left-2 top-2 inline-flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-[#F4F2ED]">
                <Film className="h-3 w-3" />
                {formatVideoDuration(video.duration)}
              </span>
            </div>
            <div className="px-2.5 py-2">
              <span title={video.fileName} className="block truncate text-[11px] text-[#D4D4D8]">
                {video.fileName || '自定义视频'}
              </span>
            </div>
          </div>
          <VideoCoverPicker
            key={video.videoId || 'background-video'}
            video={video}
            src={getBackgroundVideo(video.videoId)?.url ?? null}
            disabled={Boolean(busy)}
            onCommit={(cover) => {
              // 截图是异步的：按最新的背景设置接上（期间可能调过别的滑块）
              const latest = isVideoBackground(latestRef.current) ? latestRef.current : video;
              onChange(setVideoCover(latest, cover));
            }}
            onShowInPreview={onShowCoverInPreview}
          />
        </div>
      )}

      {video && oversizeForShare && shareVideoMaxBytes && (
        <div
          data-testid="bg-video-share-limit"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-950/25 p-3 text-xs text-amber-100"
        >
          <div className="flex min-w-0 items-start gap-2">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>
              视频 {formatMb(video.sizeBytes ?? 0)} MB，超过分享链接的视频上限 {formatMb(shareVideoMaxBytes)} MB：
              预览与导出不受影响，生成分享链接前需要先压缩或换用更短的视频。
            </span>
          </div>
          {canCompress && (
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={handleCompress}
              className="rounded-lg bg-amber-500/90 px-3 py-1.5 text-xs font-semibold text-[#1A1206] hover:bg-amber-400 disabled:opacity-60 cursor-pointer"
            >
              由服务器压缩为 720p
            </button>
          )}
        </div>
      )}

      {video && (
        <section
          aria-label="视频原音"
          data-testid="bg-video-audio"
          className="rounded-lg border border-white/10 bg-[#0A0A0C] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-[#F4F2ED]">
                {audioMode === 'keep' && !noAudioTrack ? (
                  <Volume2 className="h-3.5 w-3.5 text-[#E04F33]" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5 text-[#E04F33]" />
                )}
                <span>视频原音</span>
              </h3>
              <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
                {noAudioTrack
                  ? '该视频没有音轨，成片只有歌曲的声音'
                  : AUDIO_MODE_OPTIONS.find((opt) => opt.id === audioMode)?.hint}
              </p>
            </div>

            <div
              role="radiogroup"
              aria-label="视频原音处理"
              className="flex items-center rounded-lg border border-white/10 bg-[#111114] p-0.5"
            >
              {AUDIO_MODE_OPTIONS.map((opt) => {
                const selected = audioMode === opt.id;
                const disabled = noAudioTrack && opt.id === 'keep';
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    title={disabled ? '该视频没有音轨' : opt.hint}
                    onClick={() => patch({ audioMode: opt.id })}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                      selected ? 'bg-[#E04F33] text-white' : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
                    } ${disabled ? 'cursor-default opacity-40 hover:text-[#A1A1AA]' : 'cursor-pointer'}`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {audioMode === 'keep' && !noAudioTrack && (
            <div className="mt-4">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <label htmlFor="bg-video-audio-reduction" className="text-[#D4D4D8]">
                  原音音量降低
                </label>
                <span className="font-mono text-[#A1A1AA] tabular-nums">{reduction}%</span>
              </div>
              <input
                id="bg-video-audio-reduction"
                type="range"
                min={0}
                max={100}
                step={1}
                value={reduction}
                aria-valuetext={
                  reduction <= 0 ? '0%，原视频音量' : reduction >= 100 ? '100%，完全消音' : `降低 ${reduction}%`
                }
                onChange={(e) =>
                  patch({ audioReductionPercent: clampAudioReductionPercent(Number(e.target.value)) })
                }
                className="w-full accent-[#E04F33] cursor-pointer"
              />
              <div className="mt-1 flex justify-between text-[11px] text-[#71717A]">
                <span>0% · 原视频音量</span>
                <span>100% · 完全消音</span>
              </div>
            </div>
          )}
        </section>
      )}

      {video && video.posterDataUrl && (
        <BackgroundFramingEditor
          kind="video"
          item={{
            id: video.videoId || 'background-video',
            dataUrl: video.posterDataUrl,
            fileName: video.fileName,
            focalX: video.focalX,
            focalY: video.focalY,
            fit: video.fit,
          }}
          index={0}
          imageCount={1}
          scrimOpacity={video.scrimOpacity}
          blurPx={video.blurPx}
          onCommit={(framingPatch) => onChange(updateBackgroundVideoFraming(video, framingPatch))}
        />
      )}

      {video && (
        <div className="grid grid-cols-1 gap-4 rounded-lg border border-white/10 bg-[#0A0A0C] p-4 sm:grid-cols-2">
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <label htmlFor="bg-video-scrim-range" className="text-[#D4D4D8]">
                背景压暗遮罩（提升歌词对比度）
              </label>
              <span className="font-mono text-[#A1A1AA] tabular-nums">
                {Math.round(video.scrimOpacity * 100)}%
              </span>
            </div>
            <input
              id="bg-video-scrim-range"
              type="range"
              min={0}
              max={MAX_VIDEO_SCRIM_OPACITY}
              step={0.05}
              value={video.scrimOpacity}
              onChange={(e) => patch({ scrimOpacity: Number(e.target.value) })}
              className="w-full accent-[#E04F33] cursor-pointer"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <label htmlFor="bg-video-blur-range" className="text-[#D4D4D8]">
                背景景深虚化
              </label>
              <span className="font-mono text-[#A1A1AA] tabular-nums">{video.blurPx}px</span>
            </div>
            <input
              id="bg-video-blur-range"
              type="range"
              min={0}
              max={MAX_VIDEO_BLUR_PX}
              step={1}
              value={video.blurPx}
              onChange={(e) => patch({ blurPx: Number(e.target.value) })}
              className="w-full accent-[#E04F33] cursor-pointer"
            />
          </div>
        </div>
      )}
    </div>
  );
}
