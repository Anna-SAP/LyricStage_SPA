export type VisualDirectionId =
  | 'nocturne_editorial'
  | 'kinetic_brutalism'
  | 'solaris_dreamscape'
  | 'chrome_pulse'
  | 'ink_monograph'
  | 'velvet_cinema';

export interface ParsedToken {
  tokenIndex: number;
  raw: string;
  leadingText: string;
  sungText: string;
  trailingText: string;
  isSpeakable: boolean;
  isDirectiveToken?: boolean;
}

export interface ParsedLine {
  lineIndex: number;
  rawText: string;
  originalText?: string;
  translation?: string;
  lineBreak: string;
  isBlank: boolean;
  isDirective: boolean;
  sectionHint?: string;
  tokens: ParsedToken[];
}

export interface AlignedToken extends ParsedToken {
  start: number;
  end: number;
}

export interface AlignedLine {
  lineIndex: number;
  rawText: string;
  originalText?: string;
  translation?: string;
  lineBreak: string;
  isBlank: boolean;
  isDirective: boolean;
  sectionHint?: string;
  start: number;
  end: number;
  energyLevel: number; // 0..1 emotional/vocal intensity
  tokens: AlignedToken[];
}

export interface SongMoodAnalysis {
  directionId: VisualDirectionId;
  moodLabelZh: string;
  visualRationaleZh: string;
  bpmEstimate: number;
  genreFeelZh: string;
  songTitleGuess: string;
}

export interface AlignmentApiLine {
  lineIndex: number;
  start: number;
  end: number;
  energyLevel?: number;
  tokens?: Array<{
    tokenIndex: number;
    start: number;
    end: number;
  }>;
}

export type LyricsSource = 'user' | 'auto';

export interface AlignmentApiResponse {
  analysis: SongMoodAnalysis;
  lines: AlignmentApiLine[];
  recognizedRawLyrics?: string;
  lyricsSource?: LyricsSource;
}

/**
 * 背景图填充方式（缺省为 cover，兼容旧数据）：
 * - cover：铺满画面，按焦点裁切
 * - contain_blur：完整显示原图，空白处用同一张图放大、模糊、压暗填充
 * - contain_solid：完整显示原图，空白处用纯色填充
 */
export type BackgroundFitMode = 'cover' | 'contain_blur' | 'contain_solid';

export interface BackgroundImageItem {
  id: string;
  dataUrl: string;
  fileName?: string;
  /** 焦点横坐标（0 = 最左，1 = 最右），缺省 0.5。旧数据没有该字段，按居中处理。 */
  focalX?: number;
  /** 焦点纵坐标（0 = 最上，1 = 最下），缺省 0.5。 */
  focalY?: number;
  /** 填充方式，缺省 cover。 */
  fit?: BackgroundFitMode;
}

export type CarouselTransitionType =
  | 'crossfade'
  | 'slide_left'
  | 'push_zoom'
  | 'center_split';

export type LyricPosition =
  | 'center'
  | 'bottom_left'
  | 'bottom_right'
  | 'bottom_center'
  | 'top_left'
  | 'top_right'
  | 'top_center';

export type CustomBackground =
  | { type: 'theme' }
  | { type: 'solid'; color: string }
  | {
      type: 'image';
      imageDataUrl: string;
      fileName?: string;
      images?: BackgroundImageItem[];
      intervalSec?: number;
      transitionSeed?: number;
      scrimOpacity: number;
      blurPx: number;
    };

export type BilingualDisplayMode = 'bilingual' | 'original' | 'translation';

/** 中央歌名卡（片头 / 间奏 / 片尾大标题）的纵向位置，缺省 center。 */
export type TitleCardPosition = 'top' | 'center' | 'bottom';

export interface LyricVideoProject {
  id?: string;
  title: string;
  /** 歌名译文（可选）。旧项目 / 旧分享没有该字段，按仅原文显示。 */
  titleTranslation?: string;
  artist?: string;
  rawLyrics: string;
  lyricsSource?: LyricsSource;
  duration: number;
  lines: AlignedLine[];
  analysis: SongMoodAnalysis;
  timingOffset: number;
  lyricPosition?: LyricPosition;
  bilingualDisplayMode?: BilingualDisplayMode;
  customBackground?: CustomBackground;
  /**
   * 用户手动改过的情绪标签（可选）。缺省 = 没改过，显示 AI 生成的 `analysis.moodLabelZh`；
   * 空字符串 = 用户清空，不显示。旧项目 / 旧分享没有该字段。
   */
  moodLabel?: string;
  /** 是否显示情绪标签（中央歌名卡下方与页面信息行），缺省 true。 */
  showMoodLabel?: boolean;
  /** 是否显示中央歌名卡（片头 / 间奏 / 片尾的大标题、歌名译文、情绪标签与倒计时），缺省 true。 */
  showTitleCard?: boolean;
  /** 中央歌名卡的纵向位置，缺省 center。 */
  titleCardPosition?: TitleCardPosition;
  createdAt: string;
}

export interface ActiveLyricState {
  activeLineIndex: number | null;
  prevLineIndex: number | null;
  nextLineIndex: number | null;
  activeTokenIndex: number | null;
  tokenProgress: number; // 0..1 within active token
  lineProgress: number; // 0..1 within active line
  isInstrumentalGap: boolean;
  gapProgress: number; // 0..1
  nextEntryIn: number; // seconds until next vocal line
}
