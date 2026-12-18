import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyAlignmentResponse } from './alignment';
import {
  applyTranslationsToAlignedLines,
  applyTranslationsToRawLyrics,
  buildBilingualTxtFileName,
  enforceRepeatedLineConsistency,
  formatBilingualTxtExport,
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
