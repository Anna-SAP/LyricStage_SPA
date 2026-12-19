import type { LyricVideoProject, TitleCardPosition } from '../types/lyricVideo';
import { computeLyricSafeBounds } from './lyricPosition.ts';

/**
 * 中央歌名卡（片头 / 间奏 / 片尾的大标题 + 歌名译文 + 情绪标签 / 开唱倒计时 + 呼吸圆环）的显示控制：
 * 情绪标签的手动编辑与显隐、歌名卡的显隐与纵向位置。预览、分享、导出共用，
 * 所有字段都是追加的可选字段，缺省值等同改动前的画面（显示、居中、AI 生成的标签）。
 */

/** 情绪标签长度上限（字符数）。15u 字号下 40 个全角字在竖屏左右留白内放得下。 */
export const MOOD_LABEL_MAX_LENGTH = 40;

/**
 * 规范化用户手动填写的情绪标签：非字符串返回 undefined（= 没改过，用 AI 生成的）；
 * 字符串折叠空白并截断，空字符串保留（= 用户清空，不显示）。
 */
export function normalizeMoodLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/\s+/g, ' ').trim().slice(0, MOOD_LABEL_MAX_LENGTH).trim();
}

type MoodLabelSource = Pick<LyricVideoProject, 'moodLabel' | 'showMoodLabel'> & {
  analysis?: { moodLabelZh?: string } | null;
};

/** 用户是否手动改过情绪标签（清空也算改过）。 */
export function isMoodLabelEdited(project: Pick<LyricVideoProject, 'moodLabel'>): boolean {
  return typeof project.moodLabel === 'string';
}

/**
 * 实际显示的情绪标签；返回 undefined 表示不显示（开关关闭，或用户把标签清空）。
 * 没改过时用 AI 生成的 `analysis.moodLabelZh`，它为空时用调用方给的占位文案（与改动前一致）。
 */
export function resolveMoodLabel(project: MoodLabelSource, fallback: string): string | undefined {
  if (project.showMoodLabel === false) return undefined;
  const edited = normalizeMoodLabel(project.moodLabel);
  if (edited !== undefined) return edited || undefined;
  return project.analysis?.moodLabelZh || fallback;
}

/**
 * 输入框改动后要存进项目的 `moodLabel`：改回与 AI 标签相同的非空文字 = 没改过（undefined），
 * 其余原样保存（含空字符串 = 清空隐藏；输入过程中的空格等到失焦再规范化）。
 */
export function nextMoodLabelAfterEdit(input: string, aiLabel: string | undefined): string | undefined {
  const normalized = normalizeMoodLabel(input);
  if (normalized && normalized === normalizeMoodLabel(aiLabel ?? '')) return undefined;
  return input;
}

/**
 * 重新对齐同一首歌时要带到新项目里的情绪标签状态：只带用户动过的部分
 * （手动改过的文字、关掉的开关）；没动过的不带，新项目照常显示 AI 新生成的标签。
 */
export function carryOverMoodLabelControls(
  previous: Pick<LyricVideoProject, 'moodLabel' | 'showMoodLabel'> | null | undefined,
): Pick<LyricVideoProject, 'moodLabel' | 'showMoodLabel'> {
  const carried: Pick<LyricVideoProject, 'moodLabel' | 'showMoodLabel'> = {};
  if (!previous) return carried;
  const edited = normalizeMoodLabel(previous.moodLabel);
  if (edited !== undefined) carried.moodLabel = edited;
  if (previous.showMoodLabel === false) carried.showMoodLabel = false;
  return carried;
}

export const TITLE_CARD_POSITION_OPTIONS: ReadonlyArray<{
  id: TitleCardPosition;
  labelZh: string;
  titleZh: string;
}> = [
  { id: 'top', labelZh: '上', titleZh: '中央歌名移到画面上方' },
  { id: 'center', labelZh: '中', titleZh: '中央歌名居中（默认）' },
  { id: 'bottom', labelZh: '下', titleZh: '中央歌名移到画面下方' },
];

const VALID_TITLE_CARD_POSITIONS = new Set<string>(TITLE_CARD_POSITION_OPTIONS.map((o) => o.id));

/** 歌名卡纵向位置：非法值 / 缺省（旧项目、旧分享）一律居中。 */
export function normalizeTitleCardPosition(value: unknown): TitleCardPosition {
  return typeof value === 'string' && VALID_TITLE_CARD_POSITIONS.has(value)
    ? (value as TitleCardPosition)
    : 'center';
}

/**
 * 从项目 / 分享数据里读出四个显示控制字段并规范化。分享读取端与服务端写 meta 都走这里：
 * 旧数据没有这些字段时得到默认值（标签没改过、两个开关都开、居中）。
 */
export function readTitleCardControls(data: {
  moodLabel?: unknown;
  showMoodLabel?: unknown;
  showTitleCard?: unknown;
  titleCardPosition?: unknown;
}): Required<Pick<LyricVideoProject, 'showMoodLabel' | 'showTitleCard' | 'titleCardPosition'>> &
  Pick<LyricVideoProject, 'moodLabel'> {
  const moodLabel = normalizeMoodLabel(data.moodLabel);
  return {
    ...(moodLabel !== undefined ? { moodLabel } : {}),
    showMoodLabel: data.showMoodLabel !== false,
    showTitleCard: data.showTitleCard !== false,
    titleCardPosition: normalizeTitleCardPosition(data.titleCardPosition),
  };
}

/** 呼吸圆环相对标题中线的上移量、最大半径（含描边），以及主题小字相对锚点的下移量，单位 u（短边 / 720）。 */
const RING_OFFSET_U = 76;
const RING_MAX_REACH_U = 32;
const SUB_COPY_OFFSET_U = 42;
const SUB_COPY_FONT_U = 15;
/** 上 / 下两档时，卡片边缘与歌词安全区边界之间的留白。 */
const EDGE_MARGIN_U = 8;
/** 居中档的锚点（与改动前相同）。 */
const CENTER_ANCHOR_RATIO = 0.46;

export interface TitleCardLayout {
  /** 卡片锚点：单行标题的中线；主题小字固定在它下方 42u */
  anchorY: number;
  titleFontPx: number;
  subTitleFontPx: number;
  subTitleGap: number;
  /** 大标题中线（有歌名译文副行时整体上移一个副行的高度） */
  titleY: number;
  /** 歌名译文副行中线 */
  subTitleY: number;
  ringY: number;
  /** 主题小字（情绪标签 / 开唱倒计时）中线 */
  subCopyY: number;
  subCopyFontPx: number;
  /** 整张卡片（圆环顶到主题小字底）占用的纵向范围 */
  top: number;
  bottom: number;
}

/**
 * 中央歌名卡的排版。卡片内各元素的相对位置固定，上 / 中 / 下三档只平移锚点，
 * 所以倒计时小字、情绪标签随卡片整体移动，彼此间距不变。
 * - 中：锚点在画面高度的 46%（与改动前逐项相同）
 * - 上：按最高的卡片（带歌名译文副行）算，圆环顶贴着歌词安全区上沿（避开左上角小标题）
 * - 下：主题小字底贴着歌词安全区下沿（避开底部声波条）
 * 锚点只由画面尺寸决定，与画布分辨率成比例，预览与导出的 16:9 / 9:16 位置一致。
 */
export function computeTitleCardLayout(params: {
  width: number;
  height: number;
  position: TitleCardPosition;
  letterbox: boolean;
  hasSubTitle: boolean;
}): TitleCardLayout {
  const { width, height, position, letterbox, hasSubTitle } = params;
  const unit = Math.min(width, height) / 720;
  const isPortrait = height > width;

  const titleFontBase = (isPortrait ? 38 : 44) * unit;
  const titleFontPx = Math.round(titleFontBase);
  const subTitleFontPx = Math.round(titleFontPx * 0.58);
  const subTitleGap = Math.round(titleFontPx * 0.16);
  const subCopyFontPx = Math.round(SUB_COPY_FONT_U * unit);

  const centerAnchor = height * CENTER_ANCHOR_RATIO;
  let anchorY = centerAnchor;
  if (position !== 'center') {
    const { safeTop, safeBottom } = computeLyricSafeBounds({ width, height, letterbox });
    if (position === 'top') {
      // 用未取整的字号算上移量，锚点与分辨率严格成比例
      const maxTitleLift = titleFontBase * (0.58 + 0.16);
      anchorY = Math.min(
        centerAnchor,
        safeTop + (EDGE_MARGIN_U + RING_MAX_REACH_U + RING_OFFSET_U) * unit + maxTitleLift,
      );
    } else {
      anchorY = Math.max(
        centerAnchor,
        safeBottom - (EDGE_MARGIN_U + SUB_COPY_OFFSET_U + SUB_COPY_FONT_U / 2) * unit,
      );
    }
  }

  const titleLift = hasSubTitle ? subTitleFontPx + subTitleGap : 0;
  const titleY = anchorY - titleLift;
  const ringY = titleY - RING_OFFSET_U * unit;
  const subCopyY = anchorY + SUB_COPY_OFFSET_U * unit;

  return {
    anchorY,
    titleFontPx,
    subTitleFontPx,
    subTitleGap,
    titleY,
    subTitleY: titleY + titleFontPx / 2 + subTitleGap + subTitleFontPx / 2,
    ringY,
    subCopyY,
    subCopyFontPx,
    top: ringY - RING_MAX_REACH_U * unit,
    bottom: subCopyY + subCopyFontPx / 2,
  };
}

/**
 * 下一句歌词预告与歌名卡的避让：预告（含它滑动经过的范围）与卡片重叠时，
 * 把预告固定放到卡片靠画面中间的一侧（卡片在下半屏放上方，在上半屏放下方），
 * 并夹在歌词安全区内。不重叠时返回 null，预告保持原来的位置与滑动。
 */
export function placePreviewClearOfTitleCard(params: {
  /** 预告整个滑动过程占用的纵向范围 */
  sweepTop: number;
  sweepBottom: number;
  blockHeight: number;
  card: Pick<TitleCardLayout, 'top' | 'bottom'>;
  frameHeight: number;
  safeTop: number;
  safeBottom: number;
  gap: number;
}): number | null {
  const { sweepTop, sweepBottom, blockHeight, card, frameHeight, safeTop, safeBottom, gap } = params;
  if (sweepBottom + gap <= card.top || sweepTop - gap >= card.bottom) return null;
  const half = blockHeight / 2;
  if ((card.top + card.bottom) / 2 >= frameHeight / 2) {
    return Math.max(safeTop + half, card.top - gap - half);
  }
  return Math.min(safeBottom - half, card.bottom + gap + half);
}
