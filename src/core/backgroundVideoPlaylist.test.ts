import test from 'node:test';
import assert from 'node:assert/strict';
import { mapSongTimeToVideoTime, mixLoopedOverlayAudio } from './backgroundVideo.ts';
import {
  appendVideoItems,
  formatVideoPlaylistLoops,
  getNextVideoPlaylistIndex,
  getVideoPlaylistDuration,
  getVideoPlaylistOffsets,
  getVideoPlaylistSamplePlan,
  getVideoPlaylistTiming,
  getVideoShareBudgets,
  getVideoShareUsage,
  mapSongTimeToVideoPlaylist,
  mixPlaylistItemAudio,
  moveVideoItem,
  pickSelectionAfterRemove,
  planVideoPlaylistSlots,
  removeVideoItem,
  replaceVideoItem,
} from './backgroundVideoPlaylist.ts';
import type { BackgroundVideoItem } from '../types/lyricVideo';

const near = (actual: number, expected: number, message?: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `${actual} ≈ ${expected}`);

/** Float32 采样的比较：单精度，容差放宽 */
const nearSample = (actual: number, expected: number, message?: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, message ?? `${actual} ≈ ${expected}`);

const item = (id: string, duration = 5): BackgroundVideoItem => ({ id, duration, width: 1280, height: 720 });

// ---------------------------------------------------------------------------
// 时间映射：seek 到任意时刻都能算出该播第几条第几秒
// ---------------------------------------------------------------------------

test('playlist time mapping: items play in order, each from its own start, with hard cuts', () => {
  const durations = [4, 6, 5]; // 一遍 15 秒
  assert.equal(getVideoPlaylistDuration(durations), 15);
  assert.deepEqual(getVideoPlaylistOffsets(durations), [0, 4, 10]);

  assert.deepEqual(mapSongTimeToVideoPlaylist(0, durations), { index: 0, videoTime: 0, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(3.5, durations), { index: 0, videoTime: 3.5, cycle: 0 });
  // 条与条的分界：正好落在下一条的开头（硬切，不重叠）
  assert.deepEqual(mapSongTimeToVideoPlaylist(4, durations), { index: 1, videoTime: 0, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(9.5, durations), { index: 1, videoTime: 5.5, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(10, durations), { index: 2, videoTime: 0, cycle: 0 });
  const late = mapSongTimeToVideoPlaylist(14.75, durations);
  assert.equal(late?.index, 2);
  near(late?.videoTime ?? -1, 4.75);
});

test('playlist shorter than the song: the whole list loops; a single item never loops on its own', () => {
  const durations = [4, 6, 5];
  // 第二遍：15 秒处回到第一条的开头，而不是第三条自己重播
  assert.deepEqual(mapSongTimeToVideoPlaylist(15, durations), { index: 0, videoTime: 0, cycle: 1 });
  const second = mapSongTimeToVideoPlaylist(15 + 4 + 2.25, durations);
  assert.equal(second?.index, 1);
  near(second?.videoTime ?? -1, 2.25);
  assert.equal(second?.cycle, 1);
  const fifth = mapSongTimeToVideoPlaylist(15 * 4 + 11, durations);
  assert.equal(fifth?.index, 2);
  near(fifth?.videoTime ?? -1, 1);
  assert.equal(fifth?.cycle, 4);

  // 逐帧扫一遍 60 秒的歌：条目只按 0 → 1 → 2 → 0 的顺序出现，条内时间单调递增且不超过自己的时长
  let previous = mapSongTimeToVideoPlaylist(0, durations)!;
  for (let frame = 1; frame <= 60 * 30; frame += 1) {
    const pos = mapSongTimeToVideoPlaylist(frame / 30, durations)!;
    assert.ok(pos.videoTime >= 0 && pos.videoTime < durations[pos.index] + 1e-9, `frame ${frame}`);
    if (pos.index === previous.index && pos.cycle === previous.cycle) {
      assert.ok(pos.videoTime > previous.videoTime, `frame ${frame} moves forward`);
    } else {
      assert.equal(pos.index, (previous.index + 1) % durations.length, `frame ${frame} goes to the next item`);
      assert.ok(pos.videoTime < 1 / 30 + 1e-9, `frame ${frame} starts the item from its beginning`);
    }
    previous = pos;
  }
});

test('playlist longer than the song: it is simply cut where the song ends', () => {
  const durations = [40, 50, 60];
  // 歌曲 70 秒：最后一刻在第二条的 30 秒处，第三条不会出现
  const end = mapSongTimeToVideoPlaylist(70 - 1e-6, durations);
  assert.equal(end?.index, 1);
  near(end?.videoTime ?? -1, 30 - 1e-6);
  assert.equal(end?.cycle, 0);
});

test('a one-item playlist maps exactly like the single video did before', () => {
  for (const duration of [8, 6.4, 0.5, 600, 29.97, 1 / 3]) {
    for (const t of [0, 0.01, 3.5, 7.999, 8, 19.25, 59.94, 120, 359.999, 1234.5678, -2, Number.NaN]) {
      const pos = mapSongTimeToVideoPlaylist(t, [duration]);
      assert.equal(pos?.index, 0);
      assert.equal(pos?.videoTime, mapSongTimeToVideoTime(t, duration), `t=${t} duration=${duration}`);
    }
  }
});

test('mapping edge cases: empty list, invalid durations, invalid times', () => {
  assert.equal(mapSongTimeToVideoPlaylist(3, []), null);
  // 时长无效的条目被跳过，不占时间
  assert.deepEqual(mapSongTimeToVideoPlaylist(1, [0, 4, Number.NaN, 6]), { index: 1, videoTime: 1, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(4, [0, 4, Number.NaN, 6]), { index: 3, videoTime: 0, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(10, [0, 4, Number.NaN, 6]), { index: 1, videoTime: 0, cycle: 1 });
  // 全部无效：停在第一条的开头
  assert.deepEqual(mapSongTimeToVideoPlaylist(9, [0, -1]), { index: 0, videoTime: 0, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(-5, [4, 6]), { index: 0, videoTime: 0, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(Number.NaN, [4, 6]), { index: 0, videoTime: 0, cycle: 0 });
  assert.deepEqual(mapSongTimeToVideoPlaylist(Number.POSITIVE_INFINITY, [4, 6]), { index: 0, videoTime: 0, cycle: 0 });
});

// ---------------------------------------------------------------------------
// 预载：只开两个播放槽
// ---------------------------------------------------------------------------

test('next item to preload: the following playable one, wrapping around; none for a single item', () => {
  assert.equal(getNextVideoPlaylistIndex(0, [4, 6, 5]), 1);
  assert.equal(getNextVideoPlaylistIndex(2, [4, 6, 5]), 0);
  assert.equal(getNextVideoPlaylistIndex(0, [4, 0, 5]), 2, 'skips an item that cannot play');
  assert.equal(getNextVideoPlaylistIndex(0, [4]), null);
  assert.equal(getNextVideoPlaylistIndex(0, [4, 0, 0]), null, 'only one playable item: it loops by itself');
  assert.equal(getNextVideoPlaylistIndex(0, []), null);
});

test('slot plan: two slots hold the current and the next item; a preloaded item is promoted, not reloaded', () => {
  // 一开始都空：当前进 0 号槽，下一条进 1 号槽
  assert.deepEqual(planVideoPlaylistSlots([null, null], 'a', 'b'), { keys: ['a', 'b'], active: 0 });
  // 硬切到 b：b 已经在 1 号槽里预载好，直接转正；0 号槽换成再下一条
  assert.deepEqual(planVideoPlaylistSlots(['a', 'b'], 'b', 'c'), { keys: ['c', 'b'], active: 1 });
  assert.deepEqual(planVideoPlaylistSlots(['c', 'b'], 'c', 'a'), { keys: ['c', 'a'], active: 0 });
  // seek 到没装着的一条：尽量保住已经装着的“下一条”
  assert.deepEqual(planVideoPlaylistSlots(['a', 'b'], 'd', 'a'), { keys: ['a', 'd'], active: 1 });
  assert.deepEqual(planVideoPlaylistSlots(['a', 'b'], 'd', 'e'), { keys: ['d', 'e'], active: 0 });
  // 只有一条：另一个槽空着
  assert.deepEqual(planVideoPlaylistSlots(['a', 'b'], 'a', null), { keys: ['a', null], active: 0 });
  assert.deepEqual(planVideoPlaylistSlots([null, 'a'], 'a', 'a'), { keys: [null, 'a'], active: 1 });
  assert.deepEqual(planVideoPlaylistSlots(['a', 'b'], null, null), { keys: [null, null], active: 0 });

  // 顺着一个 5 条的列表播两遍：任何时刻最多两条视频装在槽里
  const order = ['a', 'b', 'c', 'd', 'e'];
  let loaded: [string | null, string | null] = [null, null];
  for (let step = 0; step < order.length * 2; step += 1) {
    const current = order[step % order.length];
    const next = order[(step + 1) % order.length];
    const plan = planVideoPlaylistSlots(loaded, current, next);
    assert.equal(plan.keys[plan.active], current);
    assert.equal(plan.keys[plan.active === 0 ? 1 : 0], next);
    if (step > 0) assert.ok(loaded.includes(current), `step ${step}: the current item was already preloaded`);
    loaded = plan.keys;
  }
});

// ---------------------------------------------------------------------------
// 列表操作
// ---------------------------------------------------------------------------

test('list operations: append keeps what is there, remove / move / replace return new arrays', () => {
  const list = [item('a'), item('b'), item('c')];
  const appended = appendVideoItems(list, [item('d'), item('e')]);
  assert.deepEqual(appended.map((v) => v.id), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(appended[0], list[0], 'existing items are kept as they are');
  assert.equal(list.length, 3, 'input untouched');

  assert.deepEqual(removeVideoItem(list, 'b').map((v) => v.id), ['a', 'c']);
  assert.deepEqual(removeVideoItem(list, 'zzz').map((v) => v.id), ['a', 'b', 'c']);

  assert.deepEqual(moveVideoItem(list, 0, 2).map((v) => v.id), ['b', 'c', 'a']);
  assert.deepEqual(moveVideoItem(list, 2, 0).map((v) => v.id), ['c', 'a', 'b']);
  assert.deepEqual(moveVideoItem(list, 1, 2).map((v) => v.id), ['a', 'c', 'b']);
  for (const [from, to] of [
    [1, 1],
    [-1, 0],
    [0, 3],
    [0.5, 1],
  ]) {
    const same = moveVideoItem(list, from, to);
    assert.deepEqual(same.map((v) => v.id), ['a', 'b', 'c'], `${from} → ${to}`);
    assert.notEqual(same, list);
  }

  const replaced = replaceVideoItem(list, 'b', { ...item('other', 9), fileName: 'small.mp4' });
  assert.deepEqual(replaced.map((v) => [v.id, v.duration]), [
    ['a', 5],
    ['b', 9],
    ['c', 5],
  ]);
  assert.equal(replaced[1].fileName, 'small.mp4');
});

test('selection after removing an item', () => {
  const list = [item('a'), item('b'), item('c')];
  assert.equal(pickSelectionAfterRemove(list, 'a', 'c'), 'c', 'removing another item keeps the selection');
  assert.equal(pickSelectionAfterRemove(list, 'b', 'b'), 'c', 'the item after the removed one');
  assert.equal(pickSelectionAfterRemove(list, 'c', 'c'), 'b', 'last item removed: the one before it');
  assert.equal(pickSelectionAfterRemove(list, 'a', null), 'b');
  assert.equal(pickSelectionAfterRemove([item('a')], 'a', 'a'), null);
});

// ---------------------------------------------------------------------------
// 总时长与「循环 N 遍」
// ---------------------------------------------------------------------------

test('timing summary: loops when shorter than the song, cut when longer', () => {
  const loop = getVideoPlaylistTiming([4, 6, 5], 60);
  assert.equal(loop.totalDuration, 15);
  assert.equal(loop.mode, 'loop');
  assert.equal(loop.loops, 4);
  assert.equal(getVideoPlaylistTiming([4, 6, 5], 52).loops, 3.5);
  assert.equal(formatVideoPlaylistLoops(4), '4');
  assert.equal(formatVideoPlaylistLoops(3.5), '3.5');
  assert.equal(formatVideoPlaylistLoops(3.46), '3.5');
  assert.equal(formatVideoPlaylistLoops(Number.NaN), '0');

  const cut = getVideoPlaylistTiming([40, 50, 60, 0, 20], 70);
  assert.equal(cut.mode, 'cut');
  assert.equal(cut.totalDuration, 170);
  assert.equal(cut.cutIndex, 1);
  near(cut.cutVideoTime ?? -1, 30 - 1e-6);
  assert.equal(cut.unusedCount, 2, 'items after the cut that would have played');

  // 歌曲正好结束在一条的末尾：那一条是最后出现的，后面的都用不上
  const exact = getVideoPlaylistTiming([40, 30, 60], 70);
  assert.equal(exact.cutIndex, 1);
  assert.equal(exact.unusedCount, 1);

  assert.equal(getVideoPlaylistTiming([30, 30], 60.1).mode, 'fit');
  assert.equal(getVideoPlaylistTiming([30, 30], 60.1).loops, 1);
  assert.equal(getVideoPlaylistTiming([30, 30], 0).mode, 'unknown');
  assert.equal(getVideoPlaylistTiming([30, 30], undefined).mode, 'unknown');
  assert.equal(getVideoPlaylistTiming([], 60).mode, 'unknown');
  assert.equal(getVideoPlaylistTiming([0], 60).mode, 'unknown');
});

// ---------------------------------------------------------------------------
// 分享上限与压缩份额
// ---------------------------------------------------------------------------

test('share usage: count and total size against the limits', () => {
  const MB = 1024 * 1024;
  const limits = { maxCount: 3, maxTotalBytes: 30 * MB };
  assert.deepEqual(getVideoShareUsage([10 * MB, 12 * MB], limits), {
    count: 2,
    totalBytes: 22 * MB,
    overCount: false,
    overBytes: false,
  });
  // 正好等于上限不算超
  assert.equal(getVideoShareUsage([10 * MB, 20 * MB], limits).overBytes, false);
  assert.equal(getVideoShareUsage([10 * MB, 20 * MB + 1], limits).overBytes, true);
  assert.equal(getVideoShareUsage([MB, MB, MB], limits).overCount, false);
  assert.equal(getVideoShareUsage([MB, MB, MB, MB], limits).overCount, true);
  // 体积未知的条目按 0 算；没给的上限不检查
  assert.equal(getVideoShareUsage([MB, undefined, null, Number.NaN], limits).totalBytes, MB);
  assert.deepEqual(getVideoShareUsage([999 * MB, 999 * MB], null), {
    count: 2,
    totalBytes: 1998 * MB,
    overCount: false,
    overBytes: false,
  });
  assert.equal(getVideoShareUsage([999 * MB], { maxCount: 1 }).overBytes, false);
});

test('compression budgets split the total by duration, so squeezing the oversized items always fits', () => {
  const cap = 30 * 1024 * 1024;
  const durations = [10, 20, 30];
  const budgets = getVideoShareBudgets(durations, cap);
  assert.deepEqual(budgets, [Math.floor(cap / 6), Math.floor(cap / 3), Math.floor(cap / 2)]);
  assert.ok(budgets.reduce((a, b) => a + b, 0) <= cap);

  // 任意一组体积：把超过份额的压到份额以内，合计一定不超上限
  const sizes = [9_000_000, 4_000_000, 40_000_000];
  const after = sizes.map((size, i) => Math.min(size, budgets[i]));
  assert.ok(after.reduce((a, b) => a + b, 0) <= cap);
  assert.equal(after[1], 4_000_000, 'an item already within its share is left alone');

  assert.deepEqual(getVideoShareBudgets([0, 0], cap), [0, 0]);
  assert.deepEqual(getVideoShareBudgets([10, 20], 0), [0, 0]);
  assert.deepEqual(getVideoShareBudgets([8], cap), [cap], 'a single video gets the whole allowance');
});

// ---------------------------------------------------------------------------
// 导出：原音按播放列表的时间线混进歌曲
// ---------------------------------------------------------------------------

test('sample plan: items tile the cycle with no gap and no overlap', () => {
  const plan = getVideoPlaylistSamplePlan([4, 6, 5], 48_000);
  assert.equal(plan.cycleSamples, 15 * 48_000);
  assert.deepEqual(plan.items, [
    { offsetSamples: 0, itemSamples: 4 * 48_000 },
    { offsetSamples: 4 * 48_000, itemSamples: 6 * 48_000 },
    { offsetSamples: 10 * 48_000, itemSamples: 5 * 48_000 },
  ]);
  // 时长不是整采样数：起点取整，长度由相邻起点相减得到，所以首尾相接、总和等于一遍的长度
  const odd = getVideoPlaylistSamplePlan([1 / 3, 0.7001, 0, 2.123456], 44_100);
  let cursor = 0;
  for (const part of odd.items) {
    assert.equal(part.offsetSamples, cursor);
    cursor += part.itemSamples;
  }
  assert.equal(cursor, odd.cycleSamples);
  assert.equal(odd.items[2].itemSamples, 0, 'an item that cannot play takes no samples');
});

test('mixing one item at offset 0 over the whole cycle equals the old single-video mix', () => {
  const song = [Float32Array.from({ length: 23 }, (_, i) => Math.sin(i) * 0.4), new Float32Array(23).fill(0.1)];
  const overlay = [Float32Array.from([0.5, -0.5, 0.25, 0.9, -0.9])];
  for (const [loopLength, gain] of [
    [5, 0.5],
    [7, 1], // 视频比音轨长：多出来的部分静音
    [3, 0.8], // 视频比音轨短：音轨多出来的部分不用
  ]) {
    const expected = mixLoopedOverlayAudio(song, overlay, loopLength, gain);
    const actual = song.map((channel) => new Float32Array(channel));
    mixPlaylistItemAudio(actual, overlay, { offsetSamples: 0, itemSamples: loopLength, cycleSamples: loopLength }, gain);
    expected.forEach((channel, ch) =>
      assert.deepEqual(Array.from(actual[ch]), Array.from(channel), `loop ${loopLength}, channel ${ch}`),
    );
  }
});

test('mixing a playlist: each item sounds only in its own slot, every cycle, until the song ends', () => {
  // 一遍 10 个采样：A 占 [0, 4)，B 占 [4, 10)；歌曲 25 个采样 = 两遍半
  const song = [new Float32Array(25)];
  const a = [new Float32Array(8).fill(0.5)]; // 音轨比它的 4 个采样长：多出来的不用
  const b = [Float32Array.from([0.2, 0.2, 0.2])]; // 音轨只有 3 个采样：其余 3 个静音
  mixPlaylistItemAudio(song, a, { offsetSamples: 0, itemSamples: 4, cycleSamples: 10 }, 1);
  mixPlaylistItemAudio(song, b, { offsetSamples: 4, itemSamples: 6, cycleSamples: 10 }, 0.5);
  const cycle = [0.5, 0.5, 0.5, 0.5, 0.1, 0.1, 0.1, 0, 0, 0];
  const expected = [...cycle, ...cycle, ...cycle.slice(0, 5)];
  expected.forEach((v, i) => nearSample(song[0][i], v, `sample ${i}`));
});

test('mixing: silent gain and empty inputs change nothing; the sum is clamped; channels fold like before', () => {
  const song = [Float32Array.from([0.9, -0.9, 0.2])];
  const untouched = Array.from(song[0]);
  mixPlaylistItemAudio(song, [Float32Array.from([0.8])], { offsetSamples: 0, itemSamples: 3, cycleSamples: 3 }, 0);
  mixPlaylistItemAudio(song, [], { offsetSamples: 0, itemSamples: 3, cycleSamples: 3 }, 1);
  mixPlaylistItemAudio(song, [new Float32Array(0)], { offsetSamples: 0, itemSamples: 3, cycleSamples: 3 }, 1);
  // 起点已经在歌曲结束之后：轮不到它
  mixPlaylistItemAudio(song, [Float32Array.from([0.8])], { offsetSamples: 9, itemSamples: 3, cycleSamples: 12 }, 1);
  assert.deepEqual(Array.from(song[0]), untouched);

  mixPlaylistItemAudio(
    song,
    [Float32Array.from([0.8, -0.8, 0.1])],
    { offsetSamples: 0, itemSamples: 3, cycleSamples: 3 },
    1,
  );
  assert.equal(song[0][0], 1);
  assert.equal(song[0][1], -1);
  nearSample(song[0][2], 0.3, 'third sample');

  // 立体声原音混进单声道歌曲：取平均；单声道原音混进立体声歌曲：两个声道都叠加
  const mono = [new Float32Array(2)];
  mixPlaylistItemAudio(
    mono,
    [Float32Array.from([1, 0]), Float32Array.from([0, 0.5])],
    { offsetSamples: 0, itemSamples: 2, cycleSamples: 2 },
    1,
  );
  nearSample(mono[0][0], 0.5);
  nearSample(mono[0][1], 0.25);
  const stereo = [new Float32Array(2), new Float32Array(2)];
  mixPlaylistItemAudio(stereo, [Float32Array.from([0.4, 0.2])], { offsetSamples: 0, itemSamples: 2, cycleSamples: 2 }, 1);
  nearSample(stereo[1][0], 0.4);
  nearSample(stereo[1][1], 0.2);
});
