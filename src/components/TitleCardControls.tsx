import { RotateCcw } from 'lucide-react';
import { MOOD_LABEL_MAX_LENGTH, TITLE_CARD_POSITION_OPTIONS } from '../core/titleCard';
import type { TitleCardPosition } from '../types/lyricVideo';

interface TitleCardControlsProps {
  /** 输入框 id 前缀（同一页面内唯一） */
  idPrefix: string;
  /** 情绪标签输入框当前值：用户改过的文字，没改过时是 AI 生成的标签 */
  moodLabelValue: string;
  /** 用户是否手动改过情绪标签（改过才显示「恢复 AI 标签」） */
  moodLabelEdited: boolean;
  showMoodLabel: boolean;
  showTitleCard: boolean;
  titleCardPosition: TitleCardPosition;
  onChangeMoodLabel: (next: string) => void;
  /** 失焦时整理首尾空白 */
  onCommitMoodLabel: (next: string) => void;
  onResetMoodLabel: () => void;
  onToggleMoodLabel: (show: boolean) => void;
  onToggleTitleCard: (show: boolean) => void;
  onChangeTitleCardPosition: (position: TitleCardPosition) => void;
}

const TAG_CLASS =
  'shrink-0 rounded border border-white/10 px-1.5 py-0.5 text-[11px] text-[#A1A1AA]';
const CHECK_LABEL_CLASS =
  'inline-flex shrink-0 items-center gap-1.5 text-xs text-[#D4D4D8] whitespace-nowrap cursor-pointer';

/**
 * 微调面板里「歌名」区域下方的两行显示控制：
 * 情绪标签（手动编辑 / 清空即隐藏 / 显示开关）与中央歌名卡（显示开关 / 上中下位置）。
 * 只改显示，不触发任何 AI 调用，也不动歌词与时间轴。
 */
export function TitleCardControls({
  idPrefix,
  moodLabelValue,
  moodLabelEdited,
  showMoodLabel,
  showTitleCard,
  titleCardPosition,
  onChangeMoodLabel,
  onCommitMoodLabel,
  onResetMoodLabel,
  onToggleMoodLabel,
  onToggleTitleCard,
  onChangeTitleCardPosition,
}: TitleCardControlsProps) {
  return (
    <>
      <div data-testid="mood-label-row" className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${idPrefix}-mood-label-input`} className={TAG_CLASS}>
          情绪标签
        </label>
        <input
          id={`${idPrefix}-mood-label-input`}
          type="text"
          value={moodLabelValue}
          maxLength={MOOD_LABEL_MAX_LENGTH}
          onChange={(e) => onChangeMoodLabel(e.target.value)}
          onBlur={(e) => {
            const trimmed = e.target.value.trim();
            if (trimmed !== e.target.value) onCommitMoodLabel(trimmed);
          }}
          placeholder="已清空，不显示情绪标签"
          aria-label="编辑情绪标签（清空即隐藏）"
          className="min-w-[140px] flex-1 rounded-md border border-white/10 bg-[#0A0A0C] px-2.5 py-1 text-xs text-[#D4D4D8] placeholder:text-[#71717A] transition-colors focus:border-[#E04F33] focus:outline-none"
        />
        {moodLabelEdited && (
          <button
            type="button"
            onClick={onResetMoodLabel}
            title="恢复 AI 生成的情绪标签"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-white/15 px-2.5 py-1 text-xs font-medium text-[#D4D4D8] transition-colors hover:bg-white/5 whitespace-nowrap cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            <span>恢复 AI 标签</span>
          </button>
        )}
        <label className={CHECK_LABEL_CLASS}>
          <input
            type="checkbox"
            checked={showMoodLabel}
            onChange={(e) => onToggleMoodLabel(e.target.checked)}
            className="accent-[#E04F33]"
          />
          显示情绪标签
        </label>
      </div>

      <div data-testid="title-card-row" className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className={TAG_CLASS}>中央歌名</span>
        <label className={CHECK_LABEL_CLASS}>
          <input
            type="checkbox"
            checked={showTitleCard}
            onChange={(e) => onToggleTitleCard(e.target.checked)}
            className="accent-[#E04F33]"
          />
          显示中央歌名
        </label>
        <div
          role="group"
          aria-label="中央歌名位置"
          className={`flex items-center rounded-lg border border-white/10 bg-[#0A0A0C] p-0.5 ${
            showTitleCard ? '' : 'opacity-45'
          }`}
        >
          {TITLE_CARD_POSITION_OPTIONS.map((opt) => {
            const selected = titleCardPosition === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                disabled={!showTitleCard}
                title={opt.titleZh}
                onClick={() => onChangeTitleCardPosition(opt.id)}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer disabled:cursor-not-allowed ${
                  selected ? 'bg-[#E04F33] text-white' : 'text-[#A1A1AA] hover:text-[#F4F2ED]'
                }`}
              >
                {opt.labelZh}
              </button>
            );
          })}
        </div>
        <span className="text-[11px] text-[#71717A]">
          片头 / 间奏 / 片尾的大标题；左上角小标题不受影响
        </span>
      </div>
    </>
  );
}
