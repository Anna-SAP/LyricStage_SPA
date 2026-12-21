/**
 * 用浏览器自带的解码器检查一个视频文件：能否播放、时长、显示尺寸、封面帧、是否带音轨。
 * 浏览器解不了的格式抛 UnsupportedVideoError，由调用方决定是否交给服务器转码。
 */

export class UnsupportedVideoError extends Error {
  constructor(message = '浏览器无法解码该视频文件。') {
    super(message);
    this.name = 'UnsupportedVideoError';
  }
}

export interface VideoProbeResult {
  duration: number;
  width: number;
  height: number;
  /** 小尺寸 JPEG；取不到时为 undefined */
  posterDataUrl?: string;
  /** undefined = 判断不出来 */
  hasAudio?: boolean;
}

const POSTER_LONG_SIDE = 640;
const PROBE_TIMEOUT_MS = 20_000;

function waitForEvent(
  video: HTMLVideoElement,
  okEvents: string[],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = () => {
      window.clearTimeout(timer);
      okEvents.forEach((name) => video.removeEventListener(name, onOk));
      video.removeEventListener('error', onError);
    };
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new UnsupportedVideoError());
    };
    okEvents.forEach((name) => video.addEventListener(name, onOk));
    video.addEventListener('error', onError);
    timer = window.setTimeout(() => {
      cleanup();
      reject(new UnsupportedVideoError('读取视频超时，浏览器可能无法解码该格式。'));
    }, timeoutMs);
  });
}

/** MediaRecorder 录出来的 WebM 等文件没有写时长：跳到末尾让浏览器把时长算出来。 */
async function resolveDuration(video: HTMLVideoElement): Promise<number> {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  try {
    video.currentTime = 1e7;
    await waitForEvent(video, ['durationchange', 'seeked'], 8000);
    if (!Number.isFinite(video.duration)) {
      await waitForEvent(video, ['durationchange'], 4000);
    }
  } catch {
    // 下面统一判断
  }
  return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
}

function capturePoster(video: HTMLVideoElement): string | undefined {
  try {
    const scale = Math.min(1, POSTER_LONG_SIDE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(2, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(2, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch {
    return undefined;
  }
}

async function detectHasAudio(blob: Blob, video: HTMLVideoElement): Promise<boolean | undefined> {
  // 先读容器里的轨道表（只读文件头，很快）
  try {
    const { ALL_FORMATS, BlobSource, Input } = await import('mediabunny');
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    try {
      const audioTracks = await input.getAudioTracks();
      return audioTracks.length > 0;
    } finally {
      input.dispose();
    }
  } catch {
    // 容器不认识：退回各浏览器自己的属性
  }
  const v = video as HTMLVideoElement & {
    audioTracks?: { length: number };
    mozHasAudio?: boolean;
    webkitAudioDecodedByteCount?: number;
  };
  if (v.audioTracks && typeof v.audioTracks.length === 'number') return v.audioTracks.length > 0;
  if (typeof v.mozHasAudio === 'boolean') return v.mozHasAudio;
  if (typeof v.webkitAudioDecodedByteCount === 'number' && v.webkitAudioDecodedByteCount > 0) return true;
  return undefined;
}

export async function probeVideoBlob(blob: Blob): Promise<VideoProbeResult> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  try {
    video.src = url;
    await waitForEvent(video, ['loadeddata'], PROBE_TIMEOUT_MS);
    // 只有音轨能解、画面解不了的文件（或纯音频）不算视频
    if (!(video.videoWidth > 0) || !(video.videoHeight > 0)) {
      throw new UnsupportedVideoError('该文件没有浏览器能解码的视频画面。');
    }
    const width = video.videoWidth;
    const height = video.videoHeight;
    const duration = await resolveDuration(video);
    if (!(duration > 0.1)) {
      throw new UnsupportedVideoError('无法读取该视频的时长。');
    }

    // 封面帧：取开头稍后的一帧，避开片头黑场
    let posterDataUrl: string | undefined;
    try {
      video.currentTime = Math.min(duration / 2, 1);
      await waitForEvent(video, ['seeked'], 8000);
      posterDataUrl = capturePoster(video);
    } catch {
      posterDataUrl = undefined;
    }

    const hasAudio = await detectHasAudio(blob, video);
    return { duration, width, height, posterDataUrl, hasAudio };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
