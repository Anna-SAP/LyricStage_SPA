/**
 * 标题（左上角常驻小标题 + 片头 / 片尾大标题）在三种双语显示模式下的画面内容。
 * 预览、分享页、导出都调用同一个 renderLyricVideoFrame，这里直接对它做断言，
 * 并用 16:9 与 9:16 两种画幅各跑一遍。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyAlignmentResponse } from '../core/alignment';
import { parseLyrics } from '../core/lyrics';
import type { BilingualDisplayMode, LyricVideoProject } from '../types/lyricVideo';
import { renderLyricVideoFrame } from './lyricVideoRenderer';

interface TextCall {
  text: string;
  x: number;
  y: number;
  maxWidth?: number;
  font: string;
  fontPx: number;
  alpha: number;
  align: string;
}

/** 记录所有 fillText 的假 Canvas：其余绘制调用一律空实现，文字宽度按字号估算。 */
function createTextRecordingContext() {
  const texts: TextCall[] = [];
  const state: Record<string, unknown> = {
    font: '10px sans-serif',
    globalAlpha: 1,
    textAlign: 'start',
    textBaseline: 'alphabetic',
    fillStyle: '#000',
  };
  const stack: Array<Record<string, unknown>> = [];
  const fontPx = () => Number(/([\d.]+)px/.exec(String(state.font))?.[1] ?? 10);
  const gradient = { addColorStop() {} };

  const methods: Record<string, (...args: never[]) => unknown> = {
    save: () => {
      stack.push({ ...state });
    },
    restore: () => {
      const prev = stack.pop();
      if (prev) Object.assign(state, prev);
    },
    measureText: (text: string) => ({ width: [...String(text)].length * fontPx() * 0.6 }),
    fillText: (text: string, x: number, y: number, maxWidth?: number) => {
      texts.push({
        text,
        x,
        y,
        maxWidth,
        font: String(state.font),
        fontPx: fontPx(),
        alpha: Number(state.globalAlpha),
        align: String(state.textAlign),
      });
    },
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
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
  return { ctx: ctx as unknown as CanvasRenderingContext2D, texts };
}

const TITLE = 'Say It Straight';
const TITLE_ZH = '有话直说';
const MOOD_LABEL = '坦诚对话';
const DURATION = 185.37;

function buildProject(overrides: Partial<LyricVideoProject> = {}): LyricVideoProject {
  const raw = fs.readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/lyrics/Say_It_Straight_lyrics.txt'),
    'utf-8',
  );
  const parsed = parseLyrics(raw);
  const spoken = parsed.filter((l) => !l.isBlank && !l.isDirective);
  // 第一句 12 秒才开唱，最后一句 175 秒结束：0–12 秒是片头，175 秒之后是片尾
  const lines = applyAlignmentResponse(
    parsed,
    spoken.map((l, i) => ({ lineIndex: l.lineIndex, start: 12 + i * 2.8, end: 14.5 + i * 2.8 })),
    DURATION,
  ).map((l) => (l.isBlank || l.isDirective ? l : { ...l, translation: `译文${l.lineIndex}` }));

  return {
    title: TITLE,
    titleTranslation: TITLE_ZH,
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
    bilingualDisplayMode: 'bilingual',
    customBackground: { type: 'solid', color: '#10203A' },
    createdAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function render(project: LyricVideoProject, width: number, height: number, currentTime: number) {
  const { ctx, texts } = createTextRecordingContext();
  renderLyricVideoFrame({ ctx, width, height, project, currentTime, audioEnergy: 0.3, peaks: [] });
  return texts;
}

const FRAMES: Array<{ name: string; width: number; height: number }> = [
  { name: '16:9', width: 1280, height: 720 },
  { name: '9:16', width: 720, height: 1280 },
];
const INTRO_T = 2; // 片头
const OUTRO_T = 184; // 片尾
const VERSE_T = 40; // 演唱中

/** 左上角常驻小标题：左对齐、画在 sidePad 起、y = topPad 的那一行文字 */
function headerText(texts: TextCall[], width: number, height: number): TextCall[] {
  const unit = Math.min(width, height) / 720;
  const topPad = 38 * unit;
  return texts.filter((t) => t.align !== 'center' && Math.abs(t.y - topPad) < 0.01);
}

for (const frame of FRAMES) {
  const { width, height } = frame;
  const unit = Math.min(width, height) / 720;

  test(`[${frame.name}] bilingual mode: corner title reads "原文 / 译文", translation one size smaller`, () => {
    for (const t of [INTRO_T, VERSE_T, OUTRO_T]) {
      const header = headerText(render(buildProject(), width, height, t), width, height);
      assert.equal(header.map((h) => h.text).join(''), `${TITLE} / ${TITLE_ZH}`);
      const [orig, trans] = header;
      assert.equal(orig.x, 48 * unit, 'starts at the left padding');
      assert.equal(orig.fontPx, 15 * unit);
      assert.equal(trans.fontPx, 13 * unit, 'translation is one size smaller');
      assert.ok(trans.x > orig.x, 'translation follows the original on the same line');
    }
  });

  test(`[${frame.name}] bilingual mode: intro / outro title card shows original + translation, mood label kept apart`, () => {
    for (const t of [INTRO_T, OUTRO_T]) {
      const texts = render(buildProject(), width, height, t);
      const centered = texts.filter((c) => c.align === 'center');
      const title = centered.find((c) => c.text === TITLE);
      const sub = centered.find((c) => c.text === TITLE_ZH);
      const mood = centered.find((c) => c.text === MOOD_LABEL);
      assert.ok(title && sub && mood, 'title, translated title and mood label are all drawn');

      // 排版与歌词双语一致：原文大字在上，译文小一号在下一行
      assert.ok(sub.y > title.y, 'translation sits under the original title');
      assert.ok(sub.fontPx < title.fontPx && sub.fontPx > mood.fontPx);
      assert.equal(sub.fontPx, Math.round(title.fontPx * 0.58));

      // 主题小字没有被挤掉，位置与改动前相同（centerY + 42u），且与译文标题不重叠
      assert.equal(mood.y, height * 0.46 + 42 * unit);
      assert.equal(mood.fontPx, Math.round(15 * unit));
      const subBottom = sub.y + sub.fontPx / 2;
      const moodTop = mood.y - mood.fontPx / 2;
      assert.ok(moodTop - subBottom >= 10 * unit, `gap ${moodTop - subBottom}`);
      // 原文与译文是一组：两者间距明显小于译文与主题小字的间距
      const pairGap = sub.y - sub.fontPx / 2 - (title.y + title.fontPx / 2);
      assert.ok(pairGap >= 0 && pairGap < moodTop - subBottom);
      // 译文标题限制在左右留白以内
      assert.equal(sub.maxWidth, width - 96 * unit);
    }
  });

  test(`[${frame.name}] original-only and translation-only modes switch the title too`, () => {
    for (const t of [INTRO_T, VERSE_T, OUTRO_T]) {
      const expectations: Array<[BilingualDisplayMode, string, string]> = [
        ['original', TITLE, TITLE_ZH],
        ['translation', TITLE_ZH, TITLE],
      ];
      for (const [mode, shown, hidden] of expectations) {
        const texts = render(buildProject({ bilingualDisplayMode: mode }), width, height, t);
        const header = headerText(texts, width, height);
        assert.deepEqual(header.map((h) => h.text), [shown], `${mode} corner title`);
        assert.ok(!texts.some((c) => c.text.includes(hidden)), `${mode} must not draw "${hidden}"`);
        if (t !== VERSE_T) {
          const big = texts.find((c) => c.align === 'center' && c.text === shown);
          assert.ok(big, `${mode} title card`);
          assert.equal(big.y, height * 0.46, 'single-line title keeps its original position');
        }
      }
    }
  });

  test(`[${frame.name}] no title translation: every mode shows the original title, identical to before`, () => {
    for (const t of [INTRO_T, VERSE_T, OUTRO_T]) {
      // 旧项目 / 旧分享：没有 titleTranslation 字段
      const legacy = buildProject();
      delete legacy.titleTranslation;
      const baseline = render({ ...legacy, bilingualDisplayMode: 'original' }, width, height, t);

      const header = headerText(baseline, width, height);
      assert.equal(header.length, 1);
      assert.equal(header[0].text, TITLE);
      assert.equal(header[0].maxWidth, width - 96 * unit, 'same single fillText call as before');
      if (t !== VERSE_T) {
        const big = baseline.find((c) => c.align === 'center' && c.text === TITLE);
        assert.ok(big);
        assert.equal(big.y, height * 0.46);
      }

      // 仅译文模式、无歌名译文：回退原文，不留空白
      const translationMode = render({ ...legacy, bilingualDisplayMode: 'translation' }, width, height, t);
      assert.deepEqual(
        headerText(translationMode, width, height).map((h) => h.text),
        [TITLE],
      );
      assert.ok(translationMode.every((c) => c.text.trim().length > 0), 'no blank text is drawn');

      // 空字符串 / 空白 / 与原文相同的译文，都等同于没有译文：标题相关的绘制与旧数据逐项一致
      for (const blank of ['', '   ', TITLE.toLowerCase()]) {
        const same = render(
          { ...legacy, titleTranslation: blank, bilingualDisplayMode: 'original' },
          width,
          height,
          t,
        );
        assert.deepEqual(same, baseline);
      }
    }
  });

  test(`[${frame.name}] a very long bilingual corner title is squeezed into the available width`, () => {
    const longTitle = 'An Unreasonably Long Song Title That Keeps Going '.repeat(3).trim();
    const longTranslation = '一个长得不讲道理而且还在继续变长的歌名译文'.repeat(3);
    const texts = render(
      buildProject({ title: longTitle, titleTranslation: longTranslation, artist: 'Demo Artist' }),
      width,
      height,
      VERSE_T,
    );
    const header = headerText(texts, width, height);
    assert.equal(header.length, 3, 'original, translation, artist');
    assert.equal(header[2].text, '  ·  Demo Artist');
    const maxWidth = width - 96 * unit;
    const total = header.reduce((acc, h) => acc + (h.maxWidth ?? 0), 0);
    assert.ok(Math.abs(total - maxWidth) < 0.01, `segments fill exactly ${maxWidth}, got ${total}`);
    const last = header[2];
    assert.ok(last.x + (last.maxWidth ?? 0) <= 48 * unit + maxWidth + 0.01);
  });
}

test('title translation only (no lyric translations) still enables the bilingual title', () => {
  const project = buildProject();
  project.lines = project.lines.map((l) => ({ ...l, translation: undefined }));
  const texts = render(project, 1280, 720, INTRO_T);
  assert.equal(
    headerText(texts, 1280, 720)
      .map((h) => h.text)
      .join(''),
    `${TITLE} / ${TITLE_ZH}`,
  );
  assert.ok(texts.some((c) => c.align === 'center' && c.text === TITLE_ZH));
});
