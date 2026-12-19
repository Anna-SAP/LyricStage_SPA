import test from 'node:test';
import assert from 'node:assert/strict';
import type { LyricVideoProject } from '../types/lyricVideo';
import { buildSharePayload } from './sharePayload';
import {
  MOOD_LABEL_MAX_LENGTH,
  carryOverMoodLabelControls,
  computeTitleCardLayout,
  isMoodLabelEdited,
  nextMoodLabelAfterEdit,
  normalizeMoodLabel,
  normalizeTitleCardPosition,
  placePreviewClearOfTitleCard,
  readTitleCardControls,
  resolveMoodLabel,
} from './titleCard';

const AI_LABEL = '深夜守候';
type MoodControls = Pick<LyricVideoProject, 'moodLabel' | 'showMoodLabel'>;
const withAi = (extra: MoodControls = {}) => ({
  analysis: { moodLabelZh: AI_LABEL },
  ...extra,
});

test('normalizeMoodLabel: non-strings mean "never edited", strings are collapsed and capped', () => {
  for (const value of [undefined, null, 42, true, {}, ['x']]) {
    assert.equal(normalizeMoodLabel(value), undefined);
  }
  assert.equal(normalizeMoodLabel('  门廊 \n  灯火 '), '门廊 灯火');
  assert.equal(normalizeMoodLabel(''), '');
  assert.equal(normalizeMoodLabel('   '), '', 'blank stays a string: the user cleared it');
  assert.equal(normalizeMoodLabel('灯'.repeat(200))?.length, MOOD_LABEL_MAX_LENGTH);
});

test('resolveMoodLabel: AI label by default, edit wins, cleared or switched off hides it', () => {
  assert.equal(resolveMoodLabel(withAi(), '占位'), AI_LABEL);
  assert.equal(resolveMoodLabel(withAi({ showMoodLabel: true }), '占位'), AI_LABEL);
  assert.equal(resolveMoodLabel(withAi({ moodLabel: ' 门廊灯火 ' }), '占位'), '门廊灯火');
  assert.equal(resolveMoodLabel(withAi({ moodLabel: '' }), '占位'), undefined);
  assert.equal(resolveMoodLabel(withAi({ moodLabel: '  ' }), '占位'), undefined);
  assert.equal(resolveMoodLabel(withAi({ showMoodLabel: false }), '占位'), undefined);
  assert.equal(resolveMoodLabel(withAi({ showMoodLabel: false, moodLabel: '门廊灯火' }), '占位'), undefined);
  // AI 没给标签且没改过：占位文案与以前一样；旧数据连 analysis 都没有时也不报错
  assert.equal(resolveMoodLabel({ analysis: { moodLabelZh: '' } }, '占位'), '占位');
  assert.equal(resolveMoodLabel({}, '占位'), '占位');
  assert.equal(resolveMoodLabel({ analysis: null, moodLabel: '自定' }, '占位'), '自定');
  // 清空 / 关掉时绝不回退占位文案，哪怕 AI 标签本身是空的
  for (const analysis of [{ moodLabelZh: '' }, { moodLabelZh: AI_LABEL }, null, undefined]) {
    assert.equal(resolveMoodLabel({ analysis, moodLabel: '' }, '占位'), undefined);
    assert.equal(resolveMoodLabel({ analysis, showMoodLabel: false }, '占位'), undefined);
    assert.equal(resolveMoodLabel({ analysis, showMoodLabel: false, moodLabel: '自定' }, '占位'), undefined);
  }
});

test('nextMoodLabelAfterEdit: retyping the AI label counts as not edited; clearing is kept as an edit', () => {
  assert.equal(nextMoodLabelAfterEdit('门廊灯火', AI_LABEL), '门廊灯火');
  assert.equal(nextMoodLabelAfterEdit('门廊 ', AI_LABEL), '门廊 ', 'typing keeps the raw text');
  assert.equal(nextMoodLabelAfterEdit(AI_LABEL, AI_LABEL), undefined);
  assert.equal(nextMoodLabelAfterEdit(` ${AI_LABEL} `, AI_LABEL), undefined);
  assert.equal(nextMoodLabelAfterEdit('', AI_LABEL), '');
  // AI 标签本身为空时，清空输入框仍然是「隐藏」，不会退回占位文案
  assert.equal(nextMoodLabelAfterEdit('', ''), '');
  assert.equal(nextMoodLabelAfterEdit('', undefined), '');
  assert.equal(isMoodLabelEdited({ moodLabel: '' }), true);
  assert.equal(isMoodLabelEdited({}), false);
});

test('re-align: an edited or switched-off mood label survives, an untouched one follows the new AI label', () => {
  const realign = (previous: MoodControls | null, newAiLabel: string) => {
    const next = { analysis: { moodLabelZh: newAiLabel }, ...carryOverMoodLabelControls(previous) };
    return { next, shown: resolveMoodLabel(next, '占位') };
  };

  // 没改过：照常更新成新标签，不带任何多余字段
  assert.deepEqual(realign(withAi(), '清晨告别'), {
    next: { analysis: { moodLabelZh: '清晨告别' } },
    shown: '清晨告别',
  });
  assert.equal(realign(withAi({ showMoodLabel: true }), '清晨告别').shown, '清晨告别');
  assert.equal(realign(null, '清晨告别').shown, '清晨告别');

  // 手动改过：保留用户的文字
  assert.equal(realign(withAi({ moodLabel: '门廊灯火' }), '清晨告别').shown, '门廊灯火');
  // 清空过：继续隐藏
  const cleared = realign(withAi({ moodLabel: '' }), '清晨告别');
  assert.equal(cleared.shown, undefined);
  assert.equal(cleared.next.moodLabel, '');
  // 关掉过：继续关着；重新打开后看到的是新标签（因为文字没改过）
  const off = realign(withAi({ showMoodLabel: false }), '清晨告别');
  assert.equal(off.shown, undefined);
  assert.equal(resolveMoodLabel({ ...off.next, showMoodLabel: true }, '占位'), '清晨告别');
  // 既改过又关掉：两样都保留
  assert.deepEqual(carryOverMoodLabelControls({ moodLabel: ' 门廊灯火 ', showMoodLabel: false }), {
    moodLabel: '门廊灯火',
    showMoodLabel: false,
  });
});

test('readTitleCardControls: old data gets the defaults, bad values are ignored', () => {
  const defaults = { showMoodLabel: true, showTitleCard: true, titleCardPosition: 'center' };
  assert.deepEqual(readTitleCardControls({}), defaults);
  assert.deepEqual(
    readTitleCardControls({ moodLabel: 7, showMoodLabel: 'false', showTitleCard: null, titleCardPosition: 'left' }),
    defaults,
  );
  assert.deepEqual(
    readTitleCardControls({ moodLabel: ' 门廊  灯火 ', showMoodLabel: false, showTitleCard: false, titleCardPosition: 'bottom' }),
    { moodLabel: '门廊 灯火', showMoodLabel: false, showTitleCard: false, titleCardPosition: 'bottom' },
  );
  assert.deepEqual(readTitleCardControls({ moodLabel: '' }), { moodLabel: '', ...defaults });
  for (const [input, expected] of [['top', 'top'], ['center', 'center'], ['bottom', 'bottom'], ['TOP', 'center'], [undefined, 'center'], [1, 'center']] as const) {
    assert.equal(normalizeTitleCardPosition(input), expected);
  }
});

test('share payload whitelist carries the four display controls', () => {
  const base = {
    title: 'Porch Lamp',
    rawLyrics: 'la',
    duration: 1,
    lines: [],
    analysis: { moodLabelZh: AI_LABEL },
    timingOffset: 0,
    createdAt: new Date(0).toISOString(),
  } as unknown as LyricVideoProject;

  const plain = buildSharePayload(base, { mimeType: 'audio/mpeg' });
  assert.ok(!('moodLabel' in plain), 'an untouched label is not written');
  assert.equal(plain.showMoodLabel, true);
  assert.equal(plain.showTitleCard, true);
  assert.equal(plain.titleCardPosition, 'center');
  assert.equal(JSON.parse(JSON.stringify(plain)).analysis.moodLabelZh, AI_LABEL);

  const tuned = buildSharePayload(
    { ...base, moodLabel: ' 门廊灯火 ', showMoodLabel: false, showTitleCard: false, titleCardPosition: 'top' },
    { mimeType: 'audio/mpeg' },
  );
  assert.equal(tuned.moodLabel, '门廊灯火');
  assert.equal(tuned.showMoodLabel, false);
  assert.equal(tuned.showTitleCard, false);
  assert.equal(tuned.titleCardPosition, 'top');
  assert.equal(buildSharePayload({ ...base, moodLabel: '' }, { mimeType: 'audio/mpeg' }).moodLabel, '');
});

test('computeTitleCardLayout: centre keeps the old numbers; top / bottom stay inside the lyric safe area', () => {
  const frames: Array<[number, number]> = [[1280, 720], [720, 1280], [1920, 1080], [1080, 1920], [960, 540], [405, 720]];
  for (const [width, height] of frames) {
    const unit = Math.min(width, height) / 720;
    const titleFontPx = Math.round((height > width ? 38 : 44) * unit);
    for (const letterbox of [false, true]) {
      for (const hasSubTitle of [false, true]) {
        const at = (position: 'top' | 'center' | 'bottom') =>
          computeTitleCardLayout({ width, height, position, letterbox, hasSubTitle });
        const center = at('center');
        const lift = hasSubTitle ? Math.round(titleFontPx * 0.58) + Math.round(titleFontPx * 0.16) : 0;
        assert.equal(center.anchorY, height * 0.46);
        assert.equal(center.titleFontPx, titleFontPx);
        assert.equal(center.titleY, height * 0.46 - lift);
        assert.equal(center.ringY, height * 0.46 - lift - 76 * unit);
        assert.equal(center.subCopyY, height * 0.46 + 42 * unit);
        assert.equal(center.subCopyFontPx, Math.round(15 * unit));

        const safeTop = letterbox ? height * 0.11 + 32 * unit : 74 * unit;
        const safeBottom = height - (letterbox ? 106 * unit : 76 * unit);
        const top = at('top');
        const bottom = at('bottom');
        assert.ok(top.anchorY < center.anchorY && center.anchorY < bottom.anchorY, `${width}x${height}`);
        for (const card of [top, bottom]) {
          assert.ok(card.top >= safeTop - 1e-6, `${width}x${height} top ${card.top} < ${safeTop}`);
          assert.ok(card.bottom <= safeBottom + 1e-6, `${width}x${height} bottom ${card.bottom} > ${safeBottom}`);
          // 卡片内部的相对位置与居中档完全一样
          assert.ok(Math.abs(card.titleY - card.anchorY - (center.titleY - center.anchorY)) < 1e-9);
          assert.ok(Math.abs(card.ringY - card.titleY - (center.ringY - center.titleY)) < 1e-9);
          assert.ok(Math.abs(card.subTitleY - card.titleY - (center.subTitleY - center.titleY)) < 1e-9);
          assert.ok(Math.abs(card.subCopyY - card.anchorY - 42 * unit) < 1e-9);
        }
        // 锚点不随有没有歌名译文副行变化（切换双语模式时情绪标签那一行不跳动）
        assert.equal(at('top').anchorY, computeTitleCardLayout({ width, height, position: 'top', letterbox, hasSubTitle: !hasSubTitle }).anchorY);
      }
    }
  }
  // 同一画幅不同分辨率：锚点占画面高度的比例一致
  for (const position of ['top', 'bottom'] as const) {
    const ratio = (w: number, h: number) =>
      computeTitleCardLayout({ width: w, height: h, position, letterbox: false, hasSubTitle: true }).anchorY / h;
    assert.ok(Math.abs(ratio(1280, 720) - ratio(1920, 1080)) < 1e-12);
    assert.ok(Math.abs(ratio(1280, 720) - ratio(1001, 563.0625)) < 1e-12);
    assert.ok(Math.abs(ratio(720, 1280) - ratio(1080, 1920)) < 1e-12);
  }
});

test('placePreviewClearOfTitleCard: only moves the preview when it would overlap the card', () => {
  const base = { blockHeight: 40, frameHeight: 720, safeTop: 74, safeBottom: 644, gap: 14 };
  // 不重叠：保持原位
  assert.equal(
    placePreviewClearOfTitleCard({ ...base, sweepTop: 420, sweepBottom: 520, card: { top: 81, bottom: 270 } }),
    null,
  );
  // 卡片在下半屏：预告放到卡片上方
  assert.equal(
    placePreviewClearOfTitleCard({ ...base, sweepTop: 420, sweepBottom: 520, card: { top: 447, bottom: 636 } }),
    447 - 14 - 20,
  );
  // 卡片在上半屏：预告放到卡片下方
  assert.equal(
    placePreviewClearOfTitleCard({ ...base, sweepTop: 74, sweepBottom: 114, card: { top: 81, bottom: 270 } }),
    270 + 14 + 20,
  );
  // 贴得太近（小于间距）也算重叠
  assert.equal(
    placePreviewClearOfTitleCard({ ...base, sweepTop: 280, sweepBottom: 320, card: { top: 81, bottom: 270 } }),
    304,
  );
  // 结果夹在安全区内
  assert.equal(
    placePreviewClearOfTitleCard({ ...base, blockHeight: 400, sweepTop: 244, sweepBottom: 644, card: { top: 447, bottom: 636 } }),
    74 + 200,
  );
});
