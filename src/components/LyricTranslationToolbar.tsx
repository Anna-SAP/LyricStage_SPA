import { useState } from 'react';
import {
  AlertCircle,
  Download,
  Info,
  Languages,
  Loader2,
  RotateCcw,
  RefreshCw,
  Undo2,
  X,
} from 'lucide-react';
import {
  TRANSLATION_LANGUAGES,
  type BatchTranslateProgress,
  type TranslationTargetLanguage,
} from '../core/bilingualTranslate';

interface LyricTranslationToolbarProps {
  targetLanguage: TranslationTargetLanguage;
  onChangeTargetLanguage: (lang: TranslationTargetLanguage) => void;
  totalTranslatableCount: number;
  existingTranslationCount: number;
  isTranslating: boolean;
  /** 正在翻译的范围；'title' 表示只在（重）译歌名 */
  translatingScope?: 'lyrics' | 'title' | null;
  progress: BatchTranslateProgress | null;
  error: string | null;
  /** 非阻断提示（例如歌词已译完但歌名没译出来） */
  notice?: string | null;
  /** 排队中 / 被限流倒计时：代替进度文字显示 */
  waitingText?: string | null;
  /** 有歌名且歌名还没有译文：「AI 翻译」会一并翻译歌名 */
  titlePending?: boolean;
  /** 歌名已有译文：批量翻译不会覆盖它 */
  hasTitleTranslation?: boolean;
  canUndo: boolean;
  onTranslateMissing: () => void;
  onTranslateOverwriteAll: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onClearError: () => void;
  onClearNotice?: () => void;
  onUndo: () => void;
  onDownloadBilingualTxt: () => void;
  selectId: string;
}

export function LyricTranslationToolbar({
  targetLanguage,
  onChangeTargetLanguage,
  totalTranslatableCount,
  existingTranslationCount,
  isTranslating,
  translatingScope = null,
  progress,
  error,
  notice = null,
  waitingText = null,
  titlePending = false,
  hasTitleTranslation = false,
  canUndo,
  onTranslateMissing,
  onTranslateOverwriteAll,
  onCancel,
  onRetry,
  onClearError,
  onClearNotice,
  onUndo,
  onDownloadBilingualTxt,
  selectId,
}: LyricTranslationToolbarProps) {
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);

  if (totalTranslatableCount === 0) return null;

  const missingCount = Math.max(0, totalTranslatableCount - existingTranslationCount);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={selectId} className="sr-only">
          翻译目标语言
        </label>
        <select
          id={selectId}
          aria-label="翻译目标语言"
          disabled={isTranslating}
          value={targetLanguage}
          onChange={(e) => onChangeTargetLanguage(e.target.value as TranslationTargetLanguage)}
          className="rounded-lg border border-white/10 bg-[#0A0A0C] px-2.5 py-1.5 text-xs text-[#F4F2ED] focus:border-[#E04F33] focus:outline-none disabled:opacity-50 cursor-pointer"
        >
          {TRANSLATION_LANGUAGES.map((lang) => (
            <option key={lang.id} value={lang.id}>
              {lang.label}
            </option>
          ))}
        </select>

        {isTranslating ? (
          <div className="flex flex-wrap items-center gap-2">
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E04F33]/40 bg-[#E04F33]/10 px-3 py-1.5 text-xs font-medium text-[#F4F2ED] tabular-nums"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E04F33]" />
              <span>
                {waitingText ??
                  (translatingScope === 'title'
                    ? '正在翻译歌名…'
                    : progress
                      ? `翻译中…第 ${progress.currentBatch}/${progress.totalBatches} 批`
                      : '翻译中…')}
              </span>
            </span>
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-1 rounded-lg border border-white/15 px-2.5 py-1.5 text-xs font-medium text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
            >
              <X className="h-3 w-3" />
              <span>取消</span>
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              disabled={missingCount === 0 && !titlePending}
              title={
                missingCount === 0
                  ? titlePending
                    ? '歌词行均已有译文，点击只翻译歌名'
                    : '所有歌词行均已有译文，如需重写请点击「重新翻译全部」'
                  : titlePending
                    ? '翻译尚未有译文的歌词行，并一并翻译歌名'
                    : '仅翻译尚未有译文的歌词行'
              }
              onClick={() => {
                setConfirmOverwriteOpen(false);
                onTranslateMissing();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E04F33]/50 bg-[#E04F33]/15 px-3 py-1.5 text-xs font-medium text-[#F4F2ED] transition-colors hover:bg-[#E04F33]/25 disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-white/5 disabled:text-white/40 whitespace-nowrap cursor-pointer"
            >
              <Languages className="h-3.5 w-3.5 text-[#E04F33]" />
              <span>AI 翻译</span>
            </button>

            {existingTranslationCount > 0 && (
              <button
                type="button"
                onClick={() => setConfirmOverwriteOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-2.5 py-1.5 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" />
                <span>重新翻译全部</span>
              </button>
            )}

            {canUndo && (
              <button
                type="button"
                onClick={() => {
                  setConfirmOverwriteOpen(false);
                  onUndo();
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-white/15 px-2.5 py-1.5 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 whitespace-nowrap cursor-pointer"
              >
                <Undo2 className="h-3 w-3" />
                <span>撤销翻译</span>
              </button>
            )}

            {existingTranslationCount > 0 && (
              <button
                type="button"
                onClick={onDownloadBilingualTxt}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-2.5 py-1.5 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 whitespace-nowrap cursor-pointer"
              >
                <Download className="h-3 w-3" />
                <span>下载双语歌词 TXT</span>
              </button>
            )}
          </>
        )}
      </div>

      {confirmOverwriteOpen && !isTranslating && (
        <div
          role="alertdialog"
          aria-label="确认重新翻译全部歌词"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#E04F33]/40 bg-[#E04F33]/10 px-3 py-2 text-xs text-[#F4F2ED]"
        >
          <span>
            将重新翻译全部 {totalTranslatableCount} 行歌词并覆盖现有 {existingTranslationCount}{' '}
            行译文，确认继续？
            {hasTitleTranslation && '（歌名译文不受影响，如需重译请点歌名旁的「重译歌名」）'}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setConfirmOverwriteOpen(false);
                onTranslateOverwriteAll();
              }}
              className="rounded-md bg-[#E04F33] px-2.5 py-1 text-xs font-semibold text-white hover:bg-[#C94329] cursor-pointer"
            >
              确认覆盖翻译
            </button>
            <button
              type="button"
              onClick={() => setConfirmOverwriteOpen(false)}
              className="rounded-md border border-white/15 px-2.5 py-1 text-xs text-[#D4D4D8] hover:bg-white/5 cursor-pointer"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {notice && !error && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/30 bg-amber-950/30 px-3 py-2 text-xs text-amber-100"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <Info className="h-3.5 w-3.5 shrink-0 text-amber-300" />
            <span>{notice}</span>
          </div>
          {onClearNotice && (
            <button
              type="button"
              onClick={onClearNotice}
              className="shrink-0 text-xs text-amber-200 underline hover:text-white cursor-pointer"
            >
              关闭
            </button>
          )}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-950/35 px-3 py-2 text-xs text-red-200"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
            <span>{error}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1 rounded-md border border-red-400/40 bg-red-500/20 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500/30 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>重试</span>
            </button>
            <button
              type="button"
              onClick={onClearError}
              className="text-xs text-red-300 underline hover:text-white cursor-pointer"
            >
              关闭
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
