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
  getCatchUpRateForDrift,
  getLoopedTimeDrift,
  getVideoAudioGain,
  getVideoCropWarning,
  mapSongTimeToVideoTime,
  mixLoopedOverlayAudio,
  resolveVideoAudioMode,
  sanitizeVideoBackgroundForShare,
  getVideoSeekLead,
  planVideoFollow,
  updateVideoSeekCost,
  updateBackgroundVideoFraming,
  buildVideoBackground,
  describeVideoBackground,
  getBackgroundVideos,
  getVideoBackgroundCover,
  LEGACY_VIDEO_ITEM_ID,
  MAX_VIDEO_PLAYLIST_ITEMS,
  normalizeVideoBackground,
  patchBackgroundVideos,
} from './backgroundVideo.ts';
import { buildSharePayload } from './sharePayload.ts';
import type { BackgroundVideoItem, BackgroundVideoSettings, LyricVideoProject } from '../types/lyricVideo';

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

/** VIDEO 是改成播放列表之前的单条数据；读出来就是只有这一条的列表 */
const ITEM: BackgroundVideoItem = getBackgroundVideos(VIDEO)[0];
const ITEM_B: BackgroundVideoItem = {
  id: 'v_b',
  videoId: 'vid_local_2',
  fileName: 'tall.mp4',
  mimeType: 'video/mp4',
  duration: 5,
  width: 1080,
  height: 1920,
  sizeBytes: 2_000_000,
  hasAudio: false,
  posterDataUrl: 'data:image/jpeg;base64,BBBB',
  audioMode: 'mute',
  fit: 'contain_blur',
};
const PLAYLIST: BackgroundVideoSettings = buildVideoBackground([ITEM, ITEM_B], VIDEO);

test('legacy single-video data reads as a one-item playlist with every setting kept', () => {
  assert.deepEqual(getBackgroundVideos(VIDEO), [
    {
      id: LEGACY_VIDEO_ITEM_ID,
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
    },
  ]);
  // 同一个对象反复读拿到的是同一份列表（React 的依赖比较不会因此每次都变）
  assert.equal(getBackgroundVideos(VIDEO), getBackgroundVideos(VIDEO));
  // 缺字段的旧数据：不补默认值，交给各处的 resolve* 按缺省处理（= 改动前的画面）
  assert.deepEqual(getBackgroundVideos({ type: 'video', duration: 3, width: 4, height: 2, scrimOpacity: 0, blurPx: 0 }), [
    { id: LEGACY_VIDEO_ITEM_ID, duration: 3, width: 4, height: 2 },
  ]);
  assert.deepEqual(getBackgroundVideos({ type: 'theme' }), []);
  assert.deepEqual(getBackgroundVideos(null), []);

  // 升级成列表形式：只带 videos 与共用的遮罩 / 虚化
  const normalized = normalizeVideoBackground(VIDEO);
  assert.deepEqual(normalized, { type: 'video', videos: [ITEM], scrimOpacity: 0.5, blurPx: 2 });
  assert.equal(normalizeVideoBackground(normalized), normalized, 'already a list: returned as is');
  assert.equal(getBackgroundVideos(PLAYLIST).length, 2);
  assert.equal(getBackgroundVideos(PLAYLIST)[1], ITEM_B);
});

test('patching one item leaves the others and the shared scrim / blur alone', () => {
  const next = patchBackgroundVideos(PLAYLIST, ['v_b'], (item) => ({ ...item, audioReductionPercent: 70 }));
  assert.equal(getBackgroundVideos(next)[0], ITEM, 'untouched item keeps its identity');
  assert.equal(getBackgroundVideos(next)[1].audioReductionPercent, 70);
  assert.equal(next.scrimOpacity, 0.5);
  assert.equal(next.blurPx, 2);
  const all = patchBackgroundVideos(PLAYLIST, 'all', (item) => ({ ...item, audioMode: 'mute' }));
  assert.deepEqual(
    getBackgroundVideos(all).map((item) => item.audioMode),
    ['mute', 'mute'],
  );
  // 入参不被改写
  assert.equal(getBackgroundVideos(PLAYLIST)[1].audioReductionPercent, undefined);
});

test('the background cover is the first item’s cover; other items’ covers are thumbnails only', () => {
  const cover = { coverTimeSec: 2, coverDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==' };
  assert.equal(getVideoBackgroundCover(PLAYLIST), null);
  const onSecond = patchBackgroundVideos(PLAYLIST, ['v_b'], (item) => setVideoCover(item, cover));
  assert.equal(getVideoBackgroundCover(onSecond), null);
  const onFirst = patchBackgroundVideos(PLAYLIST, [ITEM.id], (item) => setVideoCover(item, cover));
  assert.deepEqual(getVideoBackgroundCover(onFirst), cover);
  // 旧的单条数据：封面字段写在背景这一层，照样读得到
  assert.deepEqual(getVideoBackgroundCover({ ...VIDEO, ...cover }), cover);
  assert.equal(getVideoBackgroundCover({ type: 'theme' }), null);
});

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
  assert.equal(planVideoFollow(getLoopedTimeDrift(0.05, 7.95, 8), 0).type, 'play');
  assert.equal(planVideoFollow(getLoopedTimeDrift(2, 2.2, 8), 0).type, 'play');
  assert.equal(planVideoFollow(getLoopedTimeDrift(2, 3, 8), 0).type, 'seek');
  assert.equal(planVideoFollow(getLoopedTimeDrift(2, 2.5, 0), 0).type, 'seek');
});

test('crop warning follows the image rule: cover only, per aspect, above the threshold', () => {
  // 16:9 视频放进 9:16 竖屏：裁掉约 68%
  const portrait = getVideoCropWarning(VIDEO, '9:16');
  assert.ok(portrait !== null && Math.abs(portrait.cropFraction - (1 - (9 / 16) / (16 / 9))) < 1e-6);
  assert.deepEqual(portrait?.itemIds, [LEGACY_VIDEO_ITEM_ID]);
  assert.equal(getVideoCropWarning(VIDEO, '16:9'), null);
  assert.equal(getVideoCropWarning({ ...VIDEO, fit: 'contain_blur' }, '9:16'), null);
  assert.equal(getVideoCropWarning({ type: 'theme' }, '9:16'), null);
  assert.equal(getVideoCropWarning({ ...VIDEO, width: 0 }, '9:16'), null);

  // 播放列表：逐条判断，只点名超过阈值的那几条（第二条是竖屏 + 模糊填充，横屏下也不算）
  assert.deepEqual(getVideoCropWarning(PLAYLIST, '9:16')?.itemIds, [ITEM.id]);
  assert.equal(getVideoCropWarning(PLAYLIST, '16:9'), null);
  const bothCover = patchBackgroundVideos(PLAYLIST, 'all', (item) => ({ ...item, fit: 'cover' }));
  assert.deepEqual(getVideoCropWarning(bothCover, '16:9')?.itemIds, ['v_b']);
  assert.deepEqual(getVideoCropWarning(bothCover, '9:16')?.itemIds, [ITEM.id]);
  // 阈值调到 0：两条都算（被裁得最多的那一条决定 cropFraction）
  assert.deepEqual(getVideoCropWarning(bothCover, '16:9', -1)?.itemIds, [ITEM.id, 'v_b']);
});

test('framing updates clamp the focal point and ignore unknown fit modes', () => {
  const first = (bg: BackgroundVideoSettings) => getBackgroundVideos(bg)[0];
  const next = updateBackgroundVideoFraming(VIDEO, [LEGACY_VIDEO_ITEM_ID], { focalX: 1.4, focalY: -1 });
  assert.equal(first(next).focalX, 1);
  assert.equal(first(next).focalY, 0);
  assert.equal(first(next).fit, 'cover');
  assert.equal(first(next).audioMode, 'keep');
  assert.equal(first(updateBackgroundVideoFraming(VIDEO, 'all', { fit: 'contain_blur' })).fit, 'contain_blur');
  assert.equal(first(updateBackgroundVideoFraming(VIDEO, 'all', { fit: 'stretch' as never })).fit, 'cover');
  assert.notEqual(next, VIDEO);

  // 播放列表：只动指定的那一条；“应用到全部”只改填充方式，各条的焦点保留
  const one = updateBackgroundVideoFraming(PLAYLIST, ['v_b'], { focalX: 0.9 });
  assert.equal(getBackgroundVideos(one)[0], ITEM);
  assert.equal(getBackgroundVideos(one)[1].focalX, 0.9);
  const all = updateBackgroundVideoFraming(one, 'all', { fit: 'contain_solid' });
  assert.deepEqual(
    getBackgroundVideos(all).map((item) => [item.fit, item.focalX]),
    [
      ['contain_solid', 0.3],
      ['contain_solid', 0.9],
    ],
  );
});

test('share whitelist keeps the settings, drops the session handle and anything unknown', () => {
  const shared = sanitizeVideoBackgroundForShare({
    ...VIDEO,
    videoUrl: 'https://evil.example/x.mp4',
    extra: 'nope',
  });
  assert.ok(shared);
  // 输出一律是列表形式：旧的单条数据升级为只有一条的列表
  const sharedFirst = {
    id: 'video-1',
    duration: 8,
    width: 1920,
    height: 1080,
    audioMode: 'keep',
    audioReductionPercent: 40,
    focalX: 0.3,
    focalY: 0.6,
    fit: 'cover',
    fileName: 'clip.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 4_000_000,
    hasAudio: true,
    posterDataUrl: 'data:image/jpeg;base64,AAAA',
  };
  assert.deepEqual(shared, { type: 'video', videos: [sharedFirst], scrimOpacity: 0.5, blurPx: 2 });
  assert.equal('videoId' in shared, false);
  assert.equal('videoId' in (shared.videos?.[0] ?? {}), false);
});

test('share whitelist: a playlist keeps its order and per-item settings; only the first cover is saved', () => {
  const cover = { coverTimeSec: 2, coverDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==' };
  const shared = sanitizeVideoBackgroundForShare({
    ...PLAYLIST,
    videos: [
      { ...ITEM, ...cover, secret: 'x' },
      { ...ITEM_B, ...cover, videoUrl: 'https://evil.example/x.mp4' },
    ],
    duration: 999,
    videoId: 'vid_top_level',
  });
  assert.ok(shared);
  assert.deepEqual(Object.keys(shared).sort(), ['blurPx', 'scrimOpacity', 'type', 'videos']);
  assert.deepEqual(shared.videos, [
    {
      id: 'video-1',
      duration: 8,
      width: 1920,
      height: 1080,
      audioMode: 'keep',
      audioReductionPercent: 40,
      focalX: 0.3,
      focalY: 0.6,
      fit: 'cover',
      fileName: 'clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 4_000_000,
      hasAudio: true,
      posterDataUrl: 'data:image/jpeg;base64,AAAA',
      ...cover,
    },
    {
      id: 'v_b',
      duration: 5,
      width: 1080,
      height: 1920,
      audioMode: 'mute',
      audioReductionPercent: 0,
      focalX: 0.5,
      focalY: 0.5,
      fit: 'contain_blur',
      fileName: 'tall.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 2_000_000,
      hasAudio: false,
      posterDataUrl: 'data:image/jpeg;base64,BBBB',
    },
  ]);

  // id 不合法 / 重复时按位置重新编号，仍然两两不同
  const renumbered = sanitizeVideoBackgroundForShare({
    type: 'video',
    videos: [{ id: 'same' }, { id: 'same' }, { id: '<script>' }, {}],
  });
  assert.deepEqual(
    renumbered?.videos?.map((item) => item.id),
    ['same', 'video-2', 'video-3', 'video-4'],
  );

  // 不是合法的列表：整个拒绝
  assert.equal(sanitizeVideoBackgroundForShare({ type: 'video', videos: [] }), null);
  assert.equal(sanitizeVideoBackgroundForShare({ type: 'video', videos: [ITEM, 'nope'] }), null);
  assert.equal(
    sanitizeVideoBackgroundForShare({
      type: 'video',
      videos: Array.from({ length: MAX_VIDEO_PLAYLIST_ITEMS + 1 }, () => ITEM),
    }),
    null,
  );
  assert.equal(
    sanitizeVideoBackgroundForShare({
      type: 'video',
      videos: Array.from({ length: MAX_VIDEO_PLAYLIST_ITEMS }, () => ITEM),
    })?.videos?.length,
    MAX_VIDEO_PLAYLIST_ITEMS,
  );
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
    videos: [
      {
        id: 'video-1',
        duration: 0,
        width: 0,
        height: 0,
        audioMode: 'mute',
        audioReductionPercent: 100,
        focalX: 0.5,
        focalY: 0.5,
        fit: 'cover',
      },
    ],
    scrimOpacity: 0.85,
    blurPx: 16,
  });
  assert.equal(sanitizeVideoBackgroundForShare({ type: 'image' }), null);
  assert.equal(sanitizeVideoBackgroundForShare(null), null);
  const huge = sanitizeVideoBackgroundForShare({
    ...VIDEO,
    posterDataUrl: `data:image/jpeg;base64,${'A'.repeat(500_000)}`,
  });
  assert.equal(huge?.videos?.[0].posterDataUrl, undefined, 'oversized posters are not saved with the share');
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
  // 一条视频也按列表提交：serverVideoIds 与 customBackground.videos 按位置一一对应
  assert.deepEqual((payload as { serverVideoIds?: string[] }).serverVideoIds, ['vid123456']);
  assert.equal('serverVideoId' in payload, false);

  const listPayload = buildSharePayload(
    { ...project, customBackground: PLAYLIST },
    { serverAudioId: 'aud123456', mimeType: 'audio/mp3' },
    { serverVideoIds: ['vid_first_1', 'vid_second_2'] },
  );
  const listBackground = listPayload.customBackground as BackgroundVideoSettings;
  assert.deepEqual(
    listBackground.videos?.map((item) => [item.id, item.fileName]),
    [
      ['video-1', 'clip.mp4'],
      ['v_b', 'tall.mp4'],
    ],
  );
  assert.equal(listBackground.videos?.some((item) => 'videoId' in item), false);
  assert.deepEqual((listPayload as { serverVideoIds?: string[] }).serverVideoIds, ['vid_first_1', 'vid_second_2']);

  // 不是视频背景时不带视频文件 id，其余背景原样
  const imagePayload = buildSharePayload(
    { ...project, customBackground: { type: 'solid', color: '#000000' } },
    { serverAudioId: 'aud123456', mimeType: 'audio/mp3' },
    { serverVideoIds: ['vid123456'] },
  );
  assert.deepEqual(imagePayload.customBackground, { type: 'solid', color: '#000000' });
  assert.equal('serverVideoId' in imagePayload, false);
  assert.equal('serverVideoIds' in imagePayload, false);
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
  // 信息行：一条视频与以前相同；多条带上条数，各条设置不一致时写“部分保留原音”
  assert.equal(describeVideoBackground(VIDEO), '保留原音（降低 40%）');
  assert.equal(describeVideoBackground(PLAYLIST), '2 条 · 部分保留原音');
  assert.equal(
    describeVideoBackground(patchBackgroundVideos(PLAYLIST, 'all', (item) => ({ ...item, audioMode: 'mute' }))),
    '2 条 · 已去除原音',
  );
  assert.equal(describeVideoBackground({ type: 'theme' }), '');
  assert.equal(formatVideoDuration(12.4), '0:12');
  assert.equal(formatVideoDuration(65), '1:05');
  assert.equal(formatVideoDuration(3903), '1:05:03');
});

test('small drift is corrected by nudging playback speed, never by more than 8%', () => {
  // 对齐：不动
  assert.equal(getCatchUpRateForDrift(getLoopedTimeDrift(1.0, 1.01, 6)), 1);
  // 视频落后 0.1 秒：略快；超前 0.1 秒：略慢
  assert.equal(getCatchUpRateForDrift(getLoopedTimeDrift(1.0, 1.1, 6)), 1.05);
  assert.equal(getCatchUpRateForDrift(getLoopedTimeDrift(1.1, 1.0, 6)), 0.95);
  // 跨过循环点也按最短的一侧算：视频在 5.95、应在 0.05 → 落后 0.1 秒
  assert.equal(getCatchUpRateForDrift(getLoopedTimeDrift(5.95, 0.05, 6)), 1.05);
  // 偏差再大也只调 8%（更大的偏差由 planVideoFollow 处理）
  assert.equal(getCatchUpRateForDrift(getLoopedTimeDrift(0, 0.29, 6)), 1.08);
  assert.equal(getCatchUpRateForDrift(getLoopedTimeDrift(0.29, 0, 6)), 0.92);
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
  const withCover = setVideoCover(ITEM, { coverTimeSec: 3.5, coverDataUrl: COVER_URL });
  assert.deepEqual(withCover, { ...ITEM, coverTimeSec: 3.5, coverDataUrl: COVER_URL });
  // 换一帧：整体替换
  const moved = setVideoCover(withCover, { coverTimeSec: 99, coverDataUrl: COVER_URL });
  assert.equal(moved.coverTimeSec, ITEM.duration);
  // 恢复默认：两个字段都不留，其余不变
  const cleared = setVideoCover(withCover, null);
  assert.deepEqual(cleared, ITEM);
  assert.equal('coverTimeSec' in cleared, false);
  assert.equal('coverDataUrl' in cleared, false);
  // 无效的画面 = 清除
  assert.deepEqual(setVideoCover(withCover, { coverTimeSec: 1, coverDataUrl: 'nope' }), ITEM);
  // 不改入参
  assert.equal('coverDataUrl' in ITEM, false);
});

test('share whitelist carries a valid cover and drops an invalid one; old data has none', () => {
  const shared = sanitizeVideoBackgroundForShare({ ...VIDEO, coverTimeSec: 3.5, coverDataUrl: COVER_URL });
  assert.equal(shared?.videos?.[0].coverTimeSec, 3.5);
  assert.equal(shared?.videos?.[0].coverDataUrl, COVER_URL);
  assert.deepEqual(getVideoBackgroundCover(shared), { coverTimeSec: 3.5, coverDataUrl: COVER_URL });

  // 没选过封面（以及这个功能之前生成的分享）：两个字段都不出现
  const plain = sanitizeVideoBackgroundForShare(VIDEO)?.videos?.[0];
  assert.ok(plain);
  assert.equal('coverTimeSec' in plain, false);
  assert.equal('coverDataUrl' in plain, false);

  // 画面无效时连时间一起丢掉，其他设置照常保留
  const bad = sanitizeVideoBackgroundForShare({
    ...VIDEO,
    coverTimeSec: 3.5,
    coverDataUrl: 'https://evil.example/x.jpg',
  })?.videos?.[0];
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
    customBackground: patchBackgroundVideos(PLAYLIST, [ITEM.id], (item) =>
      setVideoCover(item, { coverTimeSec: 3.5, coverDataUrl: COVER_URL }),
    ),
  };
  const payload = buildSharePayload(
    project,
    { serverAudioId: 'audio_1', mimeType: 'audio/mpeg' },
    { serverVideoIds: ['video_1', 'video_2'] },
  );
  const background = payload.customBackground as BackgroundVideoSettings;
  assert.deepEqual(getVideoBackgroundCover(background), { coverTimeSec: 3.5, coverDataUrl: COVER_URL });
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

test('crop: saved with the share per video; invalid or whole-picture regions are left out', () => {
  const crop = { x: 0.08, y: 0.12, width: 0.8, height: 0.7 };
  const shared = sanitizeVideoBackgroundForShare({
    ...PLAYLIST,
    videos: [
      { ...ITEM, crop: { ...crop, injected: '<script>' } },
      { ...ITEM_B, crop: { x: 0, y: 0, width: 1, height: 1 } },
      { id: 'v_c', crop: 'nope' },
      { id: 'v_d', crop: { x: 0.9, y: -1, width: 0.5, height: 7 } },
    ],
  });
  assert.deepEqual(shared?.videos?.[0].crop, crop);
  assert.equal('crop' in shared!.videos![1], false);
  assert.equal('crop' in shared!.videos![2], false);
  assert.deepEqual(shared?.videos?.[3].crop, { x: 0.5, y: 0, width: 0.5, height: 1 });
  // 分享两端用同一个函数：服务端再过一遍不变
  assert.deepEqual(sanitizeVideoBackgroundForShare(shared), shared);
});

test('crop warning looks at what is left after the user’s own crop', () => {
  // 16:9 视频里框出 9:16 的一条：竖屏正好铺满，横屏才会被裁掉很多
  const portraitStrip = { x: 0.3, y: 0, width: (9 / 16) / (16 / 9), height: 1 };
  const cropped = patchBackgroundVideos(PLAYLIST, [ITEM.id], (item) => ({ ...item, crop: portraitStrip }));
  assert.equal(getVideoCropWarning(cropped, '9:16'), null);
  assert.deepEqual(getVideoCropWarning(cropped, '16:9')?.itemIds, [ITEM.id]);
});

test('following the song: slow-seeking files are chased or waited for, not seeked over and over', () => {
  // 小偏差：与以前一样只微调速度
  assert.deepEqual(planVideoFollow(0.01, 0), { type: 'play', rate: 1 });
  assert.deepEqual(planVideoFollow(-0.1, 3), { type: 'play', rate: 1.05 });
  // 落后超过阈值：seek 快的文件直接 seek；seek 比落后的时间还久的，加快播放追
  assert.deepEqual(planVideoFollow(-0.5, 0.1), { type: 'seek' });
  assert.deepEqual(planVideoFollow(-24, 0), { type: 'seek' });
  assert.deepEqual(planVideoFollow(-1, 2.5), { type: 'play', rate: 1.25 });
  assert.deepEqual(planVideoFollow(-3, 2.5), { type: 'seek' });
  // 超前：等；超前太多（用户往回跳）才 seek
  assert.deepEqual(planVideoFollow(0.8, 0), { type: 'hold' });
  assert.deepEqual(planVideoFollow(0.1, 0, true), { type: 'hold' });
  assert.deepEqual(planVideoFollow(0.1, 0, false), { type: 'play', rate: 0.95 });
  assert.deepEqual(planVideoFollow(30, 2.5), { type: 'seek' });
  // 提前量盖得住实测的耗时，估计值会随更快的 seek 慢慢降下来
  assert.ok(getVideoSeekLead(2.5) > 2.5);
  assert.ok(getVideoSeekLead(100) <= 8);
  assert.equal(updateVideoSeekCost(0, 2), 2);
  assert.equal(updateVideoSeekCost(2, 0.5), 1.4);
  assert.equal(updateVideoSeekCost(1, 3), 3);
});
