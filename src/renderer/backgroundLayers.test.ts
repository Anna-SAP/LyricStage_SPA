import test from 'node:test';
import assert from 'node:assert/strict';
import { getCarouselSlideState } from '../core/backgroundCarousel';
import { computeContainRect, CONTAIN_SOLID_COLOR, resolveImageFraming } from '../core/backgroundFraming';
import type { BackgroundImageItem } from '../types/lyricVideo';
import { drawImageBackground } from './lyricVideoRenderer';

type Call = [string, ...unknown[]];

/** 只记录背景绘制用到的 Canvas 调用（含当时的 alpha / filter / fillStyle） */
function createRecordingContext() {
  const calls: Call[] = [];
  const state = { globalAlpha: 1, filter: 'none', fillStyle: '#000' as unknown };
  const stack: Array<typeof state> = [];
  const ctx = {
    get globalAlpha() { return state.globalAlpha; },
    set globalAlpha(v: number) { state.globalAlpha = v; },
    get filter() { return state.filter; },
    set filter(v: string) { state.filter = v; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v: unknown) { state.fillStyle = v; },
    save() { stack.push({ ...state }); calls.push(['save']); },
    restore() { Object.assign(state, stack.pop()); calls.push(['restore']); },
    beginPath() { calls.push(['beginPath']); },
    rect(...a: number[]) { calls.push(['rect', ...a]); },
    clip() { calls.push(['clip']); },
    fillRect(...a: number[]) { calls.push(['fillRect', String(state.fillStyle), state.globalAlpha, ...a]); },
    drawImage(img: unknown, ...a: number[]) {
      calls.push(['drawImage', img, state.globalAlpha, state.filter, ...a]);
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

function fakeImage(name: string, w: number, h: number) {
  return { name, naturalWidth: w, naturalHeight: h, complete: true } as unknown as CanvasImageSource;
}

function roundCalls(calls: Call[]): Call[] {
  return calls.map((c) => c.map((v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v)) as Call);
}

const IMAGES = [fakeImage('wide', 1600, 900), fakeImage('tall', 900, 1600), fakeImage('square', 1200, 1200)];
const FRAMES: Array<[number, number]> = [[1280, 720], [720, 1280]];

// ---- 迁移基线（7f714ad）原版背景绘制，逐字保留作为“旧数据画面不变”的对照 ----
function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function getSourceImageDimensions(img: CanvasImageSource): { w: number; h: number } {
  if ('naturalWidth' in img && typeof img.naturalWidth === 'number' && img.naturalWidth > 0) {
    return { w: img.naturalWidth, h: img.naturalHeight };
  }
  if ('videoWidth' in img && typeof img.videoWidth === 'number' && img.videoWidth > 0) {
    return { w: img.videoWidth, h: img.videoHeight };
  }
  const w = typeof (img as { width?: number }).width === 'number' ? (img as { width: number }).width : 1280;
  const h = typeof (img as { height?: number }).height === 'number' ? (img as { height: number }).height : 720;
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

function drawCoverImageLayer(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  img: CanvasImageSource,
  blurPx: number,
  opts?: { offsetX?: number; scale?: number; alpha?: number },
) {
  const { w: imgW, h: imgH } = getSourceImageDimensions(img);
  const extraScale = opts?.scale ?? 1;
  const baseScale = Math.max(width / imgW, height / imgH) * extraScale;
  const pad = blurPx > 0 ? blurPx * 2.2 : 0;
  const drawW = imgW * baseScale + pad * 2;
  const drawH = imgH * baseScale + pad * 2;
  const drawX = (width - drawW) / 2 + (opts?.offsetX ?? 0);
  const drawY = (height - drawH) / 2;

  ctx.save();
  if (typeof opts?.alpha === 'number') {
    ctx.globalAlpha = clamp(opts.alpha, 0, 1);
  }
  if (blurPx > 0 && 'filter' in ctx) {
    ctx.filter = `blur(${blurPx}px)`;
  }
  ctx.drawImage(img, drawX, drawY, drawW, drawH);
  ctx.restore();
}

function originalDrawCoverImageBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  images: Array<CanvasImageSource | null>,
  currentTime: number,
  intervalSec: number | undefined,
  transitionSeed: number | undefined,
  scrimOpacity: number,
  blurPx: number,
) {
  ctx.fillStyle = '#09090B';
  ctx.fillRect(0, 0, width, height);

  if (images.length > 0) {
    const slideState = getCarouselSlideState({
      imageCount: images.length,
      currentTime,
      intervalSec,
      transitionSeed,
    });
    const fallbackImg = images.find((item): item is CanvasImageSource => Boolean(item)) ?? null;
    const currentImg = images[slideState.currentIndex] ?? fallbackImg;
    const nextImg = images[slideState.nextIndex] ?? currentImg;

    if (!slideState.isTransitioning || !currentImg || !nextImg || currentImg === nextImg) {
      if (currentImg) {
        drawCoverImageLayer(ctx, width, height, currentImg, blurPx);
      }
    } else {
      const p = slideState.easedProgress;
      switch (slideState.transitionType) {
        case 'slide_left': {
          const splitX = width * (1 - p);
          drawCoverImageLayer(ctx, width, height, currentImg, blurPx, {
            offsetX: -width * p,
          });
          ctx.save();
          ctx.beginPath();
          ctx.rect(splitX, 0, width - splitX, height);
          ctx.clip();
          drawCoverImageLayer(ctx, width, height, nextImg, blurPx, {
            offsetX: width * (1 - p),
          });
          ctx.restore();
          break;
        }
        case 'push_zoom': {
          drawCoverImageLayer(ctx, width, height, currentImg, blurPx, {
            scale: 1 + 0.14 * p,
          });
          drawCoverImageLayer(ctx, width, height, nextImg, blurPx, {
            scale: 1.1 - 0.1 * p,
            alpha: p,
          });
          break;
        }
        case 'center_split': {
          drawCoverImageLayer(ctx, width, height, nextImg, blurPx, {
            scale: 1.06 - 0.06 * p,
          });
          const halfW = width / 2;
          const gapHalf = halfW * p;
          const curtainW = Math.max(0, halfW - gapHalf);
          if (curtainW > 0.5) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, curtainW, height);
            ctx.clip();
            drawCoverImageLayer(ctx, width, height, currentImg, blurPx, {
              offsetX: -gapHalf,
            });
            ctx.restore();

            ctx.save();
            ctx.beginPath();
            ctx.rect(halfW + gapHalf, 0, curtainW, height);
            ctx.clip();
            drawCoverImageLayer(ctx, width, height, currentImg, blurPx, {
              offsetX: gapHalf,
            });
            ctx.restore();
          }
          break;
        }
        case 'crossfade':
        default: {
          drawCoverImageLayer(ctx, width, height, currentImg, blurPx);
          drawCoverImageLayer(ctx, width, height, nextImg, blurPx, { alpha: p });
          break;
        }
      }
    }
  }

  const alpha = clamp(scrimOpacity, 0, 0.9);
  if (alpha > 0.005) {
    ctx.fillStyle = `rgba(8, 8, 12, ${alpha})`;
    ctx.fillRect(0, 0, width, height);
  }
}

test('legacy images (no focus / fit) draw exactly like the baseline renderer in every transition', () => {
  const legacyFramings = IMAGES.map(() => resolveImageFraming(undefined));
  const seen = new Set<string>();
  for (const [W, H] of FRAMES) {
    for (const blurPx of [0, 6]) {
      for (const seed of [1, 7, 12345]) {
        for (let t = 0; t <= 36; t += 0.05) {
          const a = createRecordingContext();
          const b = createRecordingContext();
          originalDrawCoverImageBackground(b.ctx, W, H, IMAGES, t, 3, seed, 0.48, blurPx);
          drawImageBackground(a.ctx, W, H, IMAGES, legacyFramings, t, 3, seed, 0.48, blurPx);
          assert.deepEqual(roundCalls(a.calls), roundCalls(b.calls), `W=${W} t=${t.toFixed(2)} seed=${seed}`);
          const s = getCarouselSlideState({ imageCount: 3, currentTime: t, intervalSec: 3, transitionSeed: seed });
          if (s.isTransitioning) seen.add(s.transitionType);
        }
      }
    }
  }
  // 四种转场都被覆盖到
  assert.deepEqual([...seen].sort(), ['center_split', 'crossfade', 'push_zoom', 'slide_left']);
});

function imageDraws(calls: Call[]) {
  return calls
    .filter((c) => c[0] === 'drawImage')
    .map((c) => ({ img: c[1], x: c[4] as number, y: c[5] as number, w: c[6] as number, h: c[7] as number }));
}

test('focused cover layers never leave a gap, in static frames and during every transition', () => {
  const items: Array<Partial<BackgroundImageItem>> = [
    { focalX: 0, focalY: 0.5 },
    { focalX: 1, focalY: 0 },
    { focalX: 0.2, focalY: 1 },
  ];
  const framings = items.map((item) => resolveImageFraming(item));
  for (const [W, H] of FRAMES) {
    for (let t = 0; t <= 18; t += 0.05) {
      const s = getCarouselSlideState({ imageCount: 3, currentTime: t, intervalSec: 3, transitionSeed: 7 });
      const r = createRecordingContext();
      drawImageBackground(r.ctx, W, H, IMAGES, framings, t, 3, 7, 0.3, 0);
      const draws = imageDraws(r.calls);
      if (!s.isTransitioning) {
        assert.equal(draws.length, 1);
        const d = draws[0];
        assert.ok(d.x <= 1e-6 && d.y <= 1e-6 && d.x + d.w >= W - 1e-6 && d.y + d.h >= H - 1e-6, `static t=${t}`);
      } else if (s.transitionType === 'crossfade' || s.transitionType === 'push_zoom') {
        for (const d of draws) {
          assert.ok(d.x <= 1e-6 && d.y <= 1e-6 && d.x + d.w >= W - 1e-6 && d.y + d.h >= H - 1e-6, `${s.transitionType} t=${t}`);
        }
      }
    }
  }
});

test('an image keeps the same framing as current slide, next slide and in the static frame', () => {
  const framings = [
    resolveImageFraming({ focalX: 0.1 }),
    resolveImageFraming({ focalX: 0.9 }),
    resolveImageFraming({ focalX: 0.5 }),
  ];
  const [W, H] = [720, 1280];
  // 静止帧里 wide 图（第 0 张）的位置
  const still = createRecordingContext();
  drawImageBackground(still.ctx, W, H, IMAGES, framings, 0.5, 3, 7, 0, 0);
  const staticRect = imageDraws(still.calls)[0];
  // 找一个 crossfade 进入第 0 张的时刻：第 0 张作为 next 层，位置必须与静止帧相同
  let checked = 0;
  for (let t = 0; t <= 60 && checked < 2; t += 0.05) {
    const s = getCarouselSlideState({ imageCount: 3, currentTime: t, intervalSec: 3, transitionSeed: 7 });
    if (!s.isTransitioning || s.transitionType !== 'crossfade') continue;
    if (s.nextIndex !== 0 && s.currentIndex !== 0) continue;
    const r = createRecordingContext();
    drawImageBackground(r.ctx, W, H, IMAGES, framings, t, 3, 7, 0, 0);
    const layer = imageDraws(r.calls).find((d) => d.img === IMAGES[0]);
    assert.ok(layer);
    assert.deepEqual(layer, staticRect);
    checked += 1;
  }
  assert.ok(checked > 0, 'found a crossfade involving image 0');
});

test('contain_solid / contain_blur show the whole image with filled margins', () => {
  const [W, H] = [720, 1280];
  for (const fit of ['contain_solid', 'contain_blur'] as const) {
    const r = createRecordingContext();
    drawImageBackground(r.ctx, W, H, [IMAGES[0]], [resolveImageFraming({ fit })], 0, 3, 1, 0, 0);
    const draws = imageDraws(r.calls);
    const main = draws[draws.length - 1];
    const want = computeContainRect(1600, 900, W, H);
    assert.equal(main.img, IMAGES[0]);
    assert.deepEqual(
      [main.x, main.y, main.w, main.h].map((v) => Math.round(v * 1000) / 1000),
      [want.x, want.y, want.width, want.height].map((v) => Math.round(v * 1000) / 1000),
    );
    // 整个画面先被填满（Node 里没有 Canvas，模糊底图退化为纯色，浏览器里是模糊副本）
    const layerStart = r.calls.findIndex((c) => c[0] === 'save');
    const mainIndex = r.calls.findIndex((c) => c[0] === 'drawImage' && c[4] === main.x && c[5] === main.y);
    const layerCalls = r.calls.slice(layerStart, mainIndex);
    const fullFrameFills = layerCalls.filter((c) => c[0] === 'fillRect' && c[3] === 0 && c[5] === W && c[6] === H);
    if (fit === 'contain_solid') {
      assert.deepEqual(fullFrameFills.map((c) => c[1]), [CONTAIN_SOLID_COLOR]);
    } else {
      assert.deepEqual(fullFrameFills.map((c) => c[1]), [CONTAIN_SOLID_COLOR, 'rgba(9, 9, 11, 0.42)']);
    }
  }
});
