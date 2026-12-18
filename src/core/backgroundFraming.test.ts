import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampFocal,
  computeContainRect,
  computeCoverRect,
  CROP_WARNING_THRESHOLD,
  estimateCoverCropFraction,
  findHeavilyCroppedImages,
  getFrameSizeForAspect,
  getVisibleImageRegion,
  resolveImageFraming,
  updateBackgroundImageFraming,
} from './backgroundFraming.ts';
import { normalizeBackgroundImages } from './backgroundCarousel.ts';
import type { CustomBackground } from '../types/lyricVideo';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

/** 原版 drawCoverImageLayer 的居中 cover 公式（不含模糊外扩） */
function originalCenteredCover(imgW: number, imgH: number, w: number, h: number) {
  const s = Math.max(w / imgW, h / imgH);
  const dw = imgW * s;
  const dh = imgH * s;
  return { x: (w - dw) / 2, y: (h - dh) / 2, width: dw, height: dh };
}

function assertCovers(rect: { x: number; y: number; width: number; height: number }, w: number, h: number) {
  assert.ok(rect.x <= 1e-9, `left edge inside frame: x=${rect.x}`);
  assert.ok(rect.y <= 1e-9, `top edge inside frame: y=${rect.y}`);
  assert.ok(rect.x + rect.width >= w - 1e-9, 'right edge reaches frame');
  assert.ok(rect.y + rect.height >= h - 1e-9, 'bottom edge reaches frame');
}

test('cover with centered focus equals the original centered crop (legacy look unchanged)', () => {
  for (const [iw, ih] of [[1600, 900], [900, 1600], [1200, 1200], [4000, 1000]]) {
    for (const [w, h] of [[1280, 720], [720, 1280], [974, 548], [405, 720]]) {
      const got = computeCoverRect(iw, ih, w, h, 0.5, 0.5);
      const want = originalCenteredCover(iw, ih, w, h);
      close(got.x, want.x);
      close(got.y, want.y);
      close(got.width, want.width);
      close(got.height, want.height);
    }
  }
});

test('cover in 9:16: focus left / right moves the crop window and keeps the subject centered', () => {
  // 16:9 横图放进 9:16：宽度被放大到 2275.56，可见区域只占图片宽度 31.6%
  const { width: W, height: H } = getFrameSizeForAspect('9:16');
  const center = computeCoverRect(1600, 900, W, H, 0.5, 0.5);
  const left = computeCoverRect(1600, 900, W, H, 0.25, 0.5);
  const right = computeCoverRect(1600, 900, W, H, 0.75, 0.5);
  close(center.width, 1600 * (1280 / 900));
  assert.ok(left.x > center.x, 'focus left shifts the image right');
  assert.ok(right.x < center.x, 'focus right shifts the image left');
  // 焦点落在画面正中（未触边时）
  close(left.x + 0.25 * left.width, W / 2);
  close(right.x + 0.75 * right.width, W / 2);
  // 纵向无多余空间，y 恒为 0
  close(left.y, 0);
  for (const r of [center, left, right]) assertCovers(r, W, H);
  // 可见区域包含焦点
  const region = getVisibleImageRegion(1600, 900, W, H, 0.25, 0.5);
  assert.ok(region.x < 0.25 && region.x + region.width > 0.25);
  close(region.width, (W / H) / (1600 / 900));
});

test('cover clamps at the image edges for extreme focus (no empty band)', () => {
  const { width: W, height: H } = getFrameSizeForAspect('9:16');
  const farLeft = computeCoverRect(1600, 900, W, H, 0, 0.5);
  const farRight = computeCoverRect(1600, 900, W, H, 1, 0.5);
  close(farLeft.x, 0); // 图片左边贴住画面左边
  close(farRight.x + farRight.width, W); // 图片右边贴住画面右边
  for (const r of [farLeft, farRight]) assertCovers(r, W, H);

  // 竖图放进 16:9：极端上下焦点同样夹紧
  const top = computeCoverRect(900, 1600, 1280, 720, 0.5, 0);
  const bottom = computeCoverRect(900, 1600, 1280, 720, 0.5, 1);
  close(top.y, 0);
  close(bottom.y + bottom.height, 720);
  assertCovers(top, 1280, 720);
  assertCovers(bottom, 1280, 720);

  // 越界与非法焦点值被夹紧 / 回退
  assert.deepEqual(computeCoverRect(1600, 900, W, H, -3, 9), computeCoverRect(1600, 900, W, H, 0, 1));
  assert.deepEqual(
    computeCoverRect(1600, 900, W, H, Number.NaN, Number.NaN),
    computeCoverRect(1600, 900, W, H, 0.5, 0.5),
  );
  assert.equal(clampFocal('0.3'), 0.5);
  assert.equal(clampFocal(1.7), 1);
});

test('cover with extra transition zoom still honours focus and covers the frame', () => {
  const r = computeCoverRect(1600, 900, 720, 1280, 0, 0.5, 1.14);
  close(r.x, 0);
  assert.ok(r.height > 1280);
  assertCovers(r, 720, 1280);
});

test('contain fits the whole image, centered, with letterbox or pillarbox', () => {
  // 横图放进竖屏：宽度贴边，上下留空
  const a = computeContainRect(1600, 900, 720, 1280);
  close(a.width, 720);
  close(a.height, 405);
  close(a.x, 0);
  close(a.y, (1280 - 405) / 2);
  // 竖图放进横屏：高度贴边，左右留空
  const b = computeContainRect(900, 1600, 1280, 720);
  close(b.height, 720);
  close(b.width, 405);
  close(b.x, (1280 - 405) / 2);
  // 同比例：正好铺满
  const c = computeContainRect(1920, 1080, 1280, 720);
  assert.deepEqual(c, { x: 0, y: 0, width: 1280, height: 720 });
  // 转场缩放以画面中心为原点
  const d = computeContainRect(1920, 1080, 1280, 720, 1.1);
  close(d.x + d.width / 2, 640);
  close(d.width, 1408);
});

test('crop estimate and >40% warning list', () => {
  close(estimateCoverCropFraction(1600, 900, 720, 1280), 1 - (720 / 1280) / (1600 / 900));
  close(estimateCoverCropFraction(1920, 1080, 1280, 720), 0);
  close(estimateCoverCropFraction(1200, 1200, 720, 1280), 1 - 0.5625);
  assert.equal(CROP_WARNING_THRESHOLD, 0.4);

  const bg: CustomBackground = {
    type: 'image',
    imageDataUrl: 'data:a',
    images: [
      { id: 'land', dataUrl: 'data:a', fileName: 'land.jpg' },
      { id: 'portrait', dataUrl: 'data:b', fileName: 'portrait.jpg' },
      { id: 'blurred', dataUrl: 'data:c', fit: 'contain_blur' },
    ],
    scrimOpacity: 0.4,
    blurPx: 0,
  };
  const dims = [
    { width: 1600, height: 900 },
    { width: 900, height: 1600 },
    { width: 1600, height: 900 },
  ];
  const portrait = findHeavilyCroppedImages(bg, dims, '9:16');
  assert.deepEqual(portrait.map((x) => x.id), ['land']); // 竖图在 9:16 不裁，已是模糊填充的不提示
  assert.ok(portrait[0].cropFraction > 0.6);
  const landscape = findHeavilyCroppedImages(bg, dims, '16:9');
  assert.deepEqual(landscape.map((x) => x.id), ['portrait']);
  // 尚未加载尺寸的图片跳过
  assert.deepEqual(findHeavilyCroppedImages(bg, [null, null, null], '9:16'), []);
});

test('legacy data: missing focus / fit fields resolve to centered cover', () => {
  const legacy: CustomBackground = {
    type: 'image',
    imageDataUrl: 'data:legacy',
    fileName: 'old.jpg',
    scrimOpacity: 0.48,
    blurPx: 0,
  };
  const items = normalizeBackgroundImages(legacy);
  assert.equal(items.length, 1);
  assert.deepEqual(resolveImageFraming(items[0]), { focalX: 0.5, focalY: 0.5, fit: 'cover' });
  assert.deepEqual(resolveImageFraming(undefined), { focalX: 0.5, focalY: 0.5, fit: 'cover' });
  // 来自分享 JSON 的脏数据也安全
  assert.deepEqual(
    resolveImageFraming({ focalX: 'left' as unknown as number, focalY: 2, fit: 'stretch' as never }),
    { focalX: 0.5, focalY: 1, fit: 'cover' },
  );
});

test('updateBackgroundImageFraming expands legacy data and only touches the targeted images', () => {
  const legacy: CustomBackground = {
    type: 'image',
    imageDataUrl: 'data:legacy',
    fileName: 'old.jpg',
    intervalSec: 3,
    transitionSeed: 42,
    scrimOpacity: 0.48,
    blurPx: 2,
  };
  const next = updateBackgroundImageFraming(legacy, ['legacy-0'], { focalX: 0.2, fit: 'contain_blur' });
  assert.equal(next.type, 'image');
  if (next.type !== 'image') return;
  assert.equal(next.images?.length, 1);
  assert.equal(next.images?.[0].focalX, 0.2);
  assert.equal(next.images?.[0].focalY, undefined);
  assert.equal(next.images?.[0].fit, 'contain_blur');
  assert.equal(next.imageDataUrl, 'data:legacy');
  assert.equal(next.transitionSeed, 42);
  assert.equal(next.blurPx, 2);

  const multi: CustomBackground = {
    type: 'image',
    imageDataUrl: 'data:a',
    images: [
      { id: 'a', dataUrl: 'data:a' },
      { id: 'b', dataUrl: 'data:b' },
    ],
    scrimOpacity: 0.4,
    blurPx: 0,
  };
  const onlyB = updateBackgroundImageFraming(multi, ['b'], { fit: 'contain_solid', focalY: 7 });
  if (onlyB.type !== 'image') throw new Error('type');
  assert.equal(onlyB.images?.[0].fit, undefined);
  assert.equal(onlyB.images?.[1].fit, 'contain_solid');
  assert.equal(onlyB.images?.[1].focalY, 1);
  const all = updateBackgroundImageFraming(multi, 'all', { fit: 'contain_blur' });
  if (all.type !== 'image') throw new Error('type');
  assert.deepEqual(all.images?.map((i) => i.fit), ['contain_blur', 'contain_blur']);
  // 非图片背景原样返回
  const theme: CustomBackground = { type: 'theme' };
  assert.equal(updateBackgroundImageFraming(theme, 'all', { fit: 'contain_blur' }), theme);
});
