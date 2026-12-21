import type { VisualDirectionId } from '../types/lyricVideo';

export interface VisualThemeSpec {
  id: VisualDirectionId;
  nameZh: string;
  taglineZh: string;
  isLight: boolean;
  bgBase: string;
  bgSecondary: string;
  orbColors: [string, string, string];
  inkActive: string;
  inkPast: string;
  inkFuture: string;
  inkSecondary: string;
  accent: string;
  accentSoft: string;
  fontLyric: string;
  fontDisplay: string;
  fontScale: number;
  layoutMode:
    | 'centered_editorial'
    | 'staggered_kinetic'
    | 'poetic_float'
    | 'chrome_ribbon'
    | 'monograph_print'
    | 'anamorphic_cinema';
  wordMotion:
    | 'glide_fill'
    | 'stamp_punch'
    | 'bloom_drift'
    | 'specular_sweep'
    | 'ink_reveal'
    | 'spotlight_rise';
  grainOpacity: number;
  letterbox: boolean;
  /**
   * 墨色来自用户选的歌词颜色（`applyLyricColor`）。这时正在唱的字也用所选颜色点亮，
   * 不再用主题强调色（张力节奏主题原本用强调色点亮）。
   */
  customInk?: boolean;
}

export const VISUAL_THEMES: Record<VisualDirectionId, VisualThemeSpec> = {
  nocturne_editorial: {
    id: 'nocturne_editorial',
    nameZh: '深夜诗篇',
    taglineZh: '深邃夜色流体光晕与优雅衬线逐字扫光',
    isLight: false,
    bgBase: '#08090D',
    bgSecondary: '#111422',
    orbColors: ['#1F294D', '#3B1F3A', '#132A3A'],
    inkActive: '#F7F4EC',
    inkPast: 'rgba(247, 244, 236, 0.88)',
    inkFuture: 'rgba(247, 244, 236, 0.26)',
    inkSecondary: 'rgba(247, 244, 236, 0.42)',
    accent: '#E8B878',
    accentSoft: 'rgba(232, 184, 120, 0.25)',
    fontLyric: '"Cormorant Garamond", "Noto Serif SC", Georgia, serif',
    fontDisplay: '"Bricolage Grotesque", "Noto Sans SC", sans-serif',
    fontScale: 1.04,
    layoutMode: 'centered_editorial',
    wordMotion: 'glide_fill',
    grainOpacity: 0.055,
    letterbox: false,
  },
  kinetic_brutalism: {
    id: 'kinetic_brutalism',
    nameZh: '张力节奏',
    taglineZh: '高对比粗黑排版、节拍脉冲与交错弹跳字效',
    isLight: false,
    bgBase: '#0B0B0C',
    bgSecondary: '#17171A',
    orbColors: ['#3A1412', '#1C1C21', '#4A2111'],
    inkActive: '#FFFFFF',
    inkPast: 'rgba(255, 255, 255, 0.85)',
    inkFuture: 'rgba(255, 255, 255, 0.22)',
    inkSecondary: 'rgba(255, 255, 255, 0.4)',
    accent: '#FF4D2E',
    accentSoft: 'rgba(255, 77, 46, 0.28)',
    fontLyric: '"Outfit", "Noto Sans SC", sans-serif',
    fontDisplay: '"Bricolage Grotesque", "Noto Sans SC", sans-serif',
    fontScale: 1.06,
    layoutMode: 'staggered_kinetic',
    wordMotion: 'stamp_punch',
    grainOpacity: 0.04,
    letterbox: false,
  },
  solaris_dreamscape: {
    id: 'solaris_dreamscape',
    nameZh: '落日浮梦',
    taglineZh: '暖琥珀与微醺暮色光影，轻盈漂浮的词句呼吸',
    isLight: false,
    bgBase: '#160E0C',
    bgSecondary: '#271713',
    orbColors: ['#7A331E', '#5E2433', '#8B5421'],
    inkActive: '#FFF8F0',
    inkPast: 'rgba(255, 248, 240, 0.9)',
    inkFuture: 'rgba(255, 248, 240, 0.28)',
    inkSecondary: 'rgba(255, 248, 240, 0.45)',
    accent: '#F7A960',
    accentSoft: 'rgba(247, 169, 96, 0.28)',
    fontLyric: '"Plus Jakarta Sans", "Noto Sans SC", sans-serif',
    fontDisplay: '"Bricolage Grotesque", "Noto Sans SC", sans-serif',
    fontScale: 1.0,
    layoutMode: 'poetic_float',
    wordMotion: 'bloom_drift',
    grainOpacity: 0.05,
    letterbox: false,
  },
  chrome_pulse: {
    id: 'chrome_pulse',
    nameZh: '液态极光',
    taglineZh: '冷冽银蓝声波光带与高速流光字效',
    isLight: false,
    bgBase: '#070A10',
    bgSecondary: '#0E1522',
    orbColors: ['#133B5C', '#1D2D50', '#2E1F47'],
    inkActive: '#F0F6FF',
    inkPast: 'rgba(240, 246, 255, 0.85)',
    inkFuture: 'rgba(240, 246, 255, 0.24)',
    inkSecondary: 'rgba(240, 246, 255, 0.4)',
    accent: '#63D2FF',
    accentSoft: 'rgba(99, 210, 255, 0.26)',
    fontLyric: '"Outfit", "Noto Sans SC", sans-serif',
    fontDisplay: '"Outfit", "Noto Sans SC", sans-serif',
    fontScale: 1.02,
    layoutMode: 'chrome_ribbon',
    wordMotion: 'specular_sweep',
    grainOpacity: 0.03,
    letterbox: false,
  },
  ink_monograph: {
    id: 'ink_monograph',
    nameZh: '纸墨长卷',
    taglineZh: '暖白宣纸质感、朱砂印记与逐字墨迹晕染',
    isLight: true,
    bgBase: '#F2EDE3',
    bgSecondary: '#E7E0D2',
    orbColors: ['#DDD3C0', '#E5DAC8', '#D6C7B2'],
    inkActive: '#17171A',
    inkPast: 'rgba(23, 23, 26, 0.82)',
    inkFuture: 'rgba(23, 23, 26, 0.22)',
    inkSecondary: 'rgba(23, 23, 26, 0.42)',
    accent: '#C93B2B',
    accentSoft: 'rgba(201, 59, 43, 0.20)',
    fontLyric: '"Cormorant Garamond", "Noto Serif SC", Georgia, serif',
    fontDisplay: '"Noto Serif SC", Georgia, serif',
    fontScale: 1.04,
    layoutMode: 'monograph_print',
    wordMotion: 'ink_reveal',
    grainOpacity: 0.045,
    letterbox: false,
  },
  velvet_cinema: {
    id: 'velvet_cinema',
    nameZh: '银幕宽画幅',
    taglineZh: '2.39:1 胶片遮幅、戏剧追光与叙事歌词落版',
    isLight: false,
    bgBase: '#0A0608',
    bgSecondary: '#180B10',
    orbColors: ['#4A121D', '#240E1A', '#3D2216'],
    inkActive: '#FAF6EE',
    inkPast: 'rgba(250, 246, 238, 0.86)',
    inkFuture: 'rgba(250, 246, 238, 0.25)',
    inkSecondary: 'rgba(250, 246, 238, 0.42)',
    accent: '#E2A04E',
    accentSoft: 'rgba(226, 160, 78, 0.26)',
    fontLyric: '"Cormorant Garamond", "Noto Serif SC", Georgia, serif',
    fontDisplay: '"Bricolage Grotesque", "Noto Sans SC", sans-serif',
    fontScale: 1.04,
    layoutMode: 'anamorphic_cinema',
    wordMotion: 'spotlight_rise',
    grainOpacity: 0.06,
    letterbox: true,
  },
};

export function getVisualTheme(id?: VisualDirectionId): VisualThemeSpec {
  if (id && id in VISUAL_THEMES) {
    return VISUAL_THEMES[id];
  }
  return VISUAL_THEMES.nocturne_editorial;
}

export function isLightHexColor(hex: string): boolean {
  const cleaned = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) return false;
  const r = parseInt(cleaned.slice(0, 2), 16) / 255;
  const g = parseInt(cleaned.slice(2, 4), 16) / 255;
  const b = parseInt(cleaned.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.54;
}

export function applySolidBackgroundContrast(
  theme: VisualThemeSpec,
  solidColor: string,
): VisualThemeSpec {
  const light = isLightHexColor(solidColor);
  if (light) {
    return {
      ...theme,
      isLight: true,
      inkActive: '#141418',
      inkPast: 'rgba(20, 20, 24, 0.84)',
      inkFuture: 'rgba(20, 20, 24, 0.24)',
      inkSecondary: 'rgba(20, 20, 24, 0.48)',
      accent: '#C93B2B',
      accentSoft: 'rgba(201, 59, 43, 0.20)',
    };
  }
  return {
    ...theme,
    isLight: false,
    inkActive: '#F7F4EC',
    inkPast: 'rgba(247, 244, 236, 0.88)',
    inkFuture: 'rgba(247, 244, 236, 0.28)',
    inkSecondary: 'rgba(247, 244, 236, 0.48)',
  };
}

