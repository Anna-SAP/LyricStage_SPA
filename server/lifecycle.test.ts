import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ActivityTracker, startIdleMonitor, waitUntilQuiet } from './lifecycle.ts';

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

function fakeRequest(tracker: ActivityTracker, path: string) {
  const res = new EventEmitter();
  let nextCalled = false;
  tracker.middleware()({ path } as never, res as never, () => (nextCalled = true));
  assert.ok(nextCalled);
  return res;
}

test('in-flight requests keep the process busy; health checks do not count as activity', () => {
  const clock = fakeClock();
  const tracker = new ActivityTracker(clock.now);
  const res = fakeRequest(tracker, '/api/shares/abc123');
  clock.advance(20 * 60_000);
  assert.equal(tracker.isIdleFor(15 * 60_000), false, 'a long request is still in flight');
  res.emit('finish');
  res.emit('close'); // 两个事件都触发也只结束一次
  assert.deepEqual(tracker.snapshot(), { inFlight: 0, backgroundWork: 0, idleMs: 0 });

  clock.advance(10 * 60_000);
  const health = fakeRequest(tracker, '/api/health');
  health.emit('finish');
  clock.advance(5 * 60_000);
  assert.equal(tracker.isIdleFor(15 * 60_000), true, 'health checks must not keep the machine awake');
});

test('background jobs (alignment) block idle shutdown until they end', () => {
  const clock = fakeClock();
  const tracker = new ActivityTracker(clock.now);
  const end = tracker.beginWork();
  clock.advance(60 * 60_000);
  assert.equal(tracker.isIdleFor(15 * 60_000), false);
  end();
  end();
  assert.equal(tracker.snapshot().backgroundWork, 0);
  assert.equal(tracker.isIdleFor(15 * 60_000), false, 'the idle clock restarts when the job ends');
  clock.advance(15 * 60_000);
  assert.equal(tracker.isIdleFor(15 * 60_000), true);
});

test('idle monitor fires once, only after the idle period with no work', () => {
  const clock = fakeClock();
  const tracker = new ActivityTracker(clock.now);
  let tick: () => void = () => {};
  const fired: number[] = [];
  const stop = startIdleMonitor({
    tracker,
    idleMs: 15 * 60_000,
    onIdle: (s) => fired.push(s.idleMs),
    setIntervalFn: (fn) => {
      tick = fn;
      return {};
    },
    clearIntervalFn: () => {},
  });
  const end = tracker.beginWork();
  clock.advance(30 * 60_000);
  tick();
  assert.equal(fired.length, 0, 'never stop while a job is running');
  end();
  clock.advance(14 * 60_000);
  tick();
  assert.equal(fired.length, 0);
  clock.advance(60_000);
  tick();
  tick();
  assert.deepEqual(fired, [15 * 60_000]);
  stop();
});

test('waitUntilQuiet waits for work to finish, or gives up at the deadline', async () => {
  const clock = fakeClock();
  let busy = 3;
  const sleep = async (ms: number) => {
    clock.advance(ms);
    busy -= 1;
  };
  assert.equal(await waitUntilQuiet(() => busy <= 0, 10_000, 250, sleep, clock.now), true);
  const never = await waitUntilQuiet(() => false, 1_000, 250, async (ms) => void clock.advance(ms), clock.now);
  assert.equal(never, false);
});
