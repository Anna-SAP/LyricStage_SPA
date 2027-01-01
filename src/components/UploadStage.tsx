import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FileText,
  Music,
  Upload,
  AlertCircle,
  Loader2,
  ArrowRight,
  Play,
  Pause,
  Link2,
  Download,
} from 'lucide-react';
import { formatTimecode, getAudioEnergyAtTime } from '../audio/audioUtils';
import { buildSampleProject } from '../audio/sampleSong';
import {
  applyTranslationsToRawLyrics,
  buildBilingualTxtFileName,
  formatBilingualTxtDownload,
} from '../core/bilingualTranslate';
import type { AlignProgressState } from '../core/alignProgress';
import { formatSavedAt, type SavedAlignment } from '../core/savedAlignment';
import { countDirectiveLines, countSpeakableUnits, parseLyrics } from '../core/lyrics';
import { normalizeTitleTranslation } from '../core/songTitle';
import { useLyricTranslation, type TranslationApplyExtras } from '../hooks/useLyricTranslation';
import { renderLyricVideoFrame } from '../renderer/lyricVideoRenderer';
import { AlignProgressBar } from './AlignProgressBar';
import { LyricTranslationToolbar } from './LyricTranslationToolbar';
import { TitleTranslationField } from './TitleTranslationField';

interface UploadStageProps {
  songTitle: string;
  /** 歌名译文（初始为空；手动填写或由 AI 翻译写入） */
  songTitleTranslation: string;
  lyricFile: { name: string; rawText: string } | null;
  audioFile: {
    name: string;
    previewUrl: string;
    duration: number;
    peaks: number[];
    sizeBytes: number;
  } | null;
  isImportingSuno: boolean;
  isGenerating: boolean;
  isExportingMp3: boolean;
  generationStage: string;
  /** 对齐进度条（进行中，或刚失败的那一次）；null = 不显示 */
  alignProgress: AlignProgressState | null;
  errorMessage: string | null;
  onChangeSongTitle: (title: string) => void;
  onChangeSongTitleTranslation: (translation: string) => void;
  onSelectLyricFile: (file: File) => void;
  onUpdateLyricRawText: (rawText: string) => void;
  onClearLyricFile: () => void;
  onSelectAudioFile: (file: File) => void;
  onImportSuno: (url: string) => void;
  /** 当前歌曲 + 歌词以前对齐过：生成时直接使用，不调用模型 */
  savedAlignment: SavedAlignment | null;
  onGenerate: () => void;
  /** 不用保存的结果，重新对齐 */
  onRealign: () => void;
  /** 对齐失败后，按刚才的方式再来一次 */
  onRetryGenerate: () => void;
  onExportMp3: () => void;
  onLoadSample: () => void;
  onClearError: () => void;
}

export function UploadStage({
  songTitle,
  songTitleTranslation,
  lyricFile,
  audioFile,
  isImportingSuno,
  isGenerating,
  isExportingMp3,
  generationStage,
  alignProgress,
  errorMessage,
  onChangeSongTitle,
  onChangeSongTitleTranslation,
  onSelectLyricFile,
  onUpdateLyricRawText,
  onClearLyricFile,
  onSelectAudioFile,
  onImportSuno,
  savedAlignment,
  onGenerate,
  onRealign,
  onRetryGenerate,
  onExportMp3,
  onLoadSample,
  onClearError,
}: UploadStageProps) {
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [dragTarget, setDragTarget] = useState<'lyric' | 'audio' | null>(null);
  const [audioInputMode, setAudioInputMode] = useState<'local' | 'suno'>('local');
  const [sunoUrlInput, setSunoUrlInput] = useState('');

  const [isAudioPlaying, setIsAudioPlaying] = useState(false);
  const [audioPreviewTime, setAudioPreviewTime] = useState(0);

  const translationCtrl = useLyricTranslation<{
    rawText: string | null;
    titleTranslation: string;
  }>();
  const lastInternalRawRef = useRef<string | null>(null);

  const sampleShowcase = useMemo(() => buildSampleProject(), []);

  const lyricStats = useMemo(() => {
    if (!lyricFile) return null;
    const parsed = parseLyrics(lyricFile.rawText);
    const nonBlankLines = parsed.filter((l) => !l.isBlank && !l.isDirective).length;
    const bilingualCount = parsed.filter(
      (l) => !l.isBlank && !l.isDirective && Boolean(l.translation?.trim()),
    ).length;
    const directiveCount = countDirectiveLines(parsed);
    const units = countSpeakableUnits(parsed);
    return { parsed, nonBlankLines, bilingualCount, directiveCount, units };
  }, [lyricFile]);

  // Reset translation undo/error only when user uploads a new TXT or clears it
  useEffect(() => {
    const currentRaw = lyricFile?.rawText ?? null;
    if (currentRaw === lastInternalRawRef.current) {
      return;
    }
    lastInternalRawRef.current = null;
    translationCtrl.resetHistory();
  }, [lyricFile?.name, lyricFile?.rawText, translationCtrl.resetHistory]);

  // Reset audio preview state when audio file changes
  useEffect(() => {
    setIsAudioPlaying(false);
    setAudioPreviewTime(0);
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
    }
  }, [audioFile?.previewUrl]);

  // Pause audio preview when starting generation
  useEffect(() => {
    if (isGenerating && previewAudioRef.current && !previewAudioRef.current.paused) {
      previewAudioRef.current.pause();
    }
  }, [isGenerating]);

  // Live animated preview showcase in right hero column
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    const startTs = performance.now();
    const duration = sampleShowcase.project.duration;
    const fakePeaks = Array.from({ length: 120 }, (_, i) =>
      0.35 + 0.45 * Math.abs(Math.sin(i * 0.25)),
    );

    const draw = (now: number) => {
      const elapsed = ((now - startTs) / 1000) % duration;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cssW = canvas.clientWidth || 640;
      const cssH = canvas.clientHeight || 360;
      if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
        canvas.width = Math.round(cssW * dpr);
        canvas.height = Math.round(cssH * dpr);
      }
      ctx.save();
      ctx.scale(dpr, dpr);
      renderLyricVideoFrame({
        ctx,
        width: cssW,
        height: cssH,
        project: sampleShowcase.project,
        currentTime: elapsed,
        audioEnergy: getAudioEnergyAtTime(fakePeaks, duration, elapsed),
        peaks: fakePeaks,
      });
      ctx.restore();
      rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafId);
  }, [sampleShowcase]);

  const toggleAudioPreview = async () => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        // ignore browser playback restriction
      }
    } else {
      audio.pause();
    }
  };

  const seekAudioPreview = (nextTime: number) => {
    if (!audioFile) return;
    const clamped = Math.max(0, Math.min(audioFile.duration, nextTime));
    if (previewAudioRef.current) {
      previewAudioRef.current.currentTime = clamped;
    }
    setAudioPreviewTime(clamped);
  };

  const canGenerate = Boolean(
    audioFile && !isGenerating && !isExportingMp3 && !translationCtrl.isTranslating,
  );
  const canExportMp3 = Boolean(audioFile && !isGenerating && !isExportingMp3);
  /** 对齐失败的原因已经写在变红的进度条里，上面的错误条不再重复一遍 */
  const alignFailureShown = alignProgress?.status === 'failed';

  const handleApplyRawTranslations = (
    translations: Map<number, string>,
    overwriteExisting: boolean,
    extras: TranslationApplyExtras,
  ) => {
    // 歌名还没有译文时，批量翻译会一并带回歌名译文；已有的歌名译文不会被覆盖
    if (extras.titleTranslation) {
      onChangeSongTitleTranslation(extras.titleTranslation);
    }
    if (!lyricFile) return;
    const nextRaw = applyTranslationsToRawLyrics(
      lyricFile.rawText,
      translations,
      overwriteExisting,
    );
    lastInternalRawRef.current = nextRaw;
    onUpdateLyricRawText(nextRaw);
  };

  // 单独（重）译歌名：只写歌名译文，不动歌词
  const handleApplyTitleRetranslation = (
    _translations: Map<number, string>,
    _overwriteExisting: boolean,
    extras: TranslationApplyExtras,
  ) => {
    if (extras.titleTranslation) {
      onChangeSongTitleTranslation(extras.titleTranslation);
    }
  };

  const captureTranslationSnapshot = () => ({
    rawText: lyricFile?.rawText ?? null,
    titleTranslation: songTitleTranslation,
  });

  const titleTranslationInput = {
    originalText: songTitle,
    existingTranslation: normalizeTitleTranslation(songTitleTranslation),
  };
  const hasSongTitle = songTitle.trim().length > 0;

  const handleDownloadUploadBilingualTxt = () => {
    if (!lyricFile || !lyricStats) return;
    const content = formatBilingualTxtDownload(lyricStats.parsed, songTitle, songTitleTranslation);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = buildBilingualTxtFileName(songTitle.trim() || lyricFile.name);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  const previewProgressRatio =
    audioFile && audioFile.duration > 0
      ? Math.min(1, audioPreviewTime / audioFile.duration)
      : 0;

  return (
    <main data-stage="create" className="mx-auto w-full max-w-7xl px-6 py-12 lg:py-16">
      <div className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12">
        {/* Left Column: Editorial Headline + Title Input + Dual File Dropzones + Primary CTA */}
        <div className="flex flex-col justify-between gap-7 lg:col-span-6">
          <div className="space-y-4">
            <p className="text-xs font-medium tracking-wide text-[#A1A1AA]">
              原创音乐人专属工作台 · 逐字精确同步
            </p>
            <h1 className="font-display text-4xl font-bold leading-[1.12] tracking-tight text-[#F4F2ED] sm:text-5xl [text-wrap:balance]">
              词句一字不差，画面与声同频
            </h1>
            <p className="max-w-xl text-base leading-relaxed text-[#A1A1AA]">
              上传音频（支持本地 MP3 或 Suno 分享链接）即可生成，歌词文本（TXT）为可选项——上传原稿时将逐字锁定原文对齐，留空则由系统自动识别歌词并依据歌曲情绪匹配创意视觉排版。
            </p>
          </div>

          <div className="space-y-4">
            {/* Song Title Input (never defaulted from lyric/audio filename) */}
            <div>
              <label
                htmlFor="song-title-input"
                className="block text-xs font-medium text-[#A1A1AA] mb-1.5"
              >
                歌曲标题
              </label>
              <input
                id="song-title-input"
                type="text"
                value={songTitle}
                onChange={(e) => onChangeSongTitle(e.target.value)}
                placeholder="输入歌曲标题（可选，留空将根据歌词意境自动拟定）"
                maxLength={80}
                className="w-full rounded-xl border border-white/10 bg-[#111114] px-4 py-3 text-sm text-[#F4F2ED] placeholder:text-[#71717A] transition-colors focus:border-[#E04F33] focus:outline-none"
              />
              {hasSongTitle && (
                <div className="mt-2 space-y-1.5">
                  <label
                    htmlFor="song-title-translation-input"
                    className="block text-xs font-medium text-[#A1A1AA]"
                  >
                    歌名译文（可选，双语模式下与原文标题一起显示）
                  </label>
                  <TitleTranslationField
                    inputId="song-title-translation-input"
                    variant="form"
                    originalTitle={songTitle}
                    value={songTitleTranslation}
                    onChange={(next) => onChangeSongTitleTranslation(next ?? '')}
                    onRetranslate={() =>
                      translationCtrl.retranslateTitle({
                        lines: lyricStats?.parsed ?? [],
                        title: titleTranslationInput,
                        captureSnapshot: captureTranslationSnapshot,
                        onApply: handleApplyTitleRetranslation,
                      })
                    }
                    isTranslatingTitle={translationCtrl.translatingScope === 'title'}
                    aiDisabled={translationCtrl.isTranslating || isGenerating}
                  />
                  {!lyricFile && translationCtrl.error && (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-950/35 px-3 py-2 text-xs text-red-200"
                    >
                      <span>{translationCtrl.error}</span>
                      <button
                        type="button"
                        onClick={translationCtrl.clearError}
                        className="shrink-0 text-xs text-red-300 underline hover:text-white cursor-pointer"
                      >
                        关闭
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Lyric TXT Dropzone */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragTarget('lyric');
              }}
              onDragLeave={() => setDragTarget(null)}
              onDrop={(e) => {
                e.preventDefault();
                setDragTarget(null);
                const file = e.dataTransfer.files?.[0];
                if (file) onSelectLyricFile(file);
              }}
              className={`rounded-xl border p-5 transition-colors duration-150 ${
                dragTarget === 'lyric'
                  ? 'border-[#E04F33] bg-[#E04F33]/10'
                  : lyricFile
                    ? 'border-white/20 bg-[#131317]'
                    : 'border-white/10 bg-[#111114] hover:border-white/25'
              }`}
            >
              <input
                id="lyric-txt-input"
                type="file"
                accept=".txt,text/plain"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onSelectLyricFile(f);
                  e.target.value = '';
                }}
              />
              <div className="flex items-start justify-between gap-4">
                <label
                  htmlFor="lyric-txt-input"
                  className="flex flex-1 items-start gap-3.5 min-w-0 cursor-pointer"
                >
                  <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/5 text-[#F4F2ED]">
                    <FileText className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-[#F4F2ED] truncate">
                      {lyricFile ? lyricFile.name : '第一步：上传歌词文本（.txt，可选）'}
                    </div>
                    {lyricFile && lyricStats ? (
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#A1A1AA] tabular-nums">
                        <span>{lyricStats.nonBlankLines} 行演唱歌词</span>
                        <span aria-hidden="true">·</span>
                        <span>{lyricStats.units} 个逐字单元</span>
                        {lyricStats.bilingualCount > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-[#F4F2ED]/85">
                              双语 {lyricStats.bilingualCount} 行
                            </span>
                          </>
                        )}
                        {lyricStats.directiveCount > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>已过滤 {lyricStats.directiveCount} 条方括号编曲标注</span>
                          </>
                        )}
                      </div>
                    ) : (
                      <div className="mt-1 text-xs text-[#71717A]">
                        点击或拖拽 .txt 文件至此（可选，留空将自动从音频识别歌词；上传原稿则逐字一致并自动过滤 [方括号] 标注）
                      </div>
                    )}
                  </div>
                </label>

                <div className="flex items-center gap-3 shrink-0 pt-1">
                  <label
                    htmlFor="lyric-txt-input"
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-[#E04F33] whitespace-nowrap cursor-pointer"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {lyricFile ? '更换文件' : '选择 TXT'}
                  </label>
                  {lyricFile && (
                    <button
                      type="button"
                      onClick={onClearLyricFile}
                      className="text-xs text-[#A1A1AA] hover:text-[#F4F2ED] underline cursor-pointer"
                    >
                      清除
                    </button>
                  )}
                </div>
              </div>

              {lyricFile && lyricStats && (
                <div className="mt-3 border-t border-white/10 pt-3 space-y-3">
                  <LyricTranslationToolbar
                    selectId="upload-translate-target-lang"
                    targetLanguage={translationCtrl.targetLanguage}
                    onChangeTargetLanguage={translationCtrl.setTargetLanguage}
                    totalTranslatableCount={lyricStats.nonBlankLines}
                    existingTranslationCount={lyricStats.bilingualCount}
                    isTranslating={translationCtrl.isTranslating}
                    translatingScope={translationCtrl.translatingScope}
                    progress={translationCtrl.progress}
                    error={translationCtrl.error}
                    notice={translationCtrl.notice}
                    waitingText={translationCtrl.waitingText}
                    titlePending={hasSongTitle && !titleTranslationInput.existingTranslation}
                    hasTitleTranslation={Boolean(titleTranslationInput.existingTranslation)}
                    canUndo={translationCtrl.canUndo}
                    onTranslateMissing={() =>
                      translationCtrl.startTranslation({
                        lines: lyricStats.parsed,
                        title: titleTranslationInput,
                        overwriteExisting: false,
                        captureSnapshot: captureTranslationSnapshot,
                        onApply: handleApplyRawTranslations,
                      })
                    }
                    onTranslateOverwriteAll={() =>
                      translationCtrl.startTranslation({
                        lines: lyricStats.parsed,
                        title: titleTranslationInput,
                        overwriteExisting: true,
                        captureSnapshot: captureTranslationSnapshot,
                        onApply: handleApplyRawTranslations,
                      })
                    }
                    onCancel={translationCtrl.cancel}
                    onRetry={() =>
                      translationCtrl.retry({
                        lines: lyricStats.parsed,
                        title: titleTranslationInput,
                        captureSnapshot: captureTranslationSnapshot,
                        onApply:
                          translationCtrl.lastRunScope === 'title'
                            ? handleApplyTitleRetranslation
                            : handleApplyRawTranslations,
                      })
                    }
                    onClearError={translationCtrl.clearError}
                    onClearNotice={translationCtrl.clearNotice}
                    onUndo={() => {
                      const snap = translationCtrl.undo();
                      if (snap !== null) {
                        onChangeSongTitleTranslation(snap.titleTranslation);
                        if (snap.rawText !== null) {
                          lastInternalRawRef.current = snap.rawText;
                          onUpdateLyricRawText(snap.rawText);
                        }
                      }
                    }}
                    onDownloadBilingualTxt={handleDownloadUploadBilingualTxt}
                  />

                  <div className="max-h-32 overflow-y-auto space-y-0.5 text-xs leading-relaxed">
                    {lyricStats.parsed.map((line) => {
                      if (line.isBlank) {
                        return <div key={line.lineIndex} className="h-2" />;
                      }
                      if (line.isDirective) {
                        return (
                          <div
                            key={line.lineIndex}
                            className="flex items-center justify-between gap-2 text-[#71717A]"
                          >
                            <span className="truncate">{line.rawText}</span>
                            <span className="shrink-0 text-[11px] text-[#71717A]/80">
                              标注不入画面
                            </span>
                          </div>
                        );
                      }
                      if (line.translation) {
                        return (
                          <div key={line.lineIndex} className="py-0.5">
                            <div className="text-[#D4D4D8]">{line.originalText}</div>
                            <div className="text-[11px] text-[#A1A1AA]">{line.translation}</div>
                          </div>
                        );
                      }
                      return (
                        <div key={line.lineIndex} className="text-[#D4D4D8]">
                          {line.rawText}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Audio MP3 Dropzone / Suno Share Link Importer with Inline Audio Preview Player */}
            <div
              onDragOver={(e) => {
                if (audioInputMode !== 'local') return;
                e.preventDefault();
                setDragTarget('audio');
              }}
              onDragLeave={() => setDragTarget(null)}
              onDrop={(e) => {
                if (audioInputMode !== 'local') return;
                e.preventDefault();
                setDragTarget(null);
                const file = e.dataTransfer.files?.[0];
                if (file) onSelectAudioFile(file);
              }}
              className={`rounded-xl border p-5 transition-colors duration-150 ${
                dragTarget === 'audio'
                  ? 'border-[#E04F33] bg-[#E04F33]/10'
                  : audioFile
                    ? 'border-white/20 bg-[#131317]'
                    : 'border-white/10 bg-[#111114] hover:border-white/25'
              }`}
            >
              {/* Source Switch Header */}
              <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
                <span className="text-xs font-medium text-[#A1A1AA]">第二步：选择音频来源</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setAudioInputMode('local')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      audioInputMode === 'local'
                        ? 'bg-white/10 text-[#F4F2ED]'
                        : 'text-[#71717A] hover:text-[#D4D4D8]'
                    }`}
                  >
                    本地 MP3
                  </button>
                  <button
                    type="button"
                    onClick={() => setAudioInputMode('suno')}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      audioInputMode === 'suno'
                        ? 'bg-white/10 text-[#F4F2ED]'
                        : 'text-[#71717A] hover:text-[#D4D4D8]'
                    }`}
                  >
                    <Link2 className="h-3 w-3" />
                    <span>Suno 分享链接</span>
                  </button>
                </div>
              </div>

              <input
                id="audio-mp3-input"
                type="file"
                accept=".mp3,audio/mpeg,audio/mp3,audio/*"
                className="sr-only"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onSelectAudioFile(f);
                  e.target.value = '';
                }}
              />

              {audioInputMode === 'local' ? (
                <label
                  htmlFor="audio-mp3-input"
                  className="flex items-start justify-between gap-4 cursor-pointer"
                >
                  <div className="flex items-start gap-3.5 min-w-0">
                    <div className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-white/5 text-[#F4F2ED]">
                      <Music className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[#F4F2ED] truncate">
                        {audioFile ? audioFile.name : '上传本地歌曲音频（.mp3）'}
                      </div>
                      {audioFile ? (
                        <div className="mt-1 flex items-center gap-2 text-xs text-[#A1A1AA] tabular-nums">
                          <span>时长 {formatTimecode(audioFile.duration)}</span>
                          <span aria-hidden="true">·</span>
                          <span>{(audioFile.sizeBytes / (1024 * 1024)).toFixed(2)} MB</span>
                          <span aria-hidden="true">·</span>
                          <span>可试听核对音频</span>
                        </div>
                      ) : (
                        <div className="mt-1 text-xs text-[#71717A]">
                          点击或拖拽 .mp3 音频文件至此，上传后可直接试听确认
                        </div>
                      )}
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#E04F33] whitespace-nowrap shrink-0 pt-1">
                    <Upload className="h-3.5 w-3.5" />
                    {audioFile ? '更换音频' : '选择 MP3'}
                  </span>
                </label>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor="suno-link-input" className="sr-only">
                      Suno 分享链接
                    </label>
                    <input
                      id="suno-link-input"
                      type="url"
                      value={sunoUrlInput}
                      onChange={(e) => setSunoUrlInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && sunoUrlInput.trim() && !isImportingSuno) {
                          e.preventDefault();
                          onImportSuno(sunoUrlInput.trim());
                        }
                      }}
                      placeholder="粘贴 Suno 链接，例如 https://suno.com/s/31pYvU5o8p1uUMfy"
                      className="flex-1 min-w-[200px] rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-2 text-xs text-[#F4F2ED] placeholder:text-[#71717A] focus:border-[#E04F33] focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={!sunoUrlInput.trim() || isImportingSuno || isGenerating}
                      onClick={() => onImportSuno(sunoUrlInput.trim())}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#E04F33] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#C94329] disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-white/40 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {isImportingSuno ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>解析中...</span>
                        </>
                      ) : (
                        <>
                          <Link2 className="h-3.5 w-3.5" />
                          <span>解析导入</span>
                        </>
                      )}
                    </button>
                  </div>
                  {audioFile ? (
                    <div className="flex items-center gap-2 text-xs text-[#A1A1AA] tabular-nums">
                      <span className="truncate font-medium text-[#F4F2ED]">{audioFile.name}</span>
                      <span aria-hidden="true">·</span>
                      <span className="shrink-0">时长 {formatTimecode(audioFile.duration)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="shrink-0">{(audioFile.sizeBytes / (1024 * 1024)).toFixed(2)} MB</span>
                    </div>
                  ) : (
                    <p className="text-xs text-[#71717A]">
                      支持 suno.com/s/... 与 suno.com/song/... 公开作品链接，导入后可直接试听核对
                    </p>
                  )}
                </div>
              )}

              {audioFile && (
                <div className="mt-3.5 border-t border-white/10 pt-3.5">
                  <audio
                    ref={previewAudioRef}
                    src={audioFile.previewUrl}
                    preload="auto"
                    onPlay={() => setIsAudioPlaying(true)}
                    onPause={() => setIsAudioPlaying(false)}
                    onEnded={() => {
                      setIsAudioPlaying(false);
                      setAudioPreviewTime(audioFile.duration);
                    }}
                    onTimeUpdate={(e) => setAudioPreviewTime(e.currentTarget.currentTime)}
                  />
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      aria-label={isAudioPlaying ? '暂停试听上传音频' : '试听上传音频'}
                      onClick={toggleAudioPreview}
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#F4F2ED] text-[#0A0A0C] transition-colors hover:bg-white cursor-pointer"
                    >
                      {isAudioPlaying ? (
                        <Pause className="h-3.5 w-3.5" />
                      ) : (
                        <Play className="h-3.5 w-3.5 ml-0.5" />
                      )}
                    </button>

                    <div className="relative flex-1">
                      {audioFile.peaks.length > 0 && (
                        <div
                          className="flex h-7 items-end gap-[2px] pointer-events-none"
                          aria-hidden="true"
                        >
                          {audioFile.peaks
                            .filter((_, idx) => idx % 6 === 0)
                            .map((p, idx, arr) => {
                              const barRatio = idx / Math.max(1, arr.length - 1);
                              const played = barRatio <= previewProgressRatio;
                              return (
                                <div
                                  key={idx}
                                  className={`flex-1 rounded-xs transition-colors duration-75 ${
                                    played ? 'bg-[#E04F33]' : 'bg-white/20'
                                  }`}
                                  style={{ height: `${Math.max(15, Math.round(p * 100))}%` }}
                                />
                              );
                            })}
                        </div>
                      )}
                      <label htmlFor="upload-audio-scrubber" className="sr-only">
                        试听音频进度
                      </label>
                      <input
                        id="upload-audio-scrubber"
                        type="range"
                        min={0}
                        max={audioFile.duration}
                        step={0.05}
                        value={Math.min(audioFile.duration, audioPreviewTime)}
                        onChange={(e) => seekAudioPreview(Number(e.target.value))}
                        aria-label="试听音频进度"
                        className="absolute inset-0 h-full w-full opacity-0 cursor-pointer"
                      />
                    </div>

                    <div className="font-mono text-xs text-[#A1A1AA] tabular-nums shrink-0">
                      {formatTimecode(audioPreviewTime)} / {formatTimecode(audioFile.duration)}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {errorMessage && !alignFailureShown && (
              <div
                role="alert"
                className="flex items-start justify-between gap-3 rounded-xl border border-red-500/30 bg-red-950/30 px-4 py-3 text-sm text-red-200"
              >
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                  <span>{errorMessage}</span>
                </div>
                <button
                  type="button"
                  onClick={onClearError}
                  className="text-xs text-red-300 underline hover:text-white shrink-0 cursor-pointer"
                >
                  关闭
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4 pt-2">
              <button
                type="button"
                disabled={!canGenerate}
                onClick={onGenerate}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#E04F33] px-6 py-3 text-sm font-semibold text-white transition-colors duration-150 hover:bg-[#C94329] disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-white/40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>
                      {alignProgress
                        ? '正在生成歌词视频...'
                        : generationStage ||
                          (lyricFile ? '正在对齐人声与生成动态画面...' : '正在识别歌词并对齐生成动态画面...')}
                    </span>
                  </>
                ) : (
                  <>
                    <span>生成歌词视频</span>
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>

              <button
                type="button"
                disabled={isGenerating || isExportingMp3}
                onClick={onLoadSample}
                className="inline-flex items-center justify-center rounded-lg border border-white/15 px-5 py-3 text-sm font-medium text-[#F4F2ED] transition-colors duration-150 hover:bg-white/5 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                试听示例作品
              </button>

              <button
                type="button"
                disabled={!canExportMp3}
                onClick={onExportMp3}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 px-5 py-3 text-sm font-medium text-[#F4F2ED] transition-colors duration-150 hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isExportingMp3 ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>正在生成 MP3...</span>
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4" />
                    <span>生成 MP3</span>
                  </>
                )}
              </button>
            </div>

            {alignProgress && (
              <AlignProgressBar
                progress={alignProgress}
                canRetry={canGenerate}
                onRetry={onRetryGenerate}
                onDismiss={onClearError}
              />
            )}

            {savedAlignment && !isGenerating && (
              <p data-testid="saved-alignment-hint" className="text-xs leading-relaxed text-[#A1A1AA]">
                这首歌和这份歌词已在 {formatSavedAt(savedAlignment.savedAt)} 对齐过，生成时直接使用
                {savedAlignment.timingEdits ? '（含你的时间轴微调）' : ''}，不消耗 tokens。{' '}
                <button
                  type="button"
                  disabled={!canGenerate}
                  onClick={onRealign}
                  className="text-[#D4D4D8] underline hover:text-white disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                >
                  重新对齐（消耗 tokens，替换这份结果）
                </button>
              </p>
            )}
          </div>
        </div>

        {/* Right Column: Live Kinetic Canvas Showcase */}
        <div className="flex flex-col justify-between rounded-xl border border-white/10 bg-[#111114] p-4 lg:col-span-6 lg:self-start lg:sticky lg:top-8">
          <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-[#08090D]">
            <canvas
              ref={previewCanvasRef}
              data-testid="hero-preview-canvas"
              className="h-full w-full block"
            />
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-[#A1A1AA]">
            <span>实时动态排版预览 · 深夜诗篇主题</span>
            <span className="tabular-nums">逐字渐变扫光 · 声波呼吸联动</span>
          </div>
        </div>
      </div>

      {/* 3-Column Editorial Guarantees Row */}
      <section
        id="sync-guide"
        className="mt-16 grid grid-cols-1 gap-8 border-t border-white/10 pt-10 md:grid-cols-3"
      >
        <div className="space-y-2">
          <h2 className="font-display text-base font-semibold text-[#F4F2ED]">
            01. 原文逐字锁定
          </h2>
          <p className="text-sm leading-relaxed text-[#A1A1AA]">
            当用户提交 TXT 歌词时，原稿是唯一文字真值，自动对齐仅负责测算演唱起止时间，绝不替换、删减或增补任何一个字符与标点；未上传 TXT 时，系统将自动从音频中识别歌词，识别结果仅供参考。
          </p>
        </div>

        <div className="space-y-2">
          <h2 className="font-display text-base font-semibold text-[#F4F2ED]">
            02. 情绪美学自适应
          </h2>
          <p className="text-sm leading-relaxed text-[#A1A1AA]">
            分析歌词意境、节奏律动与人声张力，自动在深夜诗篇、张力节奏、落日浮梦、纸墨长卷等六套动态美学间完成视觉编排。
          </p>
        </div>

        <div className="space-y-2">
          <h2 className="font-display text-base font-semibold text-[#F4F2ED]">
            03. 链接分享与文件导出
          </h2>
          <p className="text-sm leading-relaxed text-[#A1A1AA]">
            作品既可一键生成专属播放链接发送给好友在线观看，也支持直接合成带音轨的视频文件下载保存。
          </p>
        </div>
      </section>
    </main>
  );
}
