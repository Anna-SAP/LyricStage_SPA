import type { AlignmentApiResponse } from '../types/lyricVideo';
import { describeAiSwitch, readAiRunInfo } from '../core/aiRun';
import type { AlignProgressEvent } from '../core/alignProgress';
import { aiFetch } from './aiAccess';
import { aiQueue } from './aiQueue';
import { recordAiRun } from './aiRunLog';

/**
 * 提交对齐任务并等到结果。整个任务期间占住 AI 串行队列；服务器在等限流恢复时，这里的超时跟着顺延。
 * 重复提交是安全的：服务器认得同一个 Key + 同一段音频 + 同一份歌词，会返回进行中（或没取走结果）的那个任务。
 */

/** 不含等待限流恢复的时间 */
export const ALIGN_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 1000;
const MAX_POLL_ERRORS = 3;

export async function safeParseApiJson<T>(res: Response, fallbackMsg: string): Promise<T> {
  const raw = await res.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${fallbackMsg}（HTTP ${res.status}，服务返回了非 JSON 响应，请稍后重试）`);
  }
}

export interface AlignmentRequest {
  mimeType: string;
  duration: number;
  indexedLyrics: unknown[];
  fileName: string;
}

export interface AlignmentOutcome {
  result: AlignmentApiResponse;
  /** 发生过降级时给用户看的说明；没有发生时为 null */
  switchNotice: string | null;
}

interface AlignmentIo {
  aiFetch: typeof aiFetch;
  fetch: (input: string) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const browserIo: AlignmentIo = {
  aiFetch,
  fetch: (input) => fetch(input),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

export async function requestAlignment(
  params: {
    request: AlignmentRequest;
    /** 取得服务器上的临时音频 id；forceUpload = 服务器说音频已过期，要重新上传 */
    getServerAudioId: (forceUpload: boolean) => Promise<string>;
    onStage: (stage: string) => void;
    submitStage: string;
    /** 进度条用的阶段与进度；服务端状态接口的每次回答都原样转给它 */
    onProgress?: (event: AlignProgressEvent) => void;
  },
  io: AlignmentIo = browserIo,
): Promise<AlignmentOutcome> {
  const { getServerAudioId, onStage, submitStage, onProgress } = params;
  let serverAudioId = await getServerAudioId(false);
  return aiQueue.run(
    async () => {
      onStage(submitStage);
      onProgress?.({ type: 'phase', phase: 'submit' });
      const submit = () =>
        io.aiFetch('/api/align/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverAudioId, ...params.request }),
        });
      let startResp = await submit();
      if (startResp.status === 410) {
        serverAudioId = await getServerAudioId(true);
        startResp = await submit();
      }
      const startData = await safeParseApiJson<{ jobId?: string; stage?: string; phase?: string; error?: string }>(
        startResp,
        '发起音频对齐请求失败',
      );
      if (!startResp.ok || !startData.jobId) {
        throw new Error(startData?.error || '发起音频对齐请求失败，请稍后重试。');
      }
      if (startData.stage) onStage(startData.stage);
      onProgress?.({ type: 'server', stage: startData.stage, phase: startData.phase });

      const result = await pollAlignmentJob(startData.jobId, onStage, onProgress, io);
      const runs = (result.aiRuns ?? []).map(readAiRunInfo).filter((run) => run !== null);
      runs.forEach(recordAiRun);
      return { result, switchNotice: runs.map(describeAiSwitch).filter(Boolean).join('') || null };
    },
    {
      onQueued: () => {
        onStage('排队中：等前一个 AI 请求完成...');
        onProgress?.({ type: 'phase', phase: 'queued', detail: '等前一个 AI 请求完成' });
      },
    },
  );
}

async function pollAlignmentJob(
  jobId: string,
  onStage: (stage: string) => void,
  onProgress: ((event: AlignProgressEvent) => void) | undefined,
  io: AlignmentIo,
): Promise<AlignmentApiResponse> {
  const startedAt = io.now();
  let waitedMs = 0;
  let consecutiveErrors = 0;
  while (io.now() - startedAt < ALIGN_TIMEOUT_MS + waitedMs) {
    await io.sleep(POLL_INTERVAL_MS);
    let statusResp: Response;
    let statusData: {
      status: 'pending' | 'completed' | 'failed';
      stage?: string;
      phase?: string;
      /** 对齐这一步已返回的句子占比（0–1）；还量不出来、或服务端关掉了流式时没有 */
      progress?: number;
      result?: AlignmentApiResponse;
      error?: string;
      waitedMs?: number;
    };
    try {
      statusResp = await io.fetch(`/api/align/status/${encodeURIComponent(jobId)}`);
      statusData = await safeParseApiJson(statusResp, '查询音频对齐进度失败');
    } catch (err) {
      // 断网或网关返回了 HTML：任务还在服务器上跑，过一会儿再查
      if (consecutiveErrors >= MAX_POLL_ERRORS) throw err;
      consecutiveErrors += 1;
      continue;
    }
    if (!statusResp.ok) {
      if (statusResp.status >= 500 && consecutiveErrors < MAX_POLL_ERRORS) {
        consecutiveErrors += 1;
        continue;
      }
      throw new Error(statusData?.error || '查询对齐状态失败，请重试。');
    }
    consecutiveErrors = 0;
    waitedMs = Math.max(waitedMs, Number(statusData.waitedMs) || 0);
    if (statusData.stage) onStage(statusData.stage);
    if (statusData.status === 'pending') {
      onProgress?.({
        type: 'server',
        stage: statusData.stage,
        phase: statusData.phase,
        progress: statusData.progress,
      });
    }
    if (statusData.status === 'completed' && statusData.result) return statusData.result;
    if (statusData.status === 'failed') {
      throw new Error(statusData.error || '音频对齐失败，请重试。');
    }
  }
  throw new Error('音频对齐处理超时。任务可能仍在服务器上进行，稍后再次点击「生成歌词视频」会接着取回结果，不会重复提交。');
}
