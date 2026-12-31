/**
 * 逐帧导出时跟着编码器的速度走。
 *
 * `VideoEncoder.encode()` 只是把一帧放进队列就返回，每一帧在轮到它之前都占着整幅没压缩的画面
 * （1280×720 约 3.7 MB）。画得比编得快时，不等它就会把整首歌的画面全堆在内存里：
 * 2:10 的歌是 3900 帧、约 14 GB，机器撑不住，导出就停在最后的「正在封装」。
 */

/** 排队的帧到这个数就先等编码器：够它不断粮，占用也只有几十 MB */
export const MAX_QUEUED_FRAMES = 16;

/** 编码器这么久没有任何进展（没取走一帧，也没交出一块数据）就当它卡死了 */
export const ENCODER_STALL_MS = 60_000;

/** 没有 dequeue 事件的浏览器靠它轮询；取消与卡死也在这时检查 */
const POLL_MS = 250;

/** VideoEncoder 里这里用得到的部分 */
export interface QueuedEncoder extends EventTarget {
  readonly encodeQueueSize: number;
  readonly state: CodecState;
  flush(): Promise<void>;
}

export interface EncoderWaitOptions {
  /** 编码器到目前为止交出了多少块数据 */
  getOutputCount: () => number;
  signal?: AbortSignal;
  stallMs?: number;
}

/** 等到编码器取走一帧、`wake` 有了结果，或过了一个轮询间隔 */
function nextChange(encoder: QueuedEncoder, wake?: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      encoder.removeEventListener('dequeue', done);
      resolve();
    };
    const timer = setTimeout(done, POLL_MS);
    encoder.addEventListener('dequeue', done);
    wake?.then(done, done);
  });
}

async function waitForEncoder(
  encoder: QueuedEncoder,
  isDone: () => boolean,
  { getOutputCount, signal, stallMs = ENCODER_STALL_MS }: EncoderWaitOptions,
  wake?: Promise<unknown>,
): Promise<void> {
  let progress = Number.NaN;
  let idleMs = 0;
  let checkedAt = performance.now();
  while (!isDone()) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    const now = performance.now();
    // 等的时候没有新的帧进来，所以这个数只会因为编码器干了活而变大
    const current = getOutputCount() - encoder.encodeQueueSize;
    if (current !== progress) {
      progress = current;
      idleMs = 0;
    } else {
      // 电脑睡眠、后台标签页的计时器被放慢：那段时间不算编码器卡死
      idleMs += Math.min(now - checkedAt, POLL_MS * 2);
      if (idleMs >= stallMs) throw new Error('视频编码器长时间没有响应。');
    }
    checkedAt = now;
    await nextChange(encoder, wake);
  }
}

/** 放进下一帧之前调用：排队的帧太多就等编码器赶上来。编码器中途出错关闭时抛错。 */
export async function waitForEncoderQueue(
  encoder: QueuedEncoder,
  options: EncoderWaitOptions & { maxQueued?: number },
): Promise<void> {
  const { maxQueued = MAX_QUEUED_FRAMES } = options;
  await waitForEncoder(encoder, () => encoder.state === 'closed' || encoder.encodeQueueSize < maxQueued, options);
  if (encoder.state === 'closed') throw new Error('视频编码器中途停止。');
}

/** 等编码器把剩下的都编完。与直接 `flush()` 的区别：能取消，编码器卡死时会抛错而不是一直等下去。 */
export async function flushEncoder(encoder: QueuedEncoder, options: EncoderWaitOptions): Promise<void> {
  let settled = false;
  const flushed = encoder.flush().finally(() => {
    settled = true;
  });
  await waitForEncoder(encoder, () => settled, options, flushed);
  await flushed;
}
