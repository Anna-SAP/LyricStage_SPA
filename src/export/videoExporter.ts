import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { getAudioEnergyAtTime } from '../audio/audioUtils';
import { normalizeBackgroundImages } from '../core/backgroundCarousel';
import { getBackgroundVideos, getVideoAudioGain, getVideoBackgroundCover } from '../core/backgroundVideo';
import {
  getNextVideoPlaylistIndex,
  getVideoPlaylistOffsets,
  getVideoPlaylistSamplePlan,
  mapSongTimeToVideoPlaylist,
} from '../core/backgroundVideoPlaylist';
import {
  getExportFrameCount,
  getExportRangeSuffix,
  getExportSampleRange,
  mapExportTimeToSongTime,
  startsAtSongBeginning,
  type ExportRange,
} from '../core/exportRange';
import { getEffectiveSourceCrop } from '../core/sourceCrop';
import { renderLyricVideoFrame } from '../renderer/lyricVideoRenderer';
import type { LyricVideoProject } from '../types/lyricVideo';
import { loadBackgroundVideoBlob } from '../video/backgroundVideoStore';
import {
  buildMixedAudioBuffer,
  copySongChannels,
  decodeVideoAudioTrack,
  mixVideoItemAudioIntoSong,
} from '../video/videoAudio';
import { createPlaylistFrameSource, type PlaylistFrameSource } from '../video/videoFrameProvider';
import { VideoPlaylistPlayer } from '../video/videoPlaylistPlayer';
import { flushEncoder, waitForEncoderQueue } from './encoderQueue';

export interface VideoExportOptions {
  project: LyricVideoProject;
  audioBuffer: AudioBuffer;
  peaks: number[];
  width?: number;
  height?: number;
  fps?: number;
  /** 只导出歌曲的这一段（歌曲绝对时间）；缺省 / null = 完整时长 */
  range?: ExportRange | null;
  onProgress?: (ratio: number, stageLabel: string) => void;
  signal?: AbortSignal;
}

export interface VideoExportResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  fileName: string;
  /** 导出的时段；null = 完整时长 */
  range: ExportRange | null;
}

function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'lyric-video';
}

/** 导出用的视频背景素材：播放列表里各条的文件本体、时长与首帧小图，以及整个背景的封面。 */
interface ExportVideoBackground {
  /** 各条视频的文件本体，顺序与播放列表一致 */
  blobs: Blob[];
  /** 各条在时间线上占的长度（秒）：与预览、分享页用的是同一组数 */
  durations: number[];
  /** 各条的首帧小图：解码出那一条的第一帧之前的兜底画面 */
  posters: Array<HTMLImageElement | null>;
  /** 用户选定的封面帧（列表第一条的）：导出文件的第一帧画它 */
  cover: HTMLImageElement | null;
}

type InternalExportOptions = VideoExportOptions & {
  backgroundImages?: Array<HTMLImageElement | null>;
  videoBackground?: ExportVideoBackground | null;
};

function abortError(): DOMException {
  return new DOMException('Export cancelled', 'AbortError');
}

/**
 * 实时录制路径用：与预览同一个播放列表播放器（当前这一条 + 预载的下一条，全部静音——原音已经
 * 提前混进音轨），由调用方按歌曲时间逐帧对时。先等 startTime（成片开头对应的歌曲时间）该播的那一条
 * 解出画面，解不了就让导出失败；从歌曲中间开始时再等它真的停到那一帧上，录到的第一帧才是对的。
 */
async function createRealtimeBackgroundVideo(
  videoBackground: ExportVideoBackground,
  startTime: number,
): Promise<{ player: VideoPlaylistPlayer; dispose: () => void }> {
  const urls = videoBackground.blobs.map((blob) => URL.createObjectURL(blob));
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  document.body.appendChild(host);
  const player = new VideoPlaylistPlayer({ host });
  const dispose = () => {
    player.dispose();
    host.remove();
    urls.forEach((url) => URL.revokeObjectURL(url));
  };
  try {
    player.setMuted(true);
    player.setItems(
      videoBackground.durations.map((duration, index) => ({
        key: `export-${index}`,
        url: urls[index],
        duration,
        gain: 0,
      })),
    );
    player.sync(startTime, { playing: false, force: true });
    await player.whenActiveReady(20_000).catch(() => {
      throw new Error('浏览器无法播放背景视频，导出失败。请在「更换背景」中重新上传视频后重试。');
    });
    if (startTime > 0) {
      // 加载好之前还不能 seek：现在再对一次时，等它跳完
      player.sync(startTime, { playing: false, force: true });
      await player.whenActiveReady(20_000).catch(() => {
        throw new Error('背景视频跳不到所选时段的开头，导出失败。请重试，或换一段背景视频。');
      });
    }
  } catch (err) {
    dispose();
    throw err;
  }
  return { player, dispose };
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
  const { videoBackground, width = 1280, height = 720, range } = options;
  // 视频背景：逐帧从解码器取画面（不依赖实时播放，导出结果与预览同一套时间映射）。
  // 播放列表按需解码：只有当前这一条和下一条的解码器开着
  const frameSource = videoBackground
    ? createPlaylistFrameSource(videoBackground.blobs, {
        maxLongSide: Math.max(width, height),
        crops: getBackgroundVideos(options.project.customBackground).map((item) => getEffectiveSourceCrop(item.crop)),
      })
    : null;
  const encoders: Array<VideoEncoder | AudioEncoder> = [];
  try {
    // 先真的取出开头那一帧：解不了的视频在这里就失败，不会编到一半才发现
    if (frameSource && videoBackground) {
      const first = mapSongTimeToVideoPlaylist(range?.start ?? 0, videoBackground.durations);
      if (first) {
        await frameSource.getFrame(
          first.index,
          first.videoTime,
          getNextVideoPlaylistIndex(first.index, videoBackground.durations),
        );
      }
    }
    return await encodeWebCodecsMp4(options, frameSource, encoders);
  } finally {
    // 取消或失败时队列里可能还有没编的帧：关掉编码器，画面占的内存马上释放
    for (const encoder of encoders) if (encoder.state !== 'closed') encoder.close();
    frameSource?.dispose();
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
    range,
    onProgress,
    signal,
    backgroundImages,
    videoBackground,
  }: InternalExportOptions,
  frameSource: PlaylistFrameSource | null,
  /** 建好的编码器登记在这里，由调用方关闭 */
  encoders: Array<VideoEncoder | AudioEncoder>,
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

  let videoChunks = 0;
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => {
      videoChunks += 1;
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      throw err;
    },
  });
  encoders.push(videoEncoder);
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
  encoders.push(audioEncoder);
  audioEncoder.configure({
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels: channels,
    bitrate: 128_000,
  });

  // Encode audio in 4096-sample frames
  onProgress?.(0.05, '正在编码音频轨道...');
  const samples = getExportSampleRange(range, sampleRate, audioBuffer.length);
  const totalAudioSamples = samples.to - samples.from;
  const chunkFrames = 4096;

  for (let offset = 0; offset < totalAudioSamples; offset += chunkFrames) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    const frames = Math.min(chunkFrames, totalAudioSamples - offset);
    const planar = new Float32Array(frames * channels);
    for (let ch = 0; ch < channels; ch += 1) {
      const channelData = audioBuffer.getChannelData(ch);
      planar.set(channelData.subarray(samples.from + offset, samples.from + offset + frames), ch * frames);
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

  const totalFrames = getExportFrameCount(range, duration, fps);
  const songStart = range?.start ?? 0;
  // 各条此刻的画面（下标 = 列表序号）：只有当前这一条有值，渲染器按同一套时间映射去取
  const videoFrames: Array<CanvasImageSource | null> = videoBackground ? videoBackground.durations.map(() => null) : [];
  for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    // 画面按歌曲绝对时间渲染；只有写进文件的时间戳从 0 开始
    const exportTime = frameIdx / fps;
    const currentTime = songStart + exportTime;
    const energy = getAudioEnergyAtTime(peaks, duration, currentTime);
    if (frameSource && videoBackground) {
      const pos = mapSongTimeToVideoPlaylist(currentTime, videoBackground.durations);
      videoFrames.fill(null);
      if (pos) {
        videoFrames[pos.index] = await frameSource.getFrame(
          pos.index,
          pos.videoTime,
          getNextVideoPlaylistIndex(pos.index, videoBackground.durations),
        );
      }
    }

    renderLyricVideoFrame({
      ctx,
      width,
      height,
      project,
      currentTime,
      audioEnergy: energy,
      peaks,
      backgroundImages,
      backgroundVideoFrames: videoBackground ? videoFrames : undefined,
      backgroundVideoPosters: videoBackground?.posters,
      // 第 0 帧（currentTime = 0）由渲染器画成封面，之后照常是视频画面；从歌曲中间开始的片段没有封面
      backgroundVideoCover: startsAtSongBeginning(range) ? (videoBackground?.cover ?? undefined) : undefined,
    });

    const timestampUs = Math.round(exportTime * 1_000_000);
    const durationUs = Math.round((1 / fps) * 1_000_000);
    // 编码器跟不上就等它，不把整首歌的画面堆在内存里
    await waitForEncoderQueue(videoEncoder, { getOutputCount: () => videoChunks, signal });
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
  await flushEncoder(videoEncoder, { getOutputCount: () => videoChunks, signal });
  await audioEncoder.flush();
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  return {
    blob,
    mimeType: 'video/mp4',
    extension: 'mp4',
    fileName: `${sanitizeFileName(project.title)}${getExportRangeSuffix(range)}.mp4`,
    range: range ?? null,
  };
}

async function exportWithMediaRecorder({
  project,
  audioBuffer,
  peaks,
  width = 1280,
  height = 720,
  fps = 30,
  range,
  onProgress,
  signal,
  backgroundImages,
  videoBackground,
}: InternalExportOptions): Promise<VideoExportResult> {
  const duration = Math.max(0.5, project.duration || audioBuffer.duration);
  const songStart = range?.start ?? 0;
  /** 要录多久：只录所选时段 */
  const span = range ? range.end - range.start : duration;
  const cover = startsAtSongBeginning(range) ? (videoBackground?.cover ?? undefined) : undefined;
  // 实时录制：背景视频也实时播放（静音，按播放列表依次播、整表循环），原音已经提前混进 audioBuffer
  const realtimeVideo = videoBackground ? await createRealtimeBackgroundVideo(videoBackground, songStart) : null;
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
        fileName: `${sanitizeFileName(project.title)}${getExportRangeSuffix(range)}.${extension}`,
        range: range ?? null,
      });
    };

    recorder.onerror = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new Error('浏览器视频录制失败，请重试。'));
    };

    // 录制开始前先把开头那一帧（从歌曲开头录且有封面时就是封面）画上去：录到的第一帧就是它，而不是空白画布
    renderLyricVideoFrame({
      ctx,
      width,
      height,
      project,
      currentTime: songStart,
      audioEnergy: getAudioEnergyAtTime(peaks, duration, songStart),
      peaks,
      backgroundImages,
      backgroundVideoFrames: realtimeVideo?.player.frames(),
      backgroundVideoPosters: videoBackground?.posters,
      backgroundVideoCover: cover,
    });

    recorder.start(250);
    const startAudioTime = audioCtx.currentTime;
    if (range) source.start(0, songStart, span);
    else source.start(0);
    realtimeVideo?.player.sync(songStart, { playing: true, force: true });

    const drawLoop = () => {
      if (finished) return;
      const elapsed = audioCtx.currentTime - startAudioTime;
      const clampedTime = mapExportTimeToSongTime(elapsed, range, duration);
      const energy = getAudioEnergyAtTime(peaks, duration, clampedTime);

      // 与预览同一套对时：该播第几条第几秒只由歌曲时间决定，到了切换点直接硬切到预载好的下一条
      realtimeVideo?.player.sync(clampedTime, { playing: true });

      renderLyricVideoFrame({
        ctx,
        width,
        height,
        project,
        currentTime: clampedTime,
        audioEnergy: energy,
        peaks,
        backgroundImages,
        backgroundVideoFrames: realtimeVideo?.player.frames(),
        backgroundVideoPosters: videoBackground?.posters,
        backgroundVideoCover: cover,
      });

      onProgress?.(Math.min(0.98, (clampedTime - songStart) / span), '正在实时合成音画视频...');

      if (elapsed >= span) {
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

  // 视频背景：取播放列表里各条的文件本体（分享页此时才下载），需要保留原音的条目先把原音混进歌曲音轨
  let audioBuffer = options.audioBuffer;
  let videoBackground: ExportVideoBackground | null = null;
  const videoItems = getBackgroundVideos(options.project.customBackground);
  if (videoItems.length > 0) {
    options.onProgress?.(0.01, '正在准备背景视频...');
    const blobs: Blob[] = [];
    for (const item of videoItems) {
      blobs.push(await loadBackgroundVideoBlob(item.videoId));
      if (options.signal?.aborted) throw abortError();
    }
    const posters = await Promise.all(
      videoItems.map((item) => (item.posterDataUrl ? loadImageForCanvas(item.posterDataUrl) : null)),
    );
    const coverUrl = getVideoBackgroundCover(options.project.customBackground)?.coverDataUrl;
    const cover = coverUrl ? await loadImageForCanvas(coverUrl) : null;
    const durations = videoItems.map((item) => item.duration);
    videoBackground = { blobs, durations, posters, cover };

    // 原音：每一条只在轮到它的那一段出声，整个列表循环到歌曲结束。逐条解码、混完就放掉，
    // 同一时刻内存里只有一条视频的音轨
    const songSeconds = audioBuffer.duration;
    const offsets = getVideoPlaylistOffsets(durations);
    const plan = getVideoPlaylistSamplePlan(durations, audioBuffer.sampleRate);
    let mixed: Float32Array[] | null = null;
    for (let index = 0; index < videoItems.length; index += 1) {
      const gain = getVideoAudioGain(videoItems[index]);
      // 没有原音要混、时长无效，或歌曲结束前轮不到它的条目跳过
      if (gain <= 0 || !(durations[index] > 0) || offsets[index] >= songSeconds) continue;
      options.onProgress?.(0.03, '正在混入视频原音...');
      const videoAudio = await decodeVideoAudioTrack(blobs[index], audioBuffer.sampleRate, durations[index]);
      if (options.signal?.aborted) throw abortError();
      if (!videoAudio) continue;
      mixed ??= copySongChannels(audioBuffer);
      mixVideoItemAudioIntoSong(
        mixed,
        videoAudio,
        { ...plan.items[index], cycleSamples: plan.cycleSamples },
        gain,
      );
    }
    if (mixed) audioBuffer = buildMixedAudioBuffer(audioBuffer, mixed);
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
