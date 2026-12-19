import { Languages, Loader2, RefreshCw } from 'lucide-react';

interface TitleTranslationFieldProps {
  /** 输入框 id（同一页面可能出现多处，需唯一） */
  inputId: string;
  /** 歌名原文（只读展示由调用方负责；这里只用于判断能否翻译） */
  originalTitle: string;
  /** 歌名译文当前值 */
  value: string;
  onChange: (next: string | undefined) => void;
  /** 单独（重）译歌名：用户主动点击才会替换现有译文 */
  onRetranslate: () => void;
  /** 正在翻译歌名 */
  isTranslatingTitle: boolean;
  /** 其它翻译任务进行中 / 页面忙碌时禁用 AI 按钮 */
  aiDisabled?: boolean;
  /** 输入框尺寸：drawer = 微调面板里的紧凑行；form = 制作台表单 */
  variant?: 'drawer' | 'form';
}

/**
 * 歌名译文编辑行：手动输入 + 单独（重）译歌名按钮。制作台与播放页微调面板共用。
 * 初始为空，不会自动触发翻译。
 */
export function TitleTranslationField({
  inputId,
  originalTitle,
  value,
  onChange,
  onRetranslate,
  isTranslatingTitle,
  aiDisabled = false,
  variant = 'drawer',
}: TitleTranslationFieldProps) {
  const hasTranslation = value.trim().length > 0;
  const canTranslate = originalTitle.trim().length > 0 && !aiDisabled && !isTranslatingTitle;
  const inputClass =
    variant === 'form'
      ? 'min-w-0 flex-1 rounded-xl border border-white/10 bg-[#111114] px-4 py-2.5 text-sm text-[#F4F2ED] placeholder:text-[#71717A] transition-colors focus:border-[#E04F33] focus:outline-none'
      : 'min-w-0 flex-1 rounded-md border border-white/10 bg-[#0A0A0C] px-2.5 py-1 text-xs text-[#D4D4D8] placeholder:text-[#71717A] transition-colors focus:border-[#E04F33] focus:outline-none';
  const buttonClass =
    variant === 'form'
      ? 'inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-white/15 px-3 py-2.5 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap cursor-pointer'
      : 'inline-flex shrink-0 items-center gap-1.5 rounded-md border border-white/15 px-2.5 py-1 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap cursor-pointer';

  return (
    <div className="flex items-center gap-2">
      <input
        id={inputId}
        type="text"
        value={value}
        maxLength={120}
        onChange={(e) => {
          const val = e.target.value;
          onChange(val.length > 0 ? val : undefined);
        }}
        onBlur={(e) => {
          const trimmed = e.target.value.trim();
          if (trimmed !== value) {
            onChange(trimmed.length > 0 ? trimmed : undefined);
          }
        }}
        placeholder="添加或编辑歌名译文（可选）"
        aria-label="编辑歌名译文"
        className={inputClass}
      />
      <button
        type="button"
        disabled={!canTranslate}
        onClick={onRetranslate}
        title={
          hasTranslation
            ? '让 AI 结合全曲歌词重新翻译歌名，并替换现有歌名译文'
            : '让 AI 结合全曲歌词翻译歌名'
        }
        className={buttonClass}
      >
        {isTranslatingTitle ? (
          <Loader2 className="h-3 w-3 animate-spin text-[#E04F33]" />
        ) : hasTranslation ? (
          <RefreshCw className="h-3 w-3" />
        ) : (
          <Languages className="h-3 w-3 text-[#E04F33]" />
        )}
        <span>{isTranslatingTitle ? '翻译歌名中…' : hasTranslation ? '重译歌名' : 'AI 翻译歌名'}</span>
      </button>
    </div>
  );
}
