import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  layoutLyricBlock,
  layoutTokensIntoRowsBalanced,
  type LyricTextMeasurer,
} from './lyricLineLayout';
import { parseLyrics, tokenizeLine } from './lyrics';
import type { AlignedToken } from '../types/lyricVideo';

function toAlignedTokens(text: string): AlignedToken[] {
  return tokenizeLine(text).map((t, idx) => ({
    ...t,
    start: idx * 0.3,
    end: (idx + 1) * 0.3,
  }));
}

// Monospace-like proportional measurer: Latin ~ 0.56 * fontSize, CJK ~ 1.0 * fontSize, spaces ~ 0.28 * fontSize
const mockMeasure: LyricTextMeasurer = (text, fontSize) => {
  let width = 0;
  for (const ch of Array.from(text)) {
    if (ch === ' ') {
      width += fontSize * 0.28;
    } else if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af，。；？！：、]/.test(ch)) {
      width += fontSize * 1.0;
    } else if (/[ilI.,'!]/.test(ch)) {
      width += fontSize * 0.34;
    } else if (/[mwMW]/.test(ch)) {
      width += fontSize * 0.78;
    } else {
      width += fontSize * 0.54;
    }
  }
  return width;
};

test('prevents single-word orphan on last row and preserves exact token sequence', () => {
  const line = 'A blue rim, chipped where you used to drink';
  const tokens = toAlignedTokens(line);
  const fontSize = 42;
  // Choose maxWidth so greedy layout would fit "A blue rim, chipped where you used to" and leave "drink" alone
  const prefixWidth = mockMeasure('A blue rim, chipped where you used to', fontSize);
  const maxWidth = prefixWidth + 4;

  const rows = layoutTokensIntoRowsBalanced(tokens, maxWidth, fontSize, mockMeasure);
  assert.equal(rows.length, 2);
  assert.ok(rows[1].tokens.length >= 2, `Last row must have >= 2 tokens, got: ${rows[1].tokens.map((t) => t.raw).join('')}`);
  assert.ok(rows[1].totalWidth >= maxWidth * 0.35, 'Last row width must be >= 35% of maxWidth');

  // Verify token order & count 100% preserved
  const flattened = rows.flatMap((r) => r.tokens);
  assert.deepEqual(
    flattened.map((t) => t.tokenIndex),
    tokens.map((t) => t.tokenIndex),
  );
  assert.equal(flattened.map((t) => t.raw).join(''), line);
});

test('prefers breaking after punctuation and avoids stranded prepositions/articles', () => {
  const line = "If the road brings me back late, don't make me wait";
  const tokens = toAlignedTokens(line);
  const fontSize = 42;
  const maxWidth = 700;

  const rows = layoutTokensIntoRowsBalanced(tokens, maxWidth, fontSize, mockMeasure);
  assert.equal(rows.length, 2);
  const row0Text = rows[0].tokens.map((t) => t.raw).join('').trim();
  assert.equal(row0Text.endsWith(','), true, `Expected break after comma, got row0: "${row0Text}"`);
});

test('micro-shrinks up to 85% to fit on single row when overflow <= 12%, wraps when > 12%', () => {
  const line = 'A blue rim, chipped where you used to drink';
  const tokens = toAlignedTokens(line);
  const baseFontSize = 42;
  const fullWidth = mockMeasure(line, baseFontSize);

  // 8% overflow -> micro-shrinks cleanly into 1 single row
  const tightMaxWidth = fullWidth / 1.08;
  const shrunkLayout = layoutLyricBlock({
    tokens,
    maxWidth: tightMaxWidth,
    baseFontSize,
    lineHeightMultiplier: 1.38,
    measureText: mockMeasure,
  });
  assert.equal(shrunkLayout.rows.length, 1);
  assert.ok(shrunkLayout.fontSize < baseFontSize);
  assert.ok(shrunkLayout.fontSize >= Math.round(baseFontSize * 0.85));
  assert.ok(shrunkLayout.rows[0].totalWidth <= tightMaxWidth);

  // 22% overflow (> 12%) -> does not shrink below limit, wraps into balanced rows at baseFontSize
  const narrowMaxWidth = fullWidth / 1.22;
  const wrappedLayout = layoutLyricBlock({
    tokens,
    maxWidth: narrowMaxWidth,
    baseFontSize,
    lineHeightMultiplier: 1.38,
    measureText: mockMeasure,
  });
  assert.equal(wrappedLayout.fontSize, baseFontSize);
  assert.equal(wrappedLayout.rows.length, 2);
  assert.ok(wrappedLayout.rows[1].tokens.length >= 2);
});

test('short lines never wrap and Chinese translation lines without spaces stay intact when fitting', () => {
  const shortTokens = toAlignedTokens("I won't ask for more");
  const shortLayout = layoutLyricBlock({
    tokens: shortTokens,
    maxWidth: 700,
    baseFontSize: 42,
    lineHeightMultiplier: 1.38,
    measureText: mockMeasure,
  });
  assert.equal(shortLayout.rows.length, 1);
  assert.equal(shortLayout.fontSize, 42);

  // Chinese translation without spaces
  const zhText = '蓝色的杯沿，你常喝的地方磕缺了一角';
  const zhTokens = toAlignedTokens(zhText);
  const zhFittingLayout = layoutLyricBlock({
    tokens: zhTokens,
    maxWidth: 620,
    baseFontSize: 24,
    lineHeightMultiplier: 1.34,
    measureText: mockMeasure,
  });
  assert.equal(zhFittingLayout.rows.length, 1);
  assert.equal(zhFittingLayout.rows[0].tokens.map((t) => t.raw).join(''), zhText);

  // Forced wrap on narrow portrait width breaks at comma without 1-char orphan
  const zhNarrowLayout = layoutLyricBlock({
    tokens: zhTokens,
    maxWidth: 300,
    baseFontSize: 24,
    lineHeightMultiplier: 1.34,
    measureText: mockMeasure,
  });
  assert.equal(zhNarrowLayout.rows.length, 2);
  assert.ok(zhNarrowLayout.rows[0].tokens.map((t) => t.raw).join('').endsWith('，'));
  assert.ok(zhNarrowLayout.rows[1].tokens.length >= 2);
});

test('all 58 lines of Keep One Chair Beside the Door have zero single-word orphans across top_right and 9:16', () => {
  const samplePath = path.resolve(
    process.cwd(),
    'test/fixtures/lyrics/Keep_One_Chair_Beside_the_Door_lyrics_0d1ef6d7.txt',
  );
  const raw = fs.readFileSync(samplePath, 'utf-8');
  const parsed = parseLyrics(raw).filter((l) => !l.isBlank && !l.isDirective);
  assert.equal(parsed.length, 58);

  const scenarios = [
    { name: 'top_right_16_9', maxWidth: 1280 * 0.56, fontSize: 42 },
    { name: 'center_16_9', maxWidth: 1280 * 0.76, fontSize: 52 },
    { name: 'top_right_9_16', maxWidth: 720 - 96, fontSize: 36 },
    { name: 'narrow_portrait_9_16', maxWidth: 720 * 0.65, fontSize: 44 },
  ];

  for (const sc of scenarios) {
    for (const line of parsed) {
      const tokens = line.tokens.map((t, i) => ({
        ...t,
        start: i * 0.2,
        end: (i + 1) * 0.2,
      }));
      const layout = layoutLyricBlock({
        tokens,
        maxWidth: sc.maxWidth,
        baseFontSize: sc.fontSize,
        lineHeightMultiplier: 1.38,
        measureText: mockMeasure,
      });
      if (layout.rows.length > 1 && tokens.length > 2) {
        const lastRow = layout.rows[layout.rows.length - 1];
        assert.ok(
          lastRow.tokens.length >= 2,
          `[${sc.name}] Line "${line.rawText}" left orphan "${lastRow.tokens.map((t) => t.raw).join('')}"`,
        );
      }
      assert.equal(
        layout.rows.flatMap((r) => r.tokens).map((t) => t.raw).join(''),
        line.rawText,
      );
    }
  }
});
