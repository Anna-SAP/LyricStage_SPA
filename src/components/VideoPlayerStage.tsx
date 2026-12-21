import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize2,
  Download,
  Share2,
  SlidersHorizontal,
  Copy,
  Check,
  Loader2,
  Palette,
  LayoutGrid,
  Baseline,
} from 'lucide-react';
import { formatTimecode, getAudioEnergyAtTime } from '../audio/audioUtils';
import { getActiveLyricState } from '../core/alignment';
import { normalizeBackgroundImages } from '../core/backgroundCarousel';
import type { FrameAspect } from '../core/backgroundFraming';
import {
  describeVideoAudio,
  getVideoAudioGain,
  getVideoCatchUpRate,
  isVideoBackground,
  mapSongTimeToVideoTime,
  readVideoCover,
  shouldResyncVideo,
} from '../core/backgroundVideo';
import {
  applyTranslationsToAlignedLines,
  buildBilingualTxtFileName,
  formatBilingualTxtDownload,
  formatBilingualTxtExport,
} from '../core/bilingualTranslate';
import { getLyricColorOption, normalizeLyricColor } from '../core/lyricColor';
import { getLyricPositionLabel, normalizeLyricPosition } from '../core/lyricPosition';
import {
  getVisibleLyricLineText,
  hasBilingualTranslations,
  resolveBilingualDisplayMode,
} from '../core/lyrics';
import {
  formatTitleDisplayText,
  getEffectiveTitleTranslation,
  nextBilingualModeAfterEdit,
  normalizeTitleTranslation,
  resolveTitleDisplay,
} from '../core/songTitle';
import { getVisualTheme } from '../core/themes';
import {
  isMoodLabelEdited,
  nextMoodLabelAfterEdit,
  normalizeTitleCardPosition,
  resolveMoodLabel,
} from '../core/titleCard';
import { useLoadedImages } from '../hooks/useLoadedImages';
import { useLyricTranslation, type TranslationApplyExtras } from '../hooks/useLyricTranslation';
import { renderLyricVideoFrame } from '../renderer/lyricVideoRenderer';
import type {
  AlignedLine,
  BilingualDisplayMode,
  CustomBackground,
  LyricPosition,
  LyricVideoProject,
} from '../types/lyricVideo';
import { getBackgroundVideo } from '../video/backgroundVideoStore';
import { BackgroundDrawer } from './BackgroundDrawer';
import { LyricColorDrawer } from './LyricColorDrawer';
import { LyricPositionDrawer } from './LyricPositionDrawer';
import { LyricTranslationToolbar } from './LyricTranslationToolbar';
import { TimingDrawer } from './TimingDrawer';
import { TitleCardControls } from './TitleCardControls';
import { TitleTranslationField } from './TitleTranslationField';

const STAGE_ASPECT_OPTIONS: ReadonlyArray<{ id: FrameAspect; label: string; title: string }> = [
  { id: '16:9', label: '16:9', title: '横屏预览（与 16:9 导出一致）' },
  { id: '9:16', label: '9:16', title: '竖屏预览（与 9:16 导出一致）' },
];

const BILINGUAL_MODE_OPTIONS: ReadonlyArray<{ id: BilingualDisplayMode; label: string }> = [
  { id: 'bilingual', label: '双语' },
  { id: 'original', label: '仅原文' },
  { id: 'translation', label: '仅译文' },
];

interface VideoPlayerStageProps {
  project: LyricVideoProject;
  audioUrl: string;
  peaks: number[];
  sunoCoverDataUrl?: string | null;
  isShareView: boolean;
  isSharing: boolean;
  /** 生成分享链接过程中的进度文字（例如正在上传背景视频），没有时按钮显示默认文案 */
  sharingLabel?: string | null;
  shareUrl: string | null;
  shareError: string | null;
  onUpdateProject: (updated: LyricVideoProject) => void;
  onOpenExport: () => void;
  onCreateShareLink: () => void;
  /** 预览画幅，与导出画幅同步；缺省为 16:9 */
  stageAspect?: FrameAspect;
  onChangeStageAspect?: (aspect: FrameAspect) => void;
}

export function VideoPlayerStage({
  project,
  audioUrl,
  peaks,
  sunoCoverDataUrl,
  isShareView,
  isSharing,
  sharingLabel,
  shareUrl,
  shareError,
  onUpdateProject,
  onOpenExport,
  onCreateShareLink,
  stageAspect = '16:9',
  onChangeStageAspect,
}: VideoPlayerStageProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageBoxRef = useRef<HTMLDivElement | null>(null);
  const bgImageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const bgImagesRef = useRef<Array<HTMLImageElement | null>>([]);
  const bgVideoRef = useRef<HTMLVideoElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const [timingOpen, setTimingOpen] = useState(false);
  const [bgDrawerOpen, setBgDrawerOpen] = useState(false);
  const [positionDrawerOpen, setPositionDrawerOpen] = useState(false);
  const [colorDrawerOpen, setColorDrawerOpen] = useState(false);
  const [bgImageVersion, setBgImageVersion] = useState(0);
  const [copied, setCopied] = useState(false);

  const currentTimeRef = useRef(0);
  const lastUiSyncRef = useRef(0);
  const projectRef = useRef(project);
  projectRef.current = project;

  const translationCtrl = useLyricTranslation<{
    lines: AlignedLine[];
    rawLyrics: string;
    titleTranslation?: string;
    bilingualDisplayMode?: BilingualDisplayMode;
  }>();

  useEffect(() => {
    translationCtrl.resetHistory();
  }, [project.id, project.createdAt, translationCtrl.resetHistory]);

  const theme = getVisualTheme(project.analysis?.directionId);
  const duration = Math.max(1, project.duration);

  const activeState = getActiveLyricState(project.lines, currentTime, project.timingOffset);

  const bgImageItems = normalizeBackgroundImages(project.customBackground);
  const bgImageKey = bgImageItems.map((item) => item.dataUrl).join('||');

  useEffect(() => {
    const urls = bgImageKey ? bgImageKey.split('||') : [];
    if (urls.length === 0) {
      bgImagesRef.current = [];
      setBgImageVersion((v) => v + 1);
      return;
    }

    let cancelled = false;
    const syncList = () => {
      if (cancelled) return;
      bgImagesRef.current = urls.map((url) => bgImageCacheRef.current.get(url) ?? null);
      setBgImageVersion((v) => v + 1);
    };

    syncList();

    urls.forEach((url) => {
      if (bgImageCacheRef.current.has(url)) return;
      const img = new Image();
      img.onload = () => {
        bgImageCacheRef.current.set(url, img);
        syncList();
      };
      img.onerror = () => {
        syncList();
      };
      img.src = url;
    });

    return () => {
      cancelled = true;
    };
  }, [bgImageKey]);

  // ---- 视频背景：一个不可见的 <video> 跟着歌曲时间走，画面逐帧画进同一块 Canvas ----
  const videoBg = isVideoBackground(project.customBackground) ? project.customBackground : null;
  const videoSrc = videoBg ? getBackgroundVideo(videoBg.videoId)?.url ?? null : null;
  const videoDuration = videoBg?.duration ?? 0;
  const videoGain = getVideoAudioGain(videoBg);
  // 视频帧还没解出来（刚换视频 / 分享页还在缓冲）时先画封面帧
  const [videoPoster] = useLoadedImages(videoBg?.posterDataUrl ? [videoBg.posterDataUrl] : []);
  const videoPosterRef = useRef<HTMLImageElement | null>(null);
  videoPosterRef.current = videoPoster ?? null;
  // 用户选定的封面帧：未播放（停在开头）时由渲染器画它
  const videoCoverUrl = useMemo(
    () => (videoBg ? readVideoCover(videoBg)?.coverDataUrl : undefined),
    [videoBg?.coverDataUrl, videoBg?.coverTimeSec, videoBg?.duration],
  );
  const [videoCover] = useLoadedImages(videoCoverUrl ? [videoCoverUrl] : []);
  const videoCoverRef = useRef<HTMLImageElement | null>(null);
  videoCoverRef.current = videoCover ?? null;
  const videoDurationRef = useRef(0);
  videoDurationRef.current = videoDuration;

  /** 让背景视频对上歌曲时间。force：无条件对时（seek / 暂停时）；否则偏差超过阈值才动，避免卡顿。 */
  const syncBackgroundVideo = (songTime: number, force: boolean) => {
    const video = bgVideoRef.current;
    if (!video || !video.currentSrc || video.readyState < 1 || video.seeking) return;
    // 循环点以浏览器实际读到的时长为准（<video loop> 就是在那里回到开头的），读不到时用项目里记录的时长
    const loopLength =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : videoDurationRef.current;
    if (loopLength <= 0) return;
    const expected = mapSongTimeToVideoTime(songTime, loopLength);
    const needsSeek = force
      ? Math.abs(video.currentTime - expected) > 0.04
      : shouldResyncVideo(video.currentTime, expected, loopLength);
    if (needsSeek) {
      try {
        video.currentTime = expected;
      } catch {
        // 还不能 seek：下一帧再试
      }
    }
    // 播放中的小偏差（比如每次循环回到开头时慢下来的那一点）靠微调速度追平，不打断画面与原音
    const rate = force || needsSeek ? 1 : getVideoCatchUpRate(video.currentTime, expected, loopLength);
    if (Math.abs(video.playbackRate - rate) > 0.004) video.playbackRate = rate;
  };

  /** 起播背景视频。有声播放被浏览器拦下时改为静音播放：画面不能停，原音在下一次点击播放时恢复。 */
  const playBackgroundVideo = () => {
    const video = bgVideoRef.current;
    if (!video) return;
    video.play().catch(() => {
      if (video.muted) return;
      video.muted = true;
      video.play().catch(() => {});
    });
  };

  // 原音音量：去除原音 / 100% 降低 / 播放器静音时直接静音；否则按降低幅度设音量
  useEffect(() => {
    const video = bgVideoRef.current;
    if (!video) return;
    video.muted = isMuted || videoGain <= 0;
    video.volume = Math.max(0, Math.min(1, videoGain));
  }, [videoGain, isMuted, videoSrc]);

  // 跟随歌曲的播放 / 暂停
  useEffect(() => {
    const video = bgVideoRef.current;
    if (!video || !videoSrc) return;
    if (isPlaying) {
      syncBackgroundVideo(audioRef.current?.currentTime ?? currentTimeRef.current, false);
      // 每次起播都按当前设置恢复音量（上一次可能因浏览器限制被临时静音）
      video.muted = isMuted || videoGain <= 0;
      playBackgroundVideo();
    } else {
      video.pause();
      syncBackgroundVideo(currentTimeRef.current, true);
    }
  }, [isPlaying, videoSrc]);

  // 暂停状态下视频帧就绪（加载完 / seek 完）后重画一次
  useEffect(() => {
    const video = bgVideoRef.current;
    if (!video || !videoSrc) return;
    const repaint = () => setBgImageVersion((v) => v + 1);
    // 暂停时拖进度条会连续 seek：上一次 seek 完成后再对一次时，保证最后停在正确的那一帧
    const onReady = () => {
      if (video.paused) syncBackgroundVideo(currentTimeRef.current, true);
      repaint();
    };
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('seeked', onReady);
    return () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('seeked', onReady);
    };
  }, [videoSrc]);

  // Sync audio playback events
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const onPlay = () => setIsPlaying(true);
    const onPause = () => {
      setIsPlaying(false);
      currentTimeRef.current = audio.currentTime;
      setCurrentTime(audio.currentTime);
    };
    const onEnded = () => {
      setIsPlaying(false);
      currentTimeRef.current = duration;
      setCurrentTime(duration);
    };
    const onSeeked = () => {
      currentTimeRef.current = audio.currentTime;
      setCurrentTime(audio.currentTime);
    };

    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('seeked', onSeeked);

    return () => {
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('seeked', onSeeked);
    };
  }, [duration]);

  // 60fps Canvas render loop decoupled from React state re-renders
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;

    const drawFrame = () => {
      const audio = audioRef.current;
      const t = audio && !audio.paused ? audio.currentTime : currentTimeRef.current;
      currentTimeRef.current = t;
      if (isPlaying) syncBackgroundVideo(t, false);

      // Throttle React UI timecode/slider updates to ~10Hz so DOM stays stable for clicks
      const now = performance.now();
      if (isPlaying && now - lastUiSyncRef.current >= 90) {
        lastUiSyncRef.current = now;
        setCurrentTime(t);
      }

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssW = canvas.clientWidth || 1024;
      const cssH = canvas.clientHeight || 576;
      const targetW = Math.round(cssW * dpr);
      const targetH = Math.round(cssH * dpr);

      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      renderLyricVideoFrame({
        ctx,
        width: cssW,
        height: cssH,
        project,
        currentTime: t,
        audioEnergy: getAudioEnergyAtTime(peaks, duration, t),
        peaks,
        backgroundImages: bgImagesRef.current,
        backgroundImage: videoPosterRef.current,
        backgroundVideoFrame: bgVideoRef.current,
        backgroundVideoCover: videoCoverRef.current,
      });
      ctx.restore();

      if (isPlaying) {
        rafId = requestAnimationFrame(drawFrame);
      }
    };

    drawFrame();
    if (isPlaying) {
      rafId = requestAnimationFrame(drawFrame);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [project, peaks, duration, isPlaying, bgImageVersion, stageAspect, videoPoster, videoCover]);

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      // 带原音的背景视频要在这次点击里一起起播，否则部分浏览器会拦掉有声播放
      if (videoSrc && bgVideoRef.current) {
        syncBackgroundVideo(audio.currentTime, false);
        bgVideoRef.current.muted = isMuted || videoGain <= 0;
        playBackgroundVideo();
      }
      try {
        await audio.play();
      } catch {
        // Ignore browser autoplay restrictions if triggered programmatically
      }
    } else {
      audio.pause();
    }
  };

  const handleSeek = (nextTime: number) => {
    const clamped = Math.max(0, Math.min(duration, nextTime));
    currentTimeRef.current = clamped;
    if (audioRef.current) {
      audioRef.current.currentTime = clamped;
    }
    syncBackgroundVideo(clamped, true);
    setCurrentTime(clamped);

    // Immediately repaint canvas at seeked timestamp when paused
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssW = canvas.clientWidth || 1024;
      const cssH = canvas.clientHeight || 576;
      ctx.save();
      ctx.scale(dpr, dpr);
      renderLyricVideoFrame({
        ctx,
        width: cssW,
        height: cssH,
        project,
        currentTime: clamped,
        audioEnergy: getAudioEnergyAtTime(peaks, duration, clamped),
        peaks,
        backgroundImages: bgImagesRef.current,
        backgroundImage: videoPosterRef.current,
        backgroundVideoFrame: bgVideoRef.current,
        backgroundVideoCover: videoCoverRef.current,
      });
      ctx.restore();
    }
  };

  const toggleMute = () => {
    if (audioRef.current) {
      audioRef.current.muted = !isMuted;
    }
    setIsMuted(!isMuted);
  };

  const handleFullscreen = () => {
    const el = stageBoxRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  };

  const handleCopyShareUrl = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback ignored
    }
  };

  const handleNudgeLine = (lineIndex: number, deltaStart: number, deltaEnd: number) => {
    const updatedLines = project.lines.map((line) => {
      if (line.lineIndex !== lineIndex) return line;
      const newStart = Math.max(0, Math.min(duration - 0.2, line.start + deltaStart));
      const newEnd = Math.max(newStart + 0.2, Math.min(duration, line.end + deltaEnd));
      const oldSpan = Math.max(0.05, line.end - line.start);
      const newSpan = newEnd - newStart;
      return {
        ...line,
        start: Number(newStart.toFixed(3)),
        end: Number(newEnd.toFixed(3)),
        tokens: line.tokens.map((tok) => {
          const r0 = (tok.start - line.start) / oldSpan;
          const r1 = (tok.end - line.start) / oldSpan;
          return {
            ...tok,
            start: Number((newStart + r0 * newSpan).toFixed(3)),
            end: Number((newStart + r1 * newSpan).toFixed(3)),
          };
        }),
      };
    });
    onUpdateProject({ ...project, lines: updatedLines });
  };

  const handleUpdateTranslation = (lineIndex: number, nextTranslation: string | undefined) => {
    const updatedLines = project.lines.map((line) =>
      line.lineIndex === lineIndex ? { ...line, translation: nextTranslation } : line,
    );
    const titleTrans = getEffectiveTitleTranslation(project.title, project.titleTranslation);
    onUpdateProject({
      ...project,
      lines: updatedLines,
      bilingualDisplayMode: nextBilingualModeAfterEdit(
        project.bilingualDisplayMode,
        hasBilingualTranslations(project.lines, titleTrans),
        hasBilingualTranslations(updatedLines, titleTrans),
      ),
    });
  };

  // 手动编辑歌名译文：只改 titleTranslation，不动歌词行与时间轴
  const handleUpdateTitleTranslation = (nextTranslation: string | undefined) => {
    const prevTitleTrans = getEffectiveTitleTranslation(project.title, project.titleTranslation);
    const nextTitleTrans = getEffectiveTitleTranslation(project.title, nextTranslation);
    onUpdateProject({
      ...project,
      titleTranslation: nextTranslation,
      bilingualDisplayMode: nextBilingualModeAfterEdit(
        project.bilingualDisplayMode,
        hasBilingualTranslations(project.lines, prevTitleTrans),
        hasBilingualTranslations(project.lines, nextTitleTrans),
      ),
    });
  };

  // 手动编辑情绪标签：只改 moodLabel（清空 = 隐藏；改回 AI 原标签 = 视为没改过），不动 analysis
  const handleUpdateMoodLabel = (nextLabel: string) => {
    onUpdateProject({
      ...project,
      moodLabel: nextMoodLabelAfterEdit(nextLabel, project.analysis?.moodLabelZh),
    });
  };

  const handleApplyProjectTranslations = (
    translations: Map<number, string>,
    overwriteExisting: boolean,
    extras: TranslationApplyExtras,
  ) => {
    const latest = projectRef.current;
    const updatedLines = applyTranslationsToAlignedLines(
      latest.lines,
      translations,
      overwriteExisting,
    );
    // 批量翻译只在歌名还没有译文时才带回歌名译文；已有的歌名译文保持不变
    const nextTitleTranslation = extras.titleTranslation ?? latest.titleTranslation;
    onUpdateProject({
      ...latest,
      lines: updatedLines,
      titleTranslation: nextTitleTranslation,
      rawLyrics: formatBilingualTxtExport(updatedLines),
      bilingualDisplayMode: resolveBilingualDisplayMode(
        'bilingual',
        updatedLines,
        getEffectiveTitleTranslation(latest.title, nextTitleTranslation),
      ),
    });
  };

  // 单独重译歌名：只替换歌名译文，歌词行、时间轴、rawLyrics 原样保留
  const handleApplyTitleRetranslation = (
    _translations: Map<number, string>,
    _overwriteExisting: boolean,
    extras: TranslationApplyExtras,
  ) => {
    if (!extras.titleTranslation) return;
    const latest = projectRef.current;
    const prevTitleTrans = getEffectiveTitleTranslation(latest.title, latest.titleTranslation);
    const nextTitleTrans = getEffectiveTitleTranslation(latest.title, extras.titleTranslation);
    onUpdateProject({
      ...latest,
      titleTranslation: extras.titleTranslation,
      bilingualDisplayMode: nextBilingualModeAfterEdit(
        latest.bilingualDisplayMode,
        hasBilingualTranslations(latest.lines, prevTitleTrans),
        hasBilingualTranslations(latest.lines, nextTitleTrans),
      ),
    });
  };

  const captureTranslationSnapshot = () => ({
    lines: project.lines,
    rawLyrics: project.rawLyrics,
    titleTranslation: project.titleTranslation,
    bilingualDisplayMode: project.bilingualDisplayMode,
  });

  const titleTranslationInput = {
    originalText: project.title,
    existingTranslation: normalizeTitleTranslation(project.titleTranslation),
  };

  const handleDownloadPlayerBilingualTxt = () => {
    const content = formatBilingualTxtDownload(project.lines, project.title, project.titleTranslation);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildBilingualTxtFileName(project.title);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const translatableCount = project.lines.filter(
    (l) => !l.isBlank && !l.isDirective && l.tokens.some((t) => t.isSpeakable),
  ).length;
  const existingTransCount = project.lines.filter(
    (l) =>
      !l.isBlank &&
      !l.isDirective &&
      l.tokens.some((t) => t.isSpeakable) &&
      Boolean(l.translation?.trim()),
  ).length;

  const effectiveTitleTranslation = getEffectiveTitleTranslation(
    project.title,
    project.titleTranslation,
  );
  const hasBilingual = hasBilingualTranslations(project.lines, effectiveTitleTranslation);
  const effectiveDisplayMode = resolveBilingualDisplayMode(
    project.bilingualDisplayMode,
    project.lines,
    effectiveTitleTranslation,
  );
  const titleDisplay = resolveTitleDisplay(
    project.title,
    project.titleTranslation,
    effectiveDisplayMode,
  );
  // 页面信息行里的情绪标签：与画面里的中央歌名卡同一来源，关掉或清空后两处都不显示
  const pageMoodLabel = resolveMoodLabel(project, '情绪适配');
  // 用户选过的歌词颜色（没选过 = 默认字色，信息行里不显示这一项）
  const lyricColorOption = getLyricColorOption(project.lyricColor);
  const activeModeLabel =
    BILINGUAL_MODE_OPTIONS.find((opt) => opt.id === effectiveDisplayMode)?.label || '仅原文';

  const activeLineObj = project.lines.find((l) => l.lineIndex === activeState.activeLineIndex);
  const activeOriginalText = activeLineObj ? getVisibleLyricLineText(activeLineObj.tokens) : '';
  const activeTranslationText = activeLineObj?.translation?.trim() || '';
  const activeAccessibleLyricText = !activeLineObj
    ? ''
    : effectiveDisplayMode === 'translation'
      ? activeTranslationText || activeOriginalText
      : effectiveDisplayMode === 'bilingual' && activeTranslationText
        ? `${activeOriginalText} / ${activeTranslationText}`
        : activeOriginalText;

  return (
    <main
      data-stage={isShareView ? 'share' : 'player'}
      data-playing={isPlaying ? 'true' : 'false'}
      data-lyrics-source={project.lyricsSource || 'user'}
      data-bilingual-mode={effectiveDisplayMode}
      data-title-display={formatTitleDisplayText(titleDisplay)}
      className="mx-auto w-full max-w-5xl px-6 py-6"
    >
      <audio ref={audioRef} src={audioUrl} preload="auto" />
      {/* 背景视频只作为 Canvas 的画面来源，不直接显示；循环由浏览器自己接，无缝回到开头 */}
      {videoSrc && (
        <video
          key={videoSrc}
          ref={bgVideoRef}
          src={videoSrc}
          data-testid="background-video-source"
          muted={isMuted || videoGain <= 0}
          loop
          playsInline
          preload="auto"
          aria-hidden="true"
          tabIndex={-1}
          className="pointer-events-none fixed left-0 top-0 h-px w-px opacity-0"
        />
      )}

      {/* Title & Unboxed Aesthetic Metadata */}
      <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[#F4F2ED] sm:text-3xl">
            <span>{titleDisplay.primary}</span>
            {titleDisplay.secondary && (
              <>
                <span className="sr-only"> / </span>
                <span className="ml-3 text-lg font-medium text-[#A1A1AA] sm:text-xl">
                  {titleDisplay.secondary}
                </span>
              </>
            )}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-[#A1A1AA]">
            <span>视觉风格：{theme.nameZh}</span>
            {project.customBackground?.type === 'solid' && (
              <>
                <span aria-hidden="true">·</span>
                <span>纯色背景</span>
              </>
            )}
            {project.customBackground?.type === 'image' && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {bgImageItems.length > 1
                    ? `多图轮播背景 (${bgImageItems.length}张)`
                    : '图片背景'}
                </span>
              </>
            )}
            {videoBg && (
              <>
                <span aria-hidden="true">·</span>
                <span data-testid="page-video-background">视频背景（{describeVideoAudio(videoBg)}）</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>歌词位置：{getLyricPositionLabel(project.lyricPosition)}</span>
            {lyricColorOption && (
              <>
                <span aria-hidden="true">·</span>
                <span data-testid="page-lyric-color" className="inline-flex items-center gap-1.5">
                  <span>歌词颜色：{lyricColorOption.labelZh}</span>
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 rounded-full border border-white/30"
                    style={{ backgroundColor: lyricColorOption.hex }}
                  />
                </span>
              </>
            )}
            {hasBilingual && (
              <>
                <span aria-hidden="true">·</span>
                <span>字幕：{activeModeLabel}</span>
              </>
            )}
            {pageMoodLabel && (
              <>
                <span aria-hidden="true">·</span>
                <span data-testid="page-mood-label">{pageMoodLabel}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{Math.round(project.analysis?.bpmEstimate || 88)} BPM</span>
            <span aria-hidden="true">·</span>
            {project.lyricsSource === 'auto' ? (
              <>
                <span>音频自动识别</span>
                <span aria-hidden="true">·</span>
                <span className="text-[#F4F2ED]/85">歌词仅供参考</span>
              </>
            ) : (
              <span>逐字原文锁定</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {!isShareView && (
            <>
              <button
                type="button"
                onClick={() => {
                  setBgDrawerOpen((v) => !v);
                  setPositionDrawerOpen(false);
                  setColorDrawerOpen(false);
                  setTimingOpen(false);
                }}
                className={`inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  bgDrawerOpen
                    ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
                    : 'border-white/15 text-[#D4D4D8] hover:bg-white/5'
                }`}
              >
                <Palette className="h-3.5 w-3.5" />
                <span>更换背景</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setPositionDrawerOpen((v) => !v);
                  setBgDrawerOpen(false);
                  setColorDrawerOpen(false);
                  setTimingOpen(false);
                }}
                className={`inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  positionDrawerOpen
                    ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
                    : 'border-white/15 text-[#D4D4D8] hover:bg-white/5'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                <span>歌词位置</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setColorDrawerOpen((v) => !v);
                  setBgDrawerOpen(false);
                  setPositionDrawerOpen(false);
                  setTimingOpen(false);
                }}
                className={`inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  colorDrawerOpen
                    ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
                    : 'border-white/15 text-[#D4D4D8] hover:bg-white/5'
                }`}
              >
                <Baseline className="h-3.5 w-3.5" />
                <span>歌词颜色</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setTimingOpen((v) => !v);
                  setBgDrawerOpen(false);
                  setPositionDrawerOpen(false);
                  setColorDrawerOpen(false);
                }}
                className={`inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  timingOpen
                    ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
                    : 'border-white/15 text-[#D4D4D8] hover:bg-white/5'
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>微调时间轴</span>
              </button>

              <button
                type="button"
                disabled={isSharing}
                onClick={onCreateShareLink}
                className="inline-flex items-center gap-2 rounded-lg border border-white/15 px-4 py-2 text-xs font-medium text-[#F4F2ED] transition-colors hover:bg-white/5 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isSharing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Share2 className="h-3.5 w-3.5" />
                )}
                <span>{(isSharing && sharingLabel) || '生成分享链接'}</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={onOpenExport}
            className="inline-flex items-center gap-2 rounded-lg bg-[#E04F33] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#C94329] whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>导出视频文件</span>
          </button>
        </div>
      </div>

      {/* Cinema Canvas Viewport */}
      <div
        ref={stageBoxRef}
        data-stage-aspect={stageAspect}
        className="overflow-hidden rounded-xl border border-white/10 bg-[#070709]"
      >
        <div
          className={
            stageAspect === '9:16'
              ? 'relative mx-auto aspect-[9/16] bg-[#070709]'
              : 'relative aspect-video w-full bg-[#070709]'
          }
          style={
            stageAspect === '9:16'
              ? { width: 'min(100%, calc(min(70vh, 860px) * 0.5625))' }
              : undefined
          }
        >
          <canvas
            ref={canvasRef}
            data-testid="lyric-video-canvas"
            onClick={togglePlay}
            className="block h-full w-full cursor-pointer"
          />
          {/* Accessible live lyric readout for screen readers & DOM verification */}
          <div className="sr-only" aria-live="polite" data-testid="active-lyric-text">
            {activeAccessibleLyricText}
          </div>
        </div>

        {/* Transport Control Bar */}
        <div className="flex flex-wrap items-center gap-4 border-t border-white/10 bg-[#111114] px-5 py-3.5">
          <button
            type="button"
            aria-label={isPlaying ? '暂停播放' : '开始播放'}
            onClick={togglePlay}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#F4F2ED] text-[#0A0A0C] transition-colors hover:bg-white cursor-pointer"
          >
            {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4 ml-0.5" />}
          </button>

          <div className="font-mono text-xs text-[#D4D4D8] tabular-nums shrink-0">
            {formatTimecode(currentTime, true)} / {formatTimecode(duration, true)}
          </div>

          <div className="flex-1 min-w-[180px]">
            <label htmlFor="video-scrubber" className="sr-only">
              播放进度条
            </label>
            <input
              id="video-scrubber"
              type="range"
              min={0}
              max={duration}
              step={0.02}
              value={Math.min(duration, currentTime)}
              onChange={(e) => handleSeek(Number(e.target.value))}
              className="w-full accent-[#E04F33] cursor-pointer"
            />
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onChangeStageAspect && (
              <div
                role="group"
                aria-label="预览画幅"
                className="flex items-center rounded-lg border border-white/10 bg-[#0A0A0C] p-0.5"
              >
                {STAGE_ASPECT_OPTIONS.map((opt) => {
                  const selected = stageAspect === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={selected}
                      title={opt.title}
                      onClick={() => onChangeStageAspect(opt.id)}
                      className={`rounded-md px-2.5 py-1 font-mono text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                        selected
                          ? 'bg-[#E04F33] text-white'
                          : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
            {hasBilingual && (
              <div
                role="group"
                aria-label="双语显示模式"
                className="mr-1 flex items-center rounded-lg border border-white/10 bg-[#0A0A0C] p-0.5"
              >
                {BILINGUAL_MODE_OPTIONS.map((opt) => {
                  const selected = effectiveDisplayMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        onUpdateProject({ ...project, bilingualDisplayMode: opt.id })
                      }
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                        selected
                          ? 'bg-[#E04F33] text-white'
                          : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
            <button
              type="button"
              aria-label={isMuted ? '取消静音' : '静音'}
              onClick={toggleMute}
              className="rounded-lg p-2 text-[#A1A1AA] hover:bg-white/10 hover:text-white cursor-pointer"
            >
              {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <button
              type="button"
              aria-label="全屏播放"
              onClick={handleFullscreen}
              className="rounded-lg p-2 text-[#A1A1AA] hover:bg-white/10 hover:text-white cursor-pointer"
            >
              <Maximize2 className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Share Link Feedback Banner */}
      {shareUrl && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-white/15 bg-[#121216] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-[#A1A1AA]">分享链接已生成，好友打开即可播放</div>
            <a
              href={shareUrl}
              className="mt-0.5 block truncate font-mono text-sm text-[#F4F2ED] underline decoration-white/25 hover:decoration-[#E04F33]"
            >
              {shareUrl}
            </a>
          </div>
          <button
            type="button"
            onClick={handleCopyShareUrl}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F4F2ED] px-3.5 py-2 text-xs font-semibold text-[#0A0A0C] hover:bg-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copied ? '已复制链接' : '复制链接'}</span>
          </button>
        </div>
      )}

      {shareError && (
        <div className="mt-4 rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-xs text-red-200">
          {shareError}
        </div>
      )}

      {/* Design Rationale Note */}
      {project.analysis?.visualRationaleZh && (
        <p className="mt-4 text-xs leading-relaxed text-[#71717A]">
          视觉编排说明：{project.analysis.visualRationaleZh}
        </p>
      )}

      {/* Optional Background Customization Drawer */}
      {!isShareView && (
        <BackgroundDrawer
          open={bgDrawerOpen}
          customBackground={project.customBackground || { type: 'theme' }}
          sunoCoverDataUrl={sunoCoverDataUrl}
          songDuration={project.duration}
          onChange={(nextBg: CustomBackground) =>
            onUpdateProject({ ...project, customBackground: nextBg })
          }
          onClose={() => setBgDrawerOpen(false)}
          onShowVideoCover={() => {
            // 封面是未播放时的画面：暂停并回到开头，画面随即就是封面
            audioRef.current?.pause();
            handleSeek(0);
          }}
        />
      )}

      {/* Optional Lyric Position Drawer */}
      {!isShareView && (
        <LyricPositionDrawer
          open={positionDrawerOpen}
          lyricPosition={normalizeLyricPosition(project.lyricPosition)}
          onChange={(nextPosition: LyricPosition) =>
            onUpdateProject({ ...project, lyricPosition: nextPosition })
          }
          onClose={() => setPositionDrawerOpen(false)}
        />
      )}

      {/* Optional Lyric Color Drawer */}
      {!isShareView && (
        <LyricColorDrawer
          open={colorDrawerOpen}
          lyricColor={normalizeLyricColor(project.lyricColor)}
          onChange={(nextColor) => onUpdateProject({ ...project, lyricColor: nextColor })}
          onClose={() => setColorDrawerOpen(false)}
        />
      )}

      {/* Optional Timing Fine-Tune Drawer */}
      {!isShareView && (
        <TimingDrawer
          open={timingOpen}
          lines={project.lines}
          lyricsSource={project.lyricsSource}
          timingOffset={project.timingOffset}
          activeLineIndex={activeState.activeLineIndex}
          translationToolbar={
            <LyricTranslationToolbar
              selectId="player-translate-target-lang"
              targetLanguage={translationCtrl.targetLanguage}
              onChangeTargetLanguage={translationCtrl.setTargetLanguage}
              totalTranslatableCount={translatableCount}
              existingTranslationCount={existingTransCount}
              isTranslating={translationCtrl.isTranslating}
              translatingScope={translationCtrl.translatingScope}
              progress={translationCtrl.progress}
              error={translationCtrl.error}
              notice={translationCtrl.notice}
              titlePending={
                project.title.trim().length > 0 && !titleTranslationInput.existingTranslation
              }
              hasTitleTranslation={Boolean(titleTranslationInput.existingTranslation)}
              canUndo={translationCtrl.canUndo}
              onTranslateMissing={() =>
                translationCtrl.startTranslation({
                  lines: project.lines,
                  title: titleTranslationInput,
                  overwriteExisting: false,
                  captureSnapshot: captureTranslationSnapshot,
                  onApply: handleApplyProjectTranslations,
                })
              }
              onTranslateOverwriteAll={() =>
                translationCtrl.startTranslation({
                  lines: project.lines,
                  title: titleTranslationInput,
                  overwriteExisting: true,
                  captureSnapshot: captureTranslationSnapshot,
                  onApply: handleApplyProjectTranslations,
                })
              }
              onCancel={translationCtrl.cancel}
              onRetry={() =>
                translationCtrl.retry({
                  lines: project.lines,
                  title: titleTranslationInput,
                  captureSnapshot: captureTranslationSnapshot,
                  onApply:
                    translationCtrl.lastRunScope === 'title'
                      ? handleApplyTitleRetranslation
                      : handleApplyProjectTranslations,
                })
              }
              onClearError={translationCtrl.clearError}
              onClearNotice={translationCtrl.clearNotice}
              onUndo={() => {
                const snap = translationCtrl.undo();
                if (snap) {
                  onUpdateProject({
                    ...projectRef.current,
                    lines: snap.lines,
                    rawLyrics: snap.rawLyrics,
                    titleTranslation: snap.titleTranslation,
                    bilingualDisplayMode: snap.bilingualDisplayMode,
                  });
                }
              }}
              onDownloadBilingualTxt={handleDownloadPlayerBilingualTxt}
            />
          }
          songTitle={project.title}
          titleTranslationField={
            <TitleTranslationField
              inputId="player-title-translation-input"
              originalTitle={project.title}
              value={project.titleTranslation ?? ''}
              onChange={handleUpdateTitleTranslation}
              onRetranslate={() =>
                translationCtrl.retranslateTitle({
                  lines: project.lines,
                  title: titleTranslationInput,
                  captureSnapshot: captureTranslationSnapshot,
                  onApply: handleApplyTitleRetranslation,
                })
              }
              isTranslatingTitle={translationCtrl.translatingScope === 'title'}
              aiDisabled={translationCtrl.isTranslating}
            />
          }
          titleCardControls={
            <TitleCardControls
              idPrefix="player"
              moodLabelValue={project.moodLabel ?? project.analysis?.moodLabelZh ?? ''}
              moodLabelEdited={isMoodLabelEdited(project)}
              showMoodLabel={project.showMoodLabel !== false}
              showTitleCard={project.showTitleCard !== false}
              titleCardPosition={normalizeTitleCardPosition(project.titleCardPosition)}
              onChangeMoodLabel={handleUpdateMoodLabel}
              onCommitMoodLabel={handleUpdateMoodLabel}
              onResetMoodLabel={() => onUpdateProject({ ...project, moodLabel: undefined })}
              onToggleMoodLabel={(show) => onUpdateProject({ ...project, showMoodLabel: show })}
              onToggleTitleCard={(show) => onUpdateProject({ ...project, showTitleCard: show })}
              onChangeTitleCardPosition={(position) =>
                onUpdateProject({ ...project, titleCardPosition: position })
              }
            />
          }
          onClose={() => setTimingOpen(false)}
          onChangeOffset={(nextOffset) =>
            onUpdateProject({ ...project, timingOffset: nextOffset })
          }
          onNudgeLine={handleNudgeLine}
          onUpdateTranslation={handleUpdateTranslation}
          onSeekTo={handleSeek}
        />
      )}
    </main>
  );
}
