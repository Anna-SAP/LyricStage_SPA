/**
 * 浏览器端的 AI 串行队列：同一时间只有一个 AI 任务在跑（对齐要占住整个任务期间，翻译按批占用），
 * 避免对齐与翻译同时发请求、把每分钟配额打爆。后来的任务排队，先到先得；排队中可以取消。
 */

export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  /** 正在执行与排队中的任务数 */
  get size(): number {
    return this.pending;
  }

  async run<T>(
    task: () => Promise<T>,
    options: { signal?: AbortSignal; /** 前面还有任务、需要排队时调用一次 */ onQueued?: () => void } = {},
  ): Promise<T> {
    const { signal, onQueued } = options;
    signal?.throwIfAborted();
    const previous = this.tail;
    let release!: () => void;
    const turnDone = new Promise<void>((resolve) => (release = resolve));
    // 无论成功、失败还是排队中被取消，都要等前一个结束才轮到下一个
    this.tail = previous.then(() => turnDone);
    if (this.pending > 0) onQueued?.();
    this.pending += 1;
    try {
      await waitForTurn(previous, signal);
      return await task();
    } finally {
      this.pending -= 1;
      release();
    }
  }
}

function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener('abort', onAbort);
      if (!signal.aborted) resolve();
    });
  });
}

/** 全站共用一个队列 */
export const aiQueue = new SerialQueue();

export interface LimitedError {
  code?: string;
  retryAfterSec?: number;
}

/** 比这更久的恢复时间（例如每日配额）不在页面上干等，直接把错误给用户 */
export const MAX_CLIENT_WAIT_SEC = 120;
export const MAX_CLIENT_RETRIES = 2;

/**
 * 服务器说「全部模型都被限流，N 秒后恢复」时，在页面上倒计时等完再自动重试，最多 MAX_CLIENT_RETRIES 次。
 * 等待期间不占用队列；取消（signal）立即结束等待。其他错误与更久的限流原样抛出。
 */
export async function retryWhenLimited<T>(
  request: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    /** 每秒调用一次；secondsLeft 为 0 表示等待结束、正在重试 */
    onWait?: (secondsLeft: number, retry: number, maxRetries: number) => void;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<T> {
  const { signal, onWait, sleep = abortableDelay } = options;
  for (let retry = 1; ; retry += 1) {
    try {
      return await request();
    } catch (err) {
      const { code, retryAfterSec } = (err ?? {}) as LimitedError;
      if (code !== 'UPSTREAM_RATE_LIMITED' || retry > MAX_CLIENT_RETRIES) throw err;
      if (!retryAfterSec || retryAfterSec > MAX_CLIENT_WAIT_SEC) throw err;
      for (let left = Math.ceil(retryAfterSec) + 1; left > 0; left -= 1) {
        onWait?.(left, retry, MAX_CLIENT_RETRIES);
        await sleep(1000, signal);
      }
      onWait?.(0, retry, MAX_CLIENT_RETRIES);
    }
  }
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
