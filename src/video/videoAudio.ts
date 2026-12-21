/**
 * 导出时把视频原音混进歌曲音轨：解码视频里的音轨 → 重采样到歌曲采样率 → 按视频时长循环叠加。
 */
import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from 'mediabunny';
import { mixLoopedOverlayAudio } from '../core/backgroundVideo';

type OfflineCtor = typeof OfflineAudioContext;

function getOfflineAudioContext(): OfflineCtor {
  const w = window as unknown as { OfflineAudioContext?: OfflineCtor; webkitOfflineAudioContext?: OfflineCtor };
  const ctor = w.OfflineAudioContext || w.webkitOfflineAudioContext;
  if (!ctor) throw new Error('当前浏览器不支持离线音频处理，无法混入视频原音。');
  return ctor;
}

/** 浏览器自带的解码：直接得到目标采样率的 AudioBuffer。 */
async function decodeWithAudioContext(blob: Blob, sampleRate: number): Promise<AudioBuffer> {
  const Offline = getOfflineAudioContext();
  const ctx = new Offline(2, 1, sampleRate);
  return ctx.decodeAudioData(await blob.arrayBuffer());
}

/** 退路：WebCodecs 逐块解码，再用离线上下文按时间戳拼接并重采样。 */
async function decodeWithWebCodecs(
  blob: Blob,
  sampleRate: number,
  maxDurationSec: number,
): Promise<AudioBuffer | null> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    if (!(await track.canDecode())) throw new Error('audio codec not decodable');
    const Offline = getOfflineAudioContext();
    const ctx = new Offline(2, Math.max(1, Math.ceil(maxDurationSec * sampleRate)), sampleRate);
    const sink = new AudioBufferSink(track);
    for await (const { buffer, timestamp } of sink.buffers(0, maxDurationSec)) {
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      node.start(Math.max(0, timestamp));
    }
    return await ctx.startRendering();
  } finally {
    input.dispose();
  }
}

async function containerHasAudioTrack(blob: Blob): Promise<boolean | undefined> {
  try {
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    try {
      return (await input.getAudioTracks()).length > 0;
    } finally {
      input.dispose();
    }
  } catch {
    return undefined;
  }
}

/**
 * 解码视频文件里的音轨，采样率对齐到 sampleRate。视频没有音轨时返回 null；
 * 有音轨但两种方式都解不出来时抛错（不悄悄导出一个没有原音的文件）。
 */
export async function decodeVideoAudioTrack(
  blob: Blob,
  sampleRate: number,
  videoDurationSec: number,
): Promise<AudioBuffer | null> {
  const hasTrack = await containerHasAudioTrack(blob);
  if (hasTrack === false) return null;
  try {
    return await decodeWithAudioContext(blob, sampleRate);
  } catch {
    // 换一种方式再试
  }
  try {
    return await decodeWithWebCodecs(blob, sampleRate, Math.max(0.1, videoDurationSec));
  } catch {
    throw new Error(
      '无法解码背景视频的原音，导出已中止。请在「更换背景 → 上传视频」中改为“去除原音”，或换用 MP4（AAC 音轨）视频后重试。',
    );
  }
}

/** 歌曲 + 循环的视频原音 → 新的 AudioBuffer（长度、声道、采样率与歌曲一致）。 */
export function mixVideoAudioIntoSong(
  song: AudioBuffer,
  videoAudio: AudioBuffer,
  videoDurationSec: number,
  gain: number,
): AudioBuffer {
  const channels = Math.min(2, song.numberOfChannels || 1);
  const songData: Float32Array[] = [];
  for (let ch = 0; ch < channels; ch += 1) songData.push(song.getChannelData(ch));
  const overlayData: Float32Array[] = [];
  for (let ch = 0; ch < Math.min(2, videoAudio.numberOfChannels); ch += 1) {
    overlayData.push(videoAudio.getChannelData(ch));
  }
  const loopLength = Math.max(1, Math.round(videoDurationSec * song.sampleRate));
  const mixed = mixLoopedOverlayAudio(songData, overlayData, loopLength, gain);
  const out = new AudioBuffer({
    length: song.length,
    numberOfChannels: channels,
    sampleRate: song.sampleRate,
  });
  mixed.forEach((data, ch) => out.copyToChannel(data as Float32Array<ArrayBuffer>, ch));
  return out;
}
