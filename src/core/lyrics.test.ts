import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseLyrics,
  reconstructLyrics,
  buildIndexedLyricsPromptPayload,
  countSpeakableUnits,
  countDirectiveLines,
  getVisibleLyricLineText,
  formatRecognizedLyricsText,
  splitBilingualLyricLine,
  hasBilingualTranslations,
  resolveBilingualDisplayMode,
} from './lyrics';

test('lossless roundtrip for mixed Chinese, English, punctuation, and blank lines', () => {
  const original =
    '夜风穿过第7大道\n' +
    'I still hear "echoes" in the rain,\n' +
    '\n' +
    '  星光落进掌心——别松开！\n' +
    'Hold on, hold on...';

  const parsed = parseLyrics(original);
  assert.equal(reconstructLyrics(parsed), original);
});

test('lossless roundtrip for Windows CRLF and trailing newline', () => {
  const original = '第一行歌词\r\nSecond line here!\r\n';
  const parsed = parseLyrics(original);
  assert.equal(reconstructLyrics(parsed), original);
});

test('tokenizes CJK character-by-character and Latin word-by-word without altering text', () => {
  const parsed = parseLyrics('今晚的moonlight真美，hello world!');
  assert.equal(parsed.length, 1);

  const speakableTokens = parsed[0].tokens.filter((t) => t.isSpeakable).map((t) => t.sungText);
  assert.deepEqual(speakableTokens, ['今', '晚', '的', 'moonlight', '真', '美', 'hello', 'world']);
  assert.equal(reconstructLyrics(parsed), '今晚的moonlight真美，hello world!');
  assert.equal(countSpeakableUnits(parsed), 8);
});

test('excludes [bracket] arrangement annotations from sung lyrics while keeping (parentheses) backing vocals', () => {
  const samplePath = path.resolve(process.cwd(), 'test/fixtures/lyrics/___lyrics_9f21d23e.txt');
  const raw = fs.readFileSync(samplePath, 'utf-8');
  const parsed = parseLyrics(raw);

  assert.equal(reconstructLyrics(parsed), raw);
  assert.equal(countDirectiveLines(parsed), 13);

  const promptPayload = buildIndexedLyricsPromptPayload(parsed);
  // Zero bracketed directives in promptPayload
  for (const item of promptPayload) {
    assert.equal(item.text.includes('['), false, `unexpected bracket in: ${item.text}`);
    assert.equal(item.text.includes(']'), false, `unexpected bracket in: ${item.text}`);
  }

  // Verify sectionHint propagated cleanly
  assert.equal(
    promptPayload[0].sectionHint,
    '[Intro - wordless hum, then soft female vocal over a ticking clock]',
  );
  assert.equal(promptPayload[0].text, '一年 三百六十五天 还多一点点');

  // Verify sung parentheses lines and sustained/single-char lines remain 100% verbatim
  const texts = promptPayload.map((p) => p.text);
  assert.ok(texts.includes('(算我一个) 这一横 算我一个'));
  assert.ok(texts.includes('(Count me in) 再添一横 也算我一个'));
  assert.ok(texts.includes('(归余于终 归余于终)'));
  assert.ok(texts.includes('归余——'));
  assert.ok(texts.includes('在'));
});

test('strips inline [bracket] cues from visible lyric text while keeping non-bracket text intact', () => {
  const parsed = parseLyrics('[whisper] 轻声唱完这一句 [fade out]');
  assert.equal(parsed[0].isDirective, false);
  assert.equal(getVisibleLyricLineText(parsed[0].tokens), '轻声唱完这一句 ');
  assert.equal(reconstructLyrics(parsed), '[whisper] 轻声唱完这一句 [fade out]');
});

test('formatRecognizedLyricsText cleans ASR noise, strips timestamps/tags, and splits long paragraphs', () => {
  assert.equal(formatRecognizedLyricsText('[[NO_LYRICS]]'), '');
  assert.equal(formatRecognizedLyricsText('   '), '');
  assert.equal(formatRecognizedLyricsText('[Instrumental]\n(music)'), '');

  const noisyAsr = [
    '```text',
    '[Intro]',
    '[00:12.34] 主唱：夜风穿过空荡的街角',
    '- 霓虹在雨里轻轻摇晃',
    '(间奏)',
    '【副歌】',
    '我们继续唱着，直到天亮之前，把所有心事都唱完，不留一点遗憾。',
    '```',
  ].join('\n');

  const cleaned = formatRecognizedLyricsText(noisyAsr);
  assert.equal(
    cleaned,
    [
      '夜风穿过空荡的街角',
      '霓虹在雨里轻轻摇晃',
      '我们继续唱着，',
      '直到天亮之前，',
      '把所有心事都唱完，',
      '不留一点遗憾。',
    ].join('\n'),
  );
});

test('splitBilingualLyricLine and parseLyrics handle standard, single-lang, multi-separator, directive, and empty-translation lines', () => {
  // 1. Standard bilingual line
  assert.deepEqual(
    splitBilingualLyricLine('You left the porch light on again / 你又忘了关掉门廊的灯'),
    {
      originalText: 'You left the porch light on again',
      translation: '你又忘了关掉门廊的灯',
    },
  );

  // 2. Line without separator (including slash without spaces)
  assert.deepEqual(splitBilingualLyricLine('Plain monolingual line a/b'), {
    originalText: 'Plain monolingual line a/b',
  });

  // 3. Multiple separators: only split on first ' / ', keep remaining in translation
  assert.deepEqual(splitBilingualLyricLine('Part one / 第一段 / 补充说明'), {
    originalText: 'Part one',
    translation: '第一段 / 补充说明',
  });

  // 4. Empty translation
  assert.deepEqual(splitBilingualLyricLine('Hello world /   '), {
    originalText: 'Hello world',
    translation: undefined,
  });

  // 5. Full parseLyrics integration including directive lines & Gemini payload exclusion
  const raw = [
    '[Intro / Soft Piano]',
    'You left the porch light on again / 你又忘了关掉门廊的灯',
    'Single line without translation',
    'First part / 译文一 / 译文二',
    'Empty translation line / ',
  ].join('\n');

  const parsed = parseLyrics(raw);
  assert.equal(reconstructLyrics(parsed), raw);
  assert.equal(parsed.length, 5);

  // Directive line never splits
  assert.equal(parsed[0].isDirective, true);
  assert.equal(parsed[0].translation, undefined);

  // Bilingual line keeps both fields on same line object and tokenizes ONLY originalText
  assert.equal(parsed[1].originalText, 'You left the porch light on again');
  assert.equal(parsed[1].translation, '你又忘了关掉门廊的灯');
  assert.equal(getVisibleLyricLineText(parsed[1].tokens), 'You left the porch light on again');

  // Monolingual line
  assert.equal(parsed[2].originalText, 'Single line without translation');
  assert.equal(parsed[2].translation, undefined);

  // Multiple separators
  assert.equal(parsed[3].originalText, 'First part');
  assert.equal(parsed[3].translation, '译文一 / 译文二');
  assert.equal(getVisibleLyricLineText(parsed[3].tokens), 'First part');

  // Empty translation does not leak '/' into original tokens
  assert.equal(parsed[4].originalText, 'Empty translation line');
  assert.equal(parsed[4].translation, undefined);
  assert.equal(getVisibleLyricLineText(parsed[4].tokens), 'Empty translation line');

  // Gemini prompt payload contains ONLY original words/lines
  const promptPayload = buildIndexedLyricsPromptPayload(parsed);
  assert.equal(promptPayload.length, 4);
  for (const item of promptPayload) {
    assert.equal(item.text.includes('你又忘了'), false);
    assert.equal(item.text.includes('译文'), false);
    assert.equal(item.text.includes('/'), false);
  }
});

test('parses attached Keep_One_Chair_Beside_the_Door bilingual fixture cleanly', () => {
  const samplePath = path.resolve(
    process.cwd(),
    'test/fixtures/lyrics/Keep_One_Chair_Beside_the_Door_bilingual_lyrics_15854348.txt',
  );
  const raw = fs.readFileSync(samplePath, 'utf-8');
  const parsed = parseLyrics(raw);

  assert.equal(reconstructLyrics(parsed), raw);
  assert.equal(hasBilingualTranslations(parsed), true);
  assert.equal(resolveBilingualDisplayMode(undefined, parsed), 'bilingual');
  assert.equal(resolveBilingualDisplayMode('translation', parsed), 'translation');

  const firstSpoken = parsed.find((l) => !l.isBlank && !l.isDirective)!;
  assert.equal(firstSpoken.originalText, 'You left the porch light on again');
  assert.equal(firstSpoken.translation, '你又忘了关掉门廊的灯');

  // Monolingual lines automatically degrade to 'original'
  const mono = parseLyrics('只有单语歌词');
  assert.equal(hasBilingualTranslations(mono), false);
  assert.equal(resolveBilingualDisplayMode('bilingual', mono), 'original');
  assert.equal(resolveBilingualDisplayMode('translation', mono), 'original');
});

