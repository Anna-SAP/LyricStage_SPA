import { KeyRound } from 'lucide-react';

interface TopBarProps {
  mode: 'create' | 'player' | 'share';
  onGoCreate: () => void;
  onLoadSample: () => void;
  onScrollGuide: () => void;
  /** 迁移后新增：打开「AI 访问」窗口（BYOK Key / 邀请码） */
  onOpenAiAccess?: () => void;
  aiAccessReady?: boolean;
}

export function TopBar({
  mode,
  onGoCreate,
  onLoadSample,
  onScrollGuide,
  onOpenAiAccess,
  aiAccessReady,
}: TopBarProps) {
  return (
    <header className="w-full border-b border-white/10 bg-[#0A0A0C]/90 backdrop-blur-md">
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-8 px-6 py-4">
        <button
          type="button"
          onClick={onGoCreate}
          className="font-display text-lg font-bold tracking-tight text-[#F4F2ED] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#E04F33]"
        >
          词韵 LyricStage
        </button>

        <nav
          aria-label="主导航"
          className="hidden md:flex items-center gap-7 text-sm font-medium text-[#A1A1AA]"
        >
          <button
            type="button"
            onClick={onGoCreate}
            className={`whitespace-nowrap shrink-0 transition-colors duration-150 cursor-pointer hover:text-[#F4F2ED] ${
              mode === 'create' ? 'text-[#F4F2ED]' : ''
            }`}
          >
            制作台
          </button>
          <button
            type="button"
            onClick={onLoadSample}
            className="whitespace-nowrap shrink-0 transition-colors duration-150 cursor-pointer hover:text-[#F4F2ED]"
          >
            示例作品
          </button>
          <button
            type="button"
            onClick={onScrollGuide}
            className="whitespace-nowrap shrink-0 transition-colors duration-150 cursor-pointer hover:text-[#F4F2ED]"
          >
            对齐原则
          </button>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          {onOpenAiAccess && (
            <button
              type="button"
              onClick={onOpenAiAccess}
              aria-label={aiAccessReady ? 'AI 访问（已设置）' : 'AI 访问（未设置）'}
              className="relative inline-flex items-center gap-1.5 rounded-lg border border-white/15 px-3 py-2 text-xs font-medium text-[#A1A1AA] transition-colors duration-150 hover:bg-white/5 hover:text-[#F4F2ED] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E04F33]"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">AI 访问</span>
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${aiAccessReady ? 'bg-emerald-400' : 'bg-white/25'}`}
              />
            </button>
          )}
          {mode === 'create' ? (
            <button
              type="button"
              onClick={onLoadSample}
              className="rounded-lg bg-[#E04F33] px-4 py-2 text-xs font-semibold text-white transition-colors duration-150 hover:bg-[#C94329] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E04F33]"
            >
              试听示例作品
            </button>
          ) : (
            <button
              type="button"
              onClick={onGoCreate}
              className="rounded-lg bg-[#F4F2ED] px-4 py-2 text-xs font-semibold text-[#0A0A0C] transition-colors duration-150 hover:bg-white whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E04F33]"
            >
              {mode === 'share' ? '我也要制作' : '制作新视频'}
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
