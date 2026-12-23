/**
 * 视频背景图层：预览、分享页、导出都调用同一个 renderLyricVideoFrame，这里直接对它做断言。
 * 关键约定：视频帧的裁切 / 留边与同尺寸、同构图设置的图片背景画在完全相同的位置。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeContainRect } from '../core/backgroundFraming';
import type { BackgroundFitMode, CustomBackground, LyricVideoProject, SourceCropRect } from '../types/lyricVideo';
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
  sources: {
    video?: CanvasImageSource | null;
    poster?: CanvasImageSource | null;
    cover?: CanvasImageSource | null;
    images?: CanvasImageSource[];
  },
  target: unknown,
  currentTime = 5,
) {
  const { ctx, draws } = createDrawRecordingContext();
  renderLyricVideoFrame({
    ctx,
    width: frame[0],
    height: frame[1],
    project,
    currentTime,
    audioEnergy: 0.3,
    peaks: [],
    backgroundImages: sources.images,
    backgroundImage: sources.poster,
    backgroundVideoFrame: sources.video,
    backgroundVideoCover: sources.cover,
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

// ---------------------------------------------------------------------------
// 封面：未播放（歌曲时间在开头）时背景画用户选定的那一帧
// ---------------------------------------------------------------------------

test('cover: drawn instead of the video frame only while the song has not started', () => {
  const project = buildProject(videoBackground());
  const video = fakeVideo();
  const poster = fakeImage('poster');
  const cover = fakeImage('cover');
  const sources = { video, poster, cover };

  // 停在开头：画封面，不画视频帧，也不画首帧兜底图
  assert.ok(drawsOf(project, [1280, 720], sources, cover, 0).length > 0);
  assert.equal(drawsOf(project, [1280, 720], sources, video, 0).length, 0);
  assert.equal(drawsOf(project, [1280, 720], sources, poster, 0).length, 0);

  // 导出：30 fps 时只有第 0 帧是封面，第 1 帧（1/30 秒）起就是视频画面
  assert.ok(drawsOf(project, [1280, 720], sources, cover, 0 / 30).length > 0);
  for (const t of [1 / 30, 2 / 30, 0.5, 5, 59.9]) {
    assert.equal(drawsOf(project, [1280, 720], sources, cover, t).length, 0, `t=${t}`);
    assert.ok(drawsOf(project, [1280, 720], sources, video, t).length > 0, `t=${t}`);
  }
});

test('cover: uses the same framing as the video frame (focus, fit, both aspects)', () => {
  const cover = fakeImage('cover');
  const video = fakeVideo();
  for (const fit of ['cover', 'contain_blur', 'contain_solid'] as const) {
    for (const frame of FRAMES) {
      const project = buildProject(videoBackground({ fit, focalX: 0.2, focalY: 0.7 }));
      const coverDraws = drawsOf(project, frame, { video, cover }, cover, 0);
      const videoDraws = drawsOf(project, frame, { video, cover }, video, 5);
      assert.ok(coverDraws.length > 0);
      // 主体画面（最后一次绘制）落在同一个位置：封面与随后的视频画面不会跳一下
      assert.deepEqual(coverDraws[coverDraws.length - 1], videoDraws[videoDraws.length - 1], `${fit} ${frame.join('x')}`);
    }
  }
});

test('cover: without one (or before it has loaded) the start looks exactly as before', () => {
  const project = buildProject(videoBackground());
  const video = fakeVideo();
  const poster = fakeImage('poster');
  const baseline = drawsOf(project, [1280, 720], { video, poster }, video, 0);
  assert.ok(baseline.length > 0);
  assert.deepEqual(drawsOf(project, [1280, 720], { video, poster, cover: null }, video, 0), baseline);
  const loading = { name: 'cover', naturalWidth: 0, naturalHeight: 0, complete: false } as unknown as CanvasImageSource;
  assert.deepEqual(drawsOf(project, [1280, 720], { video, poster, cover: loading }, video, 0), baseline);
  assert.equal(drawsOf(project, [1280, 720], { video, poster, cover: loading }, loading, 0).length, 0);

  // 封面只属于视频背景：图片背景不受这个参数影响
  const image = fakeImage('a');
  const cover = fakeImage('cover');
  const imageProject = buildProject(imageBackground());
  assert.equal(drawsOf(imageProject, [1280, 720], { images: [image], cover }, cover, 0).length, 0);
  assert.ok(drawsOf(imageProject, [1280, 720], { images: [image], cover }, image, 0).length > 0);
});

// ---------------------------------------------------------------------------
// 播放列表：渲染器按歌曲时间自己挑该画第几条（预览、分享页、导出因此一致）
// ---------------------------------------------------------------------------

/** 三条视频：4 秒 + 6 秒 + 5 秒，一遍 15 秒；各自的构图不同 */
function playlistBackground(): CustomBackground {
  return {
    type: 'video',
    videos: [
      { id: 'a', videoId: 'vid_a', duration: 4, width: VIDEO_W, height: VIDEO_H, focalX: 0, focalY: 0.5 },
      { id: 'b', videoId: 'vid_b', duration: 6, width: VIDEO_W, height: VIDEO_H, fit: 'contain_solid' },
      { id: 'c', videoId: 'vid_c', duration: 5, width: VIDEO_W, height: VIDEO_H, focalX: 1, focalY: 0.5 },
    ],
    scrimOpacity: 0.48,
    blurPx: 0,
  };
}

function playlistDraws(
  time: number,
  frames: ReadonlyArray<CanvasImageSource | null | undefined>,
  posters: ReadonlyArray<CanvasImageSource | null | undefined> | undefined,
  target: unknown,
  frame: [number, number] = [720, 1280],
  cover?: CanvasImageSource | null,
) {
  const { ctx, draws } = createDrawRecordingContext();
  renderLyricVideoFrame({
    ctx,
    width: frame[0],
    height: frame[1],
    project: buildProject(playlistBackground()),
    currentTime: time,
    audioEnergy: 0.3,
    peaks: [],
    backgroundVideoFrames: frames,
    backgroundVideoPosters: posters,
    backgroundVideoCover: cover,
  });
  return draws.filter((d) => d.source === target).map((d) => d.args);
}

test('playlist: the item on screen follows the song time, with a hard cut between items', () => {
  const frames = [fakeVideo(), fakeVideo(), fakeVideo()];
  // 每个时刻只画该播的那一条，另外两条一笔都不画（硬切，没有叠化）
  const expectIndex = (time: number, index: number) => {
    frames.forEach((source, i) => {
      const count = playlistDraws(time, frames, undefined, source).length;
      if (i === index) assert.ok(count > 0, `t=${time}: item ${i} is drawn`);
      else assert.equal(count, 0, `t=${time}: item ${i} is not drawn`);
    });
  };
  expectIndex(1, 0);
  expectIndex(3.99, 0);
  expectIndex(4, 1);
  expectIndex(9.99, 1);
  expectIndex(10, 2);
  expectIndex(14.9, 2);
  // 列表比歌曲短：整表循环，回到第一条
  expectIndex(15, 0);
  expectIndex(15 + 4.5, 1);
  expectIndex(45 + 12, 2);
});

test('playlist: each item is drawn with its own focus and fit', () => {
  const frames = [fakeVideo(), fakeVideo(), fakeVideo()];
  const [w, h] = [720, 1280];
  const [first] = playlistDraws(1, frames, undefined, frames[0]);
  const [second] = playlistDraws(5, frames, undefined, frames[1]);
  const [third] = playlistDraws(11, frames, undefined, frames[2]);
  // 第一条焦点在最左，第三条在最右，第二条完整显示（留边）
  assert.equal(first[0], 0);
  assert.equal(Math.round(third[0] + third[2]), w);
  const contain = computeContainRect(VIDEO_W, VIDEO_H, w, h);
  assert.deepEqual(second, [contain.x, contain.y, contain.width, contain.height].map((v) => Math.round(v * 1e4) / 1e4));

  // 与单条视频、同样构图时的位置逐项相同
  const single = fakeVideo();
  const [singleRect] = drawsOf(buildProject(videoBackground({ focalX: 0, focalY: 0.5 })), [w, h], { video: single }, single);
  assert.deepEqual(first, singleRect);
});

test('playlist: an item whose frame is not ready falls back to its own poster, never to a neighbour’s frame', () => {
  const posters = [fakeImage('poster-a'), fakeImage('poster-b'), fakeImage('poster-c')];
  const ready = fakeVideo();
  // 只有第一条有画面（当前条）；歌曲时间走到第二条时它还没解出来
  const frames = [ready, null, undefined];
  assert.equal(playlistDraws(5, frames, posters, ready).length, 0);
  assert.ok(playlistDraws(5, frames, posters, posters[1]).length > 0);
  assert.equal(playlistDraws(5, frames, posters, posters[0]).length, 0);
  // 还没解出画面的 <video>（readyState 0）同样用它自己的首帧图
  const loading = [null, fakeVideo(0), null];
  assert.ok(playlistDraws(5, loading, posters, posters[1]).length > 0);
  // 有画面之后用画面，不再画首帧图
  const live = [null, fakeVideo(), null];
  assert.ok(playlistDraws(5, live, posters, live[1]).length > 0);
  assert.equal(playlistDraws(5, live, posters, posters[1]).length, 0);
  // 什么都没有：只画底色，不报错
  assert.doesNotThrow(() => playlistDraws(5, [], [], null));
});

test('playlist: the cover belongs to the first item and shows only before the song starts', () => {
  const frames = [fakeVideo(), fakeVideo(), fakeVideo()];
  const cover = fakeImage('cover');
  const coverDraws = playlistDraws(0, frames, undefined, cover, [720, 1280], cover);
  assert.ok(coverDraws.length > 0);
  assert.equal(playlistDraws(0, frames, undefined, frames[0], [720, 1280], cover).length, 0);
  // 封面按第一条的构图画：与随后第一条的视频画面在同一个位置
  const firstDraws = playlistDraws(1, frames, undefined, frames[0], [720, 1280], cover);
  assert.deepEqual(coverDraws[coverDraws.length - 1], firstDraws[firstDraws.length - 1]);
  // 整表循环回到第一条时（歌曲时间早已过了开头）不再出现封面
  assert.equal(playlistDraws(15, frames, undefined, cover, [720, 1280], cover).length, 0);
  assert.ok(playlistDraws(15, frames, undefined, frames[0], [720, 1280], cover).length > 0);
});

test('playlist: a one-item list draws exactly what the old single-video data drew', () => {
  for (const frame of FRAMES) {
    for (const framing of [{}, { fit: 'contain_solid' as const }, { focalX: 0.2, focalY: 0.8 }]) {
      const video = fakeVideo();
      const legacy = drawsOf(buildProject(videoBackground(framing)), frame, { video }, video, 17.3);
      const listed = drawsOf(
        buildProject({
          type: 'video',
          videos: [{ id: 'only', videoId: 'vid_test', duration: 12, width: VIDEO_W, height: VIDEO_H, ...framing }],
          scrimOpacity: 0.48,
          blurPx: 0,
        }),
        frame,
        { video },
        video,
        17.3,
      );
      assert.ok(legacy.length > 0);
      assert.deepEqual(listed, legacy, `${frame.join('x')} ${JSON.stringify(framing)}`);
    }
  }
});

// ---------------------------------------------------------------------------
// 画面裁切：先从原画面取出框选的那一块，再按构图铺进画幅
// ---------------------------------------------------------------------------

function croppedBackground(
  crop: SourceCropRect | undefined,
  patch: { fit?: BackgroundFitMode; focalX?: number; focalY?: number } = {},
  size: [number, number] = [VIDEO_W, VIDEO_H],
  blurPx = 0,
): CustomBackground {
  return {
    type: 'video',
    videos: [{ id: 'only', videoId: 'vid_test', duration: 12, width: size[0], height: size[1], crop, ...patch }],
    scrimOpacity: 0.48,
    blurPx,
  };
}

const CROP: SourceCropRect = { x: 0.1, y: 0.25, width: 0.6, height: 0.5 };
const CROP_PX = [CROP.x * VIDEO_W, CROP.y * VIDEO_H, CROP.width * VIDEO_W, CROP.height * VIDEO_H];

test('crop: only the kept region is sampled, and it is framed exactly like a video of that size', () => {
  // 对照：一条尺寸恰好等于保留区域、没有裁切的视频
  const region = { name: 'region', videoWidth: CROP_PX[2], videoHeight: CROP_PX[3], readyState: 4 } as unknown as CanvasImageSource;
  for (const frame of FRAMES) {
    for (const framing of [
      {},
      { focalX: 0, focalY: 1 },
      { focalX: 0.85, focalY: 0.3 },
      { fit: 'contain_solid' as const },
      { fit: 'contain_blur' as const, focalX: 0.2 },
    ]) {
      for (const blurPx of [0, 6]) {
        const note = `${frame.join('x')} ${JSON.stringify(framing)} blur=${blurPx}`;
        const video = fakeVideo();
        const cropped = drawsOf(buildProject(croppedBackground(CROP, framing, undefined, blurPx)), frame, { video }, video);
        const expected = drawsOf(
          buildProject(croppedBackground(undefined, framing, [CROP_PX[2], CROP_PX[3]], blurPx)),
          frame,
          { video: region },
          region,
        );
        assert.ok(cropped.length > 0, note);
        for (const args of cropped) {
          assert.equal(args.length, 8, `${note}: must name the source region`);
          assert.deepEqual(args.slice(0, 4), CROP_PX, note);
        }
        assert.deepEqual(cropped.map((args) => args.slice(4)), expected, note);
      }
    }
  }
});

test('crop: cover mode fills both aspects with the kept region, leaving no gap', () => {
  for (const [w, h] of FRAMES) {
    const video = fakeVideo();
    const [[, , , , x, y, dw, dh]] = drawsOf(buildProject(croppedBackground(CROP)), [w, h], { video }, video);
    assert.ok(x <= 1e-6 && y <= 1e-6 && x + dw >= w - 1e-6 && y + dh >= h - 1e-6);
  }
});

test('crop: the cover frame and the poster are cropped the same way, whatever their pixel size', () => {
  const project = buildProject(croppedBackground(CROP));
  const small = { name: 'small', naturalWidth: 640, naturalHeight: 360, complete: true } as unknown as CanvasImageSource;
  const video = fakeVideo();
  const [live] = drawsOf(project, [720, 1280], { video }, video);
  for (const [sources, time] of [[{ video, cover: small }, 0], [{ video: null, poster: small }, 5]] as const) {
    const [draw] = drawsOf(project, [720, 1280], sources, small, time);
    assert.deepEqual(draw.slice(0, 4), [64, 90, 384, 180]);
    assert.deepEqual(draw.slice(4), live.slice(4), 'no jump between cover / poster and the live frame');
  }
});

test('crop: the blurred margins are made from the kept region only, and follow a changed crop', () => {
  const backdropDraws: DrawCall[] = [];
  const scope = globalThis as { OffscreenCanvas?: unknown };
  const original = scope.OffscreenCanvas;
  scope.OffscreenCanvas = class {
    constructor(public width: number, public height: number) {}
    getContext() {
      return { filter: 'none', drawImage: (source: unknown, ...args: number[]) => backdropDraws.push({ source, args }) };
    }
  };
  try {
    // 首帧小图（静态画面）的底图按图缓存：换了裁切必须重新生成，没换就不重做
    const poster = fakeImage('poster');
    const sample = (crop: SourceCropRect | undefined) => {
      backdropDraws.length = 0;
      drawsOf(buildProject(croppedBackground(crop, { fit: 'contain_blur' })), [720, 1280], { poster }, poster);
      return backdropDraws.map((d) => d.args.map((v) => Math.round(v * 1e4) / 1e4));
    };
    const first = sample(CROP);
    assert.equal(first.length, 1);
    assert.deepEqual(first[0].slice(0, 4), CROP_PX);
    assert.equal(sample(CROP).length, 0, 'cached');
    const moved = sample({ ...CROP, x: 0.4 });
    assert.equal(moved[0][0], 0.4 * VIDEO_W);
    assert.equal(sample(undefined)[0].length, 4, 'no crop: the whole picture, as before');
    // 视频帧（逐帧变化）同样只取保留区域
    const video = fakeVideo();
    backdropDraws.length = 0;
    drawsOf(buildProject(croppedBackground(CROP, { fit: 'contain_blur' })), [720, 1280], { video }, video);
    assert.deepEqual(backdropDraws[0].args.slice(0, 4), CROP_PX);
  } finally {
    scope.OffscreenCanvas = original;
  }
});

test('crop: missing, invalid or whole-picture crops draw exactly what was drawn before', () => {
  for (const frame of FRAMES) {
    const video = fakeVideo();
    const baseline = drawsOf(buildProject(videoBackground()), frame, { video }, video);
    for (const crop of [undefined, { x: 0, y: 0, width: 1, height: 1 }, { x: 'a' } as unknown as SourceCropRect]) {
      assert.deepEqual(drawsOf(buildProject(croppedBackground(crop)), frame, { video }, video), baseline);
    }
  }
});

test('crop: in a playlist each video keeps its own region', () => {
  const frames = [fakeVideo(), fakeVideo()];
  const background: CustomBackground = {
    type: 'video',
    videos: [
      { id: 'a', duration: 4, width: VIDEO_W, height: VIDEO_H, crop: CROP },
      { id: 'b', duration: 6, width: VIDEO_W, height: VIDEO_H },
    ],
    scrimOpacity: 0.48,
    blurPx: 0,
  };
  const argsAt = (time: number, index: number) => {
    const { ctx, draws } = createDrawRecordingContext();
    renderLyricVideoFrame({
      ctx, width: 1280, height: 720, project: buildProject(background), currentTime: time, audioEnergy: 0, peaks: [], backgroundVideoFrames: frames,
    });
    return draws.filter((d) => d.source === frames[index])[0].args;
  };
  assert.deepEqual(argsAt(1, 0).slice(0, 4), CROP_PX);
  assert.equal(argsAt(5, 1).length, 4);
});
