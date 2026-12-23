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
  /** 听写 / 对齐各自实际用的模型与降级经过；只用于提示与排查，不进项目与分享数据 */
  aiRuns?: unknown[];
}

/**
 * 背景图填充方式（缺省为 cover，兼容旧数据）：
 * - cover：铺满画面，按焦点裁切
 * - contain_blur：完整显示原图，空白处用同一张图放大、模糊、压暗填充
 * - contain_solid：完整显示原图，空白处用纯色填充
 */
export type BackgroundFitMode = 'cover' | 'contain_blur' | 'contain_solid';

/**
 * 从原画面里框选保留的矩形区域，以原画面宽高为 1 归一化（x / y 是左上角）。
 * 框外的内容不参与任何绘制；取值与换算集中在 `src/core/sourceCrop.ts`。
 */
export interface SourceCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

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

/**
 * 视频背景的原音处理（缺省 mute）：
 * - mute：去除视频原音，只用歌曲音频，形成歌词 MV
 * - keep：保留视频原音，与歌曲叠加
 */
export type BackgroundVideoAudioMode = 'mute' | 'keep';

/**
 * 视频背景播放列表里的一条视频。每条独立保留自己的封面帧、原音处理与构图；
 * 压暗遮罩与虚化是整个背景共用的（见 `BackgroundVideoSettings`）。
 * 视频文件本身不放进项目数据：本次会话里由 `videoId` 指向浏览器内存中的文件
 * （`src/video/backgroundVideoStore.ts`），分享时另存为 `shares/<id>/video-<序号>.bin`。
 */
export interface BackgroundVideoItem {
  /** 列表内的稳定 id（选中、排序、列表 key）；随分享保存。 */
  id: string;
  /** 本次会话内的视频资源句柄；不写进分享数据。 */
  videoId?: string;
  fileName?: string;
  mimeType?: string;
  /** 视频时长（秒）：它在播放列表时间线上占的长度。 */
  duration: number;
  /** 显示尺寸（已应用旋转），用于构图与裁切估算。 */
  width: number;
  height: number;
  sizeBytes?: number;
  /** 视频是否带音轨；缺省 = 未知（按可能有处理）。 */
  hasAudio?: boolean;
  /** 首帧小图（小尺寸 JPEG dataUrl）：缩略图、构图面板，以及视频帧尚未就绪时的画面。 */
  posterDataUrl?: string;
  /**
   * 用户选定的封面：`coverTimeSec` 是它在视频时间线上的位置（秒），`coverDataUrl` 是那一帧的画面
   * （JPEG dataUrl，长边 ≤ 1280）。两者成对出现；缺省 = 没选过。
   * 列表第一条的封面是歌词 MV 未播放时的画面，也是导出视频的第一帧；其余各条的封面只用作列表缩略图。
   */
  coverTimeSec?: number;
  coverDataUrl?: string;
  /** 原音处理，缺省 mute。 */
  audioMode?: BackgroundVideoAudioMode;
  /** 保留原音时的音量降低幅度（0–100）：0 = 不降低，100 = 完全消音。缺省 0。 */
  audioReductionPercent?: number;
  /**
   * 画面裁切：只保留框选的这一块，再按下面的构图铺进画幅。缺省 = 保留完整画面。
   * 有裁切时焦点（`focalX` / `focalY`）是在这一块里的位置。
   */
  crop?: SourceCropRect;
  /** 构图：与背景图同一套字段与算法。 */
  focalX?: number;
  focalY?: number;
  fit?: BackgroundFitMode;
}

/**
 * 视频背景：一个播放列表（`videos`）+ 整个背景共用的压暗遮罩与虚化。
 * 按列表顺序依次播放、条与条之间硬切；总时长短于歌曲时整表循环，长于歌曲时在歌曲结束处截断。
 * 取值、默认值与时间映射集中在 `src/core/backgroundVideo.ts` 与 `src/core/backgroundVideoPlaylist.ts`。
 *
 * 旧项目 / 旧分享只有一条视频，字段直接写在这一层（没有 `videos`）：读取时一律经
 * `getBackgroundVideos` 视为“只有一条的列表”，显示与以前一致。新数据只写 `videos`。
 */
export interface BackgroundVideoSettings {
  type: 'video';
  videos?: BackgroundVideoItem[];
  scrimOpacity: number;
  blurPx: number;
  // ---- 以下是旧数据（单条视频）的字段，只由 getBackgroundVideos 读取 ----
  videoId?: string;
  fileName?: string;
  mimeType?: string;
  duration?: number;
  width?: number;
  height?: number;
  sizeBytes?: number;
  hasAudio?: boolean;
  posterDataUrl?: string;
  coverTimeSec?: number;
  coverDataUrl?: string;
  audioMode?: BackgroundVideoAudioMode;
  audioReductionPercent?: number;
  focalX?: number;
  focalY?: number;
  fit?: BackgroundFitMode;
}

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
    }
  | BackgroundVideoSettings;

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
  /**
   * 歌词字体颜色：预设色板里的 id（见 `src/core/lyricColor.ts`）。缺省 = 没选过，
   * 字色由视觉风格与背景自动决定。旧项目 / 旧分享没有该字段。
   */
  lyricColor?: string;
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
