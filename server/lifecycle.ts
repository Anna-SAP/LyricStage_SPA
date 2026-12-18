/**
 * 进程生命周期：空闲自动退出（Fly.io 上 Machine 随之停止、下次请求由代理唤醒）与优雅停机。
 *
 * - 进行中的 HTTP 请求与后台任务（对齐 / 听写）都算“有活”，有活时绝不因空闲退出。
 * - 健康检查请求不算活动，否则平台的定时检查会让机器永远不停。
 */
import type { RequestHandler } from 'express';

export const IGNORED_ACTIVITY_PATHS: readonly string[] = ['/api/health'];

export interface ActivitySnapshot {
  inFlight: number;
  backgroundWork: number;
  idleMs: number;
}

export class ActivityTracker {
  private inFlight = 0;
  private backgroundWork = 0;
  private lastActivity: number;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ignoredPaths: ReadonlySet<string> = new Set(IGNORED_ACTIVITY_PATHS),
  ) {
    this.lastActivity = now();
  }

  middleware(): RequestHandler {
    return (req, res, next) => {
      if (this.ignoredPaths.has(req.path)) return next();
      this.inFlight += 1;
      this.touch();
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        this.inFlight -= 1;
        this.touch();
      };
      res.once('finish', finish);
      res.once('close', finish);
      next();
    };
  }

  /** 登记一项后台任务，返回结束时调用的函数（重复调用无副作用）。 */
  beginWork(): () => void {
    this.backgroundWork += 1;
    this.touch();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.backgroundWork -= 1;
      this.touch();
    };
  }

  touch(): void {
    this.lastActivity = this.now();
  }

  snapshot(): ActivitySnapshot {
    return {
      inFlight: this.inFlight,
      backgroundWork: this.backgroundWork,
      idleMs: Math.max(0, this.now() - this.lastActivity),
    };
  }

  isBusy(): boolean {
    return this.inFlight > 0 || this.backgroundWork > 0;
  }

  isIdleFor(ms: number): boolean {
    const s = this.snapshot();
    return s.inFlight === 0 && s.backgroundWork === 0 && s.idleMs >= ms;
  }
}

export interface IdleMonitorOptions {
  tracker: ActivityTracker;
  idleMs: number;
  checkEveryMs?: number;
  onIdle: (snapshot: ActivitySnapshot) => void;
  setIntervalFn?: (fn: () => void, ms: number) => { unref?: () => void };
  clearIntervalFn?: (handle: unknown) => void;
}

/** 每隔 checkEveryMs 检查一次，空闲满 idleMs 且没有任何进行中的工作时调用 onIdle（只调用一次）。 */
export function startIdleMonitor(opts: IdleMonitorOptions): () => void {
  const setIntervalFn = opts.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const clearIntervalFn = opts.clearIntervalFn ?? ((h) => clearInterval(h as NodeJS.Timeout));
  const every = opts.checkEveryMs ?? Math.min(30_000, Math.max(1_000, Math.floor(opts.idleMs / 4)));
  let fired = false;
  const handle = setIntervalFn(() => {
    if (fired) return;
    if (opts.tracker.isIdleFor(opts.idleMs)) {
      fired = true;
      opts.onIdle(opts.tracker.snapshot());
    }
  }, every);
  handle.unref?.();
  return () => clearIntervalFn(handle);
}

/**
 * 等待进行中的工作结束（或超时）。用于收到停机信号时：先让正在跑的对齐任务跑完、结果被取走，再退出。
 * 返回是否在超时前等到了空闲。
 */
export async function waitUntilQuiet(
  isQuiet: () => boolean,
  timeoutMs: number,
  pollMs = 250,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<boolean> {
  const deadline = now() + Math.max(0, timeoutMs);
  while (!isQuiet()) {
    if (now() >= deadline) return false;
    await sleep(pollMs);
  }
  return true;
}
