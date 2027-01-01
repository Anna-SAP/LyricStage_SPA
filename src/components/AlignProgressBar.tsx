import { useEffect, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { describeAlignProgress, type AlignProgressState } from '../core/alignProgress';

interface AlignProgressBarProps {
  progress: AlignProgressState;
  /** 失败后可以直接再来一次 */
  canRetry: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}

/**
 * 对齐进度：阶段名 + 进度条 + 百分比。
 * 拿不到真实进度的阶段（等模型回答）画滚动条纹、显示已用时，不显示百分比；文案与数字的取法都在 `src/core/alignProgress.ts`。
 */
export function AlignProgressBar({ progress, canRetry, onRetry, onDismiss }: AlignProgressBarProps) {
  const [now, setNow] = useState(() => Date.now());
  const running = progress.status === 'running';
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const view = describeAlignProgress(progress, Math.max(now, progress.lastAdvanceAt));
  const failed = view.tone === 'failed';
  const linkClass = 'shrink-0 underline hover:text-white disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer';

  return (
    <div
      data-testid="align-progress"
      data-state={view.tone}
      data-phase={progress.phase}
      className={`rounded-xl border px-4 py-3 ${
        failed ? 'border-red-500/30 bg-red-950/30' : 'border-white/10 bg-[#111114]'
      }`}
    >
      <div className="flex items-baseline justify-between gap-3">
        <span
          aria-live="polite"
          data-testid="align-progress-label"
          className={`text-sm font-medium ${failed ? 'text-red-200' : 'text-[#F4F2ED]'}`}
        >
          {view.label}
        </span>
        {view.percent !== null ? (
          <span data-testid="align-progress-percent" className="text-sm font-semibold tabular-nums text-[#F4F2ED]">
            {view.percent}%
          </span>
        ) : (
          running && <span className="text-xs tabular-nums text-[#A1A1AA]">已用时 {view.elapsed}</span>
        )}
      </div>

      <div
        role="progressbar"
        aria-label="歌词对齐进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={view.percent ?? undefined}
        aria-valuetext={view.percent !== null ? `${view.label} ${view.percent}%` : view.label}
        className="relative mt-2 h-2 overflow-hidden rounded-full bg-white/10"
      >
        {view.stripedToPercent !== null && (
          <div
            data-testid="align-progress-stripes"
            className="align-progress-stripes absolute inset-y-0 left-0 rounded-full transition-[width] duration-300"
            style={{ width: `${view.stripedToPercent}%` }}
          />
        )}
        <div
          className={`absolute inset-y-0 left-0 rounded-full transition-[width] duration-300 ${
            failed ? 'bg-red-500' : 'bg-[#E04F33]'
          }`}
          style={{ width: `${view.filledPercent}%` }}
        />
      </div>

      {failed ? (
        <div role="alert" className="mt-2.5 flex items-start justify-between gap-3 text-sm text-red-200">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <span>{view.notes.join(' ')}</span>
          </div>
          <span className="flex shrink-0 items-center gap-3 text-xs text-red-300">
            <button type="button" disabled={!canRetry} onClick={onRetry} className={linkClass}>
              重试
            </button>
            <button type="button" onClick={onDismiss} className={linkClass}>
              关闭
            </button>
          </span>
        </div>
      ) : (
        view.notes.length > 0 && (
          <p data-testid="align-progress-note" className="mt-2 text-xs leading-relaxed text-[#A1A1AA]">
            {view.notes.map((note) => (
              <span key={note} className="block">
                {note}
              </span>
            ))}
          </p>
        )
      )}
    </div>
  );
}
