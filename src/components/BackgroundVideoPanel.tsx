import { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Film,
  GripVertical,
  Link2,
  Loader2,
  Plus,
  Trash2,
  TriangleAlert,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { getCachedServerConfig } from '../api/aiAccess';
import { importBackgroundVideoFromUrl, transcodeBackgroundVideo } from '../api/backgroundVideoApi';
import { resolveImageFraming } from '../core/backgroundFraming';
import {
  buildVideoBackground,
  clampAudioReductionPercent,
  DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS,
  DEFAULT_VIDEO_SCRIM_OPACITY,
  formatVideoDuration,
  getBackgroundVideos,
  getVideoAudioGain,
  isVideoBackground,
  MAX_VIDEO_BLUR_PX,
  MAX_VIDEO_SCRIM_OPACITY,
  patchBackgroundVideos,
  readVideoCover,
  resolveVideoAudioMode,
  setVideoCover,
  updateBackgroundVideoFraming,
} from '../core/backgroundVideo';
import {
  appendVideoItems,
  formatVideoPlaylistLoops,
  getVideoPlaylistTiming,
  getVideoShareBudgets,
  getVideoShareUsage,
  moveVideoItem,
  pickSelectionAfterRemove,
  removeVideoItem,
  replaceVideoItem,
} from '../core/backgroundVideoPlaylist';
import { applySourceCrop } from '../core/sourceCrop';
import { describeVideoUrlRejection, parseVideoImportUrl } from '../core/videoUrl';
import { useArrowKeyItemNav } from '../hooks/useArrowKeyItemNav';
import type {
  BackgroundVideoAudioMode,
  BackgroundVideoItem,
  CustomBackground,
} from '../types/lyricVideo';
import { getBackgroundVideo, registerBackgroundVideoBlob } from '../video/backgroundVideoStore';
import { probeVideoBlob, UnsupportedVideoError, type VideoProbeResult } from '../video/probeVideo';
import { addWebmSeekIndex } from '../video/webmIndex';
import { BackgroundFramingEditor, FIT_MODE_OPTIONS, getFramedImageStyle } from './BackgroundFramingEditor';
import { VideoCoverPicker } from './VideoCoverPicker';
import { VideoCropEditor } from './VideoCropEditor';

/** 选文件时不按格式拦：浏览器能解的直接用，解不了的交给服务器转码 */
const VIDEO_ACCEPT =
  'video/*,.mp4,.m4v,.mov,.webm,.mkv,.avi,.wmv,.flv,.mpg,.mpeg,.ts,.m2ts,.mts,.3gp,.ogv,.vob,.rm,.rmvb';

const AUDIO_MODE_OPTIONS: ReadonlyArray<{ id: BackgroundVideoAudioMode; label: string; hint: string }> = [
  { id: 'mute', label: '去除原音', hint: '去除这条视频的原音，只保留歌曲，形成歌词 MV' },
  { id: 'keep', label: '保留原音', hint: '保留这条视频的原音，轮到它时与歌曲叠加' },
];

function formatMb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

function createVideoItemId(): string {
  return `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function isAbort(err: unknown): boolean {
  return (err as { name?: string })?.name === 'AbortError';
}

/** 逐条的处理结果：哪一个文件 / 链接没加进来、为什么 */
interface VideoIssue {
  key: string;
  name: string;
  message: string;
}

interface PreparedVideo {
  blob: Blob;
  probe: VideoProbeResult;
  fileName: string;
  serverVideoId?: string;
  transcoded: boolean;
}

interface BackgroundVideoPanelProps {
  customBackground: CustomBackground;
  /** 歌曲时长（秒），用来说明列表会循环还是被截断 */
  songDuration?: number;
  onChange: (next: CustomBackground) => void;
  /** 列表删空后背景回到情绪动态默认，但面板要留在“上传视频”这一页 */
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
  const videoBg = isVideoBackground(customBackground) ? customBackground : null;
  const items = getBackgroundVideos(customBackground);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ label: string; ratio?: number } | null>(null);
  const [issues, setIssues] = useState<VideoIssue[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  // 读文件 / 转码 / 下载是异步的，一次还可能加好几条：每加完一条就按“此刻的列表”接上去。
  // 这里记着最新的背景（每次渲染跟上 props，自己提交后立刻更新，不等下一次渲染）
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
  const maxCount = Math.max(1, config?.limits.shareVideoMaxCount ?? DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS);
  const canImportUrl = Boolean(config?.videoUrlImport);
  const urlMaxMinutes = config?.limits.videoUrlMaxMinutes;

  const selectedIndex = Math.max(
    0,
    items.findIndex((item) => item.id === selectedId),
  );
  const selected = items[selectedIndex] ?? null;

  useArrowKeyItemNav(
    items.length > 1,
    items.map((item) => item.id),
    selectedIndex,
    setSelectedId,
  );

  /** 提交一份新的列表（空列表 = 移除视频背景）。压暗与虚化是整个背景共用的，沿用现有的值。 */
  const commitList = (nextItems: BackgroundVideoItem[]) => {
    if (nextItems.length === 0) {
      latestRef.current = { type: 'theme' };
      onRemove();
      return;
    }
    const current = latestRef.current;
    const shared =
      current.type === 'video' || current.type === 'image'
        ? current
        : { scrimOpacity: DEFAULT_VIDEO_SCRIM_OPACITY, blurPx: 0 };
    const next = buildVideoBackground(nextItems, shared);
    latestRef.current = next;
    onChange(next);
  };

  const commitItems = (itemIds: readonly string[] | 'all', fn: (item: BackgroundVideoItem) => BackgroundVideoItem) => {
    const current = latestRef.current;
    if (!isVideoBackground(current)) return;
    const next = patchBackgroundVideos(current, itemIds, fn);
    latestRef.current = next;
    onChange(next);
  };

  const pushIssue = (name: string, message: string) => {
    if (!mountedRef.current) return;
    setIssues((prev) => [...prev, { key: `${Date.now()}_${prev.length}_${Math.random().toString(36).slice(2, 6)}`, name, message }]);
  };

  const runTask = async (task: (signal: AbortSignal) => Promise<void>) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setNotice(null);
    setUrlError(null);
    try {
      await task(controller.signal);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  };

  /**
   * 让一个视频文件变成浏览器能播的样子：能直接解的原样用；解不了的交给服务器转成 MP4。
   * 本地选的文件与从链接取回的文件走的是同一条路。
   */
  const prepareVideo = async (
    source: { blob: Blob; fileName: string; serverVideoId?: string; fromUrl: boolean },
    signal: AbortSignal,
    progressPrefix: string,
  ): Promise<PreparedVideo> => {
    const { fromUrl } = source;
    // 浏览器录出来的 WebM 没有 seek 索引：先补上，否则拖动后画面会停很久才跟上。已在服务器上有一份的不改
    const indexed = source.serverVideoId ? source.blob : await addWebmSeekIndex(source.blob);
    if (indexed !== source.blob) {
      try {
        const probe = await probeVideoBlob(indexed);
        return { blob: indexed, probe, fileName: source.fileName, transcoded: false };
      } catch {
        // 补过索引的反而放不了：下面照原文件处理
      }
    }
    try {
      const probe = await probeVideoBlob(source.blob);
      return { blob: source.blob, probe, fileName: source.fileName, serverVideoId: source.serverVideoId, transcoded: false };
    } catch (err) {
      if (!(err instanceof UnsupportedVideoError)) throw err;
    }
    // 浏览器解不了这个格式 / 编码：交给服务器转成 MP4 再用
    if (!canTranscode) {
      throw new Error(
        fromUrl
          ? '该链接的视频编码浏览器无法播放，本站也未开启服务器转码。请先自行下载并转成 MP4（H.264），再用本地文件添加。'
          : '浏览器无法解码该视频格式，本站也未开启服务器转码。请先在本地转成 MP4（H.264）或 WebM 后再添加。',
      );
    }
    if (!source.serverVideoId && maxUploadBytes && source.blob.size > maxUploadBytes) {
      throw new Error(
        `浏览器无法直接解码该视频格式；文件 ${formatMb(source.blob.size)} MB 超过服务器转码上限 ${formatMb(
          maxUploadBytes,
        )} MB，请先在本地转成 MP4（H.264）后再添加。`,
      );
    }
    const result = await transcodeBackgroundVideo(source.blob, {
      fileName: source.fileName,
      mimeType: source.blob.type,
      // 从链接导入的文件已经在服务器上，不用再传一遍
      serverVideoId: source.serverVideoId,
      signal,
      onProgress: (ratio, label) =>
        mountedRef.current &&
        setBusy({ label: `${progressPrefix}浏览器无法直接播放该${fromUrl ? '视频的编码' : '格式'}，${label}`, ratio }),
    });
    let probe: VideoProbeResult;
    try {
      probe = await probeVideoBlob(result.blob);
    } catch {
      throw new Error(`服务器转码后的视频仍无法在本浏览器播放，请换一个视频${fromUrl ? '链接' : '文件'}。`);
    }
    return {
      blob: result.blob,
      probe,
      fileName: fromUrl ? source.fileName.replace(/\.[^.]*$/, '') + '.mp4' : source.fileName,
      serverVideoId: result.serverVideoId,
      transcoded: true,
    };
  };

  /** 把准备好的视频追加到列表末尾（不替换已有的）。返回 false = 已达条数上限，没有加。 */
  const appendVideo = (prepared: PreparedVideo): boolean => {
    const current = getBackgroundVideos(latestRef.current);
    if (current.length >= maxCount) return false;
    const { blob, probe } = prepared;
    // 新加的一条沿用上一条的原音处理与填充方式（通常整组视频用同一种）；焦点跟画面走，从居中开始
    const template = current[current.length - 1];
    const item: BackgroundVideoItem = {
      id: createVideoItemId(),
      videoId: registerBackgroundVideoBlob(blob, prepared.serverVideoId),
      fileName: prepared.fileName,
      mimeType: blob.type || undefined,
      duration: probe.duration,
      width: probe.width,
      height: probe.height,
      sizeBytes: blob.size,
      hasAudio: probe.hasAudio,
      posterDataUrl: probe.posterDataUrl,
      audioMode: probe.hasAudio === false ? 'mute' : resolveVideoAudioMode(template?.audioMode),
      audioReductionPercent: clampAudioReductionPercent(template?.audioReductionPercent),
      fit: template?.fit,
    };
    commitList(appendVideoItems(current, [item]));
    if (mountedRef.current) setSelectedId(item.id);
    return true;
  };

  const limitMessage = `列表已有 ${maxCount} 条，达到上限，未添加。请先移除不需要的视频。`;

  const handleSelectFiles = (fileList: FileList | null) => {
    const files = fileList ? Array.from(fileList) : [];
    if (files.length === 0) return;
    setIssues([]);
    void runTask(async (signal) => {
      let added = 0;
      let transcoded = 0;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (signal.aborted || !mountedRef.current) return;
        // 一个文件失败不影响其余：记下这一条的原因，接着处理下一个
        if (getBackgroundVideos(latestRef.current).length >= maxCount) {
          pushIssue(file.name, limitMessage);
          continue;
        }
        const prefix = files.length > 1 ? `第 ${i + 1} / ${files.length} 个：` : '';
        setBusy({ label: `${prefix}正在读取视频 ${file.name}...` });
        try {
          const prepared = await prepareVideo({ blob: file, fileName: file.name, fromUrl: false }, signal, prefix);
          if (signal.aborted || !mountedRef.current) return;
          if (!appendVideo(prepared)) {
            pushIssue(file.name, limitMessage);
            continue;
          }
          added += 1;
          if (prepared.transcoded) transcoded += 1;
        } catch (err) {
          if (isAbort(err)) return;
          pushIssue(file.name, (err as Error)?.message || '处理视频失败，请重试。');
        }
      }
      if (!mountedRef.current || added === 0) return;
      setNotice(
        `已添加 ${added} 条视频${
          transcoded > 0 ? `（其中 ${transcoded} 条浏览器无法直接播放，已由服务器转码为 MP4）` : ''
        }。`,
      );
    });
  };

  const handleImportUrl = () => {
    if (busy) return;
    const parsed = parseVideoImportUrl(urlInput);
    if (!parsed.ok) {
      setNotice(null);
      setUrlError(describeVideoUrlRejection(parsed.reason));
      return;
    }
    if (items.length >= maxCount) {
      setNotice(null);
      setUrlError(limitMessage);
      return;
    }
    void runTask(async (signal) => {
      setBusy({ label: '正在解析视频链接...' });
      try {
        const imported = await importBackgroundVideoFromUrl(parsed.url, {
          signal,
          onProgress: (ratio, label) => mountedRef.current && setBusy({ label, ratio }),
        });
        // 取回来之后它就是一个普通的视频文件：与本地文件走同一条路
        const prepared = await prepareVideo(
          { blob: imported.blob, fileName: imported.fileName, serverVideoId: imported.serverVideoId, fromUrl: true },
          signal,
          '',
        );
        if (signal.aborted || !mountedRef.current) return;
        if (!appendVideo(prepared)) {
          setUrlError(limitMessage);
          return;
        }
        setUrlInput('');
        setNotice(
          `已从链接添加视频（${prepared.probe.width}×${prepared.probe.height}，${formatMb(prepared.blob.size)} MB）${
            prepared.transcoded ? '，并由服务器转码为 MP4' : ''
          }。`,
        );
      } catch (err) {
        // 这一条链接失败只报这一条：列表里已有的视频不受影响，输入框里的链接留着方便改
        if (!isAbort(err) && mountedRef.current) {
          setUrlError((err as Error)?.message || '从链接添加视频失败，请重试。');
        }
      }
    });
  };

  // ---- 分享额度：条数与合计体积 ----
  const usage = getVideoShareUsage(
    items.map((item) => item.sizeBytes),
    { maxCount, maxTotalBytes: shareVideoMaxBytes },
  );
  const budgets = shareVideoMaxBytes
    ? getVideoShareBudgets(
        items.map((item) => item.duration),
        shareVideoMaxBytes,
      )
    : [];
  // 合计超限时：超出自己那一份（按时长占比）的几条压到份额以内，合计就落回上限内
  const overBudget = usage.overBytes
    ? items.filter((item, i) => (item.sizeBytes ?? 0) > (budgets[i] ?? 0))
    : [];
  const canCompress = overBudget.length > 0 && canTranscode;

  const handleCompress = () => {
    if (!shareVideoMaxBytes) return;
    const targets = overBudget.map((item) => ({ item, budget: budgets[items.indexOf(item)] ?? 0 }));
    setIssues([]);
    void runTask(async (signal) => {
      let done = 0;
      let savedBytes = 0;
      for (let i = 0; i < targets.length; i += 1) {
        const { item, budget } = targets[i];
        if (signal.aborted || !mountedRef.current) return;
        const name = item.fileName || '背景视频';
        const prefix = targets.length > 1 ? `第 ${i + 1} / ${targets.length} 条：` : '';
        try {
          const entry = getBackgroundVideo(item.videoId);
          if (!entry?.blob) throw new Error('视频文件已失效，请移除后重新添加。');
          if (!entry.serverVideoId && maxUploadBytes && entry.blob.size > maxUploadBytes) {
            throw new Error(
              `文件 ${formatMb(entry.blob.size)} MB 超过服务器转码上限 ${formatMb(maxUploadBytes)} MB，请先在本地压缩后重新添加。`,
            );
          }
          const source = entry.blob;
          const result = await transcodeBackgroundVideo(source, {
            fileName: item.fileName,
            mimeType: item.mimeType,
            // 从链接导入 / 上传过的视频服务器上已有一份，不必再传
            serverVideoId: entry.serverVideoId,
            targetBytes: budget,
            signal,
            onProgress: (ratio, label) => mountedRef.current && setBusy({ label: `${prefix}${label}`, ratio }),
          });
          const probe = await probeVideoBlob(result.blob);
          if (signal.aborted || !mountedRef.current) return;
          // 同一段视频换了个文件：位置、原音、构图照旧；封面是某一帧画面，同一段视频沿用
          const latest = getBackgroundVideos(latestRef.current).find((it) => it.id === item.id);
          if (!latest) continue; // 压缩途中被用户移除了
          const { coverTimeSec: _t, coverDataUrl: _d, ...rest } = latest;
          commitList(
            replaceVideoItem(getBackgroundVideos(latestRef.current), item.id, {
              ...rest,
              ...(readVideoCover({ ...latest, duration: probe.duration }) ?? {}),
              videoId: registerBackgroundVideoBlob(result.blob, result.serverVideoId),
              mimeType: result.blob.type || undefined,
              duration: probe.duration,
              width: probe.width,
              height: probe.height,
              sizeBytes: result.blob.size,
              hasAudio: probe.hasAudio,
              posterDataUrl: probe.posterDataUrl ?? latest.posterDataUrl,
              audioMode: probe.hasAudio === false ? 'mute' : latest.audioMode,
            }),
          );
          done += 1;
          savedBytes += Math.max(0, source.size - result.blob.size);
        } catch (err) {
          if (isAbort(err)) return;
          pushIssue(name, (err as Error)?.message || '压缩失败，请重试。');
        }
      }
      if (mountedRef.current && done > 0) {
        setNotice(`已压缩 ${done} 条视频，共减小 ${formatMb(savedBytes)} MB。`);
      }
    });
  };

  const handleRemoveItem = (id: string) => {
    setNotice(null);
    const current = getBackgroundVideos(latestRef.current);
    setSelectedId(pickSelectionAfterRemove(current, id, selected?.id ?? null));
    commitList(removeVideoItem(current, id));
  };

  const handleClearAll = () => {
    abortRef.current?.abort();
    setIssues([]);
    setNotice(null);
    setSelectedId(null);
    commitList([]);
  };

  const handleMove = (from: number, to: number) => {
    const current = getBackgroundVideos(latestRef.current);
    if (from === to || to < 0 || to >= current.length) return;
    commitList(moveVideoItem(current, from, to));
  };

  const timing = getVideoPlaylistTiming(
    items.map((item) => item.duration),
    songDuration,
  );
  const timingNote = (() => {
    if (timing.mode === 'loop') {
      return items.length > 1
        ? `比歌曲短，整表循环约 ${formatVideoPlaylistLoops(timing.loops)} 遍`
        : `比歌曲短，循环约 ${formatVideoPlaylistLoops(timing.loops)} 遍`;
    }
    if (timing.mode === 'cut') {
      if (items.length <= 1) return `比歌曲长，只使用前 ${formatVideoDuration(songDuration ?? 0)}`;
      const unused = timing.unusedCount ?? 0;
      return `比歌曲长，在歌曲结束处截断：播到第 ${(timing.cutIndex ?? 0) + 1} 条的 ${formatVideoDuration(
        timing.cutVideoTime ?? 0,
      )}${unused > 0 ? `，后面 ${unused} 条不会出现` : ''}`;
    }
    if (timing.mode === 'fit') return '与歌曲一样长，正好播一遍';
    return null;
  })();

  const audioMode = resolveVideoAudioMode(selected?.audioMode);
  const reduction = clampAudioReductionPercent(selected?.audioReductionPercent);
  const noAudioTrack = selected?.hasAudio === false;
  const atLimit = items.length >= maxCount;
  const addDisabled = Boolean(busy) || atLimit;

  return (
    <div className="mt-4 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input
          id="bg-video-upload-input"
          type="file"
          accept={VIDEO_ACCEPT}
          multiple
          className="sr-only"
          disabled={addDisabled}
          onChange={(e) => {
            handleSelectFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <label
          htmlFor="bg-video-upload-input"
          aria-disabled={addDisabled}
          title={atLimit ? `最多 ${maxCount} 条` : undefined}
          className={`inline-flex items-center gap-2 rounded-lg bg-[#E04F33] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#C94329] ${
            addDisabled ? 'cursor-default opacity-70' : 'cursor-pointer'
          }`}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : items.length > 0 ? (
            <Plus className="h-3.5 w-3.5" />
          ) : (
            <Upload className="h-3.5 w-3.5" />
          )}
          <span>
            {busy ? '正在处理视频...' : items.length > 0 ? '添加背景视频（可多选）' : '选择本地视频（支持多选）'}
          </span>
        </label>

        {items.length > 0 && !busy && (
          <span className="min-w-0 text-xs text-[#A1A1AA]" data-testid="bg-video-summary">
            已添加 <span className="font-mono text-[#F4F2ED]">{items.length}</span> 条 · 总时长{' '}
            <span className="font-mono text-[#F4F2ED]">{formatVideoDuration(timing.totalDuration)}</span>
            {songDuration && songDuration > 0 ? ` · 歌曲 ${formatVideoDuration(songDuration)}` : ''}
            {timingNote ? ` · ${timingNote}` : ''}
          </span>
        )}

        {items.length === 0 && !busy && (
          <span className="text-xs text-[#A1A1AA]">
            支持 MP4、MOV、WebM 等常见格式；浏览器无法直接播放的格式
            {canTranscode ? '会自动由服务器转码为 MP4' : '请先转成 MP4（H.264）'}
          </span>
        )}

        {items.length > 0 && !busy && (
          <button
            type="button"
            onClick={handleClearAll}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-1.5 text-xs text-[#A1A1AA] transition-colors hover:border-red-400/40 hover:text-red-300 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{items.length > 1 ? '清空全部' : '移除视频'}</span>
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
                if (urlError) setUrlError(null);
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
              <span>{items.length > 0 ? '从链接添加' : '从链接导入'}</span>
            </button>
          </div>
          {urlError && (
            <p className="text-xs text-red-300" role="alert" data-testid="bg-video-error">
              {urlError}
            </p>
          )}
          <p className="text-[11px] leading-relaxed text-[#71717A]">
            支持 YouTube、哔哩哔哩等视频网站的播放页链接，或直接指向视频文件的链接，一次添加一条。视频由服务器下载（最高
            720p{urlMaxMinutes ? `，时长不超过 ${urlMaxMinutes} 分钟` : ''}
            {maxUploadBytes ? `，体积不超过 ${Math.round(maxUploadBytes / 1024 / 1024)} MB` : ''}
            ）后加到列表末尾，之后与本地上传的视频用法相同。请确认你有权使用该视频。
          </p>
        </div>
      )}

      <p className="text-[11px] leading-relaxed text-[#71717A]" data-testid="bg-video-limits">
        最多添加 {maxCount} 条视频，按列表顺序依次播放（条与条之间直接切换）；总时长短于歌曲时整表循环，长于歌曲时在歌曲结束处截断。
        {shareVideoMaxBytes
          ? `生成分享链接时，全部视频合计不能超过 ${formatMb(shareVideoMaxBytes)} MB（预览与导出不受合计体积限制）。`
          : ''}
        {items.length > 0 && (
          <span className={usage.overBytes ? 'text-amber-300' : 'text-[#A1A1AA]'}>
            {' '}
            当前 {usage.count} / {maxCount} 条
            {shareVideoMaxBytes
              ? ` · 合计 ${formatMb(usage.totalBytes)} / ${formatMb(shareVideoMaxBytes)} MB`
              : ` · 合计 ${formatMb(usage.totalBytes)} MB`}
          </span>
        )}
      </p>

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

      {issues.length > 0 && (
        <div
          role="alert"
          data-testid="bg-video-issues"
          className="rounded-lg border border-red-400/30 bg-red-950/20 p-3 text-xs text-red-200"
        >
          <div className="flex items-start justify-between gap-3">
            <span className="font-medium">
              {issues.length} 个视频没有处理成功{items.length > 0 ? '，其余视频不受影响' : ''}：
            </span>
            <button
              type="button"
              aria-label="关闭失败提示"
              onClick={() => setIssues([])}
              className="rounded p-0.5 text-red-200/70 hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <ul className="mt-1.5 space-y-1">
            {issues.map((issue) => (
              <li key={issue.key} className="leading-relaxed">
                <span className="font-medium text-red-100">{issue.name}</span>
                <span className="text-red-200/90">：{issue.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {notice && <p className="text-xs text-[#A1A1AA]">{notice}</p>}

      {items.length > 0 && (
        <div
          data-testid="bg-video-list"
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4"
          aria-label="背景视频播放列表"
        >
          {items.map((item, idx) => {
            const labelName = item.fileName || `视频 ${idx + 1}`;
            const isSelected = idx === selectedIndex;
            const framing = resolveImageFraming(item);
            const thumb = item.coverDataUrl ?? item.posterDataUrl;
            const audible = getVideoAudioGain(item) > 0;
            const neverShown = timing.mode === 'cut' && idx > (timing.cutIndex ?? 0);
            const isDropTarget = dropIndex === idx && dragIndex !== null && dragIndex !== idx;
            return (
              <div
                key={item.id}
                data-testid="bg-video-thumb"
                data-bg-video-id={item.id}
                data-selected={isSelected ? 'true' : undefined}
                draggable={items.length > 1 && !busy}
                onDragStart={(e) => {
                  setDragIndex(idx);
                  e.dataTransfer.effectAllowed = 'move';
                  // Firefox 要求拖动时带数据
                  e.dataTransfer.setData('text/plain', item.id);
                }}
                onDragOver={(e) => {
                  if (dragIndex === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropIndex !== idx) setDropIndex(idx);
                }}
                onDrop={(e) => {
                  if (dragIndex === null) return;
                  e.preventDefault();
                  handleMove(dragIndex, idx);
                  setDragIndex(null);
                  setDropIndex(null);
                }}
                onDragEnd={() => {
                  setDragIndex(null);
                  setDropIndex(null);
                }}
                className={`group overflow-hidden rounded-lg border bg-[#0A0A0C] transition-opacity ${
                  isDropTarget
                    ? 'border-[#E04F33] ring-2 ring-[#E04F33]/60'
                    : isSelected
                      ? 'border-[#E04F33]'
                      : 'border-white/10'
                } ${dragIndex === idx ? 'opacity-40' : ''}`}
              >
                <div className="relative aspect-video w-full overflow-hidden bg-black/40">
                  {thumb ? (
                    <img
                      src={thumb}
                      alt={labelName}
                      draggable={false}
                      className={`h-full w-full ${framing.fit === 'cover' ? 'object-cover' : 'object-contain'} ${
                        neverShown ? 'opacity-45' : ''
                      }`}
                      style={
                        framing.crop && item.width > 0 && item.height > 0
                          ? getFramedImageStyle(framing, item, { width: 16, height: 9 })
                          : framing.fit === 'cover'
                            ? { objectPosition: `${framing.focalX * 100}% ${framing.focalY * 100}%` }
                            : undefined
                      }
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[#71717A]">
                      <Film className="h-6 w-6" />
                    </div>
                  )}
                  <button
                    type="button"
                    aria-label={`编辑视频 ${labelName} 的封面、原音、画面裁切与构图`}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedId(item.id)}
                    className="absolute inset-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#E04F33]"
                  />
                  <span className="pointer-events-none absolute left-2 top-2 inline-flex items-center gap-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-[#F4F2ED]">
                    <span>#{idx + 1}</span>
                    <Film className="h-3 w-3" />
                    <span>{formatVideoDuration(item.duration)}</span>
                  </span>
                  <span className="pointer-events-none absolute bottom-1.5 left-2 flex items-center gap-1">
                    <span
                      className="inline-flex items-center rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-[#F4F2ED]"
                      title={audible ? '保留原音' : '无原音 / 已去除原音'}
                    >
                      {audible ? <Volume2 className="h-3 w-3" /> : <VolumeX className="h-3 w-3 text-[#A1A1AA]" />}
                    </span>
                    {framing.crop && (
                      <span className="rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-[#F4F2ED]">已裁切</span>
                    )}
                    {framing.fit !== 'cover' && (
                      <span className="rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-[#F4F2ED]">
                        {FIT_MODE_OPTIONS.find((o) => o.id === framing.fit)?.label}
                      </span>
                    )}
                    {neverShown && (
                      <span className="rounded bg-amber-500/85 px-1.5 py-0.5 text-[10px] font-medium text-[#1A1206]">
                        歌曲结束前轮不到
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除背景视频 ${labelName}`}
                    disabled={Boolean(busy)}
                    onClick={() => handleRemoveItem(item.id)}
                    className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md bg-black/75 text-[#D4D4D8] transition-colors hover:bg-[#E04F33] hover:text-white cursor-pointer disabled:cursor-default disabled:opacity-40"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="flex items-center justify-between gap-1.5 px-2 py-2">
                  <span className="flex min-w-0 items-center gap-1">
                    {items.length > 1 && (
                      <GripVertical
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 shrink-0 text-[#71717A] ${busy ? '' : 'cursor-grab'}`}
                      />
                    )}
                    <span title={labelName} className="truncate text-[11px] text-[#D4D4D8]">
                      {labelName}
                    </span>
                  </span>
                  {items.length > 1 && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={idx === 0 || Boolean(busy)}
                        aria-label={`前移背景视频 ${labelName}`}
                        onClick={() => handleMove(idx, idx - 1)}
                        className="rounded p-0.5 text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-30 cursor-pointer disabled:cursor-default"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === items.length - 1 || Boolean(busy)}
                        aria-label={`后移背景视频 ${labelName}`}
                        onClick={() => handleMove(idx, idx + 1)}
                        className="rounded p-0.5 text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-30 cursor-pointer disabled:cursor-default"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {items.length > 1 && (
        <p className="text-[11px] text-[#71717A]">
          拖动缩略图或用 ‹ › 调整播放顺序；点缩略图选择要编辑的那一条（键盘 ← / → 也可以切换）。
        </p>
      )}

      {items.length > 0 && usage.overBytes && shareVideoMaxBytes && (
        <div
          data-testid="bg-video-share-limit"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-950/25 p-3 text-xs text-amber-100"
        >
          <div className="flex min-w-0 items-start gap-2">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>
              {items.length > 1 ? `${items.length} 条视频合计` : '视频'} {formatMb(usage.totalBytes)} MB，超过分享链接的视频上限{' '}
              {formatMb(shareVideoMaxBytes)} MB：预览与导出不受影响，生成分享链接前需要先压缩、移除几条或换用更短的视频。
            </span>
          </div>
          {canCompress && (
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={handleCompress}
              className="rounded-lg bg-amber-500/90 px-3 py-1.5 text-xs font-semibold text-[#1A1206] hover:bg-amber-400 disabled:opacity-60 cursor-pointer"
            >
              {overBudget.length > 1 ? `由服务器压缩其中 ${overBudget.length} 条` : '由服务器压缩为 720p'}
            </button>
          )}
        </div>
      )}

      {selected && (
        <p className="text-xs text-[#A1A1AA]" data-testid="bg-video-editing">
          {items.length > 1 ? `正在编辑 #${selectedIndex + 1}：` : '当前视频：'}
          <span className="text-[#F4F2ED]">{selected.fileName || '自定义视频'}</span> ·{' '}
          {formatVideoDuration(selected.duration)} · {selected.width}×{selected.height}
          {selected.sizeBytes ? ` · ${formatMb(selected.sizeBytes)} MB` : ''}
        </p>
      )}

      {selected && (
        <VideoCoverPicker
          key={selected.videoId || selected.id}
          video={selected}
          isFirst={selectedIndex === 0}
          src={getBackgroundVideo(selected.videoId)?.url ?? null}
          disabled={Boolean(busy)}
          onCommit={(cover) => {
            // 截图是异步的：按最新的设置接上（期间可能调过别的滑块、换过顺序）
            commitItems([selected.id], (item) => setVideoCover(item, cover));
          }}
          onShowInPreview={onShowCoverInPreview}
        />
      )}

      {selected && (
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
                <span>{items.length > 1 ? `视频原音 · #${selectedIndex + 1}` : '视频原音'}</span>
              </h3>
              <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
                {noAudioTrack
                  ? '该视频没有音轨，轮到它时只有歌曲的声音'
                  : AUDIO_MODE_OPTIONS.find((opt) => opt.id === audioMode)?.hint}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {items.length > 1 && (
                <button
                  type="button"
                  onClick={() =>
                    commitItems('all', (item) => ({
                      ...item,
                      // 没有音轨的视频保持去除原音
                      audioMode: item.hasAudio === false ? 'mute' : audioMode,
                      audioReductionPercent: reduction,
                    }))
                  }
                  className="rounded border border-white/10 px-2 py-1 text-[11px] text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
                >
                  原音设置应用到全部 {items.length} 条
                </button>
              )}
              <div
                role="radiogroup"
                aria-label="视频原音处理"
                className="flex items-center rounded-lg border border-white/10 bg-[#111114] p-0.5"
              >
                {AUDIO_MODE_OPTIONS.map((opt) => {
                  const isOn = audioMode === opt.id;
                  const disabled = noAudioTrack && opt.id === 'keep';
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isOn}
                      disabled={disabled}
                      title={disabled ? '该视频没有音轨' : opt.hint}
                      onClick={() => commitItems([selected.id], (item) => ({ ...item, audioMode: opt.id }))}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap ${
                        isOn ? 'bg-[#E04F33] text-white' : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
                      } ${disabled ? 'cursor-default opacity-40 hover:text-[#A1A1AA]' : 'cursor-pointer'}`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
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
                onChange={(e) => {
                  const value = clampAudioReductionPercent(Number(e.target.value));
                  commitItems([selected.id], (item) => ({ ...item, audioReductionPercent: value }));
                }}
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

      {selected && (
        <VideoCropEditor
          key={`crop-${selected.id}`}
          video={selected}
          index={selectedIndex}
          count={items.length}
          src={getBackgroundVideo(selected.videoId)?.url ?? null}
          onCommit={(patch) => commitItems([selected.id], (item) => ({ ...item, ...patch }))}
          onApplyToAll={(crop) => commitItems('all', (item) => applySourceCrop(item, crop))}
        />
      )}

      {videoBg && selected && selected.posterDataUrl && (
        <BackgroundFramingEditor
          kind="video"
          item={{
            id: selected.id,
            dataUrl: selected.posterDataUrl,
            fileName: selected.fileName,
            focalX: selected.focalX,
            focalY: selected.focalY,
            fit: selected.fit,
            crop: selected.crop,
          }}
          index={selectedIndex}
          imageCount={items.length}
          scrimOpacity={videoBg.scrimOpacity}
          blurPx={videoBg.blurPx}
          onCommit={(framingPatch) => {
            const current = latestRef.current;
            if (!isVideoBackground(current)) return;
            const next = updateBackgroundVideoFraming(current, [selected.id], framingPatch);
            latestRef.current = next;
            onChange(next);
          }}
          onApplyFitToAll={(fit) => {
            const current = latestRef.current;
            if (!isVideoBackground(current)) return;
            const next = updateBackgroundVideoFraming(current, 'all', { fit });
            latestRef.current = next;
            onChange(next);
          }}
          onNavigate={(nextIndex) => {
            const next = items[nextIndex];
            if (next) setSelectedId(next.id);
          }}
        />
      )}

      {videoBg && items.length > 0 && (
        <div className="grid grid-cols-1 gap-4 rounded-lg border border-white/10 bg-[#0A0A0C] p-4 sm:grid-cols-2">
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <label htmlFor="bg-video-scrim-range" className="text-[#D4D4D8]">
                背景压暗遮罩（提升歌词对比度{items.length > 1 ? '，全部视频共用' : ''}）
              </label>
              <span className="font-mono text-[#A1A1AA] tabular-nums">
                {Math.round(videoBg.scrimOpacity * 100)}%
              </span>
            </div>
            <input
              id="bg-video-scrim-range"
              type="range"
              min={0}
              max={MAX_VIDEO_SCRIM_OPACITY}
              step={0.05}
              value={videoBg.scrimOpacity}
              onChange={(e) => {
                const current = latestRef.current;
                if (!isVideoBackground(current)) return;
                const next = { ...current, scrimOpacity: Number(e.target.value) };
                latestRef.current = next;
                onChange(next);
              }}
              className="w-full accent-[#E04F33] cursor-pointer"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <label htmlFor="bg-video-blur-range" className="text-[#D4D4D8]">
                背景景深虚化{items.length > 1 ? '（全部视频共用）' : ''}
              </label>
              <span className="font-mono text-[#A1A1AA] tabular-nums">{videoBg.blurPx}px</span>
            </div>
            <input
              id="bg-video-blur-range"
              type="range"
              min={0}
              max={MAX_VIDEO_BLUR_PX}
              step={1}
              value={videoBg.blurPx}
              onChange={(e) => {
                const current = latestRef.current;
                if (!isVideoBackground(current)) return;
                const next = { ...current, blurPx: Number(e.target.value) };
                latestRef.current = next;
                onChange(next);
              }}
              className="w-full accent-[#E04F33] cursor-pointer"
            />
          </div>
        </div>
      )}
    </div>
  );
}
