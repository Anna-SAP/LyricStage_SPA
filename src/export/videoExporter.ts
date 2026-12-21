import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { getAudioEnergyAtTime } from '../audio/audioUtils';
import { normalizeBackgroundImages } from '../core/backgroundCarousel';
import {
  getVideoAudioGain,
  getVideoCatchUpRate,
  isVideoBackground,
  mapSongTimeToVideoTime,
  readVideoCover,
  shouldResyncVideo,
} from '../core/backgroundVideo';
import { renderLyricVideoFrame } from '../renderer/lyricVideoRenderer';
import type { LyricVideoProject } from '../types/lyricVideo';
import { loadBackgroundVideoBlob } from '../video/backgroundVideoStore';
import { decodeVideoAudioTrack, mixVideoAudioIntoSong } from '../video/videoAudio';
import { createBackgroundVideoFrameProvider, type BackgroundVideoFrameProvider } from '../video/videoFrameProvider';

export interface VideoExportOptions {
  project: LyricVideoProject;
  audioBuffer: AudioBuffer;
  peaks: number[];
  width?: number;
  height?: number;
  fps?: number;
  onProgress?: (ratio: number, stageLabel: string) => void;
  signal?: AbortSignal;
}

export interface VideoExportResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  fileName: string;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'lyric-video';
}

/** 导出用的视频背景素材：文件本体、时长（循环长度）与首帧封面（解码出第一帧前的兜底画面）。 */
interface ExportVideoBackground {
  blob: Blob;
  duration: number;
  poster: HTMLImageElement | null;
  /** 用户选定的封面帧：导出文件的第一帧画它 */
  cover: HTMLImageElement | null;
}

type InternalExportOptions = VideoExportOptions & {
  backgroundImages?: Array<HTMLImageElement | null>;
  videoBackground?: ExportVideoBackground | null;
};

function abortError(): DOMException {
  return new DOMException('Export cancelled', 'AbortError');
}

/** 实时录制路径用：一个静音循环播放的 <video>，由调用方按歌曲时间校正。 */
async function createRealtimeBackgroundVideo(
  blob: Blob,
): Promise<{ video: HTMLVideoElement; dispose: () => void }> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  const dispose = () => {
    try {
      video.pause();
    } catch {
      // ignore
    }
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        window.clearTimeout(timer);
        video.removeEventListener('loadeddata', ok);
        video.removeEventListener('error', fail);
      };
      const ok = () => {
        cleanup();
        resolve();
      };
      const fail = () => {
        cleanup();
        reject(new Error('浏览器无法播放背景视频，导出失败。请在「更换背景」中重新上传视频后重试。'));
      };
      const timer = window.setTimeout(fail, 20_000);
      video.addEventListener('loadeddata', ok);
      video.addEventListener('error', fail);
    });
  } catch (err) {
    dispose();
    throw err;
  }
  return { video, dispose };
}

function loadImageForCanvas(dataUrl: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

async function canUseWebCodecsMp4(
  width: number,
  height: number,
  fps: number,
  sampleRate: number,
  channels: number,
): Promise<boolean> {
  if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') {
    return false;
  }
  try {
    const vSupport = await VideoEncoder.isConfigSupported({
      codec: 'avc1.42001f',
      width,
      height,
      bitrate: 4_500_000,
      framerate: fps,
    });
    const aSupport = await AudioEncoder.isConfigSupported({
      codec: 'mp4a.40.2',
      sampleRate,
      numberOfChannels: channels,
      bitrate: 128_000,
    });
    return Boolean(vSupport.supported && aSupport.supported);
  } catch {
    return false;
  }
}

async function exportWithWebCodecsMp4(options: InternalExportOptions): Promise<VideoExportResult> {
  const { videoBackground, width = 1280, height = 720 } = options;
  // 视频背景：逐帧从解码器取画面（不依赖实时播放，导出结果与预览同一套时间映射）
  const frameProvider = videoBackground
    ? await createBackgroundVideoFrameProvider(videoBackground.blob, { maxLongSide: Math.max(width, height) })
    : null;
  try {
    return await encodeWebCodecsMp4(options, frameProvider);
  } finally {
    frameProvider?.dispose();
  }
}

async function encodeWebCodecsMp4(
  {
    project,
    audioBuffer,
    peaks,
    width = 1280,
    height = 720,
    fps = 30,
    onProgress,
    signal,
    backgroundImages,
    videoBackground,
  }: InternalExportOptions,
  frameProvider: BackgroundVideoFrameProvider | null,
): Promise<VideoExportResult> {
  const duration = Math.max(0.5, project.duration || audioBuffer.duration);
  const channels = Math.min(2, audioBuffer.numberOfChannels || 1);
  const sampleRate = audioBuffer.sampleRate;

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width,
      height,
    },
    audio: {
      codec: 'aac',
      numberOfChannels: channels,
      sampleRate,
    },
    fastStart: 'in-memory',
  });

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      throw err;
    },
  });
  videoEncoder.configure({
    codec: 'avc1.42001f',
    width,
    height,
    bitrate: 4_500_000,
    framerate: fps,
  });

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (err) => {
      throw err;
    },
  });
  audioEncoder.configure({
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels: channels,
    bitrate: 128_000,
  });

  // Encode audio in 4096-sample frames
  onProgress?.(0.05, '正在编码音频轨道...');
  const totalAudioSamples = audioBuffer.length;
  const chunkFrames = 4096;

  for (let offset = 0; offset < totalAudioSamples; offset += chunkFrames) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    const frames = Math.min(chunkFrames, totalAudioSamples - offset);
    const planar = new Float32Array(frames * channels);
    for (let ch = 0; ch < channels; ch += 1) {
      const channelData = audioBuffer.getChannelData(ch);
      planar.set(channelData.subarray(offset, offset + frames), ch * frames);
    }

    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate,
      numberOfFrames: frames,
      numberOfChannels: channels,
      timestamp: Math.round((offset / sampleRate) * 1_000_000),
      data: planar,
    });
    audioEncoder.encode(audioData);
    audioData.close();
  }

  // Render and encode video frames offline deterministically
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  const totalFrames = Math.ceil(duration * fps);
  for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    const currentTime = frameIdx / fps;
    const energy = getAudioEnergyAtTime(peaks, duration, currentTime);
    const backgroundVideoFrame =
      frameProvider && videoBackground
        ? await frameProvider.getFrame(mapSongTimeToVideoTime(currentTime, videoBackground.duration))
        : null;

    renderLyricVideoFrame({
      ctx,
      width,
      height,
      project,
      currentTime,
      audioEnergy: energy,
      peaks,
      backgroundImages,
      backgroundImage: videoBackground?.poster ?? undefined,
      backgroundVideoFrame,
      // 第 0 帧（currentTime = 0）由渲染器画成封面，之后照常是视频画面
      backgroundVideoCover: videoBackground?.cover ?? undefined,
    });

    const timestampUs = Math.round(currentTime * 1_000_000);
    const durationUs = Math.round((1 / fps) * 1_000_000);
    const videoFrame = new VideoFrame(canvas, { timestamp: timestampUs, duration: durationUs });
    videoEncoder.encode(videoFrame, { keyFrame: frameIdx % (fps * 2) === 0 });
    videoFrame.close();

    if (frameIdx % 10 === 0) {
      onProgress?.(0.1 + (frameIdx / totalFrames) * 0.85, '正在渲染逐字动态画面...');
      // Yield to UI event loop so progress bar paints smoothly
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  onProgress?.(0.97, '正在封装 MP4 视频文件...');
  await videoEncoder.flush();
  await audioEncoder.flush();
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  return {
    blob,
    mimeType: 'video/mp4',
    extension: 'mp4',
    fileName: `${sanitizeFileName(project.title)}.mp4`,
  };
}

async function exportWithMediaRecorder({
  project,
  audioBuffer,
  peaks,
  width = 1280,
  height = 720,
  fps = 30,
  onProgress,
  signal,
  backgroundImages,
  videoBackground,
}: InternalExportOptions): Promise<VideoExportResult> {
  const duration = Math.max(0.5, project.duration || audioBuffer.duration);
  // 实时录制：背景视频也实时播放（静音、循环），原音已经提前混进 audioBuffer
  const realtimeVideo = videoBackground ? await createRealtimeBackgroundVideo(videoBackground.blob) : null;
  if (signal?.aborted) {
    realtimeVideo?.dispose();
    throw abortError();
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtx();
  const dest = audioCtx.createMediaStreamDestination();
  const source = audioCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(dest);

  const canvasStream = canvas.captureStream(fps);
  const combinedStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...dest.stream.getAudioTracks(),
  ]);

  const candidateTypes = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  const chosenMime = candidateTypes.find((m) => MediaRecorder.isTypeSupported(m)) || 'video/webm';
  const extension: 'mp4' | 'webm' = chosenMime.startsWith('video/mp4') ? 'mp4' : 'webm';

  const recorder = new MediaRecorder(combinedStream, {
    mimeType: chosenMime,
    videoBitsPerSecond: 4_000_000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };

  return new Promise<VideoExportResult>((resolve, reject) => {
    let rafId = 0;
    let finished = false;

    const cleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      try {
        source.stop();
      } catch {
        // ignore
      }
      audioCtx.close().catch(() => {});
      realtimeVideo?.dispose();
    };

    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          if (finished) return;
          finished = true;
          try {
            recorder.stop();
          } catch {
            // ignore
          }
          cleanup();
          reject(new DOMException('Export cancelled', 'AbortError'));
        },
        { once: true },
      );
    }

    recorder.onstop = () => {
      if (finished) return;
      finished = true;
      cleanup();
      onProgress?.(1, '导出完成');
      const blob = new Blob(chunks, { type: chosenMime });
      resolve({
        blob,
        mimeType: chosenMime,
        extension,
        fileName: `${sanitizeFileName(project.title)}.${extension}`,
      });
    };

    recorder.onerror = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new Error('浏览器视频录制失败，请重试。'));
    };

    // 录制开始前先把开头那一帧（有封面时就是封面）画上去：录到的第一帧就是它，而不是空白画布
    renderLyricVideoFrame({
      ctx,
      width,
      height,
      project,
      currentTime: 0,
      audioEnergy: getAudioEnergyAtTime(peaks, duration, 0),
      peaks,
      backgroundImages,
      backgroundImage: videoBackground?.poster ?? undefined,
      backgroundVideoFrame: realtimeVideo?.video ?? null,
      backgroundVideoCover: videoBackground?.cover ?? undefined,
    });

    recorder.start(250);
    const startAudioTime = audioCtx.currentTime;
    source.start(0);
    if (realtimeVideo) {
      realtimeVideo.video.currentTime = 0;
      void realtimeVideo.video.play().catch(() => {});
    }

    const drawLoop = () => {
      if (finished) return;
      const elapsed = audioCtx.currentTime - startAudioTime;
      const clampedTime = Math.min(duration, elapsed);
      const energy = getAudioEnergyAtTime(peaks, duration, clampedTime);

      if (realtimeVideo && videoBackground) {
        const video = realtimeVideo.video;
        const loopLength =
          Number.isFinite(video.duration) && video.duration > 0 ? video.duration : videoBackground.duration;
        const expected = mapSongTimeToVideoTime(clampedTime, loopLength);
        if (!video.seeking) {
          if (shouldResyncVideo(video.currentTime, expected, loopLength)) {
            video.currentTime = expected;
            video.playbackRate = 1;
          } else {
            const rate = getVideoCatchUpRate(video.currentTime, expected, loopLength);
            if (Math.abs(video.playbackRate - rate) > 0.004) video.playbackRate = rate;
          }
        }
        if (video.paused) void video.play().catch(() => {});
      }

      renderLyricVideoFrame({
        ctx,
        width,
        height,
        project,
        currentTime: clampedTime,
        audioEnergy: energy,
        peaks,
        backgroundImages,
        backgroundImage: videoBackground?.poster ?? undefined,
        backgroundVideoFrame: realtimeVideo?.video ?? null,
        backgroundVideoCover: videoBackground?.cover ?? undefined,
      });

      onProgress?.(Math.min(0.98, clampedTime / duration), '正在实时合成音画视频...');

      if (elapsed >= duration) {
        if (recorder.state === 'recording') {
          recorder.stop();
        }
        return;
      }
      rafId = requestAnimationFrame(drawLoop);
    };

    rafId = requestAnimationFrame(drawLoop);
  });
}

export async function exportLyricVideo(options: VideoExportOptions): Promise<VideoExportResult> {
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const fps = options.fps ?? 30;

  const bgItems = normalizeBackgroundImages(options.project.customBackground);
  const backgroundImages =
    bgItems.length > 0
      ? await Promise.all(bgItems.map((item) => loadImageForCanvas(item.dataUrl)))
      : [];

  // 视频背景：取文件本体（分享页此时才下载），需要保留原音时先把原音混进歌曲音轨
  let audioBuffer = options.audioBuffer;
  let videoBackground: ExportVideoBackground | null = null;
  const customBg = options.project.customBackground;
  if (isVideoBackground(customBg)) {
    options.onProgress?.(0.01, '正在准备背景视频...');
    const blob = await loadBackgroundVideoBlob(customBg.videoId);
    if (options.signal?.aborted) throw abortError();
    const poster = customBg.posterDataUrl ? await loadImageForCanvas(customBg.posterDataUrl) : null;
    const coverUrl = readVideoCover(customBg)?.coverDataUrl;
    const cover = coverUrl ? await loadImageForCanvas(coverUrl) : null;
    videoBackground = { blob, duration: customBg.duration, poster, cover };

    const gain = getVideoAudioGain(customBg);
    if (gain > 0) {
      options.onProgress?.(0.03, '正在混入视频原音...');
      const videoAudio = await decodeVideoAudioTrack(blob, audioBuffer.sampleRate, customBg.duration);
      if (options.signal?.aborted) throw abortError();
      if (videoAudio) {
        audioBuffer = mixVideoAudioIntoSong(audioBuffer, videoAudio, customBg.duration, gain);
      }
    }
  }

  const channels = Math.min(2, audioBuffer.numberOfChannels || 1);
  const internal: InternalExportOptions = {
    ...options,
    audioBuffer,
    width,
    height,
    fps,
    backgroundImages,
    videoBackground,
  };

  const webCodecsReady = await canUseWebCodecsMp4(width, height, fps, audioBuffer.sampleRate, channels);

  if (webCodecsReady) {
    try {
      return await exportWithWebCodecsMp4(internal);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      // Fallback gracefully to MediaRecorder if hardware encoder rejects frame/audio
      return await exportWithMediaRecorder(internal);
    }
  }

  return await exportWithMediaRecorder(internal);
}
