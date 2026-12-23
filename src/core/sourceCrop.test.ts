import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySourceCrop,
  drawSourceCrop,
  fitSourceCropToRatio,
  FULL_SOURCE_CROP,
  getDecodeLongSide,
  getEffectiveSourceCrop,
  getNormalizedCropRatio,
  MIN_SOURCE_CROP_SIZE,
  moveSourceCrop,
  readSourceCrop,
  resizeSourceCrop,
  type CropHandle,
} from './sourceCrop.ts';
import { getFramedImagePlacement, resolveImageFraming } from './backgroundFraming.ts';
import type { BackgroundVideoItem, SourceCropRect } from '../types/lyricVideo';

const close = (a: number, b: number, eps = 2e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

function assertInside(rect: SourceCropRect, note = '') {
  assert.ok(rect.x >= 0 && rect.y >= 0, `${note} ${JSON.stringify(rect)}`);
  assert.ok(rect.x + rect.width <= 1 + 1e-9 && rect.y + rect.height <= 1 + 1e-9, `${note} ${JSON.stringify(rect)}`);
  assert.ok(rect.width >= MIN_SOURCE_CROP_SIZE && rect.height >= MIN_SOURCE_CROP_SIZE, `${note} ${JSON.stringify(rect)}`);
}

test('reading a crop: missing or malformed = none; out-of-range values are pulled back inside', () => {
  for (const bad of [undefined, null, 'x', {}, { x: 0, y: 0, width: 1 }, { x: 0, y: 0, width: '1', height: 1 },
    { x: Number.NaN, y: 0, width: 0.5, height: 0.5 }, { x: 0, y: 0, width: 0, height: 0.5 }, { x: 0, y: 0, width: -1, height: 1 }]) {
    assert.equal(readSourceCrop(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(readSourceCrop({ x: 0.1, y: 0.2, width: 0.5, height: 0.6, extra: 1 }), { x: 0.1, y: 0.2, width: 0.5, height: 0.6 });
  assert.deepEqual(readSourceCrop({ x: 0.8, y: -3, width: 0.5, height: 9 }), { x: 0.5, y: 0, width: 0.5, height: 1 });
  assert.deepEqual(readSourceCrop({ x: 0.99, y: 0.5, width: 0.001, height: 0.5 }), { x: 0.9, y: 0.5, width: 0.1, height: 0.5 });
  // 框住整个画面 = 没有裁切：渲染与分享都按没有该字段处理
  assert.equal(getEffectiveSourceCrop(FULL_SOURCE_CROP), null);
  assert.deepEqual(getEffectiveSourceCrop({ x: 0, y: 0.1, width: 1, height: 0.9 }), { x: 0, y: 0.1, width: 1, height: 0.9 });
});

test('moving keeps the size and stops at the edges', () => {
  const rect = { x: 0.2, y: 0.2, width: 0.5, height: 0.4 };
  assert.deepEqual(moveSourceCrop(rect, 0.1, -0.1), { x: 0.3, y: 0.1, width: 0.5, height: 0.4 });
  assert.deepEqual(moveSourceCrop(rect, 5, 5), { x: 0.5, y: 0.6, width: 0.5, height: 0.4 });
  assert.deepEqual(moveSourceCrop(rect, -5, -5), { x: 0, y: 0, width: 0.5, height: 0.4 });
});

test('resizing by any handle keeps the opposite side fixed and never leaves the frame', () => {
  const rect = { x: 0.2, y: 0.3, width: 0.5, height: 0.4 };
  assert.deepEqual(resizeSourceCrop(rect, { x: 1, y: 1 }, 0.1, 0.1), { x: 0.2, y: 0.3, width: 0.6, height: 0.5 });
  assert.deepEqual(resizeSourceCrop(rect, { x: -1, y: -1 }, 0.1, 0.1), { x: 0.3, y: 0.4, width: 0.4, height: 0.3 });
  assert.deepEqual(resizeSourceCrop(rect, { x: 1, y: 0 }, 0.1, 0.9), { x: 0.2, y: 0.3, width: 0.6, height: 0.4 });
  assert.deepEqual(resizeSourceCrop(rect, { x: 1, y: 1 }, 9, 9), { x: 0.2, y: 0.3, width: 0.8, height: 0.7 });
  // 往里拖过头：停在最小尺寸，对边不动
  assert.deepEqual(resizeSourceCrop(rect, { x: -1, y: 0 }, 9, 0), { x: 0.6, y: 0.3, width: 0.1, height: 0.4 });

  const dirs = [-1, 0, 1] as const;
  for (const ratio of [null, 1, (9 / 16) / (16 / 9), (16 / 9) / (9 / 16)]) {
    for (const x of dirs) for (const y of dirs) {
      if (x === 0 && y === 0) continue;
      const handle: CropHandle = { x, y };
      for (const [dx, dy] of [[0.07, 0.02], [-0.3, 0.6], [2, 2], [-2, -2], [2, -2]]) {
        const next = resizeSourceCrop(rect, handle, dx, dy, ratio);
        assertInside(next, `ratio=${ratio} handle=${x},${y} d=${dx},${dy}`);
        if (ratio !== null) close(next.width / next.height / ratio, 1, 6e-3);
      }
    }
  }
});

test('with a locked ratio, a corner grows and shrinks from a single-axis drag too (arrow keys)', () => {
  const rect = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
  for (const [dx, dy] of [[0.05, 0], [0, 0.05]]) {
    assert.ok(resizeSourceCrop(rect, { x: 1, y: 1 }, dx, dy, 1).width > rect.width);
    assert.ok(resizeSourceCrop(rect, { x: 1, y: 1 }, -dx, -dy, 1).width < rect.width);
  }
});

test('drawing a new region works in every direction; a stray click draws nothing', () => {
  assert.equal(drawSourceCrop(0.5, 0.5, 0.505, 0.51), null);
  assert.deepEqual(drawSourceCrop(0.2, 0.3, 0.8, 0.9), { x: 0.2, y: 0.3, width: 0.6, height: 0.6 });
  assert.deepEqual(drawSourceCrop(0.8, 0.9, 0.2, 0.3), { x: 0.2, y: 0.3, width: 0.6, height: 0.6 });
  // 拖出画面外：夹到边缘
  assert.deepEqual(drawSourceCrop(0.4, 0.4, 3, -3), { x: 0.4, y: 0, width: 0.6, height: 0.4 });
  // 贴着边缘起手：框会往里让出最小尺寸
  assertInside(drawSourceCrop(0.99, 0.99, 1, 0.5)!);
  const locked = drawSourceCrop(0.1, 0.1, 0.7, 0.2, 1)!;
  assert.deepEqual(locked, { x: 0.1, y: 0.1, width: 0.6, height: 0.6 });
  assertInside(drawSourceCrop(0.98, 0.02, 1, 0.9, (9 / 16) / (16 / 9))!);
});

test('ratio lock: normalized ratio takes the source shape into account and stays inside the old region', () => {
  // 16:9 视频里框 16:9 = 归一化正方形；框 9:16 = 高 1、宽 0.316
  close(getNormalizedCropRatio(16 / 9, 1920, 1080)!, 1, 1e-9);
  assert.equal(getNormalizedCropRatio(16 / 9, 0, 1080), null);
  const portrait = getNormalizedCropRatio(9 / 16, 1920, 1080)!;
  const fitted = fitSourceCropToRatio({ ...FULL_SOURCE_CROP }, portrait);
  close(fitted.height, 1);
  close(fitted.width, 0.3164);
  close(fitted.x + fitted.width / 2, 0.5);
  const inner = { x: 0.1, y: 0.2, width: 0.6, height: 0.3 };
  const square = fitSourceCropToRatio(inner, 1);
  close(square.width, square.height);
  assert.ok(square.x >= inner.x - 1e-3 && square.x + square.width <= inner.x + inner.width + 1e-3);
  assert.equal(fitSourceCropToRatio(inner, null), inner);
});

test('changing the crop keeps the focal point on the same spot of the original picture', () => {
  const crop = { x: 0.2, y: 0.1, width: 0.5, height: 0.8 };
  // 主体在原画面 (0.3, 0.7)
  const cropped = applySourceCrop<Partial<BackgroundVideoItem>>({ focalX: 0.3, focalY: 0.7, fit: 'cover' }, crop);
  assert.deepEqual(cropped.crop, crop);
  close(cropped.focalX!, 0.2, 1e-9);
  close(cropped.focalY!, 0.75, 1e-9);
  assert.equal(cropped.fit, 'cover');
  // 换一个框、再恢复完整画面：仍然指着同一处
  const second = applySourceCrop(cropped, { x: 0, y: 0.5, width: 0.7, height: 0.5 });
  close(second.crop!.x + second.focalX! * second.crop!.width, 0.3, 1e-9);
  close(second.crop!.y + second.focalY! * second.crop!.height, 0.7, 1e-9);
  const restored = applySourceCrop(second, null);
  assert.equal('crop' in restored, false);
  close(restored.focalX!, 0.3, 1e-9);
  close(restored.focalY!, 0.7, 1e-9);
  // 主体被裁到框外：停在最近的边上
  assert.equal(applySourceCrop({ focalX: 0.1, focalY: 0.6 }, crop).focalX, 0);
  // 没调过焦点（缺省或居中）：保留区域居中
  assert.deepEqual(applySourceCrop({}, crop), { crop });
  assert.deepEqual(applySourceCrop({ focalX: 0.5, focalY: 0.5 }, crop), { focalX: 0.5, focalY: 0.5, crop });
});

test('export decoding: the kept region, not the whole frame, is what gets limited to the output size', () => {
  assert.equal(getDecodeLongSide(3840, 2160, null, 1280), 1280);
  // 4K 只留一半宽高：整帧按 2560 解，保留区域正好 1280
  assert.equal(getDecodeLongSide(3840, 2160, { x: 0, y: 0, width: 0.5, height: 0.5 }, 1280), 2560);
  // 横屏里框竖条：按它的高算
  close(getDecodeLongSide(1920, 1080, { x: 0, y: 0, width: 0.3, height: 1 }, 1280), (1920 * 1280) / 1080, 1e-6);
});

test('CSS placement (thumbnails, focus pad): cover fills the frame with the region, contain shows all of it', () => {
  const crop = { x: 0.1, y: 0.2, width: 0.6, height: 0.5 };
  const regionInFrame = (fit: 'cover' | 'contain_solid', fw: number, fh: number) => {
    const p = getFramedImagePlacement(1920, 1080, fw, fh, resolveImageFraming({ crop, fit }));
    // 整张图保持原比例
    close((p.width * fw) / (p.height * fh), 16 / 9, 1e-6);
    return { l: p.x + crop.x * p.width, t: p.y + crop.y * p.height, r: p.x + 0.7 * p.width, b: p.y + 0.7 * p.height };
  };
  for (const [fw, fh] of [[16, 9], [9, 16]]) {
    const cover = regionInFrame('cover', fw, fh);
    assert.ok(cover.l <= 1e-9 && cover.t <= 1e-9 && cover.r >= 1 - 1e-9 && cover.b >= 1 - 1e-9);
    const contain = regionInFrame('contain_solid', fw, fh);
    assert.ok(contain.l >= -1e-9 && contain.t >= -1e-9 && contain.r <= 1 + 1e-9 && contain.b <= 1 + 1e-9);
  }
});
