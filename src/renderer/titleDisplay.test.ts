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
import { computeTitleCardLayout } from '../core/titleCard';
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
  const arcs: Array<{ x: number; y: number }> = [];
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
    arc: (x: number, y: number) => {
      arcs.push({ x, y });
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
  return { ctx: ctx as unknown as CanvasRenderingContext2D, texts, arcs };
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

function renderAll(project: LyricVideoProject, width: number, height: number, currentTime: number) {
  const { ctx, texts, arcs } = createTextRecordingContext();
  renderLyricVideoFrame({ ctx, width, height, project, currentTime, audioEnergy: 0.3, peaks: [] });
  return { texts, arcs };
}

function render(project: LyricVideoProject, width: number, height: number, currentTime: number) {
  return renderAll(project, width, height, currentTime).texts;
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

// ─────────────────────────────────────────────────────────────────────────────
// 显示控制：情绪标签可编辑 / 可隐藏，中央歌名卡可隐藏 / 可上中下移动
// ─────────────────────────────────────────────────────────────────────────────

const COUNTDOWN_T = 10; // 第一句 12 秒开唱：此时是「即将开唱 · 2」，下一句预告也已出现
const GAP_FRAMES = [INTRO_T, OUTRO_T];
const centeredTexts = (texts: TextCall[]) => texts.filter((c) => c.align === 'center').map((c) => c.text);

test('display controls default to the old picture: missing fields equal the explicit defaults', () => {
  for (const { width, height } of FRAMES) {
    for (const t of [INTRO_T, COUNTDOWN_T, VERSE_T, OUTRO_T]) {
      const legacy = renderAll(buildProject(), width, height, t);
      const explicit = renderAll(
        buildProject({ showMoodLabel: true, showTitleCard: true, titleCardPosition: 'center' }),
        width,
        height,
        t,
      );
      assert.deepEqual(explicit, legacy);
      // 非法值（坏数据）也按默认处理
      const bogus = renderAll(
        buildProject({
          titleCardPosition: 'middle' as never,
          showMoodLabel: 'no' as never,
          showTitleCard: 0 as never,
          moodLabel: 42 as never,
        }),
        width,
        height,
        t,
      );
      assert.deepEqual(bogus, legacy);
    }
  }
});

test('mood label: a manual edit replaces the AI label, clearing it or switching it off hides it', () => {
  for (const { width, height } of FRAMES) {
    for (const t of GAP_FRAMES) {
      const baseline = render(buildProject(), width, height, t);
      const baseMood = baseline.find((c) => c.text === MOOD_LABEL);
      assert.ok(baseMood);

      // 手动改：同一位置、同一字号画新文字，AI 原标签不再出现；analysis 本身不动
      const editedProject = buildProject({ moodLabel: '  门廊   灯火 ' });
      const edited = render(editedProject, width, height, t);
      assert.equal(editedProject.analysis.moodLabelZh, MOOD_LABEL);
      assert.ok(!edited.some((c) => c.text === MOOD_LABEL));
      const editedMood = edited.find((c) => c.text === '门廊 灯火');
      assert.ok(editedMood, 'edited label is drawn (whitespace collapsed)');
      assert.deepEqual({ ...editedMood, text: MOOD_LABEL }, baseMood);

      // 清空 / 关掉开关：这一行不画，其余文字逐项不变（标题没有跟着挪动）
      const withoutMood = baseline.filter((c) => c.text !== MOOD_LABEL);
      for (const hidden of [
        buildProject({ moodLabel: '' }),
        buildProject({ moodLabel: '   ' }),
        buildProject({ showMoodLabel: false }),
        buildProject({ showMoodLabel: false, moodLabel: '门廊灯火' }),
      ]) {
        assert.deepEqual(render(hidden, width, height, t), withoutMood);
      }
    }

    // 开唱倒计时不是情绪标签：关掉标签后照常显示
    const countdown = render(buildProject({ showMoodLabel: false }), width, height, COUNTDOWN_T);
    assert.ok(centeredTexts(countdown).includes('即将开唱 · 2'));
    assert.deepEqual(countdown, render(buildProject(), width, height, COUNTDOWN_T));
  }
});

test('mood label fallback copy is unchanged when the AI gave none and the user never edited it', () => {
  const project = buildProject();
  project.analysis = { ...project.analysis, moodLabelZh: '' };
  assert.ok(centeredTexts(render(project, 1280, 720, INTRO_T)).includes('纯音乐间奏'));
  // 清空或关掉：这一行留空，不回退任何占位词；倒计时小字照常
  for (const hidden of [{ moodLabel: '' }, { showMoodLabel: false }, { moodLabel: '', showMoodLabel: false }]) {
    for (const { width, height } of FRAMES) {
      for (const t of [INTRO_T, OUTRO_T]) {
        const texts = render({ ...project, ...hidden }, width, height, t);
        assert.deepEqual(centeredTexts(texts), [TITLE, TITLE_ZH], JSON.stringify(hidden));
        assert.ok(!texts.some((c) => c.text === '纯音乐间奏' || c.text === '情绪适配'));
      }
      assert.ok(
        centeredTexts(render({ ...project, ...hidden }, width, height, COUNTDOWN_T)).includes('即将开唱 · 2'),
      );
    }
  }
});

test('title card off: intro / interlude / outro draw no centre title, translation, mood label, countdown or ring', () => {
  for (const { width, height } of FRAMES) {
    const unit = Math.min(width, height) / 720;
    for (const t of [INTRO_T, COUNTDOWN_T, OUTRO_T]) {
      const shown = renderAll(buildProject(), width, height, t);
      const hidden = renderAll(buildProject({ showTitleCard: false }), width, height, t);
      const card = computeTitleCardLayout({ width, height, position: 'center', letterbox: false, hasSubTitle: true });

      assert.ok(shown.arcs.some((a) => a.y === card.ringY), 'ring is part of the card');
      assert.ok(!hidden.arcs.some((a) => a.y === card.ringY), 'no ring');
      for (const gone of [TITLE, TITLE_ZH, MOOD_LABEL, '即将开唱 · 2']) {
        assert.ok(!centeredTexts(hidden.texts).includes(gone), `"${gone}" must not be drawn`);
      }
      // 左上角小标题不受影响
      assert.deepEqual(headerText(hidden.texts, width, height), headerText(shown.texts, width, height));
      assert.equal(
        headerText(hidden.texts, width, height).map((h) => h.text).join(''),
        `${TITLE} / ${TITLE_ZH}`,
      );
      // 除了卡片本身，其余绘制（含下一句预告）逐项不变
      const cardTexts = new Set([TITLE, TITLE_ZH, MOOD_LABEL, '即将开唱 · 2']);
      const isCardText = (c: TextCall) => c.align === 'center' && cardTexts.has(c.text) && c.y > 60 * unit;
      assert.deepEqual(hidden.texts, shown.texts.filter((c) => !isCardText(c)));
    }
    // 演唱中的画面完全不变
    assert.deepEqual(
      renderAll(buildProject({ showTitleCard: false, titleCardPosition: 'top' }), width, height, VERSE_T),
      renderAll(buildProject(), width, height, VERSE_T),
    );
  }
});

test('title card position: top / centre / bottom move the whole card, same place in preview and export sizes', () => {
  // 每种画幅用两种分辨率：播放页预览画布（任意 CSS 尺寸）与导出尺寸
  const SIZES: Array<{ name: string; sizes: Array<[number, number]> }> = [
    { name: '16:9', sizes: [[1280, 720], [960, 540], [1920, 1080]] },
    { name: '9:16', sizes: [[720, 1280], [405, 720], [1080, 1920]] },
  ];
  for (const { name, sizes } of SIZES) {
    const ratios: Record<string, number[]> = { top: [], center: [], bottom: [] };
    for (const [width, height] of sizes) {
      const unit = Math.min(width, height) / 720;
      const pick = (position: 'top' | 'center' | 'bottom', t: number, bilingual = true) => {
        const project = buildProject({
          titleCardPosition: position,
          ...(bilingual ? {} : { bilingualDisplayMode: 'original' as const }),
        });
        const { texts, arcs } = renderAll(project, width, height, t);
        const centered = texts.filter((c) => c.align === 'center');
        return {
          title: centered.find((c) => c.text === TITLE),
          sub: centered.find((c) => c.text === TITLE_ZH),
          mood: centered.find((c) => c.text === MOOD_LABEL),
          countdown: centered.find((c) => c.text === '即将开唱 · 2'),
          arcs,
          header: headerText(texts, width, height),
        };
      };

      const center = pick('center', INTRO_T);
      assert.ok(center.title && center.sub && center.mood);
      assert.equal(center.mood.y, height * 0.46 + 42 * unit, 'centre is the old position');

      for (const position of ['top', 'bottom'] as const) {
        for (const t of GAP_FRAMES) {
          const moved = pick(position, t);
          assert.ok(moved.title && moved.sub && moved.mood, `${name} ${position}: all three lines drawn`);
          const delta = moved.title.y - center.title.y;
          assert.ok(position === 'top' ? delta < -40 * unit : delta > 40 * unit, `${name} ${position} delta ${delta}`);
          // 卡片整体平移：歌名译文、情绪标签与大标题的相对位置不变，自然也不重叠
          assert.ok(Math.abs(moved.sub.y - center.sub.y - delta) < 1e-6);
          assert.ok(Math.abs(moved.mood.y - center.mood.y - delta) < 1e-6);
          assert.equal(moved.sub.fontPx, center.sub.fontPx);
          const subBottom = moved.sub.y + moved.sub.fontPx / 2;
          assert.ok(moved.mood.y - moved.mood.fontPx / 2 - subBottom >= 10 * unit);

          // 圆环跟着卡片走，且整张卡片落在左上角小标题与底部声波条之间的安全区内
          const card = computeTitleCardLayout({ width, height, position, letterbox: false, hasSubTitle: true });
          assert.ok(moved.arcs.some((a) => Math.abs(a.y - card.ringY) < 1e-6));
          assert.ok(card.top >= 74 * unit, `${name} ${position}: top ${card.top}`);
          assert.ok(card.bottom <= height - 76 * unit, `${name} ${position}: bottom ${card.bottom}`);
          assert.ok(Math.abs(moved.mood.y - card.subCopyY) < 1e-6);
          // 左上角小标题不动
          assert.deepEqual(moved.header, center.header);
        }

        // 倒计时小字画在情绪标签的同一位置，随卡片一起移动
        const mood = pick(position, INTRO_T).mood;
        const countdown = pick(position, COUNTDOWN_T).countdown;
        assert.ok(mood && countdown);
        assert.equal(countdown.y, mood.y);

        // 没有歌名译文副行（仅原文）时，情绪标签位置不变，大标题落在卡片锚点上
        const single = pick(position, INTRO_T, false);
        assert.ok(single.title && single.mood && !single.sub);
        assert.equal(single.mood.y, mood.y);
        assert.ok(Math.abs(single.mood.y - single.title.y - 42 * unit) < 1e-6);
      }

      for (const position of ['top', 'center', 'bottom'] as const) {
        const mood = pick(position, INTRO_T).mood;
        assert.ok(mood);
        ratios[position].push(mood.y / height);
      }
    }
    // 同一画幅下，预览与导出分辨率不同，卡片在画面里的相对位置相同
    for (const position of ['top', 'center', 'bottom']) {
      const [first, ...rest] = ratios[position];
      for (const r of rest) {
        assert.ok(Math.abs(r - first) < 1e-9, `${name} ${position}: ${ratios[position].join(', ')}`);
      }
    }
    assert.ok(ratios.top[0] < ratios.center[0] && ratios.center[0] < ratios.bottom[0]);
  }
});

/** 在第 10 句之后插入一段 20 秒的间奏，返回间奏结束（下一句开唱）的时刻 */
function withInterlude(project: LyricVideoProject): { project: LyricVideoProject; nextStart: number } {
  const spoken = project.lines.filter((l) => !l.isBlank && !l.isDirective);
  const pivot = spoken[10].start;
  const shift = 20;
  return {
    nextStart: pivot + shift,
    project: {
      ...project,
      duration: project.duration + shift,
      lines: project.lines.map((l) =>
        l.start >= pivot
          ? {
              ...l,
              start: l.start + shift,
              end: l.end + shift,
              tokens: l.tokens.map((tok) => ({ ...tok, start: tok.start + shift, end: tok.end + shift })),
            }
          : l,
      ),
    },
  };
}

const isCardText = (c: TextCall) =>
  c.align === 'center' && ([TITLE, TITLE_ZH, MOOD_LABEL].includes(c.text) || c.text.startsWith('即将开唱'));

test('moved title card never sits on the upcoming-line preview (end of the intro and end of an interlude)', () => {
  for (const { width, height } of FRAMES) {
    const unit = Math.min(width, height) / 720;
    const topPad = 38 * unit;
    for (const position of ['top', 'bottom'] as const) {
      for (const lyricPosition of ['center', 'top_center', 'top_left', 'bottom_center', 'bottom_right'] as const) {
        const card = computeTitleCardLayout({ width, height, position, letterbox: false, hasSubTitle: true });
        const base = buildProject({ titleCardPosition: position, lyricPosition });
        const interlude = withInterlude(base);
        const gaps: Array<{ name: string; project: LyricVideoProject; nextStart: number }> = [
          { name: 'intro', project: base, nextStart: 12 },
          { name: 'interlude', ...interlude },
        ];
        for (const gap of gaps) {
          // 间奏中段：卡片在选定的位置，还没有预告
          const mid = render(gap.project, width, height, gap.nextStart - 6);
          const midMood = mid.find((c) => c.align === 'center' && c.text === MOOD_LABEL);
          assert.ok(midMood, `${gap.name}: card is drawn mid-gap`);
          assert.ok(Math.abs(midMood.y - card.subCopyY) < 1e-6);
          assert.equal(mid.filter((c) => !isCardText(c) && Math.abs(c.y - topPad) > 0.01).length, 0);

          // 预告在最后 2.5 秒出现；居中歌词位的预告会滑动，取首尾和中间几帧
          for (const before of [2.4, 2, 1.2, 0.4]) {
            const t = gap.nextStart - before;
            const texts = render(gap.project, width, height, t);
            const title = texts.find((c) => c.align === 'center' && c.text === TITLE);
            assert.ok(title && Math.abs(title.y - card.titleY) < 1e-6, `${gap.name}: card stays put while the preview is up`);
            const preview = texts.filter((c) => !isCardText(c) && Math.abs(c.y - topPad) > 0.01);
            assert.ok(preview.length > 0, `${gap.name}: the upcoming line is previewed`);
            const where = `[${width}x${height}] ${gap.name}, card ${position} / lyrics ${lyricPosition}, ${before}s before entry`;
            for (const c of preview) {
              // 预告文字按 alphabetic 基线绘制：字身大约在 [y - fontPx, y + 0.3 * fontPx]
              const clear = c.y + 0.3 * c.fontPx <= card.top || c.y - c.fontPx >= card.bottom;
              assert.ok(clear, `${where}: "${c.text}" y=${c.y} inside card ${card.top}..${card.bottom}`);
              assert.ok(
                c.y - 0.7 * c.fontPx >= 74 * unit && c.y <= height - 76 * unit,
                `${where}: "${c.text}" y=${c.y} font=${c.fontPx} outside the safe area`,
              );
            }
          }
        }
      }
    }
  }
});

test('title card group (ring, countdown arc, title, translation, small copy) shows, hides and moves as one', () => {
  for (const { width, height } of FRAMES) {
    for (const position of ['top', 'center', 'bottom'] as const) {
      const card = computeTitleCardLayout({ width, height, position, letterbox: false, hasSubTitle: true });
      const atRing = (arcs: Array<{ x: number; y: number }>) =>
        arcs.filter((a) => a.x === width / 2 && Math.abs(a.y - card.ringY) < 1e-6).length;

      // 片头中段：圆环一个；倒计时阶段：圆环 + 倒计时弧，两者同圆心
      const mid = renderAll(buildProject({ titleCardPosition: position }), width, height, INTRO_T);
      assert.equal(atRing(mid.arcs), 1, `${position}: ring`);
      const counting = renderAll(buildProject({ titleCardPosition: position }), width, height, COUNTDOWN_T);
      assert.equal(atRing(counting.arcs), 2, `${position}: ring + countdown arc`);
      const ys = (texts: TextCall[]) => ({
        title: texts.find((c) => c.align === 'center' && c.text === TITLE)?.y,
        sub: texts.find((c) => c.align === 'center' && c.text === TITLE_ZH)?.y,
        small: texts.find((c) => c.align === 'center' && c.text === '即将开唱 · 2')?.y,
      });
      assert.deepEqual(ys(counting.texts), { title: card.titleY, sub: card.subTitleY, small: card.subCopyY });

      // 关掉：五样一起消失，与位置无关
      for (const t of [INTRO_T, COUNTDOWN_T, OUTRO_T]) {
        const hidden = renderAll(buildProject({ titleCardPosition: position, showTitleCard: false }), width, height, t);
        assert.equal(atRing(hidden.arcs), 0, `${position} @${t}s: no ring or countdown arc`);
        assert.equal(hidden.texts.filter(isCardText).length, 0, `${position} @${t}s: no card text`);
      }
    }
  }
});

test('top preset never presses on the corner title (plain and letterbox themes, with the auto-lyrics badge)', () => {
  for (const { width, height } of FRAMES) {
    const unit = Math.min(width, height) / 720;
    for (const directionId of ['nocturne_editorial', 'velvet_cinema'] as const) {
      const letterbox = directionId === 'velvet_cinema';
      const topPad = letterbox ? height * 0.11 : 38 * unit;
      const base = buildProject({ titleCardPosition: 'top', lyricsSource: 'auto', artist: 'Demo Artist' });
      const project = { ...base, analysis: { ...base.analysis, directionId } };
      const card = computeTitleCardLayout({ width, height, position: 'top', letterbox, hasSubTitle: true });

      for (const t of [INTRO_T, COUNTDOWN_T, OUTRO_T]) {
        const { texts, arcs } = renderAll(project, width, height, t);
        // 左上角小标题与右上角「歌词仅供参考」都还在原位
        const header = texts.filter((c) => c.align !== 'center' && Math.abs(c.y - topPad) < 0.01);
        assert.equal(header.map((h) => h.text).join(''), `${TITLE} / ${TITLE_ZH}  ·  Demo Artist`);
        const badge = texts.find((c) => c.text === '歌词仅供参考');
        assert.ok(badge);
        // 小标题一行的下沿（基线下留 0.3 倍字号）与徽标下沿
        const headerBottom = Math.max(topPad + 0.3 * 15 * unit, topPad + 7 * unit);

        // 卡片最高处是呼吸圆环（半径最大 30u）：整组都在小标题下方，且与它留有间距
        const ring = arcs.filter((a) => a.x === width / 2 && Math.abs(a.y - card.ringY) < 1e-6);
        assert.ok(ring.length >= 1, `${directionId} @${t}s: ring drawn at the card`);
        const ringTop = card.ringY - 30 * unit;
        assert.ok(
          ringTop - headerBottom >= 20 * unit,
          `[${width}x${height}] ${directionId} @${t}s: ring top ${ringTop} vs corner title bottom ${headerBottom}`,
        );
        for (const c of texts.filter(isCardText)) {
          assert.ok(c.y - c.fontPx / 2 > ringTop, `"${c.text}" sits below the ring`);
        }
        // 上档确实比居中更靠上
        assert.ok(card.anchorY < height * 0.46 - 40 * unit);
      }
    }
  }
});
