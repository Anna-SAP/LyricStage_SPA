/**
 * 视频背景图层：预览、分享页、导出都调用同一个 renderLyricVideoFrame，这里直接对它做断言。
 * 关键约定：视频帧的裁切 / 留边与同尺寸、同构图设置的图片背景画在完全相同的位置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeContainRect } from '../core/backgroundFraming';
import type { BackgroundFitMode, CustomBackground, LyricVideoProject } from '../types/lyricVideo';
import { renderLyricVideoFrame } from './lyricVideoRenderer';

interface DrawCall {
  source: unknown;
  args: number[];
}

/** 只记录 drawImage 的假 Canvas：其余调用一律空实现。 */
function createDrawRecordingContext() {
  const draws: DrawCall[] = [];
  const state: Record<string, unknown> = { font: '10px sans-serif', globalAlpha: 1, fillStyle: '#000' };
  const stack: Array<Record<string, unknown>> = [];
  const gradient = { addColorStop() {} };
  const methods: Record<string, (...args: never[]) => unknown> = {
    save: () => {
      stack.push({ ...state });
    },
    restore: () => {
      const prev = stack.pop();
      if (prev) Object.assign(state, prev);
    },
    measureText: (text: string) => ({ width: [...String(text)].length * 10 }),
    drawImage: (source: unknown, ...args: number[]) => {
      draws.push({ source, args: args.map((v) => Math.round(v * 1e4) / 1e4) });
    },
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
    createPattern: () => null,
  };
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in methods) return methods[prop];
      if (prop in target) return target[prop];
      return () => undefined;
    },
    set(target, prop: string, value) {
      target[prop] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, draws };
}

const VIDEO_W = 1920;
const VIDEO_H = 1080;

function fakeVideo(readyState = 4) {
  return { name: 'video', videoWidth: VIDEO_W, videoHeight: VIDEO_H, readyState } as unknown as CanvasImageSource;
}

function fakeImage(name: string) {
  return { name, naturalWidth: VIDEO_W, naturalHeight: VIDEO_H, complete: true } as unknown as CanvasImageSource;
}

function buildProject(customBackground: CustomBackground): LyricVideoProject {
  return {
    title: 'Video Background',
    rawLyrics: '',
    duration: 60,
    lines: [],
    analysis: {
      directionId: 'nocturne_editorial',
      moodLabelZh: '',
      visualRationaleZh: '',
      bpmEstimate: 100,
      genreFeelZh: '',
      songTitleGuess: 'Video Background',
    },
    timingOffset: 0,
    lyricPosition: 'center',
    customBackground,
    createdAt: '2026-12-21T00:00:00.000Z',
  };
}

function videoBackground(patch: { fit?: BackgroundFitMode; focalX?: number; focalY?: number } = {}): CustomBackground {
  return {
    type: 'video',
    videoId: 'vid_test',
    duration: 12,
    width: VIDEO_W,
    height: VIDEO_H,
    scrimOpacity: 0.48,
    // 关掉模糊：对照的是裁切位置，避免把 ctx.filter 的差异混进来
    blurPx: 0,
    ...patch,
  };
}

function imageBackground(patch: { fit?: BackgroundFitMode; focalX?: number; focalY?: number } = {}): CustomBackground {
  return {
    type: 'image',
    imageDataUrl: 'data:image/png;base64,AA==',
    images: [{ id: 'a', dataUrl: 'data:image/png;base64,AA==', ...patch }],
    scrimOpacity: 0.48,
    blurPx: 0,
  };
}

function drawsOf(
  project: LyricVideoProject,
  frame: [number, number],
  sources: { video?: CanvasImageSource | null; poster?: CanvasImageSource | null; images?: CanvasImageSource[] },
  target: unknown,
) {
  const { ctx, draws } = createDrawRecordingContext();
  renderLyricVideoFrame({
    ctx,
    width: frame[0],
    height: frame[1],
    project,
    currentTime: 5,
    audioEnergy: 0.3,
    peaks: [],
    backgroundImages: sources.images,
    backgroundImage: sources.poster,
    backgroundVideoFrame: sources.video,
  });
  return draws.filter((d) => d.source === target).map((d) => d.args);
}

const FRAMES: Array<[number, number]> = [
  [1280, 720],
  [720, 1280],
];

test('a video frame is cropped exactly like an image with the same size, focus and fit', () => {
  const cases: Array<{ fit?: BackgroundFitMode; focalX?: number; focalY?: number }> = [
    {},
    { fit: 'cover', focalX: 0.2, focalY: 0.5 },
    { fit: 'cover', focalX: 0.85, focalY: 0.3 },
    { fit: 'contain_solid' },
  ];
  for (const frame of FRAMES) {
    for (const framing of cases) {
      const video = fakeVideo();
      const image = fakeImage('image');
      const videoDraws = drawsOf(buildProject(videoBackground(framing)), frame, { video }, video);
      const imageDraws = drawsOf(buildProject(imageBackground(framing)), frame, { images: [image] }, image);
      assert.ok(videoDraws.length > 0, `video frame must be drawn (${frame.join('x')}, ${JSON.stringify(framing)})`);
      assert.deepEqual(videoDraws, imageDraws, `${frame.join('x')} ${JSON.stringify(framing)}`);
    }
  }
});

test('cover in a 9:16 frame fills the whole frame and follows the focal point', () => {
  const [w, h] = [720, 1280];
  const left = fakeVideo();
  const right = fakeVideo();
  const [leftRect] = drawsOf(buildProject(videoBackground({ focalX: 0, focalY: 0.5 })), [w, h], { video: left }, left);
  const [rightRect] = drawsOf(buildProject(videoBackground({ focalX: 1, focalY: 0.5 })), [w, h], { video: right }, right);
  for (const [x, y, dw, dh] of [leftRect, rightRect]) {
    assert.ok(x <= 0 && y <= 0 && x + dw >= w && y + dh >= h, 'no gap at any edge');
  }
  // 焦点在最左：画面左边缘贴齐；焦点在最右：右边缘贴齐
  assert.equal(leftRect[0], 0);
  assert.equal(Math.round(rightRect[0] + rightRect[2]), w);
});

test('contain_solid shows the whole video frame inside the 9:16 frame', () => {
  const [w, h] = [720, 1280];
  const video = fakeVideo();
  const [rect] = drawsOf(buildProject(videoBackground({ fit: 'contain_solid' })), [w, h], { video }, video);
  const expected = computeContainRect(VIDEO_W, VIDEO_H, w, h);
  assert.deepEqual(rect, [expected.x, expected.y, expected.width, expected.height].map((v) => Math.round(v * 1e4) / 1e4));
});

test('the poster stands in until the video has a decoded frame, then the live frame replaces it', () => {
  const poster = fakeImage('poster');
  const project = buildProject(videoBackground());

  const notReady = fakeVideo(0);
  assert.equal(drawsOf(project, [1280, 720], { video: notReady, poster }, notReady).length, 0);
  assert.ok(drawsOf(project, [1280, 720], { video: notReady, poster }, poster).length > 0);
  assert.ok(drawsOf(project, [1280, 720], { video: null, poster }, poster).length > 0);

  const ready = fakeVideo();
  assert.ok(drawsOf(project, [1280, 720], { video: ready, poster }, ready).length > 0);
  assert.equal(drawsOf(project, [1280, 720], { video: ready, poster }, poster).length, 0);
});

test('a video background without any frame yet still renders (dark base, no throw)', () => {
  const { ctx, draws } = createDrawRecordingContext();
  assert.doesNotThrow(() =>
    renderLyricVideoFrame({
      ctx,
      width: 720,
      height: 1280,
      project: buildProject(videoBackground({ fit: 'contain_blur' })),
      currentTime: 0,
      audioEnergy: 0,
      peaks: [],
    }),
  );
  assert.equal(draws.length, 0);
});
