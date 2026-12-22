import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, AlertCircle } from 'lucide-react';
import {
  ACCESS_CHANGED_EVENT,
  aiFetch,
  fetchServerConfig,
  getCachedServerConfig,
  hasUsableAiAccess,
  requestAiAccess,
  type PublicServerConfig,
} from './api/aiAccess';
import { uploadBackgroundVideo, VideoApiError } from './api/backgroundVideoApi';
import { blobToBase64, decodeAudioSummary } from './audio/audioUtils';
import { AiAccessDialog } from './components/AiAccessDialog';
import { buildSampleProject } from './audio/sampleSong';
import { TopBar } from './components/TopBar';
import { UploadStage } from './components/UploadStage';
import { applyAlignmentResponse } from './core/alignment';
import {
  buildVideoBackground,
  DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS,
  getBackgroundVideos,
  isVideoBackground,
} from './core/backgroundVideo';
import { getVideoShareUsage } from './core/backgroundVideoPlaylist';
import { readLyricColor } from './core/lyricColor';
import { normalizeLyricPosition } from './core/lyricPosition';
import { estimateSharePayload } from './core/shareLimits';
import { buildSharePayload } from './core/sharePayload';
import { getEffectiveTitleTranslation, normalizeTitleTranslation } from './core/songTitle';
import { carryOverMoodLabelControls, readTitleCardControls } from './core/titleCard';
import {
  buildIndexedLyricsPromptPayload,
  parseLyrics,
  resolveBilingualDisplayMode,
} from './core/lyrics';
import type { AudioExportResult } from './export/audioMp3Exporter';
import type { VideoExportResult } from './export/videoExporter';
import type { AlignmentApiResponse, LyricVideoProject } from './types/lyricVideo';
import {
  getBackgroundVideo,
  loadBackgroundVideoBlob,
  registerBackgroundVideoUrl,
  releaseBackgroundVideo,
  setBackgroundVideoServerId,
} from './video/backgroundVideoStore';

// 代码分割：播放页（含背景/时间轴/歌词位置面板）与导出器（mp4-muxer、lamejs）按需加载，
// 首屏只下载制作台。首屏渲染后在空闲时预取播放页，避免点击时出现额外等待。
const loadVideoPlayerStage = () => import('./components/VideoPlayerStage');
const VideoPlayerStage = lazy(() =>
  loadVideoPlayerStage().then((m) => ({ default: m.VideoPlayerStage })),
);
const loadExportModal = () => import('./components/ExportModal');
const ExportModal = lazy(() => loadExportModal().then((m) => ({ default: m.ExportModal })));
const loadVideoExporter = () => import('./export/videoExporter');
const loadAudioExporter = () => import('./export/audioMp3Exporter');

function PlayerStageFallback() {
  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center justify-center gap-4 py-28 text-center">
      <Loader2 className="h-7 w-7 animate-spin text-[#E04F33]" />
    </div>
  );
}

async function safeParseApiJson<T>(res: Response, fallbackMsg: string): Promise<T> {
  const raw = await res.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${fallbackMsg}（HTTP ${res.status}，服务返回了非 JSON 响应，请稍后重试）`);
  }
}

export default function App() {
  const [mode, setMode] = useState<'create' | 'player' | 'share'>('create');

  // Upload stage inputs
  const [songTitle, setSongTitle] = useState('');
  // 歌名译文：初始为空，不自动翻译；只在用户手动填写或点 AI 翻译时写入
  const [songTitleTranslation, setSongTitleTranslation] = useState('');
  const [lyricFile, setLyricFile] = useState<{ name: string; rawText: string } | null>(null);
  const [audioFileState, setAudioFileState] = useState<{
    name: string;
    blob: Blob;
    previewUrl: string;
    mimeType: string;
    duration: number;
    peaks: number[];
    audioBuffer: AudioBuffer;
    serverAudioId?: string;
  } | null>(null);

  const [isImportingSuno, setIsImportingSuno] = useState(false);
  const [sunoCoverDataUrl, setSunoCoverDataUrl] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isExportingMp3, setIsExportingMp3] = useState(false);
  const [generationStage, setGenerationStage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Active loaded project
  const [project, setProject] = useState<LyricVideoProject | null>(null);
  const [activeAudioUrl, setActiveAudioUrl] = useState<string | null>(null);
  const [activeAudioBlob, setActiveAudioBlob] = useState<Blob | null>(null);
  const [activeAudioBuffer, setActiveAudioBuffer] = useState<AudioBuffer | null>(null);
  const [activePeaks, setActivePeaks] = useState<number[]>([]);

  // Share state
  const [isSharing, setIsSharing] = useState(false);
  const [sharingLabel, setSharingLabel] = useState<string | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareLoading, setShareLoading] = useState(false);

  // Export modal state
  const [exportOpen, setExportOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportStage, setExportStage] = useState('');
  const [exportAspect, setExportAspect] = useState<'16:9' | '9:16'>('16:9');
  const [exportResult, setExportResult] = useState<VideoExportResult | null>(null);
  const [exportAudioResult, setExportAudioResult] = useState<AudioExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  const objectUrlRef = useRef<string | null>(null);

  // AI 访问（迁移后新增：API 额度保护）
  const [serverConfig, setServerConfig] = useState<PublicServerConfig | null>(null);
  const [aiAccessOpen, setAiAccessOpen] = useState(false);
  const [aiAccessReady, setAiAccessReady] = useState(false);
  const openAiAccess = useCallback(() => setAiAccessOpen(true), []);
  const closeAiAccess = useCallback(() => setAiAccessOpen(false), []);

  useEffect(() => {
    const refresh = () => {
      const cfg = getCachedServerConfig();
      setAiAccessReady(Boolean(cfg && !cfg.aiDisabled) && hasUsableAiAccess(cfg));
    };
    void fetchServerConfig().then((cfg) => {
      setServerConfig(cfg);
      refresh();
    });
    window.addEventListener(ACCESS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(ACCESS_CHANGED_EVENT, refresh);
  }, []);

  const setManagedAudioBlob = useCallback((blob: Blob) => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    const url = URL.createObjectURL(blob);
    objectUrlRef.current = url;
    setActiveAudioUrl(url);
    setActiveAudioBlob(blob);
  }, []);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const preload = () => {
      void loadVideoPlayerStage();
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    };
    if (typeof w.requestIdleCallback === 'function') {
      w.requestIdleCallback(preload, { timeout: 2500 });
    } else {
      setTimeout(preload, 1200);
    }
  }, []);

  // 视频背景的文件只登记在内存里：列表里不再出现的（删掉一条、压缩后换了文件、换成别的背景、
  // 换了项目）没有人再引用，统一在这里释放。面板与播放器都不用各自操心。
  const currentVideoIds = getBackgroundVideos(project?.customBackground)
    .map((item) => item.videoId)
    .filter((id): id is string => Boolean(id));
  const currentVideoIdsKey = currentVideoIds.join('|');
  const previousVideoIdsRef = useRef<string[]>([]);
  useEffect(() => {
    const current = currentVideoIdsKey ? currentVideoIdsKey.split('|') : [];
    const dropped = previousVideoIdsRef.current.filter((id) => !current.includes(id));
    previousVideoIdsRef.current = current;
    if (dropped.length > 0) {
      // 稍等一下，让仍在用旧地址的 <video> 先卸载
      window.setTimeout(() => dropped.forEach((id) => releaseBackgroundVideo(id)), 2000);
    }
  }, [currentVideoIdsKey]);

  const handleLoadSample = useCallback(async () => {
    setErrorMessage(null);
    setShareUrl(null);
    setShareError(null);
    setSunoCoverDataUrl(null);
    const { project: sampleProj, audioBlob } = buildSampleProject();
    const decoded = await decodeAudioSummary(audioBlob);
    setManagedAudioBlob(audioBlob);
    setActiveAudioBuffer(decoded.audioBuffer);
    setActivePeaks(decoded.peaks);
    setProject(sampleProj);
    setMode('player');
  }, [setManagedAudioBlob]);

  // Handle ?share=<id> or ?autostart=1 on mount
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const shareId = params.get('share');
    const autostart = params.get('autostart');

    if (shareId) {
      setShareLoading(true);
      setMode('share');
      (async () => {
        try {
          const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}`);
          const data = await safeParseApiJson<{
            id: string;
            title: string;
            /** 新字段：旧分享没有，按仅原文显示 */
            titleTranslation?: string;
            artist?: string;
            rawLyrics: string;
            duration: number;
            lines: LyricVideoProject['lines'];
            analysis: LyricVideoProject['analysis'];
            timingOffset?: number;
            lyricPosition?: LyricVideoProject['lyricPosition'];
            /** 新字段：旧分享没有，按默认字色显示 */
            lyricColor?: string;
            bilingualDisplayMode?: LyricVideoProject['bilingualDisplayMode'];
            customBackground?: LyricVideoProject['customBackground'];
            /** 新字段：旧分享没有，按默认值显示（AI 标签、显示、居中） */
            moodLabel?: string;
            showMoodLabel?: boolean;
            showTitleCard?: boolean;
            titleCardPosition?: LyricVideoProject['titleCardPosition'];
            createdAt: string;
            audioUrl: string;
            /** 只有视频背景的分享才有：旧分享（单条视频）只有 videoUrl */
            videoUrl?: string;
            /** 新字段：播放列表里各条视频的地址，顺序与 customBackground.videos 一致 */
            videoUrls?: string[];
            error?: string;
          }>(res, '无法加载分享作品');
          if (!res.ok) {
            throw new Error(data?.error || '无法加载分享作品。');
          }
          const audioResp = await fetch(data.audioUrl);
          if (!audioResp.ok) {
            throw new Error('音频文件加载失败。');
          }
          const blob = await audioResp.blob();
          const decoded = await decodeAudioSummary(blob);
          setManagedAudioBlob(blob);
          setActiveAudioBuffer(decoded.audioBuffer);
          setActivePeaks(decoded.peaks);
          const sharedTitleTranslation = normalizeTitleTranslation(data.titleTranslation);
          // 视频背景：文件不在 meta 里，逐条登记服务端地址后由播放器直接流式播放；缺文件时退回默认背景。
          // 旧分享只有一条视频（videoUrl，字段直接写在背景上）：getBackgroundVideos 把它当成只有一条的列表
          let sharedBackground: LyricVideoProject['customBackground'] = data.customBackground || { type: 'theme' };
          if (isVideoBackground(sharedBackground)) {
            const urls = Array.isArray(data.videoUrls)
              ? data.videoUrls
              : data.videoUrl
                ? [data.videoUrl]
                : [];
            const sharedVideos = getBackgroundVideos(sharedBackground)
              .map((item, index) => ({ item, url: urls[index] }))
              .filter((entry): entry is { item: typeof entry.item; url: string } => typeof entry.url === 'string' && entry.url.length > 0)
              .map(({ item, url }) => ({ ...item, videoId: registerBackgroundVideoUrl(url) }));
            sharedBackground =
              sharedVideos.length > 0 ? buildVideoBackground(sharedVideos, sharedBackground) : { type: 'theme' };
          }
          setProject({
            id: data.id,
            title: data.title,
            titleTranslation: sharedTitleTranslation,
            artist: data.artist,
            rawLyrics: data.rawLyrics,
            lyricsSource: (data as { lyricsSource?: 'user' | 'auto' }).lyricsSource || 'user',
            duration: data.duration || decoded.duration,
            lines: data.lines,
            analysis: data.analysis,
            timingOffset: data.timingOffset || 0,
            lyricPosition: normalizeLyricPosition(data.lyricPosition),
            ...readLyricColor(data),
            bilingualDisplayMode: resolveBilingualDisplayMode(
              data.bilingualDisplayMode,
              data.lines,
              getEffectiveTitleTranslation(data.title, sharedTitleTranslation),
            ),
            customBackground: sharedBackground,
            ...readTitleCardControls(data),
            createdAt: data.createdAt,
          });
        } catch (err: unknown) {
          setErrorMessage((err as Error)?.message || '无法加载分享链接。');
        } finally {
          setShareLoading(false);
        }
      })();
      return;
    }

    if (autostart === '1') {
      handleLoadSample();
    }
  }, [handleLoadSample, setManagedAudioBlob]);

  const handleSelectLyricFile = async (file: File) => {
    setErrorMessage(null);
    try {
      const rawText = await file.text();
      if (!rawText.trim()) {
        setErrorMessage('歌词文件内容为空，请上传包含歌词的 TXT 文件。');
        return;
      }
      setLyricFile({ name: file.name, rawText });
    } catch {
      setErrorMessage('读取歌词文件失败，请确认文件为 UTF-8 编码的 TXT 文本。');
    }
  };

  const uploadPreviewUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (uploadPreviewUrlRef.current) {
        URL.revokeObjectURL(uploadPreviewUrlRef.current);
      }
    };
  }, []);

  const handleSelectAudioFile = async (file: File) => {
    setErrorMessage(null);
    setSunoCoverDataUrl(null);
    const maxAudioMb = serverConfig?.limits.maxAudioMb;
    if (maxAudioMb && file.size > maxAudioMb * 1024 * 1024) {
      setErrorMessage(
        `音频文件过大（${(file.size / 1024 / 1024).toFixed(1)} MB），本站上限为 ${maxAudioMb} MB，请压缩或截取后再试。`,
      );
      return;
    }
    try {
      const decoded = await decodeAudioSummary(file);
      if (uploadPreviewUrlRef.current) {
        URL.revokeObjectURL(uploadPreviewUrlRef.current);
      }
      const previewUrl = URL.createObjectURL(file);
      uploadPreviewUrlRef.current = previewUrl;

      setAudioFileState({
        name: file.name,
        blob: file,
        previewUrl,
        mimeType: file.type || 'audio/mp3',
        duration: decoded.duration,
        peaks: decoded.peaks,
        audioBuffer: decoded.audioBuffer,
      });
    } catch {
      setErrorMessage('音频解码失败，请确认文件是有效的 MP3 或常见音频格式。');
    }
  };

  const ensureServerAudioId = useCallback(
    async (
      state: NonNullable<typeof audioFileState>,
      onProgress?: (msg: string) => void,
    ): Promise<string> => {
      if (state.serverAudioId) return state.serverAudioId;

      const chunkSize = 512 * 1024;
      const totalChunks = Math.max(1, Math.ceil(state.blob.size / chunkSize));
      const uploadId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

      let serverAudioId = '';
      for (let idx = 0; idx < totalChunks; idx += 1) {
        onProgress?.(
          totalChunks > 1
            ? `正在分片上传音频 (${idx + 1}/${totalChunks})...`
            : '正在上传音频...',
        );
        const slice = state.blob.slice(idx * chunkSize, (idx + 1) * chunkSize);
        const chunkBase64 = await blobToBase64(slice);
        const res = await fetch('/api/upload-audio/chunk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            uploadId,
            chunkIndex: idx,
            totalChunks,
            chunkBase64,
            mimeType: state.mimeType,
            fileName: state.name,
          }),
        });
        const data = await safeParseApiJson<{
          complete?: boolean;
          serverAudioId?: string;
          error?: string;
        }>(res, '上传音频分片失败');
        if (!res.ok) {
          throw new Error(data?.error || '上传音频失败，请重试。');
        }
        if (data.serverAudioId) {
          serverAudioId = data.serverAudioId;
        }
      }

      if (!serverAudioId) {
        throw new Error('音频上传未完成，请重试。');
      }
      setAudioFileState((prev) => (prev && prev.blob === state.blob ? { ...prev, serverAudioId } : prev));
      return serverAudioId;
    },
    [],
  );

  const handleImportSuno = async (rawUrl: string) => {
    setErrorMessage(null);
    setIsImportingSuno(true);
    try {
      const resp = await fetch('/api/import-suno', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: rawUrl }),
      });
      const data = await safeParseApiJson<{
        sunoTitle?: string;
        fileName?: string;
        mimeType?: string;
        serverAudioId?: string;
        serverAudioUrl?: string;
        audioBase64?: string;
        coverDataUrl?: string | null;
        error?: string;
      }>(resp, 'Suno 链接解析失败');
      if (!resp.ok) {
        throw new Error(data?.error || 'Suno 链接解析失败，请确认链接公开有效。');
      }

      let blob: Blob;
      if (data.serverAudioUrl) {
        const audioResp = await fetch(data.serverAudioUrl);
        if (!audioResp.ok) {
          throw new Error(`下载已解析的 Suno 音频失败（HTTP ${audioResp.status}）。`);
        }
        blob = await audioResp.blob();
      } else if (data.audioBase64) {
        const binStr = atob(data.audioBase64);
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i += 1) {
          bytes[i] = binStr.charCodeAt(i);
        }
        blob = new Blob([bytes], { type: data.mimeType || 'audio/mp3' });
      } else {
        throw new Error('未返回有效的音频流，请重试。');
      }

      const decoded = await decodeAudioSummary(blob);

      if (uploadPreviewUrlRef.current) {
        URL.revokeObjectURL(uploadPreviewUrlRef.current);
      }
      const previewUrl = URL.createObjectURL(blob);
      uploadPreviewUrlRef.current = previewUrl;

      setSunoCoverDataUrl(data.coverDataUrl || null);
      setAudioFileState({
        name: data.sunoTitle ? `${data.sunoTitle} (Suno)` : data.fileName || 'suno-track.mp3',
        blob,
        previewUrl,
        mimeType: data.mimeType || 'audio/mp3',
        duration: decoded.duration,
        peaks: decoded.peaks,
        audioBuffer: decoded.audioBuffer,
        serverAudioId: data.serverAudioId,
      });
    } catch (err: unknown) {
      setErrorMessage((err as Error)?.message || '导入 Suno 音频失败，请重试或直接上传 MP3。');
    } finally {
      setIsImportingSuno(false);
    }
  };

  const handleGenerate = async () => {
    if (!audioFileState) return;
    setErrorMessage(null);
    setShareUrl(null);
    setShareError(null);

    // 额度保护预检：在上传音频之前就提示缺少凭证 / 超出时长上限
    const cfg = serverConfig ?? (await fetchServerConfig());
    if (!hasUsableAiAccess(cfg)) {
      const msg = cfg?.inviteEnabled
        ? cfg.byokEnabled
          ? '生成歌词视频需要调用 AI：请先在右上角「AI 访问」中填写邀请码，或使用你自己的 Gemini API Key。'
          : '生成歌词视频需要调用 AI：请先在右上角「AI 访问」中填写邀请码。'
        : '生成歌词视频需要调用 AI：请先在右上角「AI 访问」中填写你自己的 Gemini API Key。';
      setErrorMessage(msg);
      requestAiAccess(msg);
      return;
    }
    if (cfg && audioFileState.duration > cfg.limits.maxAudioMinutes * 60) {
      setErrorMessage(
        `音频时长约 ${(audioFileState.duration / 60).toFixed(1)} 分钟，超过本站 AI 对齐上限 ${cfg.limits.maxAudioMinutes} 分钟，请截取后再试。`,
      );
      return;
    }

    // 重新对齐同一首歌（音频没换）时，用户手动改过或关掉的情绪标签要保留
    const realignedFrom =
      project && activeAudioBlob === audioFileState.blob ? project : null;

    setIsGenerating(true);

    try {
      const hasUserLyrics = Boolean(lyricFile && lyricFile.rawText.trim());
      const parsedUserLines = hasUserLyrics ? parseLyrics(lyricFile!.rawText) : [];
      const indexedLyrics = hasUserLyrics ? buildIndexedLyricsPromptPayload(parsedUserLines) : [];

      setGenerationStage(
        hasUserLyrics ? '正在解析原稿歌词结构...' : '正在准备音频以识别歌词...',
      );

      let serverAudioId = await ensureServerAudioId(audioFileState, setGenerationStage);

      setGenerationStage(
        hasUserLyrics ? '正在提交逐字人声对齐任务...' : '正在识别音频歌词并提交对齐任务...',
      );
      let startResp = await aiFetch('/api/align/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serverAudioId,
          mimeType: audioFileState.mimeType,
          duration: audioFileState.duration,
          indexedLyrics,
          fileName: audioFileState.name,
        }),
      });

      if (startResp.status === 410) {
        serverAudioId = await ensureServerAudioId(
          { ...audioFileState, serverAudioId: undefined },
          setGenerationStage,
        );
        startResp = await aiFetch('/api/align/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            serverAudioId,
            mimeType: audioFileState.mimeType,
            duration: audioFileState.duration,
            indexedLyrics,
            fileName: audioFileState.name,
          }),
        });
      }

      const startData = await safeParseApiJson<{
        jobId?: string;
        stage?: string;
        error?: string;
      }>(startResp, '发起音频对齐请求失败');
      if (!startResp.ok || !startData.jobId) {
        throw new Error(startData?.error || '发起音频对齐请求失败，请稍后重试。');
      }

      if (startData.stage) {
        setGenerationStage(startData.stage);
      }

      let apiResult: AlignmentApiResponse | null = null;
      const deadline = Date.now() + 180_000;
      let consecutivePollErrors = 0;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const statusResp = await fetch(`/api/align/status/${encodeURIComponent(startData.jobId)}`);
          const statusData = await safeParseApiJson<{
            status: 'pending' | 'completed' | 'failed';
            stage?: string;
            result?: AlignmentApiResponse;
            error?: string;
          }>(statusResp, '查询音频对齐进度失败');

          if (!statusResp.ok) {
            if (statusResp.status >= 500 && consecutivePollErrors < 3) {
              consecutivePollErrors += 1;
              continue;
            }
            throw new Error(statusData?.error || '查询对齐状态失败，请重试。');
          }
          consecutivePollErrors = 0;
          if (statusData.stage) {
            setGenerationStage(statusData.stage);
          }
          if (statusData.status === 'completed' && statusData.result) {
            apiResult = statusData.result;
            break;
          }
          if (statusData.status === 'failed') {
            throw new Error(statusData.error || '音频对齐失败，请重试。');
          }
        } catch (pollErr: unknown) {
          if (consecutivePollErrors < 3 && (pollErr as Error)?.message?.includes('非 JSON 响应')) {
            consecutivePollErrors += 1;
            continue;
          }
          throw pollErr;
        }
      }

      if (!apiResult) {
        throw new Error('音频对齐处理超时，请稍后重试。');
      }

      const effectiveRawLyrics = hasUserLyrics
        ? lyricFile!.rawText
        : apiResult.recognizedRawLyrics || '';
      if (!effectiveRawLyrics.trim()) {
        throw new Error('未能从音频中识别出清晰歌词，请尝试上传 .txt 歌词文件。');
      }

      const effectiveParsedLines = hasUserLyrics
        ? parsedUserLines
        : parseLyrics(effectiveRawLyrics);
      const effectiveSource = hasUserLyrics ? 'user' : apiResult.lyricsSource || 'auto';

      const alignedLines = applyAlignmentResponse(
        effectiveParsedLines,
        apiResult.lines || [],
        audioFileState.duration,
      );

      const resolvedTitle =
        songTitle.trim() || apiResult.analysis?.songTitleGuess?.trim() || '未命名作品';

      // 歌名译文只跟随用户自己填写的标题；标题由 AI 拟定时译文留空，等用户点 AI 翻译
      const resolvedTitleTranslation = songTitle.trim()
        ? normalizeTitleTranslation(songTitleTranslation)
        : undefined;

      const builtProject: LyricVideoProject = {
        title: resolvedTitle,
        titleTranslation: resolvedTitleTranslation,
        rawLyrics: effectiveRawLyrics,
        lyricsSource: effectiveSource,
        duration: audioFileState.duration,
        lines: alignedLines,
        analysis: apiResult.analysis,
        timingOffset: 0,
        lyricPosition: 'center',
        bilingualDisplayMode: resolveBilingualDisplayMode(
          'bilingual',
          alignedLines,
          getEffectiveTitleTranslation(resolvedTitle, resolvedTitleTranslation),
        ),
        customBackground: { type: 'theme' },
        // 没改过的情绪标签照常用这次 AI 新生成的；改过 / 关掉的不被覆盖
        ...carryOverMoodLabelControls(realignedFrom),
        createdAt: new Date().toISOString(),
      };

      setManagedAudioBlob(audioFileState.blob);
      setActiveAudioBuffer(audioFileState.audioBuffer);
      setActivePeaks(audioFileState.peaks);
      setProject(builtProject);
      setMode('player');
    } catch (err: unknown) {
      setErrorMessage((err as Error)?.message || '生成歌词视频时发生错误，请重试。');
    } finally {
      setIsGenerating(false);
      setGenerationStage('');
    }
  };

  const handleCreateShareLink = async () => {
    if (!project || !activeAudioBlob) return;
    setIsSharing(true);
    setShareError(null);
    try {
      let serverAudioId = audioFileState?.blob === activeAudioBlob ? audioFileState.serverAudioId : undefined;
      if (!serverAudioId) {
        const chunkSize = 512 * 1024;
        const totalChunks = Math.max(1, Math.ceil(activeAudioBlob.size / chunkSize));
        const uploadId = `share_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        for (let idx = 0; idx < totalChunks; idx += 1) {
          const chunkBase64 = await blobToBase64(
            activeAudioBlob.slice(idx * chunkSize, (idx + 1) * chunkSize),
          );
          const upRes = await fetch('/api/upload-audio/chunk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              uploadId,
              chunkIndex: idx,
              totalChunks,
              chunkBase64,
              mimeType: activeAudioBlob.type || 'audio/mp3',
              fileName: `${project.title}.mp3`,
            }),
          });
          const upData = await safeParseApiJson<{ serverAudioId?: string; error?: string }>(
            upRes,
            '上传分享音频失败',
          );
          if (!upRes.ok) {
            throw new Error(upData?.error || '上传分享音频失败。');
          }
          if (upData.serverAudioId) {
            serverAudioId = upData.serverAudioId;
          }
        }
      }

      // 视频背景：播放列表里的文件逐条单独上传（已上传过且未过期的直接复用），分享数据里只带
      // 各条的服务端临时文件 id（顺序与列表一致）
      const shareVideos = getBackgroundVideos(project.customBackground);
      const uploadShareVideos = async (): Promise<string[] | undefined> => {
        if (shareVideos.length === 0) return undefined;
        const entries = shareVideos.map((item, index) => {
          const entry = getBackgroundVideo(item.videoId);
          if (!entry) {
            throw new Error(
              `第 ${index + 1} 条背景视频已失效，请在「更换背景 → 上传视频」中移除后重新添加，再生成分享链接。`,
            );
          }
          return entry;
        });
        // 条数与合计体积先拦下来：超限的分享服务端也会拒绝，不必白传一遍
        const usage = getVideoShareUsage(
          shareVideos.map((item, index) => entries[index].blob?.size ?? item.sizeBytes ?? 0),
          {
            maxCount: serverConfig?.limits.shareVideoMaxCount ?? DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS,
            maxTotalBytes: serverConfig?.limits.shareVideoMaxBytes,
          },
        );
        const maxCount = serverConfig?.limits.shareVideoMaxCount ?? DEFAULT_VIDEO_PLAYLIST_MAX_ITEMS;
        if (usage.overCount) {
          throw new Error(
            `背景视频有 ${usage.count} 条，超过分享上限 ${maxCount} 条。请在「更换背景 → 上传视频」中移除几条后重试（预览与导出不受影响）。`,
          );
        }
        if (usage.overBytes) {
          throw new Error(
            `背景视频${usage.count > 1 ? `共 ${usage.count} 条、合计` : ''} ${(usage.totalBytes / 1024 / 1024).toFixed(1)} MB，超过分享上限 ${(
              (serverConfig?.limits.shareVideoMaxBytes ?? 0) / 1024 / 1024
            ).toFixed(0)} MB。请在「更换背景 → 上传视频」中压缩视频或换用更小的视频后重试（预览与导出不受影响）。`,
          );
        }
        const ids: string[] = [];
        for (let index = 0; index < shareVideos.length; index += 1) {
          const item = shareVideos[index];
          const entry = entries[index];
          // 服务器上已有这份文件（从链接导入 / 转码 / 之前上传过）时不用再传
          if (entry.serverVideoId) {
            ids.push(entry.serverVideoId);
            continue;
          }
          const videoBlob = await loadBackgroundVideoBlob(entry.id);
          const label =
            shareVideos.length > 1 ? `正在上传背景视频 ${index + 1}/${shareVideos.length}` : '正在上传背景视频';
          setSharingLabel(`${label} 0%`);
          const uploadedId = await uploadBackgroundVideo(videoBlob, {
            fileName: item.fileName,
            mimeType: item.mimeType || videoBlob.type,
            onProgress: (ratio) => setSharingLabel(`${label} ${Math.round(ratio * 100)}%`),
          });
          setBackgroundVideoServerId(entry.id, uploadedId);
          ids.push(uploadedId);
        }
        setSharingLabel(null);
        return ids;
      };
      let serverVideoIds = await uploadShareVideos();

      let sharePayload = buildSharePayload(
        project,
        { serverAudioId, mimeType: activeAudioBlob.type || 'audio/mp3' },
        { serverVideoIds },
      );
      let shareBody = JSON.stringify(sharePayload);
      const shareMaxBytes = serverConfig?.limits.shareMaxBytes;
      if (shareMaxBytes) {
        const estimate = estimateSharePayload(shareBody, sharePayload.customBackground);
        if (estimate.metaBytes > shareMaxBytes) {
          throw new Error(
            `分享数据约 ${(estimate.metaBytes / 1024 / 1024).toFixed(1)} MB（其中 ${estimate.imageCount} 张背景图约 ${(
              estimate.imageBytes / 1024 / 1024
            ).toFixed(1)} MB），超过本站上限 ${(shareMaxBytes / 1024 / 1024).toFixed(1)} MB。请在「更换背景」中减少轮播图片数量后重试。`,
          );
        }
      }

      const postShare = async () => {
        const response = await fetch('/api/shares', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: shareBody,
        });
        const parsed = await safeParseApiJson<{ sharePath?: string; error?: string; code?: string }>(
          response,
          '生成分享链接失败',
        );
        return { response, parsed };
      };
      let { response: res, parsed: data } = await postShare();
      // 之前上传的视频在服务器上已过期（临时文件 6 小时清理）：全部重新上传一次再试
      if (res.status === 410 && data?.code === 'VIDEO_EXPIRED' && shareVideos.length > 0) {
        for (const item of shareVideos) {
          if (item.videoId) setBackgroundVideoServerId(item.videoId, undefined);
        }
        serverVideoIds = await uploadShareVideos();
        sharePayload = buildSharePayload(
          project,
          { serverAudioId, mimeType: activeAudioBlob.type || 'audio/mp3' },
          { serverVideoIds },
        );
        shareBody = JSON.stringify(sharePayload);
        ({ response: res, parsed: data } = await postShare());
      }
      if (!res.ok || !data.sharePath) {
        throw new Error(data?.error || '生成分享链接失败。');
      }
      const resolvedUrl = `${window.location.origin}${data.sharePath}`;
      setShareUrl(resolvedUrl);
    } catch (err: unknown) {
      const message = (err as Error)?.message;
      setShareError(
        err instanceof VideoApiError && message
          ? `背景视频上传失败：${message}`
          : message || '生成分享链接失败，请重试。',
      );
    } finally {
      setIsSharing(false);
      setSharingLabel(null);
    }
  };

  const triggerBlobDownload = (blob: Blob, fileName: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };

  const triggerExportDownloads = (
    videoResult: VideoExportResult,
    audioResult: AudioExportResult | null,
  ) => {
    triggerBlobDownload(videoResult.blob, videoResult.fileName);
    if (audioResult) {
      setTimeout(() => {
        triggerBlobDownload(audioResult.blob, audioResult.fileName);
      }, 250);
    }
  };

  const handleExportStandaloneMp3 = async () => {
    if (!audioFileState || isExportingMp3 || isGenerating) return;
    setErrorMessage(null);
    setIsExportingMp3(true);
    try {
      const { exportAudioAsMp3, resolveStandaloneAudioTitle } = await loadAudioExporter();
      const resolvedTitle = resolveStandaloneAudioTitle(songTitle, audioFileState.name);
      const mp3Result = await exportAudioAsMp3({
        projectTitle: resolvedTitle,
        audioBuffer: audioFileState.audioBuffer,
        sourceBlob: audioFileState.blob,
      });
      triggerBlobDownload(mp3Result.blob, mp3Result.fileName);
    } catch (err: unknown) {
      setErrorMessage((err as Error)?.message || '生成 MP3 音频失败，请重试。');
    } finally {
      setIsExportingMp3(false);
    }
  };

  const handleStartExport = async () => {
    if (!project || !activeAudioBuffer) return;
    setExportError(null);
    setExportResult(null);
    setExportAudioResult(null);
    setIsExporting(true);
    setExportProgress(0.02);
    setExportStage('正在准备音画渲染...');

    const controller = new AbortController();
    exportAbortRef.current = controller;

    try {
      const width = exportAspect === '16:9' ? 1280 : 720;
      const height = exportAspect === '16:9' ? 720 : 1280;

      const [{ exportLyricVideo }, { exportAudioAsMp3 }] = await Promise.all([
        loadVideoExporter(),
        loadAudioExporter(),
      ]);

      const result = await exportLyricVideo({
        project,
        audioBuffer: activeAudioBuffer,
        peaks: activePeaks,
        width,
        height,
        fps: 30,
        signal: controller.signal,
        onProgress: (ratio, label) => {
          setExportProgress(0.02 + ratio * 0.9);
          setExportStage(label);
        },
      });

      setExportProgress(0.93);
      setExportStage('正在准备完整 MP3 音轨...');

      const audioResult = await exportAudioAsMp3({
        projectTitle: project.title,
        audioBuffer: activeAudioBuffer,
        sourceBlob: activeAudioBlob,
        signal: controller.signal,
        onProgress: (ratio, label) => {
          setExportProgress(0.92 + ratio * 0.08);
          setExportStage(label);
        },
      });

      setExportProgress(1);
      setExportResult(result);
      setExportAudioResult(audioResult);
      triggerExportDownloads(result, audioResult);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        setExportError((err as Error)?.message || '视频导出失败，请重试。');
      }
    } finally {
      setIsExporting(false);
      exportAbortRef.current = null;
    }
  };

  const handleGoCreate = () => {
    if (window.location.search.includes('share=')) {
      window.history.replaceState({}, '', '/');
    }
    setErrorMessage(null);
    setShareUrl(null);
    setShareError(null);
    setMode('create');
  };

  const handleScrollGuide = () => {
    if (mode !== 'create') {
      handleGoCreate();
      setTimeout(() => {
        document.getElementById('sync-guide')?.scrollIntoView({ behavior: 'smooth' });
      }, 60);
    } else {
      document.getElementById('sync-guide')?.scrollIntoView({ behavior: 'smooth' });
    }
  };

  return (
    <div className="min-h-screen bg-[#0A0A0C] text-[#F4F2ED]">
      <TopBar
        mode={mode}
        onGoCreate={handleGoCreate}
        onLoadSample={handleLoadSample}
        onScrollGuide={handleScrollGuide}
        onOpenAiAccess={openAiAccess}
        aiAccessReady={aiAccessReady}
      />

      {mode === 'create' && (
        <UploadStage
          songTitle={songTitle}
          songTitleTranslation={songTitleTranslation}
          lyricFile={lyricFile}
          audioFile={
            audioFileState
              ? {
                  name: audioFileState.name,
                  previewUrl: audioFileState.previewUrl,
                  duration: audioFileState.duration,
                  peaks: audioFileState.peaks,
                  sizeBytes: audioFileState.blob.size,
                }
              : null
          }
          isImportingSuno={isImportingSuno}
          isGenerating={isGenerating}
          isExportingMp3={isExportingMp3}
          generationStage={generationStage}
          errorMessage={errorMessage}
          onChangeSongTitle={(nextTitle) => {
            setSongTitle(nextTitle);
            // 标题清空时，属于它的译文也一并清空
            if (!nextTitle.trim()) setSongTitleTranslation('');
          }}
          onChangeSongTitleTranslation={setSongTitleTranslation}
          onSelectLyricFile={handleSelectLyricFile}
          onUpdateLyricRawText={(nextRawText) =>
            setLyricFile((prev) => (prev ? { ...prev, rawText: nextRawText } : prev))
          }
          onClearLyricFile={() => setLyricFile(null)}
          onSelectAudioFile={handleSelectAudioFile}
          onImportSuno={handleImportSuno}
          onGenerate={handleGenerate}
          onExportMp3={handleExportStandaloneMp3}
          onLoadSample={handleLoadSample}
          onClearError={() => setErrorMessage(null)}
        />
      )}

      {(mode === 'player' || mode === 'share') && (
        <>
          {shareLoading ? (
            <div className="mx-auto flex max-w-2xl flex-col items-center justify-center gap-4 py-28 text-center">
              <Loader2 className="h-7 w-7 animate-spin text-[#E04F33]" />
              <p className="text-sm text-[#A1A1AA]">正在载入分享的歌词动态视频...</p>
            </div>
          ) : project && activeAudioUrl ? (
            <Suspense fallback={<PlayerStageFallback />}>
            <VideoPlayerStage
              project={project}
              audioUrl={activeAudioUrl}
              peaks={activePeaks}
              sunoCoverDataUrl={sunoCoverDataUrl}
              isShareView={mode === 'share'}
              isSharing={isSharing}
              sharingLabel={sharingLabel}
              shareUrl={shareUrl}
              shareError={shareError}
              onUpdateProject={(updated) => setProject(updated)}
              onOpenExport={() => {
                void loadExportModal();
                void loadVideoExporter();
                void loadAudioExporter();
                setExportResult(null);
                setExportAudioResult(null);
                setExportError(null);
                setExportOpen(true);
              }}
              onCreateShareLink={handleCreateShareLink}
              stageAspect={exportAspect}
              onChangeStageAspect={setExportAspect}
            />
            </Suspense>
          ) : (
            <div className="mx-auto flex max-w-lg flex-col items-center justify-center gap-4 py-24 text-center">
              <AlertCircle className="h-8 w-8 text-red-400" />
              <p className="text-sm text-red-200">{errorMessage || '未能加载该作品。'}</p>
              <button
                type="button"
                onClick={handleGoCreate}
                className="rounded-lg bg-[#E04F33] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#C94329] cursor-pointer"
              >
                返回制作台
              </button>
            </div>
          )}
        </>
      )}

      <AiAccessDialog open={aiAccessOpen} onOpen={openAiAccess} onClose={closeAiAccess} />

      {exportOpen && (
      <Suspense fallback={null}>
      <ExportModal
        open={exportOpen}
        isExporting={isExporting}
        progress={exportProgress}
        stageLabel={exportStage}
        aspect={exportAspect}
        project={project}
        peaks={activePeaks}
        onUpdateProject={(updated) => setProject(updated)}
        result={exportResult}
        audioResult={exportAudioResult}
        error={exportError}
        onChangeAspect={setExportAspect}
        onStartExport={handleStartExport}
        onCancelExport={() => exportAbortRef.current?.abort()}
        onDownloadResult={() => exportResult && triggerExportDownloads(exportResult, exportAudioResult)}
        onClose={() => setExportOpen(false)}
      />
      </Suspense>
      )}
    </div>
  );
}
