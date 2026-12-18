import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateSharePayload, utf8ByteLength } from './shareLimits';

test('utf8ByteLength matches Buffer.byteLength for ASCII, CJK and emoji', () => {
  for (const sample of ['abc', '门廊的灯', '🦋 LyricStage', '']) {
    assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, 'utf8'));
  }
});

test('estimateSharePayload counts carousel images (deduping the legacy cover field)', () => {
  const img1 = `data:image/jpeg;base64,${'A'.repeat(1000)}`;
  const img2 = `data:image/jpeg;base64,${'B'.repeat(2000)}`;
  const bg = {
    type: 'image',
    imageDataUrl: img1,
    images: [
      { id: '1', dataUrl: img1 },
      { id: '2', dataUrl: img2 },
    ],
  };
  const json = JSON.stringify({ customBackground: bg });
  const est = estimateSharePayload(json, bg);
  assert.equal(est.imageCount, 2);
  assert.equal(est.imageBytes, img1.length + img2.length);
  assert.equal(est.metaBytes, Buffer.byteLength(json));
});

test('estimateSharePayload handles theme / legacy single-image backgrounds', () => {
  assert.equal(estimateSharePayload('{}', { type: 'theme' }).imageCount, 0);
  assert.equal(estimateSharePayload('{}', null).imageCount, 0);
  assert.equal(estimateSharePayload('{}', { type: 'image', imageDataUrl: 'data:x' }).imageCount, 1);
});

// 故意失败：验证 CI 会变红并阻止部署（下一个提交即 revert）
test('deliberate failure to verify the pipeline turns red', () => {
  assert.equal(1 + 1, 3);
});
