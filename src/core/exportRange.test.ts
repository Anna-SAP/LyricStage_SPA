import test from 'node:test';
import assert from 'node:assert/strict';
import { isVideoCoverMoment } from './backgroundVideo';
import { mapSongTimeToVideoPlaylist } from './backgroundVideoPlaylist';
import {
  clampRangeTime,
  formatExportRange,
  formatRangeTime,
  getDefaultExportOptions,
  getExportFrameCount,
  getExportRangeSuffix,
  getExportSampleRange,
  getExportSpan,
  mapExportTimeToSongTime,
  parseRangeTime,
  resolveExportRange,
  startsAtSongBeginning,
} from './exportRange';

const SONG = 231.61; // 3:51.61
const custom = (startText: string, endText: string, duration = SONG) =>
  resolveExportRange({ rangeMode: 'custom', startText, endText }, duration);

test('parseRangeTime reads mm:ss (ASCII or full-width colon) and rejects anything else', () => {
  assert.equal(parseRangeTime('01:23'), 83);
  assert.equal(parseRangeTime(' 1:23 '), 83);
  assert.equal(parseRangeTime('01：23'), 83);
  assert.equal(parseRangeTime('75:00'), 4500);
  for (const bad of ['', '83', '1:2', '01:60', '01:23.5', '-1:00', 'ab:cd', '1:02:03']) {
    assert.equal(parseRangeTime(bad), null, bad);
  }
  assert.equal(formatRangeTime(83), '01:23');
  assert.equal(formatRangeTime(4500), '75:00');
});

test('the defaults are the whole song plus MP3', () => {
  const options = getDefaultExportOptions(SONG);
  assert.equal(options.includeMp3, true);
  assert.deepEqual(resolveExportRange(options, SONG), { ok: true, range: null });
  // 刚切到自定义、什么都没改：还是整首歌
  assert.deepEqual(resolveExportRange({ ...options, rangeMode: 'custom' }, SONG), { ok: true, range: null });
  // 完整时长时，没填对的输入不起作用
  assert.deepEqual(resolveExportRange({ ...options, startText: 'x' }, SONG), { ok: true, range: null });
});

test('start and end are clamped to the song', () => {
  assert.equal(clampRangeTime(-5, SONG), 0);
  assert.equal(clampRangeTime(100, SONG), 100);
  assert.equal(clampRangeTime(999, SONG), SONG);
  // 界面上显示的总时长 = 到歌曲结束；早一秒则不是
  assert.equal(clampRangeTime(232, SONG), SONG);
  assert.equal(clampRangeTime(231, SONG), 231);
  assert.equal(clampRangeTime(180, 180.04), 180.04);
  assert.deepEqual(custom('03:00', '09:59'), { ok: true, range: { start: 180, end: SONG } });
  assert.deepEqual(custom('00:00', '99:00'), { ok: true, range: null });
});

test('the end must be at least one second after the start', () => {
  assert.deepEqual(custom('01:23', '02:05'), { ok: true, range: { start: 83, end: 125 } });
  assert.deepEqual(custom('01:23', '01:24'), { ok: true, range: { start: 83, end: 84 } });
  for (const [start, end] of [
    ['01:23', '01:23'],
    ['02:05', '01:23'],
    ['08:00', '09:00'],
    ['03:51', '03:52'],
  ]) {
    const result = custom(start, end);
    assert.equal(result.ok, false, `${start}-${end}`);
    assert.match(result.ok ? '' : result.error, /至少 1 秒.*03:52/);
  }
  const wrong = custom('1.23', '02:05');
  assert.match(wrong.ok ? '' : wrong.error, /^开始时间请按 mm:ss/);
});

test('a clip keeps the song timeline: 1:23–2:05 is 42 seconds, 1260 frames, song time 83 → 125', () => {
  const range = { start: 83, end: 125 };
  assert.equal(getExportSpan(range, SONG), 42);
  assert.equal(getExportFrameCount(range, SONG, 30), 1260);
  assert.equal(mapExportTimeToSongTime(0, range, SONG), 83);
  assert.equal(mapExportTimeToSongTime(10.5, range, SONG), 93.5);
  assert.equal(mapExportTimeToSongTime(42.4, range, SONG), 125);
  assert.deepEqual(getExportSampleRange(range, 48_000, SONG * 48_000), { from: 83 * 48_000, to: 125 * 48_000 });

  // 背景视频播放列表：50 秒 + 40 秒循环，片段开头是第 2 条的第 33 秒，7 秒后整表循环回第 1 条
  const videos = [50, 40];
  const at = (t: number) => mapSongTimeToVideoPlaylist(mapExportTimeToSongTime(t, range, SONG), videos);
  assert.deepEqual(at(0), { index: 1, videoTime: 33, cycle: 0 });
  assert.deepEqual(at(7), { index: 0, videoTime: 0, cycle: 1 });
});

test('the whole song maps exactly as before', () => {
  assert.equal(getExportSpan(null, SONG), SONG);
  assert.equal(getExportFrameCount(null, SONG, 30), Math.ceil(SONG * 30));
  assert.equal(mapExportTimeToSongTime(12.3, null, SONG), 12.3);
  assert.equal(mapExportTimeToSongTime(999, null, SONG), SONG);
  assert.deepEqual(getExportSampleRange(null, 44_100, 1234), { from: 0, to: 1234 });
});

test('the sample range never leaves the audio track', () => {
  assert.deepEqual(getExportSampleRange({ start: 5, end: 20 }, 100, 1000), { from: 500, to: 1000 });
  assert.deepEqual(getExportSampleRange({ start: 50, end: 60 }, 100, 1000), { from: 1000, to: 1000 });
});

test('only a clip that starts at 0 has the cover frame', () => {
  assert.equal(startsAtSongBeginning(null), true);
  assert.equal(startsAtSongBeginning({ start: 0, end: 30 }), true);
  assert.equal(startsAtSongBeginning({ start: 1, end: 30 }), false);
  assert.equal(isVideoCoverMoment(mapExportTimeToSongTime(0, { start: 1, end: 30 }, SONG)), false);
});

test('file names carry the clip, the whole song has no suffix', () => {
  assert.equal(getExportRangeSuffix(null), '');
  assert.equal(getExportRangeSuffix({ start: 83, end: 125 }), '_01-23-02-05');
  assert.equal(getExportRangeSuffix({ start: 180, end: SONG }), '_03-00-03-52');
  assert.equal(formatExportRange({ start: 83, end: 125 }), '01:23–02:05');
});
