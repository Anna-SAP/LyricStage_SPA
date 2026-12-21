import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampAudioReductionPercent,
  clampVideoCoverTime,
  describeVideoAudio,
  formatVideoCoverTime,
  formatVideoDuration,
  getVideoCoverSize,
  isVideoCoverMoment,
  MAX_VIDEO_COVER_CHARS,
  readVideoCover,
  setVideoCover,
  VIDEO_COVER_CAPTURE_STEPS,
  VIDEO_COVER_HOLD_SEC,
  VIDEO_COVER_LONG_SIDE,
  getLoopedTimeDrift,
  getVideoAudioGain,
  getVideoCropWarning,
  mapSongTimeToVideoTime,
  mixLoopedOverlayAudio,
  resolveVideoAudioMode,
  sanitizeVideoBackgroundForShare,
  shouldResyncVideo,
  getVideoCatchUpRate,
  updateBackgroundVideoFraming,
} from './backgroundVideo.ts';
import { buildSharePayload } from './sharePayload.ts';
import type { BackgroundVideoSettings, LyricVideoProject } from '../types/lyricVideo';

const VIDEO: BackgroundVideoSettings = {
  type: 'video',
  videoId: 'vid_local_1',
  fileName: 'clip.mp4',
  mimeType: 'video/mp4',
  duration: 8,
  width: 1920,
  height: 1080,
  sizeBytes: 4_000_000,
  hasAudio: true,
  posterDataUrl: 'data:image/jpeg;base64,AAAA',
  audioMode: 'keep',
  audioReductionPercent: 40,
  focalX: 0.3,
  focalY: 0.6,
  fit: 'cover',
  scrimOpacity: 0.5,
  blurPx: 2,
};

test('audio mode defaults to mute; reduction is clamped to 0–100', () => {
  assert.equal(resolveVideoAudioMode(undefined), 'mute');
  assert.equal(resolveVideoAudioMode('keep'), 'keep');
  assert.equal(resolveVideoAudioMode('loud'), 'mute');
  assert.equal(clampAudioReductionPercent(undefined), 0);
  assert.equal(clampAudioReductionPercent(-5), 0);
  assert.equal(clampAudioReductionPercent(140), 100);
  assert.equal(clampAudioReductionPercent(33.4), 33);
  assert.equal(clampAudioReductionPercent(Number.NaN), 0);
});

test('gain: 0% keeps the original volume, 100% is silent, mute mode is always silent', () => {
  assert.equal(getVideoAudioGain({ audioMode: 'keep', audioReductionPercent: 0 }), 1);
  assert.equal(getVideoAudioGain({ audioMode: 'keep', audioReductionPercent: 100 }), 0);
  assert.ok(Math.abs(getVideoAudioGain({ audioMode: 'keep', audioReductionPercent: 40 }) - 0.6) < 1e-9);
  assert.equal(getVideoAudioGain({ audioMode: 'mute', audioReductionPercent: 0 }), 0);
  assert.equal(getVideoAudioGain({ audioReductionPercent: 0 }), 0, 'missing mode = mute');
  assert.equal(getVideoAudioGain({ audioMode: 'keep', audioReductionPercent: 0, hasAudio: false }), 0);
  assert.equal(getVideoAudioGain(null), 0);
});

test('song time maps onto the video by looping; the song decides the length', () => {
  assert.equal(mapSongTimeToVideoTime(0, 8), 0);
  assert.equal(mapSongTimeToVideoTime(3.5, 8), 3.5);
  assert.equal(mapSongTimeToVideoTime(8, 8), 0);
  assert.ok(Math.abs(mapSongTimeToVideoTime(19.25, 8) - 3.25) < 1e-9);
  // 视频比歌曲长：歌曲范围内原样使用，不循环
  assert.equal(mapSongTimeToVideoTime(120, 600), 120);
  assert.equal(mapSongTimeToVideoTime(-2, 8), 0);
  assert.equal(mapSongTimeToVideoTime(5, 0), 0);
  assert.equal(mapSongTimeToVideoTime(Number.NaN, 8), 0);
});

test('drift is measured around the loop seam, so a wrap is not treated as a jump', () => {
  assert.ok(Math.abs(getLoopedTimeDrift(0.05, 7.95, 8) - 0.1) < 1e-9);
  assert.ok(Math.abs(getLoopedTimeDrift(7.95, 0.05, 8) + 0.1) < 1e-9);
  assert.equal(shouldResyncVideo(0.05, 7.95, 8), false);
  assert.equal(shouldResyncVideo(2, 2.2, 8), false);
  assert.equal(shouldResyncVideo(2, 3, 8), true);
  assert.equal(shouldResyncVideo(2, 2.5, 0), true);
});

test('crop warning follows the image rule: cover only, per aspect, above the threshold', () => {
  // 16:9 视频放进 9:16 竖屏：裁掉约 68%
  const portrait = getVideoCropWarning(VIDEO, '9:16');
  assert.ok(portrait !== null && Math.abs(portrait - (1 - (9 / 16) / (16 / 9))) < 1e-6);
  assert.equal(getVideoCropWarning(VIDEO, '16:9'), null);
  assert.equal(getVideoCropWarning({ ...VIDEO, fit: 'contain_blur' }, '9:16'), null);
  assert.equal(getVideoCropWarning({ type: 'theme' }, '9:16'), null);
  assert.equal(getVideoCropWarning({ ...VIDEO, width: 0 }, '9:16'), null);
});

test('framing updates clamp the focal point and ignore unknown fit modes', () => {
  const next = updateBackgroundVideoFraming(VIDEO, { focalX: 1.4, focalY: -1 });
  assert.equal(next.focalX, 1);
  assert.equal(next.focalY, 0);
  assert.equal(next.fit, 'cover');
  assert.equal(next.audioMode, 'keep');
  assert.equal(updateBackgroundVideoFraming(VIDEO, { fit: 'contain_blur' }).fit, 'contain_blur');
  assert.equal(
    updateBackgroundVideoFraming(VIDEO, { fit: 'stretch' as never }).fit,
    'cover',
  );
  assert.notEqual(next, VIDEO);
});

test('share whitelist keeps the settings, drops the session handle and anything unknown', () => {
  const shared = sanitizeVideoBackgroundForShare({
    ...VIDEO,
    videoUrl: 'https://evil.example/x.mp4',
    extra: 'nope',
  });
  assert.ok(shared);
  assert.deepEqual(shared, {
    type: 'video',
    duration: 8,
    width: 1920,
    height: 1080,
    audioMode: 'keep',
    audioReductionPercent: 40,
    focalX: 0.3,
    focalY: 0.6,
    fit: 'cover',
    scrimOpacity: 0.5,
    blurPx: 2,
    fileName: 'clip.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 4_000_000,
    hasAudio: true,
    posterDataUrl: 'data:image/jpeg;base64,AAAA',
  });
  assert.equal('videoId' in shared, false);
});

test('share whitelist falls back to defaults for missing or invalid fields', () => {
  const shared = sanitizeVideoBackgroundForShare({
    type: 'video',
    duration: 'long',
    audioMode: 'both',
    audioReductionPercent: 250,
    fit: 'stretch',
    scrimOpacity: 9,
    blurPx: 99,
    posterDataUrl: 'javascript:alert(1)',
  });
  assert.deepEqual(shared, {
    type: 'video',
    duration: 0,
    width: 0,
    height: 0,
    audioMode: 'mute',
    audioReductionPercent: 100,
    focalX: 0.5,
    focalY: 0.5,
    fit: 'cover',
    scrimOpacity: 0.85,
    blurPx: 16,
  });
  assert.equal(sanitizeVideoBackgroundForShare({ type: 'image' }), null);
  assert.equal(sanitizeVideoBackgroundForShare(null), null);
  const huge = sanitizeVideoBackgroundForShare({
    ...VIDEO,
    posterDataUrl: `data:image/jpeg;base64,${'A'.repeat(500_000)}`,
  });
  assert.equal(huge?.posterDataUrl, undefined, 'oversized posters are not saved with the share');
});

test('share payload carries the sanitized video background and the uploaded video id', () => {
  const project: LyricVideoProject = {
    title: 'Song',
    rawLyrics: 'la',
    duration: 20,
    lines: [],
    analysis: {
      directionId: 'nocturne_editorial',
      moodLabelZh: '夜',
      visualRationaleZh: '',
      bpmEstimate: 90,
      genreFeelZh: '',
      songTitleGuess: 'Song',
    },
    timingOffset: 0,
    customBackground: VIDEO,
    createdAt: '2026-12-21T00:00:00.000Z',
  };
  const payload = buildSharePayload(
    project,
    { serverAudioId: 'aud123456', mimeType: 'audio/mp3' },
    { serverVideoId: 'vid123456' },
  );
  assert.equal(payload.customBackground.type, 'video');
  assert.equal('videoId' in payload.customBackground, false);
  assert.equal((payload as { serverVideoId?: string }).serverVideoId, 'vid123456');

  // 不是视频背景时不带 serverVideoId，其余背景原样
  const imagePayload = buildSharePayload(
    { ...project, customBackground: { type: 'solid', color: '#000000' } },
    { serverAudioId: 'aud123456', mimeType: 'audio/mp3' },
    { serverVideoId: 'vid123456' },
  );
  assert.deepEqual(imagePayload.customBackground, { type: 'solid', color: '#000000' });
  assert.equal('serverVideoId' in imagePayload, false);
});

test('mix: overlay loops at the video length, is scaled by the gain and padded with silence', () => {
  const song = [new Float32Array(10).fill(0.1)];
  const overlay = [Float32Array.from([0.5, -0.5, 0.25])];
  // 视频 4 个采样长、音轨只有 3 个：第 4 个采样按静音
  const mixed = mixLoopedOverlayAudio(song, overlay, 4, 0.5);
  const expected = [0.35, -0.15, 0.225, 0.1, 0.35, -0.15, 0.225, 0.1, 0.35, -0.15];
  assert.equal(mixed.length, 1);
  expected.forEach((v, i) => assert.ok(Math.abs(mixed[0][i] - v) < 1e-6, `sample ${i}`));
  // 输入不被改写
  assert.ok(Math.abs(song[0][0] - 0.1) < 1e-6);
});

test('mix: gain 0 (100% reduction or mute) returns the song untouched; sum is clamped', () => {
  const song = [Float32Array.from([0.9, -0.9]), Float32Array.from([0.2, 0.2])];
  const overlay = [Float32Array.from([0.8, -0.8])];
  const silent = mixLoopedOverlayAudio(song, overlay, 2, 0);
  assert.deepEqual(Array.from(silent[0]), Array.from(song[0]));
  const loud = mixLoopedOverlayAudio(song, overlay, 2, 1);
  assert.equal(loud[0][0], 1);
  assert.equal(loud[0][1], -1);
  // 原音单声道：歌曲的两个声道都叠加同一路
  assert.ok(Math.abs(loud[1][0] - 1) < 1e-6);
  assert.ok(Math.abs(loud[1][1] + 0.6) < 1e-6);
});

test('mix: stereo overlay folds down to a mono song by averaging', () => {
  const song = [new Float32Array(2)];
  const overlay = [Float32Array.from([1, 0]), Float32Array.from([0, 0.5])];
  const mixed = mixLoopedOverlayAudio(song, overlay, 2, 1);
  assert.ok(Math.abs(mixed[0][0] - 0.5) < 1e-6);
  assert.ok(Math.abs(mixed[0][1] - 0.25) < 1e-6);
});

test('labels', () => {
  assert.equal(describeVideoAudio({ audioMode: 'mute' }), '已去除原音');
  assert.equal(describeVideoAudio({ audioMode: 'keep', audioReductionPercent: 0 }), '保留原音');
  assert.equal(describeVideoAudio({ audioMode: 'keep', audioReductionPercent: 40 }), '保留原音（降低 40%）');
  assert.equal(describeVideoAudio({ audioMode: 'keep', audioReductionPercent: 100 }), '原音已消音');
  assert.equal(describeVideoAudio({ audioMode: 'keep', hasAudio: false }), '无原音');
  assert.equal(formatVideoDuration(12.4), '0:12');
  assert.equal(formatVideoDuration(65), '1:05');
  assert.equal(formatVideoDuration(3903), '1:05:03');
});

test('small drift is corrected by nudging playback speed, never by more than 8%', () => {
  // 对齐：不动
  assert.equal(getVideoCatchUpRate(1.0, 1.01, 6), 1);
  // 视频落后 0.1 秒：略快；超前 0.1 秒：略慢
  assert.equal(getVideoCatchUpRate(1.0, 1.1, 6), 1.05);
  assert.equal(getVideoCatchUpRate(1.1, 1.0, 6), 0.95);
  // 跨过循环点也按最短的一侧算：视频在 5.95、应在 0.05 → 落后 0.1 秒
  assert.equal(getVideoCatchUpRate(5.95, 0.05, 6), 1.05);
  // 偏差再大也只调 8%（更大的偏差由 shouldResyncVideo 触发 seek）
  assert.equal(getVideoCatchUpRate(0, 0.29, 6), 1.08);
  assert.equal(getVideoCatchUpRate(0.29, 0, 6), 0.92);
});

// ---------------------------------------------------------------------------
// 封面
// ---------------------------------------------------------------------------

const COVER_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';

test('cover moment: only the very start of the song; exactly one frame of a 30 fps export', () => {
  assert.equal(isVideoCoverMoment(0), true);
  assert.equal(isVideoCoverMoment(0.01), true);
  assert.equal(isVideoCoverMoment(1 / 30), false);
  assert.equal(isVideoCoverMoment(1.5), false);
  assert.equal(isVideoCoverMoment(-0.2), true);
  assert.equal(isVideoCoverMoment(Number.NaN), true);
  // 逐帧导出：第 0 帧是封面，之后都不是（24 / 25 / 30 fps）
  for (const fps of [24, 25, 30]) {
    const coverFrames = Array.from({ length: fps * 3 }, (_, i) => i / fps).filter(isVideoCoverMoment);
    assert.deepEqual(coverFrames, [0], `${fps} fps`);
  }
  assert.ok(VIDEO_COVER_HOLD_SEC < 1 / 30);
});

test('cover time is clamped to the video timeline', () => {
  assert.equal(clampVideoCoverTime(3.14159, 8), 3.142);
  assert.equal(clampVideoCoverTime(99, 8), 8);
  assert.equal(clampVideoCoverTime(-1, 8), 0);
  assert.equal(clampVideoCoverTime(Number.NaN, 8), 0);
  assert.equal(clampVideoCoverTime('3', 8), 0);
  // 时长未知时只保证不为负
  assert.equal(clampVideoCoverTime(12.5, 0), 12.5);
});

test('readVideoCover: needs a real image data URL within the size limit; otherwise there is no cover', () => {
  assert.deepEqual(readVideoCover({ coverTimeSec: 3, coverDataUrl: COVER_URL, duration: 8 }), {
    coverTimeSec: 3,
    coverDataUrl: COVER_URL,
  });
  // 时间缺失 / 越界：仍然有封面（画面才是封面本身），时间夹回时间线内
  assert.equal(readVideoCover({ coverDataUrl: COVER_URL, duration: 8 })?.coverTimeSec, 0);
  assert.equal(readVideoCover({ coverTimeSec: 99, coverDataUrl: COVER_URL, duration: 8 })?.coverTimeSec, 8);

  assert.equal(readVideoCover(null), null);
  assert.equal(readVideoCover({}), null);
  assert.equal(readVideoCover({ coverTimeSec: 3 }), null);
  for (const bad of [
    'https://evil.example/cover.jpg',
    'javascript:alert(1)',
    'data:text/html;base64,PHNjcmlwdD4=',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'data:image/jpeg;base64,AA" onerror="x',
    'data:image/jpeg;base64,',
    42,
  ]) {
    assert.equal(readVideoCover({ coverTimeSec: 1, coverDataUrl: bad, duration: 8 }), null, String(bad));
  }
  const prefix = 'data:image/jpeg;base64,';
  const atLimit = prefix + 'A'.repeat(MAX_VIDEO_COVER_CHARS - prefix.length);
  assert.ok(readVideoCover({ coverTimeSec: 1, coverDataUrl: atLimit, duration: 8 }));
  assert.equal(readVideoCover({ coverTimeSec: 1, coverDataUrl: `${atLimit}AAAA`, duration: 8 }), null);
});

test('setVideoCover sets or clears the cover without touching any other setting', () => {
  const withCover = setVideoCover(VIDEO, { coverTimeSec: 3.5, coverDataUrl: COVER_URL });
  assert.deepEqual(withCover, { ...VIDEO, coverTimeSec: 3.5, coverDataUrl: COVER_URL });
  // 换一帧：整体替换
  const moved = setVideoCover(withCover, { coverTimeSec: 99, coverDataUrl: COVER_URL });
  assert.equal(moved.coverTimeSec, VIDEO.duration);
  // 恢复默认：两个字段都不留，其余不变
  const cleared = setVideoCover(withCover, null);
  assert.deepEqual(cleared, VIDEO);
  assert.equal('coverTimeSec' in cleared, false);
  assert.equal('coverDataUrl' in cleared, false);
  // 无效的画面 = 清除
  assert.deepEqual(setVideoCover(withCover, { coverTimeSec: 1, coverDataUrl: 'nope' }), VIDEO);
  // 不改入参
  assert.equal('coverDataUrl' in VIDEO, false);
});

test('share whitelist carries a valid cover and drops an invalid one; old data has none', () => {
  const shared = sanitizeVideoBackgroundForShare({ ...VIDEO, coverTimeSec: 3.5, coverDataUrl: COVER_URL });
  assert.equal(shared?.coverTimeSec, 3.5);
  assert.equal(shared?.coverDataUrl, COVER_URL);

  // 没选过封面（以及这个功能之前生成的分享）：两个字段都不出现
  const plain = sanitizeVideoBackgroundForShare(VIDEO);
  assert.ok(plain);
  assert.equal('coverTimeSec' in plain, false);
  assert.equal('coverDataUrl' in plain, false);

  // 画面无效时连时间一起丢掉，其他设置照常保留
  const bad = sanitizeVideoBackgroundForShare({ ...VIDEO, coverTimeSec: 3.5, coverDataUrl: 'https://evil.example/x.jpg' });
  assert.ok(bad);
  assert.equal('coverTimeSec' in bad, false);
  assert.equal('coverDataUrl' in bad, false);
  assert.equal(bad.audioMode, 'keep');

  // 随分享提交的项目数据也带着封面
  const project: LyricVideoProject = {
    title: 't',
    rawLyrics: '',
    duration: 20,
    lines: [],
    analysis: {
      directionId: 'nocturne_editorial',
      moodLabelZh: '',
      visualRationaleZh: '',
      bpmEstimate: 90,
      genreFeelZh: '',
      songTitleGuess: 't',
    },
    timingOffset: 0,
    createdAt: '2026-12-21T00:00:00.000Z',
    customBackground: setVideoCover(VIDEO, { coverTimeSec: 3.5, coverDataUrl: COVER_URL }),
  };
  const payload = buildSharePayload(project, { serverAudioId: 'audio_1', mimeType: 'audio/mpeg' }, { serverVideoId: 'video_1' });
  const background = payload.customBackground as BackgroundVideoSettings;
  assert.equal(background.coverTimeSec, 3.5);
  assert.equal(background.coverDataUrl, COVER_URL);
  assert.equal('videoId' in background, false);
});

test('cover capture size keeps the aspect ratio, never upscales, and the steps only go down', () => {
  assert.deepEqual(getVideoCoverSize(1920, 1080), { width: 1280, height: 720 });
  assert.deepEqual(getVideoCoverSize(1080, 1920), { width: 720, height: 1280 });
  assert.deepEqual(getVideoCoverSize(640, 360), { width: 640, height: 360 });
  assert.deepEqual(getVideoCoverSize(3840, 2160, 960), { width: 960, height: 540 });
  assert.deepEqual(getVideoCoverSize(0, 1080), { width: 0, height: 0 });
  assert.equal(VIDEO_COVER_CAPTURE_STEPS[0].longSide, VIDEO_COVER_LONG_SIDE);
  for (let i = 1; i < VIDEO_COVER_CAPTURE_STEPS.length; i += 1) {
    const prev = VIDEO_COVER_CAPTURE_STEPS[i - 1];
    const step = VIDEO_COVER_CAPTURE_STEPS[i];
    assert.ok(step.longSide < prev.longSide || step.quality < prev.quality);
  }
});

test('cover time label shows hundredths so neighbouring frames can be told apart', () => {
  assert.equal(formatVideoCoverTime(0), '0:00.00');
  assert.equal(formatVideoCoverTime(3), '0:03.00');
  assert.equal(formatVideoCoverTime(3 + 1 / 30), '0:03.03');
  assert.equal(formatVideoCoverTime(69.81), '1:09.81');
  assert.equal(formatVideoCoverTime(599.999), '10:00.00');
  assert.equal(formatVideoCoverTime(Number.NaN), '0:00.00');
});
