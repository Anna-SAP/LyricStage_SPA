/**
 * 视频背景与服务端的往来：分片上传（生成分享链接 / 转码前），以及浏览器解不了的格式交给服务器转码。
 * 预览与导出不需要上传，全部在浏览器里用本地文件完成。
 */
import { blobToBase64 } from '../audio/audioUtils';

const VIDEO_CHUNK_BYTES = 1024 * 1024;

export class VideoApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'VideoApiError';
  }
}

async function parseJson<T>(res: Response, fallback: string): Promise<T> {
  const raw = await res.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new VideoApiError(`${fallback}（HTTP ${res.status}）`, res.status);
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
}

/** 分片上传一个视频文件，返回服务端临时文件 id。onProgress 为 0–1。 */
export async function uploadBackgroundVideo(
  blob: Blob,
  options: { fileName?: string; mimeType?: string; onProgress?: (ratio: number) => void; signal?: AbortSignal } = {},
): Promise<string> {
  const totalChunks = Math.max(1, Math.ceil(blob.size / VIDEO_CHUNK_BYTES));
  const uploadId = `v${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  let serverVideoId = '';
  for (let idx = 0; idx < totalChunks; idx += 1) {
    throwIfAborted(options.signal);
    const chunkBase64 = await blobToBase64(
      blob.slice(idx * VIDEO_CHUNK_BYTES, (idx + 1) * VIDEO_CHUNK_BYTES),
    );
    const res = await fetch('/api/upload-video/chunk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: options.signal,
      body: JSON.stringify({
        uploadId,
        chunkIndex: idx,
        totalChunks,
        totalBytes: blob.size,
        chunkBase64,
        mimeType: options.mimeType || blob.type || '',
        fileName: options.fileName || 'video',
      }),
    });
    const data = await parseJson<{ serverVideoId?: string; error?: string; code?: string }>(
      res,
      '上传视频失败',
    );
    if (!res.ok) {
      throw new VideoApiError(data?.error || '上传视频失败，请重试。', res.status, data?.code);
    }
    if (data.serverVideoId) serverVideoId = data.serverVideoId;
    options.onProgress?.((idx + 1) / totalChunks);
  }
  if (!serverVideoId) throw new VideoApiError('视频上传未完成，请重试。', 500);
  return serverVideoId;
}

export interface TranscodedVideo {
  blob: Blob;
  serverVideoId: string;
  fileName?: string;
}

const TRANSCODE_POLL_MS = 1500;
const TRANSCODE_WAIT_LIMIT_MS = 20 * 60 * 1000;

/**
 * 上传 → 服务器 ffmpeg 转成 MP4（H.264 + AAC，长边 ≤ 1280，体积压到分享上限内）→ 下载回来。
 * onProgress 的 ratio 为整个流程的 0–1，label 是当前阶段的中文说明。
 */
export async function transcodeBackgroundVideo(
  blob: Blob,
  options: {
    fileName?: string;
    mimeType?: string;
    onProgress?: (ratio: number, label: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<TranscodedVideo> {
  const { onProgress, signal } = options;
  onProgress?.(0, '正在上传视频到服务器...');
  const sourceId = await uploadBackgroundVideo(blob, {
    fileName: options.fileName,
    mimeType: options.mimeType,
    signal,
    onProgress: (ratio) => onProgress?.(ratio * 0.4, '正在上传视频到服务器...'),
  });

  const startRes = await fetch('/api/video/transcode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ serverVideoId: sourceId }),
  });
  const startData = await parseJson<{ jobId?: string; error?: string; code?: string }>(
    startRes,
    '发起视频转码失败',
  );
  if (!startRes.ok || !startData.jobId) {
    throw new VideoApiError(startData?.error || '发起视频转码失败，请重试。', startRes.status, startData?.code);
  }

  const deadline = Date.now() + TRANSCODE_WAIT_LIMIT_MS;
  let consecutiveErrors = 0;
  for (;;) {
    throwIfAborted(signal);
    if (Date.now() > deadline) throw new VideoApiError('视频转码等待超时，请稍后重试。', 504);
    await new Promise((r) => setTimeout(r, TRANSCODE_POLL_MS));
    let status: {
      status: 'pending' | 'completed' | 'failed';
      progress?: number;
      serverVideoId?: string;
      serverVideoUrl?: string;
      error?: string;
      code?: string;
    };
    try {
      const res = await fetch(`/api/video/transcode/${encodeURIComponent(startData.jobId)}`, { signal });
      status = await parseJson(res, '查询转码进度失败');
      if (!res.ok) {
        throw new VideoApiError(status?.error || '查询转码进度失败。', res.status, status?.code);
      }
      consecutiveErrors = 0;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      // 偶发的网络抖动 / 5xx 多等几轮；任务不存在（404）说明服务器重启过，不必再等
      const httpStatus = err instanceof VideoApiError ? err.status : 0;
      consecutiveErrors += 1;
      if ((httpStatus > 0 && httpStatus < 500) || consecutiveErrors > 4) throw err;
      continue;
    }
    if (status.status === 'failed') {
      throw new VideoApiError(status.error || '视频转码失败。', 422, status.code);
    }
    if (status.status === 'completed' && status.serverVideoId && status.serverVideoUrl) {
      onProgress?.(0.9, '正在取回转码后的视频...');
      const fileRes = await fetch(status.serverVideoUrl, { signal });
      if (!fileRes.ok) {
        throw new VideoApiError(`取回转码后的视频失败（HTTP ${fileRes.status}）。`, fileRes.status);
      }
      const data = await fileRes.blob();
      onProgress?.(1, '转码完成');
      return {
        blob: data.type === 'video/mp4' ? data : new Blob([data], { type: 'video/mp4' }),
        serverVideoId: status.serverVideoId,
      };
    }
    onProgress?.(0.4 + Math.max(0, Math.min(1, status.progress ?? 0)) * 0.5, '服务器正在转码为 MP4...');
  }
}
