import { X } from 'lucide-react';
import {
  DEFAULT_LYRIC_COLOR_LABEL,
  LYRIC_COLOR_GROUPS,
  normalizeLyricColor,
} from '../core/lyricColor';

interface LyricColorDrawerProps {
  open: boolean;
  /** 当前选中的色板 id；缺省 = 默认字色 */
  lyricColor?: string;
  /** 选中某个颜色；传 undefined = 恢复默认字色 */
  onChange: (next: string | undefined) => void;
  onClose: () => void;
}

/** 色块：左半深色底、右半浅色底，各放一个字，一眼看出这个颜色配哪种背景清楚。 */
function SwatchTile({ hex }: { hex?: string }) {
  return (
    <div
      aria-hidden="true"
      className="relative h-9 w-full overflow-hidden rounded border border-white/10 text-sm font-semibold leading-none"
    >
      <div className="absolute inset-y-0 left-0 w-1/2 bg-[#0B0B0E]" />
      <div className="absolute inset-y-0 right-0 w-1/2 bg-[#ECE8DF]" />
      <div className="relative grid h-full grid-cols-2 place-items-center">
        {/* 默认字色由风格与背景自动决定：深色底上是浅色字，浅色底上是深色字 */}
        <span style={{ color: hex ?? '#F7F4EC' }}>歌</span>
        <span style={{ color: hex ?? '#141418' }}>词</span>
      </div>
    </div>
  );
}

export function LyricColorDrawer({ open, lyricColor, onChange, onClose }: LyricColorDrawerProps) {
  if (!open) return null;

  const current = normalizeLyricColor(lyricColor);

  const renderSwatch = (id: string | undefined, label: string, hex?: string, note?: string) => {
    const selected = current === id;
    return (
      <button
        key={id ?? 'default'}
        type="button"
        aria-pressed={selected}
        title={hex ? `${label} ${hex}` : `${label}：跟随视觉风格与背景自动决定`}
        data-testid={`lyric-color-${id ?? 'default'}`}
        onClick={() => onChange(id)}
        className={`flex flex-col gap-1.5 rounded-lg border p-1.5 text-left transition-colors cursor-pointer ${
          selected
            ? 'border-[#E04F33] bg-[#E04F33]/12 text-[#F4F2ED]'
            : 'border-white/10 bg-[#0A0A0C] text-[#D4D4D8] hover:border-white/25 hover:bg-white/[0.03]'
        }`}
      >
        <SwatchTile hex={hex} />
        <span className="flex items-baseline gap-1 truncate px-0.5 text-[11px] font-medium">
          <span className="truncate">{label}</span>
          {note && <span className="text-[10px] font-normal text-[#A1A1AA]">{note}</span>}
        </span>
      </button>
    );
  };

  return (
    <aside
      aria-label="歌词颜色设置面板"
      className="mt-6 rounded-xl border border-white/10 bg-[#111114] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-[#F4F2ED]">歌词颜色</h2>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            点选即可，实时预览并同步生效于分享链接与导出的视频文件；歌名与情绪标签跟随同一颜色。
            每个色块左半是深色背景、右半是浅色背景上的效果
          </p>
        </div>

        <button
          type="button"
          aria-label="关闭歌词颜色设置面板"
          onClick={onClose}
          className="rounded-lg border border-white/10 p-2 text-[#A1A1AA] hover:bg-white/5 hover:text-white cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="mt-4 space-y-4">
        {LYRIC_COLOR_GROUPS.map((group) => (
          <section key={group.id} aria-label={`${group.labelZh}色系`}>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h3 className="text-xs font-semibold text-[#F4F2ED]">{group.labelZh}</h3>
              <span className="text-[11px] text-[#71717A]">{group.hintZh}</span>
            </div>
            <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-6">
              {group.id === 'classic' &&
                renderSwatch(undefined, DEFAULT_LYRIC_COLOR_LABEL, undefined, '跟随风格')}
              {group.colors.map((color) => renderSwatch(color.id, color.labelZh, color.hex))}
            </div>
          </section>
        ))}
      </div>
    </aside>
  );
}
