/**
 * 歌词颜色色板：数据完整性、覆盖范围（任何明暗的背景都选得到看得清的颜色），
 * 以及换了颜色以后已唱 / 未唱、当前行 / 相邻行的层次仍然分得开。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyLyricColor,
  compositeOver,
  contrastRatio,
  DEFAULT_LYRIC_COLOR_LABEL,
  getLyricColorLabel,
  getLyricColorOption,
  LYRIC_COLOR_GROUPS,
  LYRIC_COLOR_OPTIONS,
  normalizeLyricColor,
  parseHexColor,
  readLyricColor,
  relativeLuminance,
  resolveLyricInk,
  type Rgb,
} from './lyricColor';
import { VISUAL_THEMES } from './themes';

const rgb = (hex: string): Rgb => {
  const parsed = parseHexColor(hex);
  assert.ok(parsed, `valid hex ${hex}`);
  return parsed;
};

/** 图片 / 视频背景压暗后的底色、最浅的主题底色（纸墨长卷）、纯白、纯黑 */
const DARK_STAGE = rgb('#09090B');
const LIGHT_PAPER = rgb('#F2EDE3');
const WHITE = rgb('#FFFFFF');
const BLACK = rgb('#000000');

const colorsOf = (groupId: string) => LYRIC_COLOR_GROUPS.find((g) => g.id === groupId)?.colors ?? [];

test('palette: ids are unique, stable-looking and every colour is a valid #RRGGBB', () => {
  const ids = LYRIC_COLOR_OPTIONS.map((o) => o.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  assert.equal(new Set(LYRIC_COLOR_OPTIONS.map((o) => o.hex)).size, ids.length, 'no duplicate colours');
  assert.equal(new Set(LYRIC_COLOR_OPTIONS.map((o) => o.labelZh)).size, ids.length, 'labels are unique');
  for (const option of LYRIC_COLOR_OPTIONS) {
    assert.match(option.id, /^[a-z]+_[a-z]+$/);
    assert.ok(option.id.startsWith(`${option.group}_`), `${option.id} is named after its group`);
    assert.match(option.hex, /^#[0-9A-F]{6}$/);
    assert.ok(option.labelZh.length > 0 && option.labelZh.length <= 4);
  }
  // 需求点名的两个流行色系都在，并且每组够选
  assert.deepEqual(
    LYRIC_COLOR_GROUPS.map((g) => g.labelZh),
    ['经典', '马卡龙', '多巴胺', '美拉德', '深色'],
  );
  for (const group of LYRIC_COLOR_GROUPS) {
    assert.ok(group.colors.length >= 5, `${group.labelZh} has enough colours`);
    assert.ok(group.hintZh.length > 0);
  }
});

test('palette: published ids keep working (shares store the id, so ids must never be renamed)', () => {
  const published: Record<string, string> = {
    classic_white: '#FFFFFF',
    classic_black: '#000000',
    macaron_pink: '#FFC4D8',
    macaron_mint: '#B6F2D3',
    dopamine_pink: '#FF3D8F',
    dopamine_yellow: '#FFE12E',
    maillard_caramel: '#D4914A',
    deep_navy: '#14285A',
  };
  for (const [id, hex] of Object.entries(published)) {
    assert.equal(getLyricColorOption(id)?.hex, hex, id);
  }
});

test('normalize: only palette ids survive; everything else means "default colour"', () => {
  assert.equal(normalizeLyricColor('macaron_pink'), 'macaron_pink');
  for (const bogus of [undefined, null, '', 'pink', '#FFC4D8', 'MACARON_PINK', 7, {}, ['macaron_pink'], true]) {
    assert.equal(normalizeLyricColor(bogus), undefined, JSON.stringify(bogus));
    assert.equal(resolveLyricInk(bogus), null);
    assert.equal(getLyricColorLabel(bogus), DEFAULT_LYRIC_COLOR_LABEL);
  }
  assert.equal(getLyricColorLabel('macaron_pink'), '樱花粉');
  // 没选过 / 非法值不产生字段：旧数据与没选颜色的新数据长得一样
  assert.deepEqual(readLyricColor({}), {});
  assert.deepEqual(readLyricColor({ lyricColor: 'nope' }), {});
  assert.deepEqual(readLyricColor({ lyricColor: 'deep_navy' }), { lyricColor: 'deep_navy' });
});

test('coverage: whatever the background brightness, some palette colour is clearly readable on it', () => {
  const bestContrast = (background: Rgb) =>
    Math.max(...LYRIC_COLOR_OPTIONS.map((o) => contrastRatio(rgb(o.hex), background)));

  // 从纯黑到纯白的每一档灰
  for (let level = 0; level <= 255; level += 1) {
    const best = bestContrast({ r: level, g: level, b: level });
    assert.ok(best >= 4.5, `grey ${level}: best contrast ${best.toFixed(2)}`);
  }
  // 彩色背景：RGB 立方体均匀取样
  for (let r = 0; r <= 255; r += 51) {
    for (let g = 0; g <= 255; g += 51) {
      for (let b = 0; b <= 255; b += 51) {
        const best = bestContrast({ r, g, b });
        assert.ok(best >= 4.5, `rgb(${r},${g},${b}): best contrast ${best.toFixed(2)}`);
      }
    }
  }
  // 需求里的场景：浅灰白视频压暗后的中灰底，白字只有 3.5:1，色板里要有明显更清楚的选择
  const midGrey = rgb('#8A8A8A');
  assert.ok(contrastRatio(WHITE, midGrey) < 3.6);
  assert.ok(bestContrast(midGrey) >= 6);
});

test('coverage: every group delivers what its hint promises', () => {
  for (const color of colorsOf('macaron')) {
    assert.ok(contrastRatio(rgb(color.hex), DARK_STAGE) >= 10, `${color.labelZh} on a dark background`);
  }
  for (const color of colorsOf('dopamine')) {
    assert.ok(contrastRatio(rgb(color.hex), DARK_STAGE) >= 4.5, `${color.labelZh} on a dark background`);
  }
  for (const color of colorsOf('deep')) {
    assert.ok(contrastRatio(rgb(color.hex), WHITE) >= 7, `${color.labelZh} on white`);
    assert.ok(contrastRatio(rgb(color.hex), LIGHT_PAPER) >= 7, `${color.labelZh} on light paper`);
  }
  for (const color of colorsOf('maillard')) {
    const best = Math.max(contrastRatio(rgb(color.hex), DARK_STAGE), contrastRatio(rgb(color.hex), WHITE));
    assert.ok(best >= 4.5, `${color.labelZh} on its better side`);
  }
  // 经典组两端兜底
  assert.equal(contrastRatio(rgb(getLyricColorOption('classic_white')!.hex), BLACK), 21);
  assert.equal(contrastRatio(rgb(getLyricColorOption('classic_black')!.hex), WHITE), 21);
  // 既有浅色字也有深色字，而且都不止一两个
  const inks = LYRIC_COLOR_OPTIONS.map((o) => resolveLyricInk(o.id)!);
  assert.ok(inks.filter((ink) => ink.isDark).length >= 8);
  assert.ok(inks.filter((ink) => !ink.isDark).length >= 8);
});

test('ink: one colour expands into four strengths of the same hue', () => {
  for (const option of LYRIC_COLOR_OPTIONS) {
    const ink = resolveLyricInk(option.id);
    assert.ok(ink, option.id);
    const { r, g, b } = rgb(option.hex);
    assert.equal(ink.inkActive, option.hex);
    for (const [css, alpha] of [
      [ink.inkPast, ink.pastAlpha],
      [ink.inkFuture, ink.futureAlpha],
      [ink.inkSecondary, ink.secondaryAlpha],
    ] as const) {
      assert.equal(css, `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})`);
    }
    assert.equal(ink.isDark, contrastRatio(rgb(option.hex), WHITE) > contrastRatio(rgb(option.hex), BLACK));
  }
  // 白、黑与浅马卡龙色用基准浓淡（与图片 / 视频背景上的默认字色相同）
  for (const id of ['classic_white', 'classic_black', 'macaron_pink', 'macaron_mint']) {
    const ink = resolveLyricInk(id)!;
    assert.deepEqual([ink.pastAlpha, ink.futureAlpha, ink.secondaryAlpha], [0.9, 0.3, 0.56], id);
  }
  // 中等亮度的颜色本身对比度低：淡的几档加深，但不超过上限
  const vivid = resolveLyricInk('dopamine_purple')!;
  assert.ok(vivid.futureAlpha > 0.38 && vivid.futureAlpha <= 0.44);
  assert.ok(vivid.secondaryAlpha > 0.64 && vivid.secondaryAlpha <= 0.72);
  assert.ok(relativeLuminance(vivid.rgb) < 0.3);
});

test('hierarchy: sung vs unsung and current line vs neighbours stay clearly apart in every colour', () => {
  // 渲染器给相邻行再乘一层整体透明度：下一行 0.42，上一行 0.34 起（随入场动画再降）
  const NEXT_LINE_ALPHA = 0.42;
  const PREV_LINE_ALPHA = 0.34;

  for (const option of LYRIC_COLOR_OPTIONS) {
    const ink = resolveLyricInk(option.id)!;
    const where = `${option.labelZh} (${option.id})`;
    const nextLineAlpha = ink.secondaryAlpha * NEXT_LINE_ALPHA;
    const prevLineAlpha = ink.secondaryAlpha * PREV_LINE_ALPHA;

    // 浓淡顺序：正在唱 > 已唱 > 未唱 > 下一行 > 上一行
    assert.ok(ink.pastAlpha < 1 && ink.pastAlpha >= 0.9, where);
    assert.ok(ink.futureAlpha <= ink.pastAlpha * 0.5, `${where}: unsung is at most half as strong as sung`);
    assert.ok(nextLineAlpha < ink.futureAlpha, `${where}: next line is fainter than unsung words`);
    assert.ok(prevLineAlpha < nextLineAlpha, where);

    // 放到这个颜色适合的背景上（深色字配浅色底，浅色字配深色底）量实际对比度
    const background = ink.isDark ? LIGHT_PAPER : DARK_STAGE;
    const seen = (alpha: number) => contrastRatio(compositeOver(ink.rgb, alpha, background), background);
    const sung = seen(ink.pastAlpha);
    const unsung = seen(ink.futureAlpha);
    const nextLine = seen(nextLineAlpha);

    assert.ok(sung >= 3.5, `${where}: sung words are readable (${sung.toFixed(2)})`);
    assert.ok(unsung >= 1.7, `${where}: unsung words are still visible (${unsung.toFixed(2)})`);
    assert.ok(sung >= unsung * 2, `${where}: sung ${sung.toFixed(2)} vs unsung ${unsung.toFixed(2)}`);
    assert.ok(nextLine >= 1.35, `${where}: the next line is still visible (${nextLine.toFixed(2)})`);
    assert.ok(unsung >= nextLine * 1.12, `${where}: unsung ${unsung.toFixed(2)} vs next line ${nextLine.toFixed(2)}`);
  }
});

test('applyLyricColor: default leaves the theme untouched, a colour only swaps the text inks', () => {
  for (const theme of Object.values(VISUAL_THEMES)) {
    assert.equal(applyLyricColor(theme, undefined), theme, 'same object when no colour is chosen');
    assert.equal(applyLyricColor(theme, 'not-a-colour'), theme);

    for (const id of ['macaron_blue', 'deep_wine']) {
      const ink = resolveLyricInk(id)!;
      const applied = applyLyricColor(theme, id);
      assert.notEqual(applied, theme);
      assert.deepEqual(applied, {
        ...theme,
        isLight: ink.isDark,
        inkActive: ink.inkActive,
        inkPast: ink.inkPast,
        inkFuture: ink.inkFuture,
        inkSecondary: ink.inkSecondary,
        customInk: true,
      });
    }
  }
  // 内置主题对象没有被改动
  assert.equal(VISUAL_THEMES.nocturne_editorial.inkActive, '#F7F4EC');
  assert.equal(VISUAL_THEMES.nocturne_editorial.customInk, undefined);
});
