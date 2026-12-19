import type { LyricPosition } from '../types/lyricVideo';

export interface LyricPositionOption {
  id: LyricPosition;
  labelZh: string;
  shortDescZh: string;
  align: 'left' | 'center' | 'right';
  vertical: 'top' | 'middle' | 'bottom';
}

export const LYRIC_POSITION_OPTIONS: readonly LyricPositionOption[] = [
  {
    id: 'center',
    labelZh: '屏幕中央',
    shortDescZh: '默认居中舞台视觉',
    align: 'center',
    vertical: 'middle',
  },
  {
    id: 'top_left',
    labelZh: '屏幕左上',
    shortDescZh: '左对齐置于歌名下方',
    align: 'left',
    vertical: 'top',
  },
  {
    id: 'top_center',
    labelZh: '屏幕上方居中',
    shortDescZh: '居中置于画面顶部',
    align: 'center',
    vertical: 'top',
  },
  {
    id: 'top_right',
    labelZh: '屏幕右上',
    shortDescZh: '右对齐置于画面右上',
    align: 'right',
    vertical: 'top',
  },
  {
    id: 'bottom_left',
    labelZh: '屏幕左下',
    shortDescZh: '左对齐置于声波上方',
    align: 'left',
    vertical: 'bottom',
  },
  {
    id: 'bottom_center',
    labelZh: '屏幕下方居中',
    shortDescZh: '居中置于声波上方',
    align: 'center',
    vertical: 'bottom',
  },
  {
    id: 'bottom_right',
    labelZh: '屏幕右下',
    shortDescZh: '右对齐置于声波上方',
    align: 'right',
    vertical: 'bottom',
  },
];

const VALID_POSITIONS = new Set<string>(LYRIC_POSITION_OPTIONS.map((o) => o.id));

export function normalizeLyricPosition(pos?: string | null): LyricPosition {
  if (pos && VALID_POSITIONS.has(pos)) {
    return pos as LyricPosition;
  }
  return 'center';
}

export function getLyricPositionOption(pos?: LyricPosition | null): LyricPositionOption {
  const normalized = normalizeLyricPosition(pos);
  return LYRIC_POSITION_OPTIONS.find((o) => o.id === normalized) ?? LYRIC_POSITION_OPTIONS[0];
}

export function getLyricPositionLabel(pos?: LyricPosition | null): string {
  return getLyricPositionOption(pos).labelZh;
}

export interface LyricFontMetrics {
  activeFontSize: number;
  secondaryFontSize: number;
  maxTextWidth: number;
  sidePad: number;
  unit: number;
}

export function computeLyricFontMetrics(params: {
  width: number;
  height: number;
  position: LyricPosition;
  fontScale: number;
}): LyricFontMetrics {
  const { width, height, position, fontScale } = params;
  const unit = Math.min(width, height) / 720;
  const isPortrait = height > width;
  const sidePad = 48 * unit;

  if (position === 'center') {
    const activeFontSize = Math.round((isPortrait ? 44 : 52) * unit * fontScale);
    return {
      activeFontSize,
      secondaryFontSize: Math.round(activeFontSize * 0.54),
      maxTextWidth: isPortrait ? width * 0.84 : width * 0.76,
      sidePad,
      unit,
    };
  }

  const activeFontSize = Math.round((isPortrait ? 36 : 42) * unit * fontScale);
  const isCorner = position !== 'top_center' && position !== 'bottom_center';
  return {
    activeFontSize,
    secondaryFontSize: Math.round(activeFontSize * 0.56),
    maxTextWidth: isPortrait ? width - sidePad * 2 : isCorner ? width * 0.56 : width * 0.76,
    sidePad,
    unit,
  };
}

export interface LyricStageLayout {
  align: 'left' | 'center' | 'right';
  anchorCenterX: number;
  maxTextWidth: number;
  prevCenterY: number;
  activeCenterY: number;
  nextCenterY: number;
  safeTop: number;
  safeBottom: number;
}

/** Safe vertical bounds clearing top-left title watermark / top-right disclaimer & bottom waveform bar */
export function computeLyricSafeBounds(params: {
  width: number;
  height: number;
  letterbox: boolean;
}): { safeTop: number; safeBottom: number } {
  const { width, height, letterbox } = params;
  const unit = Math.min(width, height) / 720;
  return {
    safeTop: letterbox ? height * 0.11 + 32 * unit : 74 * unit,
    safeBottom: height - (letterbox ? 106 * unit : 76 * unit),
  };
}

export function computeLyricStageLayout(params: {
  width: number;
  height: number;
  position: LyricPosition;
  letterbox: boolean;
  fontScale: number;
  staggeredSide?: 'left' | 'right';
  hasPrevLine: boolean;
  hasNextLine: boolean;
  prevHeight: number;
  activeHeight: number;
  nextHeight: number;
  entryEase: number;
}): LyricStageLayout {
  const {
    width,
    height,
    position,
    letterbox,
    fontScale,
    staggeredSide,
    hasPrevLine,
    hasNextLine,
    prevHeight,
    activeHeight,
    nextHeight,
    entryEase,
  } = params;

  const metrics = computeLyricFontMetrics({ width, height, position, fontScale });
  const { unit, sidePad, maxTextWidth } = metrics;

  const { safeTop, safeBottom } = computeLyricSafeBounds({ width, height, letterbox });

  if (position === 'center') {
    const activeCenterY = height * 0.49 + (1 - entryEase) * 18 * unit;
    const minGap = 18 * unit;
    const basePrevY = height * 0.30 - entryEase * 12 * unit;
    const baseNextY = height * 0.69 + (1 - entryEase) * 10 * unit;
    const maxPrevY = activeCenterY - activeHeight / 2 - minGap - prevHeight / 2;
    const minNextY = activeCenterY + activeHeight / 2 + minGap + nextHeight / 2;
    return {
      align: staggeredSide ?? 'center',
      anchorCenterX: width / 2,
      maxTextWidth,
      prevCenterY: Math.max(safeTop + prevHeight / 2, Math.min(basePrevY, maxPrevY)),
      activeCenterY,
      nextCenterY: Math.min(safeBottom - nextHeight / 2, Math.max(baseNextY, minNextY)),
      safeTop,
      safeBottom,
    };
  }

  const opt = getLyricPositionOption(position);
  let anchorCenterX = width / 2;
  if (opt.align === 'left') {
    anchorCenterX = sidePad + maxTextWidth / 2;
  } else if (opt.align === 'right') {
    anchorCenterX = width - sidePad - maxTextWidth / 2;
  }

  const gap = 14 * unit;
  const pH = hasPrevLine ? prevHeight : 0;
  const nH = hasNextLine ? nextHeight : 0;
  const totalStackH =
    (hasPrevLine ? pH + gap : 0) + activeHeight + (hasNextLine ? gap + nH : 0);

  let stackTop: number;
  if (opt.vertical === 'top') {
    stackTop = safeTop;
  } else {
    // Anchor stack bottom cleanly above safeBottom (clamped so very tall wraps never exceed safeTop)
    stackTop = Math.max(safeTop, safeBottom - totalStackH);
  }

  // Subtle entrance motion that stays inside [safeTop, safeBottom]
  const glideOffset = (1 - entryEase) * 6 * unit;
  const prevCenterY = stackTop + pH / 2;
  const activeTop = stackTop + (hasPrevLine ? pH + gap : 0);
  const activeCenterY = Math.min(
    safeBottom - activeHeight / 2,
    activeTop + activeHeight / 2 + glideOffset,
  );
  const nextTop = activeTop + activeHeight + gap;
  const nextCenterY = Math.min(
    safeBottom - nH / 2,
    nextTop + nH / 2 + glideOffset * 0.5,
  );

  return {
    align: opt.align,
    anchorCenterX,
    maxTextWidth,
    prevCenterY,
    activeCenterY,
    nextCenterY,
    safeTop,
    safeBottom,
  };
}
