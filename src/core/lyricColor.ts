import type { LyricVideoProject } from '../types/lyricVideo';
import type { VisualThemeSpec } from './themes.ts';

/**
 * 歌词字体颜色：用户从预设色板里点选，不用自己调 RGB。预览、分享、导出共用。
 *
 * 项目与分享 meta.json 里只存色板 id（`lyricColor`，追加字段）。缺省 / 不认识的 id = 没选过，
 * 字色仍由视觉风格与背景自动决定（与改动前的画面逐项相同）。
 * 已发布的 id 不得改名或删除（旧分享靠它还原颜色），新颜色只能追加。
 *
 * 选了颜色后，画面里所有「文字墨色」都换成这一种颜色的四档浓淡（见 `resolveLyricInk`）：
 * 已唱 / 未唱、当前行 / 相邻行的层次仍然靠浓淡区分，与默认字色的做法一致。
 */

export type LyricColorGroupId = 'classic' | 'macaron' | 'dopamine' | 'maillard' | 'deep';

export interface LyricColorOption {
  id: string;
  labelZh: string;
  /** #RRGGBB */
  hex: string;
  group: LyricColorGroupId;
}

export interface LyricColorGroup {
  id: LyricColorGroupId;
  labelZh: string;
  /** 这一组适合什么样的背景 */
  hintZh: string;
  colors: ReadonlyArray<LyricColorOption>;
}

function group(
  id: LyricColorGroupId,
  labelZh: string,
  hintZh: string,
  colors: Array<[id: string, labelZh: string, hex: string]>,
): LyricColorGroup {
  return {
    id,
    labelZh,
    hintZh,
    colors: colors.map(([colorId, colorLabel, hex]) => ({ id: colorId, labelZh: colorLabel, hex, group: id })),
  };
}

/**
 * 色板。覆盖范围按「任何明暗的背景都能选到看得清的颜色」来定：
 * - 经典：纯白到纯黑的中性色，两端分别兜住最深与最浅的背景
 * - 马卡龙：柔和浅色，给深色 / 暗调背景
 * - 多巴胺：高饱和亮色，给深色背景，最醒目
 * - 美拉德：由浅到深的暖棕色，浅的给深色背景，深的给浅色背景
 * - 深色：给浅色 / 灰白背景
 * 覆盖范围由 `lyricColor.test.ts` 逐色校验。
 */
export const LYRIC_COLOR_GROUPS: ReadonlyArray<LyricColorGroup> = [
  group('classic', '经典', '中性色 · 白色系配深色背景，黑灰系配浅色背景', [
    ['classic_white', '纯白', '#FFFFFF'],
    ['classic_cream', '奶油白', '#FFF3D6'],
    ['classic_silver', '银灰', '#C9CED6'],
    ['classic_graphite', '石墨灰', '#3A3D45'],
    ['classic_black', '纯黑', '#000000'],
  ]),
  group('macaron', '马卡龙', '柔和浅色 · 适合深色 / 暗调背景', [
    ['macaron_pink', '樱花粉', '#FFC4D8'],
    ['macaron_peach', '蜜桃橘', '#FFCFB3'],
    ['macaron_lemon', '奶油黄', '#FFF1A6'],
    ['macaron_mint', '薄荷绿', '#B6F2D3'],
    ['macaron_blue', '婴儿蓝', '#B3DBFF'],
    ['macaron_lilac', '香芋紫', '#DAC8FF'],
  ]),
  group('dopamine', '多巴胺', '高饱和亮色 · 深色背景上最醒目', [
    ['dopamine_pink', '玫红', '#FF3D8F'],
    ['dopamine_orange', '活力橙', '#FF7A1A'],
    ['dopamine_yellow', '柠檬黄', '#FFE12E'],
    ['dopamine_green', '青柠绿', '#4BE066'],
    ['dopamine_blue', '电光蓝', '#2E8BFF'],
    ['dopamine_purple', '霓虹紫', '#A45CFF'],
  ]),
  group('maillard', '美拉德', '暖棕色系 · 浅的配深色背景，深的配浅色背景', [
    ['maillard_latte', '奶咖', '#E6C9A8'],
    ['maillard_caramel', '焦糖', '#D4914A'],
    ['maillard_terracotta', '赤陶', '#A84C28'],
    ['maillard_chestnut', '栗棕', '#7A4324'],
    ['maillard_olive', '橄榄', '#5A5D2B'],
    ['maillard_cocoa', '可可', '#4B2D1D'],
  ]),
  group('deep', '深色', '浓郁深色 · 适合浅色 / 灰白背景', [
    ['deep_navy', '藏青', '#14285A'],
    ['deep_royal', '宝石蓝', '#1B3FA8'],
    ['deep_teal', '深青', '#0C4A55'],
    ['deep_green', '墨绿', '#12432F'],
    ['deep_wine', '酒红', '#701A2E'],
    ['deep_purple', '茄紫', '#3D1F6B'],
  ]),
];

export const LYRIC_COLOR_OPTIONS: ReadonlyArray<LyricColorOption> = LYRIC_COLOR_GROUPS.flatMap(
  (g) => g.colors,
);

const OPTION_BY_ID = new Map<string, LyricColorOption>(LYRIC_COLOR_OPTIONS.map((o) => [o.id, o]));

/** 没选过颜色时在界面上的叫法。 */
export const DEFAULT_LYRIC_COLOR_LABEL = '默认';

/** 色板 id：不是字符串 / 不在色板里（旧项目、旧分享、坏数据）一律返回 undefined = 默认字色。 */
export function normalizeLyricColor(value: unknown): string | undefined {
  return typeof value === 'string' && OPTION_BY_ID.has(value) ? value : undefined;
}

export function getLyricColorOption(value: unknown): LyricColorOption | undefined {
  const id = normalizeLyricColor(value);
  return id ? OPTION_BY_ID.get(id) : undefined;
}

export function getLyricColorLabel(value: unknown): string {
  return getLyricColorOption(value)?.labelZh ?? DEFAULT_LYRIC_COLOR_LABEL;
}

/**
 * 从项目 / 分享数据里读出歌词颜色。分享读取端、前端 `buildSharePayload` 与服务端写 meta 都走这里：
 * 没选过（或非法值）时不带该字段，旧数据与没选颜色的新数据长得一样。
 */
export function readLyricColor(data: { lyricColor?: unknown }): Pick<LyricVideoProject, 'lyricColor'> {
  const lyricColor = normalizeLyricColor(data.lyricColor);
  return lyricColor ? { lyricColor } : {};
}

// ── 颜色计算 ────────────────────────────────────────────────────────────────

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHexColor(hex: string): Rgb | null {
  const cleaned = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return null;
  return {
    r: parseInt(cleaned.slice(0, 2), 16),
    g: parseInt(cleaned.slice(2, 4), 16),
    b: parseInt(cleaned.slice(4, 6), 16),
  };
}

function linearChannel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度（0 = 黑，1 = 白）。 */
export function relativeLuminance(color: Rgb): number {
  return 0.2126 * linearChannel(color.r) + 0.7152 * linearChannel(color.g) + 0.0722 * linearChannel(color.b);
}

/** WCAG 对比度（1–21）。 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 半透明的前景色叠在不透明背景上得到的颜色（与 Canvas 的 source-over 一致）。 */
export function compositeOver(foreground: Rgb, alpha: number, background: Rgb): Rgb {
  const a = Math.max(0, Math.min(1, alpha));
  return {
    r: foreground.r * a + background.r * (1 - a),
    g: foreground.g * a + background.g * (1 - a),
    b: foreground.b * a + background.b * (1 - a),
  };
}

/** 这个亮度以下的颜色配白底比配黑底更清楚（黑白两种底对比度相等的分界点）。 */
const DARK_INK_LUMINANCE = 0.1791;
/** 对比度达到这个值的颜色（白、黑、浅马卡龙色）用基准浓淡，不加深。 */
const FULL_STRENGTH_CONTRAST = 12;
/** 任何颜色在黑白两种底里较好的那一种上，对比度都不低于这个值。 */
const MIN_BEST_CONTRAST = (1 + 0.05) / (DARK_INK_LUMINANCE + 0.05);

/** 基准浓淡：与图片 / 视频背景上的默认字色相同（已唱 0.90、未唱 0.30、相邻行 0.56）。 */
const BASE_PAST_ALPHA = 0.9;
const BASE_FUTURE_ALPHA = 0.3;
const BASE_SECONDARY_ALPHA = 0.56;
/** 中等亮度的颜色（多巴胺、焦糖等）本身对比度低，淡的几档按比例加深，免得淡到看不见。 */
const PAST_ALPHA_BOOST = 0.05;
const FUTURE_ALPHA_BOOST = 0.14;
const SECONDARY_ALPHA_BOOST = 0.16;

export interface LyricInk {
  hex: string;
  rgb: Rgb;
  /** 深色字（配浅色背景）。 */
  isDark: boolean;
  pastAlpha: number;
  futureAlpha: number;
  secondaryAlpha: number;
  /** 正在唱的字扫过的部分、片头大标题：不透明 */
  inkActive: string;
  /** 当前行里已经唱过的字 */
  inkPast: string;
  /** 当前行里还没唱到的字 */
  inkFuture: string;
  /** 上一行 / 下一行、左上角小标题、情绪标签 */
  inkSecondary: string;
}

function rgba(color: Rgb, alpha: number): string {
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${Number(alpha.toFixed(3))})`;
}

/**
 * 把一种色板颜色展开成四档墨色。四档是同一种颜色的不同浓淡，所以换了颜色以后
 * 「已唱亮 / 未唱淡」「当前行实 / 相邻行虚」的关系不变；未唱的浓度始终不到已唱的一半。
 * 没选过颜色时返回 null。
 */
export function resolveLyricInk(value: unknown): LyricInk | null {
  const option = getLyricColorOption(value);
  const rgb = option ? parseHexColor(option.hex) : null;
  if (!option || !rgb) return null;

  const luminance = relativeLuminance(rgb);
  const bestContrast = Math.max((luminance + 0.05) / 0.05, 1.05 / (luminance + 0.05));
  const weakness = Math.max(
    0,
    Math.min(1, (FULL_STRENGTH_CONTRAST - bestContrast) / (FULL_STRENGTH_CONTRAST - MIN_BEST_CONTRAST)),
  );
  const pastAlpha = BASE_PAST_ALPHA + PAST_ALPHA_BOOST * weakness;
  const futureAlpha = BASE_FUTURE_ALPHA + FUTURE_ALPHA_BOOST * weakness;
  const secondaryAlpha = BASE_SECONDARY_ALPHA + SECONDARY_ALPHA_BOOST * weakness;

  return {
    hex: option.hex,
    rgb,
    isDark: luminance < DARK_INK_LUMINANCE,
    pastAlpha,
    futureAlpha,
    secondaryAlpha,
    inkActive: option.hex,
    inkPast: rgba(rgb, pastAlpha),
    inkFuture: rgba(rgb, futureAlpha),
    inkSecondary: rgba(rgb, secondaryAlpha),
  };
}

/**
 * 把用户选的歌词颜色套到主题上，只换文字墨色；背景、声波条、强调色不动。
 * 没选过颜色时原样返回传入的主题（同一个对象）。
 * 渲染器在画完背景之后调用：`isLight` 在这之后只影响「歌词仅供参考」小标签的底色。
 */
export function applyLyricColor(theme: VisualThemeSpec, value: unknown): VisualThemeSpec {
  const ink = resolveLyricInk(value);
  if (!ink) return theme;
  return {
    ...theme,
    isLight: ink.isDark,
    inkActive: ink.inkActive,
    inkPast: ink.inkPast,
    inkFuture: ink.inkFuture,
    inkSecondary: ink.inkSecondary,
    customInk: true,
  };
}
