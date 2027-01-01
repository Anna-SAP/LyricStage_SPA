import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectAlignStream,
  countStartedLines,
  estimateAlignFraction,
  type AlignStreamChunk,
} from './alignStream.ts';

const line = (i: number) => ({ lineIndex: i, start: i * 2, end: i * 2 + 1.5, energyLevel: 0.5, tokenStarts: [i * 2, i * 2 + 0.5] });
const answer = (lines: number) =>
  JSON.stringify({ analysis: { directionId: 'velvet_cinema', moodLabelZh: '午夜倾诉' }, lines: Array.from({ length: lines }, (_, i) => line(i)) });
const textChunk = (text: string, extra: Partial<AlignStreamChunk> = {}): AlignStreamChunk => ({
  candidates: [{ content: { parts: [{ text }] } }],
  ...extra,
});

async function* streamOf(chunks: AlignStreamChunk[], failAfter?: number) {
  for (const [i, chunk] of chunks.entries()) {
    if (failAfter === i) throw Object.assign(new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}'), { status: 503 });
    yield chunk;
  }
}

/** 把一段文本按固定长度切开，模拟模型一点一点地返回 */
const pieces = (text: string, size: number) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

test('progress is the share of lines the model has finished writing', () => {
  const full = answer(10);
  assert.equal(countStartedLines(full), 10);
  assert.equal(countStartedLines(''), 0);
  // 只有歌曲分析、一句都还没出现：量不出来
  assert.equal(estimateAlignFraction(full.slice(0, full.indexOf('"lines"')), 10), null);
  // 正在写的那一句不算完成
  const threeStarted = full.slice(0, full.indexOf('"lineIndex":2') + 14);
  assert.equal(estimateAlignFraction(threeStarted, 10), 0.2);
  // 全部写完也不到 1：结果还没解析、没交回去
  assert.equal(estimateAlignFraction(full, 10), 0.9);
  assert.equal(estimateAlignFraction(answer(30), 10), 0.99, '模型多写了也不超过上限');
  assert.equal(estimateAlignFraction(full, 0), null);
  assert.equal(estimateAlignFraction(full, Number.NaN), null);
});

test('the stream is put back together exactly, and progress only grows', async () => {
  const full = answer(40);
  for (const size of [1, 7, 64, 100_000]) {
    const reported: number[] = [];
    const chunks = pieces(full, size).map((text) => textChunk(text));
    chunks.push({ usageMetadata: { totalTokenCount: 1234 } });
    const result = await collectAlignStream(streamOf(chunks), 40, (f) => reported.push(f));
    assert.equal(result.text, full, `切成 ${size} 个字符一块`);
    assert.deepEqual(JSON.parse(result.text).lines.length, 40);
    assert.equal(result.usageMetadata?.totalTokenCount, 1234);
    assert.ok(reported.every((f, i) => i === 0 || f > reported[i - 1]), '只在变大时通知');
    assert.ok(reported.every((f) => f >= 0 && f <= 0.99));
    assert.equal(reported.at(-1), 39 / 40);
    if (size <= 64) assert.ok(reported.length >= 30, '一句一句地前进');
  }
});

test('thinking parts and empty chunks are not part of the answer', async () => {
  const full = answer(2);
  const reported: number[] = [];
  const result = await collectAlignStream(
    streamOf([
      {},
      { candidates: [{ content: { parts: [{ text: '先听一遍 "lineIndex"', thought: true }] } }] },
      { candidates: [{ content: {} }] },
      textChunk(full.slice(0, 50)),
      { candidates: [{ content: { parts: [{ text: full.slice(50, 90) }, { text: full.slice(90) }] } }] },
    ]),
    2,
    (f) => reported.push(f),
  );
  assert.equal(result.text, full);
  // 前 50 个字符只有歌曲分析，没有句子：不通知
  assert.deepEqual(reported, [0.5]);
  assert.equal(result.usageMetadata, undefined);
});

test('an error in the middle of the stream is passed on as it is', async () => {
  const full = answer(6);
  const reported: number[] = [];
  await assert.rejects(
    collectAlignStream(streamOf(pieces(full, 40).map((t) => textChunk(t)), 3), 6, (f) => reported.push(f)),
    (err: Error & { status?: number }) => err.status === 503,
  );
  assert.ok(reported.length > 0 && reported.at(-1)! < 0.9);
});
