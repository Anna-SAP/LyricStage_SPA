/**
 * 歌词颜色在画面里的效果。预览、分享页、导出都调用同一个 renderLyricVideoFrame，
 * 这里直接对它做断言：没选颜色时画面与改动前逐项相同；选了颜色后歌词、歌名、
 * 情绪标签都换成所选颜色的四档浓淡，背景、声波条与强调色不动；各种画幅 / 分辨率结果一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyAlignmentResponse } from '../core/alignment';
import { LYRIC_COLOR_OPTIONS, resolveLyricInk } from '../core/lyricColor';
import { parseLyrics } from '../core/lyrics';
import { VISUAL_THEMES } from '../core/themes';
import type { CustomBackground, LyricVideoProject } from '../types/lyricVideo';
import { renderLyricVideoFrame } from './lyricVideoRenderer';

interface GradientRecord {
  stops: Array<{ offset: number; color: string }>;
}

interface TextCall {
  text: string;
  /** 纯色是字符串；逐字扫光是渐变，记下它的色标 */
  fill: string | GradientRecord;
  alpha: number;
  fontPx: number;
  align: string;
}

interface ShapeCall {
  op: 'fillRect' | 'stroke' | 'fill';
  style: unknown;
  alpha: number;
}

/** 记录文字（连同填充色）与图形绘制的假 Canvas；文字宽度按字号估算。 */
function createRecordingContext() {
  const texts: TextCall[] = [];
  const shapes: ShapeCall[] = [];
  const state: Record<string, unknown> = {
    font: '10px sans-serif',
    globalAlpha: 1,
    textAlign: 'start',
    textBaseline: 'alphabetic',
    fillStyle: '#000',
    strokeStyle: '#000',
  };
  const stack: Array<Record<string, unknown>> = [];
  const fontPx = () => Number(/([\d.]+)px/.exec(String(state.font))?.[1] ?? 10);
  const makeGradient = () => {
    const record: GradientRecord = { stops: [] };
    return Object.assign(record, {
      addColorStop(offset: number, color: string) {
        record.stops.push({ offset, color });
      },
    });
  };
  const snapshot = (style: unknown) =>
    typeof style === 'string' ? style : { stops: [...(style as GradientRecord).stops] };

  const methods: Record<string, (...args: never[]) => unknown> = {
    save: () => {
      stack.push({ ...state });
    },
    restore: () => {
      const prev = stack.pop();
      if (prev) Object.assign(state, prev);
    },
    measureText: (text: string) => ({ width: [...String(text)].length * fontPx() * 0.6 }),
    fillText: (text: string) => {
      texts.push({
        text,
        fill: snapshot(state.fillStyle),
        alpha: Number(state.globalAlpha),
        fontPx: fontPx(),
        align: String(state.textAlign),
      });
    },
    fillRect: () => {
      shapes.push({ op: 'fillRect', style: snapshot(state.fillStyle), alpha: Number(state.globalAlpha) });
    },
    fill: () => {
      shapes.push({ op: 'fill', style: snapshot(state.fillStyle), alpha: Number(state.globalAlpha) });
    },
    stroke: () => {
      shapes.push({ op: 'stroke', style: snapshot(state.strokeStyle), alpha: Number(state.globalAlpha) });
    },
    createLinearGradient: makeGradient,
    createRadialGradient: makeGradient,
    createPattern: () => null,
  };

  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in methods) return methods[prop];
      if (prop in target) return target[prop];
      return () => undefined;
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, texts, shapes };
}

const TITLE = 'Say It Straight';
const MOOD_LABEL = '坦诚对话';
const DURATION = 185.37;
const INTRO_T = 4; // 片头：中央歌名卡
const COUNTDOWN_T = 10.5; // 开唱倒计时 + 下一句预告
const VERSE_T = 21.4; // 第 4 句唱到 40%：上一行、当前行（已唱 / 正在唱 / 未唱）、下一行都在
const OUTRO_T = 180;
const ALL_T = [INTRO_T, COUNTDOWN_T, VERSE_T, OUTRO_T];

function buildProject(overrides: Partial<LyricVideoProject> = {}): LyricVideoProject {
  const raw = fs.readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/lyrics/Say_It_Straight_lyrics.txt'),
    'utf-8',
  );
  const parsed = parseLyrics(raw);
  const spoken = parsed.filter((l) => !l.isBlank && !l.isDirective);
  const lines = applyAlignmentResponse(
    parsed,
    spoken.map((l, i) => ({ lineIndex: l.lineIndex, start: 12 + i * 2.8, end: 14.5 + i * 2.8 })),
    DURATION,
  );
  return {
    title: TITLE,
    rawLyrics: raw,
    duration: DURATION,
    lines,
    analysis: {
      directionId: 'nocturne_editorial',
      moodLabelZh: MOOD_LABEL,
      visualRationaleZh: '',
      bpmEstimate: 105,
      genreFeelZh: '',
      songTitleGuess: TITLE,
    },
    timingOffset: 0,
    lyricPosition: 'bottom_center',
    bilingualDisplayMode: 'original',
    customBackground: { type: 'theme' },
    createdAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  };
}

function render(project: LyricVideoProject, width: number, height: number, currentTime: number) {
  const { ctx, texts, shapes } = createRecordingContext();
  renderLyricVideoFrame({
    ctx,
    width,
    height,
    project,
    currentTime,
    audioEnergy: 0.3,
    peaks: [0.2, 0.6, 0.4, 0.8],
  });
  return { texts, shapes };
}

const BACKGROUNDS: Array<{ name: string; background: CustomBackground }> = [
  { name: 'theme', background: { type: 'theme' } },
  { name: 'dark solid', background: { type: 'solid', color: '#10203A' } },
  { name: 'light solid', background: { type: 'solid', color: '#F1EEE6' } },
  { name: 'image', background: { type: 'image', imageDataUrl: '', scrimOpacity: 0.35, blurPx: 0 } },
  {
    name: 'video',
    background: { type: 'video', duration: 12, width: 1280, height: 720, scrimOpacity: 0.35, blurPx: 0 },
  },
];

/** 预览常见尺寸、两种导出画幅、1080p 导出 */
const FRAMES: Array<{ name: string; width: number; height: number }> = [
  { name: '16:9 preview', width: 1024, height: 576 },
  { name: '16:9 720p', width: 1280, height: 720 },
  { name: '16:9 1080p', width: 1920, height: 1080 },
  { name: '9:16 720p', width: 720, height: 1280 },
  { name: '9:16 1080p', width: 1080, height: 1920 },
];

const fillsOf = (texts: TextCall[]) => texts.map((c) => c.fill);

test('no colour chosen: the picture is exactly the old one, on every kind of background', () => {
  for (const { name, background } of BACKGROUNDS) {
    for (const { width, height } of [FRAMES[1], FRAMES[3]]) {
      for (const t of ALL_T) {
        const legacy = render(buildProject({ customBackground: background }), width, height, t);
        // 坏数据（不认识的 id、非字符串）也按默认字色
        for (const bogus of ['', 'hot-pink', '#FF3D8F', 42, null, { id: 'macaron_pink' }]) {
          const out = render(
            buildProject({ customBackground: background, lyricColor: bogus as never }),
            width,
            height,
            t,
          );
          assert.deepEqual(out, legacy, `${name} ${width}x${height} t=${t} lyricColor=${JSON.stringify(bogus)}`);
        }
      }
    }
  }
});

test('default ink is still decided by the background (dark text on light, light text on dark)', () => {
  const texts = (background: CustomBackground) =>
    render(buildProject({ customBackground: background }), 1280, 720, INTRO_T).texts;
  const titleFill = (background: CustomBackground) => texts(background).find((c) => c.text === TITLE && c.align === 'center')?.fill;
  assert.equal(titleFill({ type: 'solid', color: '#F1EEE6' }), '#141418');
  assert.equal(titleFill({ type: 'solid', color: '#10203A' }), '#F7F4EC');
  assert.equal(titleFill({ type: 'theme' }), VISUAL_THEMES.nocturne_editorial.inkActive);
});

test('a chosen colour paints every lyric and title text in its four strengths', () => {
  for (const colorId of ['macaron_pink', 'dopamine_blue', 'maillard_caramel', 'deep_navy', 'classic_black']) {
    const ink = resolveLyricInk(colorId)!;
    for (const { name, background } of BACKGROUNDS) {
      for (const { width, height } of [FRAMES[1], FRAMES[3]]) {
        const where = `${colorId} on ${name} ${width}x${height}`;
        const project = buildProject({ customBackground: background, lyricColor: colorId });

        // 唱到一半：上一行 / 下一行是淡色，当前行里已唱、正在唱、未唱三种状态各不相同
        // 正在唱的字背后那层柔光仍是主题强调色（accentSoft），不属于文字墨色，先剔掉
        const frame = render(project, width, height, VERSE_T).texts;
        const isGlow = (c: TextCall) =>
          typeof c.fill === 'string' && ![ink.inkPast, ink.inkFuture, ink.inkSecondary].includes(c.fill);
        const glows = frame.filter(isGlow);
        assert.equal(glows.length, 1, `${where}: one glow behind the sung word`);
        assert.ok(glows[0].alpha < 0.3, `${where}: the glow is faint`);
        const verse = frame.filter((c) => !isGlow(c));
        const solidFills = new Set(verse.map((c) => c.fill).filter((f): f is string => typeof f === 'string'));
        assert.deepEqual(
          [...solidFills].sort(),
          [ink.inkFuture, ink.inkPast, ink.inkSecondary].sort(),
          `${where}: every solid text fill is one of the chosen colour's strengths`,
        );
        assert.ok(verse.some((c) => c.fill === ink.inkPast), `${where}: sung words`);
        assert.ok(verse.some((c) => c.fill === ink.inkFuture), `${where}: unsung words`);
        assert.ok(verse.some((c) => c.fill === ink.inkSecondary), `${where}: neighbouring lines / corner title`);
        assert.notEqual(ink.inkPast, ink.inkFuture);

        // 正在唱的那个字：从所选颜色扫向未唱的淡色
        const sweeps = verse.filter((c) => typeof c.fill !== 'string') as Array<TextCall & { fill: GradientRecord }>;
        assert.equal(sweeps.length, 1, `${where}: exactly one word is being sung`);
        const sweepColors = new Set(sweeps[0].fill.stops.map((s) => s.color));
        assert.deepEqual([...sweepColors].sort(), [ink.inkActive, ink.inkFuture].sort(), where);
        assert.equal(sweeps[0].fill.stops[0].color, ink.inkActive, `${where}: the sung part leads the sweep`);

        // 当前行比相邻行更实（整体透明度）、字更大
        const active = verse.filter((c) => c.fill === ink.inkPast || c.fill === ink.inkFuture);
        const neighbours = verse.filter((c) => c.fill === ink.inkSecondary && c.alpha < 0.5);
        assert.ok(neighbours.length > 0, `${where}: neighbouring lines are drawn`);
        for (const n of neighbours) {
          assert.ok(n.alpha <= 0.42, where);
          assert.ok(n.fontPx < active[0].fontPx, `${where}: neighbouring lines are smaller`);
        }
        for (const a of active) assert.equal(a.alpha, 1, where);

        // 片头 / 片尾：大标题用所选颜色，情绪标签与左上角小标题用淡一档
        for (const t of [INTRO_T, OUTRO_T]) {
          const gap = render(project, width, height, t).texts;
          assert.equal(gap.find((c) => c.text === TITLE && c.align === 'center')?.fill, ink.inkActive, where);
          assert.equal(gap.find((c) => c.text === MOOD_LABEL)?.fill, ink.inkSecondary, where);
          assert.equal(gap.find((c) => c.text === TITLE && c.align !== 'center')?.fill, ink.inkSecondary, where);
        }

        // 下一句预告也是所选颜色
        const countdown = render(project, width, height, COUNTDOWN_T).texts;
        for (const c of countdown) {
          assert.ok(c.fill === ink.inkActive || c.fill === ink.inkSecondary, `${where}: countdown frame`);
        }
      }
    }
  }
});

test('a chosen colour changes text only: text content, layout and everything else drawn stay the same', () => {
  for (const { name, background } of BACKGROUNDS) {
    for (const { width, height } of [FRAMES[1], FRAMES[3]]) {
      for (const t of ALL_T) {
        const base = render(buildProject({ customBackground: background }), width, height, t);
        // 浅色字（与默认深色背景同向）与深色字各验一遍
        for (const colorId of ['macaron_mint', 'deep_wine']) {
          const ink = resolveLyricInk(colorId)!;
          const where = `${colorId} on ${name} ${width}x${height} t=${t}`;
          const colored = render(buildProject({ customBackground: background, lyricColor: colorId }), width, height, t);
          const strip = (calls: TextCall[]) => calls.map(({ fill: _fill, ...rest }) => rest);
          assert.deepEqual(strip(colored.texts), strip(base.texts), `${where}: same words, sizes and opacity`);

          // 背景、遮罩、声波条、圆环、逐字下划线：一笔不差。
          // 例外只有「歌词仅供参考」小标签的底色（跟着字的深浅走），这份项目里没有它。
          assert.equal(colored.shapes.length, base.shapes.length, where);
          assert.deepEqual(colored.shapes, base.shapes, `${where}: non-text drawing is untouched`);
          assert.ok(!colored.shapes.some((s) => s.style === ink.inkActive), where);
        }
      }
    }
  }
});

test('the "lyrics are for reference" pill follows the darkness of the chosen ink', () => {
  const pillFill = (lyricColor?: string) => {
    const { shapes } = render(buildProject({ lyricsSource: 'auto', lyricColor }), 1280, 720, VERSE_T);
    return shapes.filter((s) => s.op === 'fill').map((s) => s.style);
  };
  assert.deepEqual(pillFill(), ['rgba(255, 255, 255, 0.10)']);
  assert.deepEqual(pillFill('macaron_pink'), ['rgba(255, 255, 255, 0.10)']);
  assert.deepEqual(pillFill('deep_navy'), ['rgba(20, 20, 24, 0.08)']);
});

test('preview and export agree: the colours used do not depend on frame size or aspect', () => {
  for (const colorId of ['dopamine_yellow', 'deep_green']) {
    for (const t of ALL_T) {
      const project = buildProject({
        lyricColor: colorId,
        customBackground: { type: 'video', duration: 12, width: 1280, height: 720, scrimOpacity: 0.35, blurPx: 0 },
      });
      const reference = render(project, FRAMES[0].width, FRAMES[0].height, t).texts;
      for (const { name, width, height } of FRAMES.slice(1)) {
        const texts = render(project, width, height, t).texts;
        assert.deepEqual(
          texts.map((c) => [c.text, c.fill, c.alpha]),
          reference.map((c) => [c.text, c.fill, c.alpha]),
          `${colorId} t=${t} ${name}`,
        );
      }
    }
  }
});

test('every palette colour renders with a visible sung / unsung split', () => {
  const project = (lyricColor: string) =>
    buildProject({ lyricColor, customBackground: { type: 'image', imageDataUrl: '', scrimOpacity: 0.3, blurPx: 0 } });
  for (const option of LYRIC_COLOR_OPTIONS) {
    const ink = resolveLyricInk(option.id)!;
    const fills = fillsOf(render(project(option.id), 1280, 720, VERSE_T).texts);
    assert.ok(fills.includes(ink.inkPast) && fills.includes(ink.inkFuture), option.id);
    assert.ok(ink.futureAlpha <= ink.pastAlpha / 2, option.id);
  }
});

test('"张力节奏" lights the sung word in the chosen colour instead of the theme accent', () => {
  const kinetic = (lyricColor?: string) =>
    buildProject({
      lyricColor,
      lyricPosition: 'center',
      analysis: { ...buildProject().analysis, directionId: 'kinetic_brutalism' },
    });
  const sweepColors = (lyricColor?: string) => {
    const sweep = render(kinetic(lyricColor), 1280, 720, VERSE_T).texts.find((c) => typeof c.fill !== 'string');
    assert.ok(sweep && typeof sweep.fill !== 'string');
    return [...new Set(sweep.fill.stops.map((s) => s.color))];
  };
  // 没选颜色：仍是主题强调色点亮（改动前的行为）
  assert.ok(sweepColors().includes(VISUAL_THEMES.kinetic_brutalism.accent));
  const ink = resolveLyricInk('dopamine_green')!;
  assert.deepEqual(sweepColors('dopamine_green').sort(), [ink.inkActive, ink.inkFuture].sort());
});
