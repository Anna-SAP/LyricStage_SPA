import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyAlignmentResponse } from './alignment';
import {
  applyTranslationsToAlignedLines,
  applyTranslationsToRawLyrics,
  buildBilingualTxtFileName,
  formatBilingualTxtDownload,
  formatBilingualTxtTitleHeader,
  isBilingualTxtTitleHeader,
  enforceRepeatedLineConsistency,
  formatBilingualTxtExport,
  planTitleTranslation,
  planTranslationBatches,
  runBatchedLyricTranslation,
  sanitizeTranslatedLine,
} from './bilingualTranslate';
import { parseLyrics } from './lyrics';

test('planTranslationBatches skips directives and blanks, respects overwriteExisting, and batches large songs', () => {
  const raw = [
    '[Intro]',
    'You left the porch light on again',
    'A yellow square against the rain / 雨幕里一方暖黄',
    '',
    '[Chorus]',
    'Keep one chair beside the door',
    'Keep one chair beside the door',
  ].join('\n');

  const parsed = parseLyrics(raw);

  // Incremental mode keeps already translated lines and puts them into knownTranslations
  const incPlan = planTranslationBatches(parsed, { overwriteExisting: false, batchSize: 2 });
  assert.equal(incPlan.totalTranslatableCount, 4);
  assert.equal(incPlan.existingTranslationCount, 1);
  assert.equal(incPlan.targets.length, 3);
  assert.equal(incPlan.batches.length, 2);
  assert.equal(incPlan.knownTranslations.length, 1);
  assert.equal(incPlan.knownTranslations[0].translation, '雨幕里一方暖黄');
  assert.equal(incPlan.targets.some((t) => t.originalText === '[Intro]'), false);

  // Overwrite mode targets all 4 spoken lines
  const fullPlan = planTranslationBatches(parsed, { overwriteExisting: true, batchSize: 2 });
  assert.equal(fullPlan.targets.length, 4);
  assert.equal(fullPlan.knownTranslations.length, 0);
});

test('sanitizeTranslatedLine strips quotes, newlines, and accidental original slash echoes', () => {
  assert.equal(
    sanitizeTranslatedLine('"门廊的灯还亮着"', 'The porch light burns'),
    '门廊的灯还亮着',
  );
  assert.equal(
    sanitizeTranslatedLine('You left the porch light on / 你又忘了关掉门廊的灯', 'You left the porch light on'),
    '你又忘了关掉门廊的灯',
  );
  assert.equal(
    sanitizeTranslatedLine('雨幕里\n一方暖黄'),
    '雨幕里 一方暖黄',
  );
});

test('enforceRepeatedLineConsistency keeps repeated chorus translations identical', () => {
  const targets = [
    { lineIndex: 10, originalText: 'Keep one chair beside the door' },
    { lineIndex: 25, originalText: 'Keep one chair beside the door' },
  ];
  const map = new Map<number, string>([
    [10, '请在门边留一把椅子'],
    [25, '在门旁留着那把椅子'],
  ]);
  const normalized = enforceRepeatedLineConsistency(targets, map, []);
  assert.equal(normalized.get(10), '请在门边留一把椅子');
  assert.equal(normalized.get(25), '请在门边留一把椅子');
});

test('applyTranslationsToRawLyrics and formatBilingualTxtExport preserve directives, blanks, and existing translations', () => {
  const samplePath = path.resolve(
    process.cwd(),
    'test/fixtures/lyrics/Keep_One_Chair_Beside_the_Door_lyrics_0d1ef6d7.txt',
  );
  const raw = fs.readFileSync(samplePath, 'utf-8');
  const parsed = parseLyrics(raw);
  const plan = planTranslationBatches(parsed, { overwriteExisting: false });

  assert.equal(plan.totalTranslatableCount, 58);
  assert.equal(plan.batches.length, 3); // 20 + 20 + 18

  const mockMap = new Map<number, string>();
  for (const t of plan.targets) {
    mockMap.set(t.lineIndex, `译:${t.originalText}`);
  }

  const bilingualRaw = applyTranslationsToRawLyrics(raw, mockMap, false);
  const reparsed = parseLyrics(bilingualRaw);
  assert.equal(reparsed.length, parsed.length);

  // Directives untouched
  assert.equal(reparsed[0].rawText, '[Intro]');
  assert.equal(reparsed[0].isDirective, true);
  assert.equal(reparsed[0].translation, undefined);

  // Spoken lines formatted as '原文 / 译文'
  const firstSpoken = reparsed.find((l) => !l.isBlank && !l.isDirective)!;
  assert.equal(firstSpoken.originalText, 'You left the porch light on again');
  assert.equal(firstSpoken.translation, '译:You left the porch light on again');

  // AlignedLine merge + TXT export roundtrip
  const aligned = applyAlignmentResponse(parsed, [], 180);
  const updatedAligned = applyTranslationsToAlignedLines(aligned, mockMap, false);
  const exportedTxt = formatBilingualTxtExport(updatedAligned);
  assert.ok(exportedTxt.includes('[Intro]'));
  assert.ok(exportedTxt.includes('You left the porch light on again / 译:You left the porch light on again'));
  assert.equal(buildBilingualTxtFileName('Keep One Chair.txt'), 'Keep One Chair-双语歌词.txt');
});

test('runBatchedLyricTranslation reports multi-batch progress and resumes from cached progress on retry', async () => {
  const lines = Array.from({ length: 25 }, (_, i) => `${i === 0 ? '[Verse 1]\n' : ''}Line ${i + 1}`).join('\n');
  const parsed = parseLyrics(lines);

  const progressSteps: string[] = [];
  const partialCache = new Map<number, string>();
  let callCount = 0;

  // Fail on batch 2 first
  await assert.rejects(
    runBatchedLyricTranslation({
      lines: parsed,
      targetLanguage: 'zh-Hans',
      overwriteExisting: false,
      initialCachedTranslations: partialCache,
      onBatchComplete: (acc) => {
        for (const [k, v] of acc) partialCache.set(k, v);
      },
      onProgress: (p) => progressSteps.push(`${p.currentBatch}/${p.totalBatches}`),
      fetchBatch: async (payload) => {
        callCount += 1;
        if (callCount === 2) {
          throw new Error('模拟网络波动');
        }
        return {
          detectedSourceLanguage: 'English',
          translations: payload.lines.map((l) => ({
            lineIndex: l.lineIndex,
            translation: `第${l.lineIndex}行译文`,
          })),
        };
      },
    }),
    /模拟网络波动/,
  );

  assert.deepEqual(progressSteps, ['1/2', '2/2']);
  assert.equal(partialCache.size, 20);

  // Retry resumes ONLY the remaining 5 lines
  const retryResult = await runBatchedLyricTranslation({
    lines: parsed,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    initialCachedTranslations: partialCache,
    fetchBatch: async (payload) => {
      assert.equal(payload.lines.length, 5);
      assert.equal(payload.knownTranslations.length, 20);
      return {
        detectedSourceLanguage: 'English',
        translations: payload.lines.map((l) => ({
          lineIndex: l.lineIndex,
          translation: `第${l.lineIndex}行译文`,
        })),
      };
    },
  });

  assert.equal(retryResult.translations.size, 25);
});

// ---- 歌名翻译（与歌词行同等对待）----

const SAY_IT_STRAIGHT_PATH = path.resolve(
  process.cwd(),
  'test/fixtures/lyrics/Say_It_Straight_lyrics.txt',
);
const SAY_IT_STRAIGHT_TITLE = 'Say It Straight';

type FetchPayload = Parameters<
  NonNullable<Parameters<typeof runBatchedLyricTranslation>[0]['fetchBatch']>
>[0];

function echoLines(payload: FetchPayload) {
  return payload.lines.map((l) => ({ lineIndex: l.lineIndex, translation: `译:${l.originalText}` }));
}

test('planTitleTranslation: existing title translation is kept unless the user forces a re-translation', () => {
  assert.deepEqual(planTitleTranslation(undefined), { originalText: '', needsTranslation: false });
  assert.deepEqual(planTitleTranslation({ originalText: '   ' }), {
    originalText: '',
    needsTranslation: false,
  });
  assert.deepEqual(planTitleTranslation({ originalText: ' Say It  Straight ' }), {
    originalText: 'Say It Straight',
    needsTranslation: true,
  });
  assert.deepEqual(
    planTitleTranslation({ originalText: 'Say It Straight', existingTranslation: '有话直说' }),
    { originalText: 'Say It Straight', needsTranslation: false, keptTranslation: '有话直说' },
  );
  assert.deepEqual(
    planTitleTranslation(
      { originalText: 'Say It Straight', existingTranslation: '有话直说' },
      { force: true },
    ),
    { originalText: 'Say It Straight', needsTranslation: true },
  );
});

test('Say It Straight: the title is translated once, with the first batch, and section tags are never sent', async () => {
  const parsed = parseLyrics(fs.readFileSync(SAY_IT_STRAIGHT_PATH, 'utf-8'));
  const payloads: FetchPayload[] = [];

  const result = await runBatchedLyricTranslation({
    lines: parsed,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    title: { originalText: SAY_IT_STRAIGHT_TITLE },
    fetchBatch: async (payload) => {
      payloads.push(payload);
      return {
        detectedSourceLanguage: 'English',
        translations: echoLines(payload),
        titleTranslation: payload.translateTitle ? '《有话直说》' : undefined,
      };
    },
  });

  // 57 行演唱歌词分 3 批（20 / 20 / 17），10 个段落标记不参与翻译
  assert.deepEqual(payloads.map((p) => p.lines.length), [20, 20, 17]);
  assert.equal(result.translations.size, 57);
  assert.ok(payloads.every((p) => p.lines.every((l) => !l.originalText.startsWith('['))));

  // 歌名只随第一批请求翻译；每一批都带歌名作为语境
  assert.deepEqual(payloads.map((p) => p.translateTitle === true), [true, false, false]);
  assert.ok(payloads.every((p) => p.songTitle === SAY_IT_STRAIGHT_TITLE));
  assert.ok(payloads[0].fullLyricsContext.includes('[Chorus]'));
  assert.ok(payloads[0].fullLyricsContext.includes('Say it to me, say it straight'));

  // 译出的歌名经过清洗，并作为术语参考带给后续批次
  assert.equal(result.titleTranslation, '有话直说');
  assert.equal(result.titleRequested, true);
  assert.equal(result.titleFailed, false);
  assert.deepEqual(payloads[1].knownTranslations[0], {
    originalText: SAY_IT_STRAIGHT_TITLE,
    translation: '有话直说',
  });
});

test('batch translation never overwrites an existing title translation, even in overwrite-all mode', async () => {
  const parsed = parseLyrics(fs.readFileSync(SAY_IT_STRAIGHT_PATH, 'utf-8'));

  for (const overwriteExisting of [false, true]) {
    const payloads: FetchPayload[] = [];
    const result = await runBatchedLyricTranslation({
      lines: parsed,
      targetLanguage: 'zh-Hans',
      overwriteExisting,
      title: { originalText: SAY_IT_STRAIGHT_TITLE, existingTranslation: '直说无妨' },
      fetchBatch: async (payload) => {
        payloads.push(payload);
        return { translations: echoLines(payload), titleTranslation: '不该被采用' };
      },
    });

    assert.ok(payloads.every((p) => p.translateTitle !== true), 'title must not be requested');
    assert.equal(result.titleTranslation, undefined, 'no new title translation is produced');
    assert.equal(result.titleRequested, false);
    // 现有歌名译文作为一致性参考发给模型
    assert.deepEqual(payloads[0].knownTranslations[0], {
      originalText: SAY_IT_STRAIGHT_TITLE,
      translation: '直说无妨',
    });
    assert.equal(result.translations.size, 57);
  }
});

test('re-translate title: only the title is requested, lyric lines are context and stay untouched', async () => {
  const raw = [
    '[Chorus]',
    'Say it to me, say it straight / 对我说吧，有话直说',
    'We can mend what we don’t name',
  ].join('\n');
  const parsed = parseLyrics(raw);
  const payloads: FetchPayload[] = [];

  const result = await runBatchedLyricTranslation({
    lines: parsed,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    title: { originalText: SAY_IT_STRAIGHT_TITLE, existingTranslation: '旧译名' },
    titleOnly: true,
    forceTitle: true,
    fetchBatch: async (payload) => {
      payloads.push(payload);
      return { translations: [], titleTranslation: '有话直说' };
    },
  });

  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0].lines, []);
  assert.equal(payloads[0].translateTitle, true);
  assert.equal(payloads[0].songTitle, SAY_IT_STRAIGHT_TITLE);
  // 旧译名不作为参考（用户要的是重译）；已有的歌词译文作为语境
  assert.deepEqual(payloads[0].knownTranslations, [
    { originalText: 'Say it to me, say it straight', translation: '对我说吧，有话直说' },
  ]);
  assert.equal(result.titleTranslation, '有话直说');
  // 歌词行一行都没动：返回的行译文为空，尚无译文的那一行也不会被顺带翻译
  assert.equal(result.translations.size, 0);
  assert.equal(result.totalTargets, 0);
});

test('a failed title translation does not fail the lyric lines; the title stays empty and can be retried', async () => {
  const parsed = parseLyrics(fs.readFileSync(SAY_IT_STRAIGHT_PATH, 'utf-8'));

  for (const badTitle of [undefined, '', '   ', '""']) {
    const result = await runBatchedLyricTranslation({
      lines: parsed,
      targetLanguage: 'zh-Hans',
      overwriteExisting: false,
      title: { originalText: SAY_IT_STRAIGHT_TITLE },
      fetchBatch: async (payload) => ({
        translations: echoLines(payload),
        titleTranslation: badTitle,
      }),
    });
    assert.equal(result.translations.size, 57, 'lyric lines are still returned');
    assert.equal(result.titleTranslation, undefined);
    assert.equal(result.titleRequested, true);
    assert.equal(result.titleFailed, true);
  }
});

test('missing lyric lines still fail the batch (existing rule); retry reuses the cached title translation', async () => {
  const parsed = parseLyrics(fs.readFileSync(SAY_IT_STRAIGHT_PATH, 'utf-8'));
  const partialCache = new Map<number, string>();
  let cachedTitle: string | undefined;
  let callCount = 0;

  await assert.rejects(
    runBatchedLyricTranslation({
      lines: parsed,
      targetLanguage: 'zh-Hans',
      overwriteExisting: false,
      title: { originalText: SAY_IT_STRAIGHT_TITLE },
      initialCachedTranslations: partialCache,
      onBatchComplete: (acc) => {
        for (const [k, v] of acc) partialCache.set(k, v);
      },
      onTitleComplete: (t) => {
        cachedTitle = t;
      },
      fetchBatch: async (payload) => {
        callCount += 1;
        if (callCount === 2) {
          // 第二批没有返回任何行（重复的副歌行可由已知译文补齐，其余行缺失）：按现有规则整批报错
          return { translations: [] };
        }
        return { translations: echoLines(payload), titleTranslation: '有话直说' };
      },
    }),
    /第 2\/3 批翻译结果缺少第 \d+ 行译文/,
  );
  assert.equal(partialCache.size, 20);
  assert.equal(cachedTitle, '有话直说');

  const retryPayloads: FetchPayload[] = [];
  const retry = await runBatchedLyricTranslation({
    lines: parsed,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    title: { originalText: SAY_IT_STRAIGHT_TITLE },
    initialCachedTranslations: partialCache,
    initialCachedTitleTranslation: cachedTitle,
    fetchBatch: async (payload) => {
      retryPayloads.push(payload);
      return { translations: echoLines(payload) };
    },
  });
  assert.deepEqual(retryPayloads.map((p) => p.lines.length), [20, 17]);
  assert.ok(retryPayloads.every((p) => p.translateTitle !== true), 'title is not requested twice');
  assert.equal(retry.titleTranslation, '有话直说');
  assert.equal(retry.titleFailed, false);
  assert.equal(retry.translations.size, 57);
});

test('when every lyric line already has a translation, AI translate still fills in a missing title', async () => {
  const parsed = parseLyrics('Say it to me, say it straight / 对我说吧，有话直说');
  const payloads: FetchPayload[] = [];
  const result = await runBatchedLyricTranslation({
    lines: parsed,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    title: { originalText: SAY_IT_STRAIGHT_TITLE },
    fetchBatch: async (payload) => {
      payloads.push(payload);
      return { translations: [], titleTranslation: '有话直说' };
    },
  });
  assert.equal(payloads.length, 1);
  assert.deepEqual(payloads[0].lines, []);
  assert.equal(result.titleTranslation, '有话直说');

  // 没有歌名、歌词也都译完：不发任何请求（与改动前一致）
  const none = await runBatchedLyricTranslation({
    lines: parsed,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    fetchBatch: async () => {
      throw new Error('must not be called');
    },
  });
  assert.equal(none.totalTargets, 0);
  assert.equal(none.titleRequested, false);
});

test('translating the title never touches alignment: line timings and tokens are identical afterwards', async () => {
  const parsed = parseLyrics(fs.readFileSync(SAY_IT_STRAIGHT_PATH, 'utf-8'));
  const spoken = parsed.filter((l) => !l.isBlank && !l.isDirective);
  const aligned = applyAlignmentResponse(
    parsed,
    spoken.map((l, i) => ({ lineIndex: l.lineIndex, start: 5 + i * 3, end: 7.5 + i * 3 })),
    200,
  );
  const before = JSON.stringify(aligned.map((l) => ({ s: l.start, e: l.end, t: l.tokens })));

  const result = await runBatchedLyricTranslation({
    lines: aligned,
    targetLanguage: 'zh-Hans',
    overwriteExisting: false,
    title: { originalText: SAY_IT_STRAIGHT_TITLE },
    fetchBatch: async (payload) => ({
      translations: echoLines(payload),
      titleTranslation: payload.translateTitle ? '有话直说' : undefined,
    }),
  });
  const updated = applyTranslationsToAlignedLines(aligned, result.translations, false);
  const after = JSON.stringify(updated.map((l) => ({ s: l.start, e: l.end, t: l.tokens })));
  assert.equal(after, before);
  assert.equal(result.titleTranslation, '有话直说');
  assert.equal(updated.filter((l) => l.translation).length, 57);
});

test('bilingual TXT download starts with the bilingual title line, then the unchanged lyric body', () => {
  const raw = fs.readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/lyrics/Say_It_Straight_lyrics.txt'),
    'utf-8',
  );
  const parsed = parseLyrics(raw);
  const body = formatBilingualTxtExport(parsed);

  const txt = formatBilingualTxtDownload(parsed, 'Say It Straight', '有话直说');
  const rows = txt.split('\n');
  assert.equal(rows[0], '[歌名：Say It Straight / 有话直说]');
  assert.equal(rows[1], '');
  assert.equal(rows[2], '[Intro]');
  assert.equal(rows.slice(2).join('\n'), body, 'lyric body is exactly the existing export');

  // 歌名没有译文（或译文与原文相同）：首行只有原文
  assert.equal(formatBilingualTxtDownload(parsed, 'Say It Straight').split('\n')[0], '[歌名：Say It Straight]');
  assert.equal(
    formatBilingualTxtDownload(parsed, 'Say It Straight', ' say it straight ').split('\n')[0],
    '[歌名：Say It Straight]',
  );
  // 没有歌名：与原来的导出完全一致
  assert.equal(formatBilingualTxtDownload(parsed, ''), body);
  assert.equal(formatBilingualTxtDownload(parsed, undefined, '有话直说'), body);
});

test('the title line of a downloaded TXT is never treated as a sung lyric when the file is uploaded again', () => {
  const raw = fs.readFileSync(
    path.resolve(process.cwd(), 'test/fixtures/lyrics/Say_It_Straight_lyrics.txt'),
    'utf-8',
  );
  const parsed = parseLyrics(raw);
  const before = planTranslationBatches(parsed, { overwriteExisting: true });

  const txt = formatBilingualTxtDownload(parsed, 'Say It Straight', '有话直说');
  const reparsed = parseLyrics(txt);
  assert.equal(reparsed[0].isDirective, true);
  assert.ok(isBilingualTxtTitleHeader(reparsed[0].rawText));
  const after = planTranslationBatches(reparsed, { overwriteExisting: true });
  assert.equal(after.totalTranslatableCount, before.totalTranslatableCount);
  assert.deepEqual(
    after.targets.map((t) => t.originalText),
    before.targets.map((t) => t.originalText),
  );
  // 第一句歌词的段落标注仍是 [Intro]，不是歌名行
  const firstSung = reparsed.find((l) => !l.isBlank && !l.isDirective)!;
  assert.equal(firstSung.sectionHint, '[Intro]');

  // 再次下载：旧的歌名行被新的替换，不会出现两行
  const again = formatBilingualTxtDownload(reparsed, 'Say It Straight', '把话说直');
  const againRows = again.split('\n');
  assert.equal(againRows[0], '[歌名：Say It Straight / 把话说直]');
  assert.equal(againRows.filter((row) => isBilingualTxtTitleHeader(row)).length, 1);
  assert.equal(againRows.slice(2).join('\n'), formatBilingualTxtExport(parsed));
});

test('formatBilingualTxtTitleHeader keeps the line a single bracket annotation', () => {
  assert.equal(formatBilingualTxtTitleHeader('  ', '译'), '');
  const header = formatBilingualTxtTitleHeader('Rain [Live]\nSession', '雨 ]现场');
  assert.equal(header, '[歌名：Rain [Live］ Session / 雨 ］现场]');
  assert.equal(parseLyrics(header)[0].isDirective, true);
  assert.equal(isBilingualTxtTitleHeader('[Intro]'), false);
  assert.equal(isBilingualTxtTitleHeader('[歌名: Say It Straight]'), true);
});
