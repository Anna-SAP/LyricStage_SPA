import test from 'node:test';
import assert from 'node:assert/strict';
import type { AlignedLine, AlignmentApiResponse, LyricVideoProject } from '../types/lyricVideo';
import { applyAlignmentResponse, retimeLine } from './alignment';
import { formatBilingualTxtDownload } from './bilingualTranslate';
import { buildIndexedLyricsPromptPayload, parseLyrics } from './lyrics';
import {
  applyTimingEdits,
  createSavedAlignment,
  describeLyricsIdentity,
  describeSavedModel,
  extractTimingEdits,
  mergeRealignedProject,
  readSavedAlignment,
  restoreAlignmentResult,
  restoreBaseTiming,
} from './savedAlignment';

const LYRICS = '[Verse 1]\n趁面还没坨 我想问你\n\nA blue rim, chipped\n[Chorus]\n几件小事情';
const DURATION = 20;

const analysis = {
  directionId: 'velvet_cinema' as const,
  moodLabelZh: '温暖悼念',
  visualRationaleZh: '测试',
  bpmEstimate: 84,
  genreFeelZh: '民谣',
  songTitleGuess: '这里有人',
};

/** 模拟模型对这份歌词的返回：每句 2 秒，逐字均分 */
function modelResult(raw: string, extra: Partial<AlignmentApiResponse> = {}): AlignmentApiResponse {
  const lines = buildIndexedLyricsPromptPayload(parseLyrics(raw)).map((line, i) => {
    const start = 1 + i * 3;
    const step = 2 / line.tokens.length;
    return {
      lineIndex: line.lineIndex,
      start,
      end: start + 2,
      energyLevel: 0.7,
      tokens: line.tokens.map((token, k) => ({
        tokenIndex: token.tokenIndex,
        start: start + k * step,
        end: start + (k + 1) * step,
      })),
    };
  });
  return { analysis, lines, lyricsSource: 'user', ...extra };
}

const identity = (raw: string) => describeLyricsIdentity(parseLyrics(raw));
const save = (raw: string, result = modelResult(raw)) => createSavedAlignment('k', parseLyrics(raw), result, 1000)!;
const align = (raw: string, result: AlignmentApiResponse) =>
  applyAlignmentResponse(parseLyrics(raw), result.lines, DURATION);
/** 存进数据库再读出来（结构化克隆），并还原给另一份排版的歌词 */
const roundTrip = (raw: string, reopened: string) =>
  align(reopened, restoreAlignmentResult(parseLyrics(reopened), readSavedAlignment(structuredClone(save(raw)), 'k')!));
const times = (lines: AlignedLine[]) =>
  lines
    .filter((l) => !l.isBlank && !l.isDirective)
    .map((l) => [l.start, l.end, l.energyLevel, l.tokens.map((t) => [t.start, t.end])]);

test('layout, line endings and translations do not make it a different song; real changes do', () => {
  const same = identity(LYRICS);
  assert.equal(identity(LYRICS.replace(/\n/g, '\r\n')), same, 'CRLF');
  assert.equal(identity(`\n\n${LYRICS}\n\n\n`), same, 'blank lines around');
  assert.equal(identity(LYRICS.replace('\nA blue', '\n\n\nA blue')), same, 'extra blank line inside');
  assert.equal(identity(LYRICS.replace('坨 我', '坨  我').replace('chipped', 'chipped  ')), same, 'spaces');
  assert.equal(identity(LYRICS.replace('chipped', 'chipped / 磕缺的蓝边')), same, 'translation added');
  const downloaded = formatBilingualTxtDownload(parseLyrics(LYRICS), '这里有人', 'Someone Is Here');
  assert.equal(identity(downloaded), same, 'the bilingual TXT this app exports');

  assert.notEqual(identity(LYRICS.replace('几件', '两件')), same, 'a word');
  assert.notEqual(identity(LYRICS.replace('rim,', 'rim.')), same, 'punctuation');
  assert.notEqual(identity(LYRICS.replace('[Chorus]', '[Chorus x2]')), same, 'section note');
  assert.notEqual(identity(`${LYRICS}\n几件小事情`), same, 'a repeated line');
  assert.notEqual(identity(LYRICS), describeLyricsIdentity(null), 'no lyrics given');
  assert.equal(describeLyricsIdentity(parseLyrics('[Intro]\n\n')), null, 'nothing to sing');
});

test('a saved result gives exactly the timeline the model gave, whatever the layout of the TXT', () => {
  const fresh = align(LYRICS, modelResult(LYRICS));
  assert.deepEqual(roundTrip(LYRICS, LYRICS), fresh);
  const relaid = `\r\n${LYRICS.replace(/\n/g, '\r\n\r\n')}\r\n`;
  assert.deepEqual(times(roundTrip(LYRICS, relaid)), times(fresh));
  // 行内标注会占一个字号：换成没有标注的写法，逐字时间仍然对得上
  const inline = 'Hello [softly] blue world';
  assert.equal(identity(inline), identity('Hello blue world'));
  assert.deepEqual(
    times(roundTrip(inline, 'Hello blue world'))[0].slice(0, 2),
    times(align('Hello blue world', modelResult('Hello blue world')))[0].slice(0, 2),
  );
  const translated = roundTrip(LYRICS, LYRICS.replace('chipped', 'chipped / 磕缺的蓝边'));
  assert.equal(translated.find((l) => l.originalText?.startsWith('A blue'))?.translation, '磕缺的蓝边');
});

test('incomplete results are not saved; damaged or unknown records count as not saved', () => {
  const full = modelResult(LYRICS);
  assert.ok(save(LYRICS, { ...full, lines: full.lines.slice(0, 2) }), '2 of 3 lines');
  assert.equal(save(LYRICS, { ...full, lines: full.lines.slice(0, 1) }), null, '1 of 3 lines');
  assert.equal(save(LYRICS, { ...full, lines: [] }), null);
  assert.equal(save(LYRICS, { ...full, lines: full.lines.map((l) => ({ ...l, lineIndex: l.lineIndex + 50 })) }), null);

  const good = save(LYRICS);
  assert.ok(readSavedAlignment(good, 'k'));
  for (const bad of [
    undefined,
    null,
    'text',
    {},
    { ...good, version: 2 },
    { ...good, key: 'other' },
    { ...good, savedAt: 'yesterday' },
    { ...good, result: { ...good.result, lines: [] } },
    { ...good, result: { ...good.result, lines: [{ lineIndex: 0, start: 'x', end: 2 }] } },
    { ...good, result: { ...good.result, lines: [{ lineIndex: 0, start: 1, end: 2, tokens: [null] }] } },
    { ...good, result: { lines: good.result.lines } },
  ]) {
    assert.equal(readSavedAlignment(bad, 'k'), null, JSON.stringify(bad)?.slice(0, 80));
  }
  // 只有微调坏了：结果照用，微调不要
  const badEdits = readSavedAlignment({ ...good, timingEdits: { offset: 'x', lines: [[0, 5, 1], ['a', 1, 2]] } }, 'k');
  assert.ok(badEdits);
  assert.equal(badEdits.timingEdits, undefined);
});

test('manual timing edits survive, also when blank lines moved; undoing them leaves nothing', () => {
  const base = align(LYRICS, modelResult(LYRICS));
  const edited = base.map((l) => (l.originalText?.startsWith('A blue') ? retimeLine(l, l.start + 0.3, l.end + 0.1) : l));
  assert.equal(extractTimingEdits(base, base, 0), null);

  const edits = extractTimingEdits(base, edited, -0.2)!;
  assert.deepEqual(edits, { offset: -0.2, lines: [[1, 4.3, 6.1]] });
  const saved = readSavedAlignment({ ...save(LYRICS), timingEdits: edits }, 'k')!;
  assert.deepEqual(applyTimingEdits(base, saved.timingEdits), edited);

  const relaid = LYRICS.replace('\nA blue', '\n\n\nA blue');
  assert.deepEqual(times(applyTimingEdits(align(relaid, modelResult(relaid)), edits)), times(edited));

  const project = { title: 't', lines: edited.map((l) => ({ ...l, translation: '译' })), timingOffset: -0.2 } as LyricVideoProject;
  const restored = restoreBaseTiming(project, base);
  assert.equal(extractTimingEdits(base, restored.lines, restored.timingOffset), null);
  assert.ok(restored.lines.every((l) => l.translation === '译'));
});

test('re-aligning in the player swaps the timeline and keeps what the user set up', () => {
  const project = (lines: AlignedLine[], over: Partial<LyricVideoProject>): LyricVideoProject => ({
    title: '这里有人',
    rawLyrics: LYRICS,
    lyricsSource: 'user',
    duration: DURATION,
    lines,
    analysis,
    timingOffset: 0,
    createdAt: 'old',
    ...over,
  });
  const base = align(LYRICS, modelResult(LYRICS));
  const previous = project(
    base.map((l) => (l.isBlank || l.isDirective ? l : { ...retimeLine(l, l.start + 1, l.end + 1), translation: '译' })),
    { timingOffset: 0.4, lyricColor: 'gold', lyricPosition: 'top_left', customBackground: { type: 'solid', color: '#123456' } },
  );
  const next = project(base, { title: 'AI 拟的标题', analysis: { ...analysis, moodLabelZh: '新标签' }, createdAt: 'new' });
  const merged = mergeRealignedProject(previous, next);
  assert.deepEqual(times(merged.lines), times(base));
  assert.equal(merged.timingOffset, 0);
  assert.equal(merged.analysis.moodLabelZh, '新标签');
  assert.equal(merged.createdAt, 'new');
  assert.equal(merged.title, '这里有人');
  assert.equal(merged.lyricColor, 'gold');
  assert.equal(merged.lyricPosition, 'top_left');
  assert.deepEqual(merged.customBackground, { type: 'solid', color: '#123456' });
  assert.equal(merged.bilingualDisplayMode, 'bilingual');
  assert.ok(merged.lines.filter((l) => !l.isBlank && !l.isDirective).every((l) => l.translation === '译'));
});

test('a result from a fallback model is saved and says so', () => {
  const run = {
    feature: 'align',
    engine: 'gemini',
    model: 'gemini-helium',
    requestedEngine: 'gemini',
    requestedModel: 'gemini-4-hydrogen',
    switched: true,
    attempts: [],
  };
  assert.equal(
    describeSavedModel(save(LYRICS, modelResult(LYRICS, { aiRuns: [run] }))),
    '由 gemini-helium 对齐，当时 gemini-4-hydrogen 暂时不可用',
  );
  assert.equal(describeSavedModel(save(LYRICS)), '');
});
