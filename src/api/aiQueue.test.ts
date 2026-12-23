import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CLIENT_WAIT_SEC, SerialQueue, retryWhenLimited } from './aiQueue.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = () => new Promise((r) => setImmediate(r));

test('only one AI task runs at a time, first come first served, also after a failure', async () => {
  const queue = new SerialQueue();
  let running = 0;
  let peak = 0;
  const order: number[] = [];
  let queued = 0;
  const results = await Promise.allSettled(
    [1, 2, 3, 4].map((n) =>
      queue.run(
        async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((r) => setTimeout(r, 5));
          order.push(n);
          running -= 1;
          if (n === 2) throw new Error('boom');
          return n;
        },
        { onQueued: () => (queued += 1) },
      ),
    ),
  );
  assert.equal(peak, 1);
  assert.deepEqual(order, [1, 2, 3, 4]);
  assert.equal(queued, 3);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  assert.equal(queue.size, 0);
});

test('cancelling while queued never starts the task and does not let others overtake the running one', async () => {
  const queue = new SerialQueue();
  const gate = deferred();
  const log: string[] = [];
  const first = queue.run(async () => {
    log.push('first');
    await gate.promise;
    log.push('first done');
  });
  const controller = new AbortController();
  const cancelled = queue.run(async () => void log.push('cancelled'), { signal: controller.signal });
  const third = queue.run(async () => void log.push('third'));
  await tick();
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await tick();
  assert.deepEqual(log, ['first']);
  gate.resolve();
  await Promise.all([first, third]);
  assert.deepEqual(log, ['first', 'first done', 'third']);
});

const limited = (retryAfterSec?: number, code = 'UPSTREAM_RATE_LIMITED') =>
  Object.assign(new Error('limited'), { code, retryAfterSec });

test('waits for the announced recovery and retries at most twice', async () => {
  let calls = 0;
  let slept = 0;
  const waits: string[] = [];
  const options = {
    sleep: async (ms: number) => void (slept += ms),
    onWait: (left: number, retry: number, max: number) => waits.push(`${left}@${retry}/${max}`),
  };
  const value = await retryWhenLimited(async () => {
    calls += 1;
    if (calls < 3) throw limited(2);
    return 'ok';
  }, options);
  assert.equal(value, 'ok');
  assert.equal(slept, 6000, 'one extra second each time');
  assert.deepEqual(waits, ['3@1/2', '2@1/2', '1@1/2', '0@1/2', '3@2/2', '2@2/2', '1@2/2', '0@2/2']);

  calls = 0;
  await assert.rejects(
    retryWhenLimited(async () => {
      calls += 1;
      throw limited(1);
    }, options),
    /limited/,
  );
  assert.equal(calls, 3);
});

test('long limits and other errors are reported at once', async () => {
  for (const err of [
    limited(MAX_CLIENT_WAIT_SEC + 1),
    limited(undefined),
    limited(5, 'RATE_LIMITED'),
    new Error('other'),
  ]) {
    let calls = 0;
    await assert.rejects(
      retryWhenLimited(
        async () => {
          calls += 1;
          throw err;
        },
        { sleep: async () => assert.fail('must not wait') },
      ),
      err,
    );
    assert.equal(calls, 1);
  }
});

test('cancelling ends the countdown', async () => {
  const controller = new AbortController();
  const pending = retryWhenLimited(
    async () => {
      throw limited(60);
    },
    { signal: controller.signal },
  );
  await tick();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
