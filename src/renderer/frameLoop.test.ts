import test from 'node:test';
import assert from 'node:assert/strict';
import { startFrameLoop } from './frameLoop';

/** 假的 requestAnimationFrame：手动走一帧 */
function fakeFrames() {
  let nextId = 1;
  let queue = new Map<number, () => void>();
  return {
    schedule: (callback: () => void) => {
      queue.set(nextId, callback);
      return nextId++;
    },
    cancel: (id: number) => {
      queue.delete(id);
    },
    pending: () => queue.size,
    step() {
      const due = queue;
      queue = new Map();
      due.forEach((callback) => callback());
    },
  };
}

test('restarting the loop never leaves an old one running', () => {
  const frames = fakeFrames();
  const drawn: number[] = [];
  let stop = () => {};
  // 播放中视频就绪 / 改设置都会让预览重启循环
  for (let run = 0; run < 5; run += 1) {
    stop();
    stop = startFrameLoop(() => drawn.push(run), true, frames.schedule, frames.cancel);
    frames.step();
    frames.step();
  }
  assert.equal(frames.pending(), 1);
  drawn.length = 0;
  frames.step();
  assert.deepEqual(drawn, [4]);
  stop();
  assert.equal(frames.pending(), 0);
  drawn.length = 0;
  frames.step();
  assert.deepEqual(drawn, []);
});

test('when the song is not playing exactly one frame is drawn', () => {
  const frames = fakeFrames();
  let count = 0;
  startFrameLoop(() => (count += 1), false, frames.schedule, frames.cancel);
  assert.equal(count, 1);
  assert.equal(frames.pending(), 0);
});

test('stopping from inside a frame does not schedule another one', () => {
  const frames = fakeFrames();
  let stop = () => {};
  let count = 0;
  stop = startFrameLoop(
    () => {
      count += 1;
      if (count === 2) stop();
    },
    true,
    frames.schedule,
    frames.cancel,
  );
  frames.step();
  frames.step();
  assert.equal(count, 2);
  assert.equal(frames.pending(), 0);
});
