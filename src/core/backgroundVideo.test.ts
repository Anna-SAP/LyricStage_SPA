import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampAudioReductionPercent,
  describeVideoAudio,
  formatVideoDuration,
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
