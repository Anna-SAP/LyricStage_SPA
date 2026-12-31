import test from 'node:test';
import assert from 'node:assert/strict';
import { flushEncoder, waitForEncoderQueue, MAX_QUEUED_FRAMES, type QueuedEncoder } from './encoderQueue';

/** 假编码器：每 `everyMs` 编完一帧；`stopAfter` 帧之后不再动（卡死） */
class FakeEncoder extends EventTarget implements QueuedEncoder {
  encodeQueueSize = 0;
  state: CodecState = 'configured';
  outputs = 0;
  peak = 0;
  private timer: ReturnType<typeof setInterval>;
  private flushes: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(everyMs: number, private readonly options: { stopAfter?: number; dequeueEvents?: boolean } = {}) {
    super();
    this.timer = setInterval(() => this.step(), everyMs);
  }

  private step() {
    if (this.encodeQueueSize > 0 && this.outputs < (this.options.stopAfter ?? Number.POSITIVE_INFINITY)) {
      this.encodeQueueSize -= 1;
      this.outputs += 1;
      if (this.options.dequeueEvents !== false) this.dispatchEvent(new Event('dequeue'));
    }
    if (this.encodeQueueSize === 0) this.flushes.splice(0).forEach((flush) => flush.resolve());
  }

  encode() {
    this.encodeQueueSize += 1;
    this.peak = Math.max(this.peak, this.encodeQueueSize);
  }

  flush() {
    return new Promise<void>((resolve, reject) => this.flushes.push({ resolve, reject }));
  }

  fail(err: Error) {
    this.state = 'closed';
    this.encodeQueueSize = 0;
    this.flushes.splice(0).forEach((flush) => flush.reject(err));
  }

  dispose() {
    clearInterval(this.timer);
  }
}

function fake(t: { after: (fn: () => void) => void }, ...args: ConstructorParameters<typeof FakeEncoder>) {
  const encoder = new FakeEncoder(...args);
  t.after(() => encoder.dispose());
  return { encoder, getOutputCount: () => encoder.outputs };
}

test('a slow encoder never has more than the limit queued, and every frame still gets through', async (t) => {
  const { encoder, getOutputCount } = fake(t, 1);
  for (let i = 0; i < 200; i += 1) {
    await waitForEncoderQueue(encoder, { getOutputCount });
    encoder.encode();
  }
  await flushEncoder(encoder, { getOutputCount });
  assert.equal(encoder.peak, MAX_QUEUED_FRAMES);
  assert.equal(encoder.outputs, 200);
});

test('works without the dequeue event', async (t) => {
  const { encoder, getOutputCount } = fake(t, 1, { dequeueEvents: false });
  for (let i = 0; i < 40; i += 1) {
    await waitForEncoderQueue(encoder, { getOutputCount, maxQueued: 10 });
    encoder.encode();
  }
  await flushEncoder(encoder, { getOutputCount });
  assert.equal(encoder.peak, 10);
  assert.equal(encoder.outputs, 40);
});

test('an encoder that stops responding is reported instead of waited on forever', async (t) => {
  const { encoder, getOutputCount } = fake(t, 1, { stopAfter: 3 });
  for (let i = 0; i < 10; i += 1) encoder.encode();
  const options = { getOutputCount, stallMs: 600 };
  await assert.rejects(waitForEncoderQueue(encoder, { ...options, maxQueued: 5 }), /长时间没有响应/);
  await assert.rejects(flushEncoder(encoder, options), /长时间没有响应/);
});

test('a slow encoder that keeps moving is not treated as stuck', async (t) => {
  const { encoder, getOutputCount } = fake(t, 300);
  for (let i = 0; i < 5; i += 1) encoder.encode();
  await flushEncoder(encoder, { getOutputCount, stallMs: 600 });
  assert.equal(encoder.outputs, 5);
});

test('cancelling is noticed while waiting for the queue and while flushing', async (t) => {
  const { encoder, getOutputCount } = fake(t, 1, { stopAfter: 0 });
  for (let i = 0; i < 10; i += 1) encoder.encode();
  for (const wait of [waitForEncoderQueue, flushEncoder]) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(wait(encoder, { getOutputCount, signal: controller.signal, maxQueued: 5 }), { name: 'AbortError' });
  }
});

test('an encoder that fails midway ends the wait with an error', async (t) => {
  const { encoder, getOutputCount } = fake(t, 1, { stopAfter: 0 });
  for (let i = 0; i < 10; i += 1) encoder.encode();
  const flushing = flushEncoder(encoder, { getOutputCount });
  const queueing = waitForEncoderQueue(encoder, { getOutputCount, maxQueued: 5 });
  const checks = Promise.all([assert.rejects(flushing, /编码失败/), assert.rejects(queueing, /中途停止/)]);
  encoder.fail(new Error('编码失败'));
  await checks;
});
