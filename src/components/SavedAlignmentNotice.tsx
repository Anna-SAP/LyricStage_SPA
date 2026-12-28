import { AlertCircle, History, Loader2 } from 'lucide-react';
import { describeSavedModel, formatSavedAt, type SavedAlignment } from '../core/savedAlignment';

interface SavedAlignmentNoticeProps {
  saved: SavedAlignment;
  /** 当前时间轴带着手动微调 */
  hasTimingEdits: boolean;
  isRealigning: boolean;
  stage: string;
  error: string | null;
  onRealign: () => void;
  onRestoreTiming: () => void;
  onClose: () => void;
}

/** 播放页提示条：这次用的是保存的对齐结果；不满意可以重新对齐，或去掉手动微调 */
export function SavedAlignmentNotice({
  saved,
  hasTimingEdits,
  isRealigning,
  stage,
  error,
  onRealign,
  onRestoreTiming,
  onClose,
}: SavedAlignmentNoticeProps) {
  const model = describeSavedModel(saved);
  const linkClass = 'shrink-0 text-[#F4F2ED] underline hover:text-white cursor-pointer';
  return (
    <div className="mx-auto max-w-7xl px-6 pt-4">
      <div
        role="status"
        data-testid="saved-alignment-notice"
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-white/15 bg-[#131317] px-3 py-2 text-xs text-[#D4D4D8]"
      >
        <span className="flex min-w-0 items-center gap-2">
          {isRealigning ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#E04F33]" />
          ) : (
            <History className="h-3.5 w-3.5 shrink-0 text-[#A1A1AA]" />
          )}
          <span>
            {isRealigning
              ? `正在重新对齐：${stage || '请稍候...'}`
              : `已直接使用 ${formatSavedAt(saved.savedAt)} 保存的对齐结果${model ? `（${model}）` : ''}${
                  hasTimingEdits ? '，含你的时间轴微调' : ''
                }，没有调用模型，不消耗 tokens。`}
          </span>
        </span>
        {!isRealigning && (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {hasTimingEdits && (
              <button type="button" onClick={onRestoreTiming} className={linkClass}>
                去掉微调
              </button>
            )}
            <button
              type="button"
              onClick={onRealign}
              title="再调用一次模型，消耗 tokens；新的时间轴会替换保存的结果与微调，背景、颜色等设置保留"
              className={linkClass}
            >
              重新对齐（消耗 tokens）
            </button>
            <button type="button" onClick={onClose} className={linkClass}>
              关闭
            </button>
          </span>
        )}
        {error && !isRealigning && (
          <span role="alert" className="flex w-full items-center gap-2 text-red-200">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
            <span>{error}</span>
          </span>
        )}
      </div>
    </div>
  );
}
