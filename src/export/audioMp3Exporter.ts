import { Mp3Encoder } from '@breezystack/lamejs';
import { getExportRangeSuffix, getExportSampleRange, type ExportRange } from '../core/exportRange';

export interface AudioExportResult {
  blob: Blob;
  mimeType: 'audio/mpeg';
  extension: 'mp3';
  fileName: string;
}

export interface ExportAudioAsMp3Options {
  projectTitle: string;
  audioBuffer: AudioBuffer;
  sourceBlob?: Blob | null;
  kbps?: number;
  /** 只导出歌曲的这一段；缺省 / null = 完整时长 */
  range?: ExportRange | null;
  signal?: AbortSignal;
  onProgress?: (ratio: number, stageLabel: string) => void;
}

export const SUPPORTED_MP3_SAMPLE_RATES = [
  8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000,
] as const;

export function sanitizeAudioFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'lyric-video';
}

export function buildAudioExportFileName(projectTitle: string, range?: ExportRange | null): string {
  return `${sanitizeAudioFileName(projectTitle)}${getExportRangeSuffix(range)}.mp3`;
}

export function resolveStandaloneAudioTitle(songTitle: string, audioFileName?: string): string {
  const trimmedTitle = songTitle.trim();
  if (trimmedTitle) return trimmedTitle;

  const cleanedName = (audioFileName || '')
    .replace(/\s*\(Suno\)\s*$/i, '')
    .replace(/\.(?:mp3|wav|m4a|ogg|flac|aac|webm|mp4)$/i, '')
    .trim();

  return cleanedName || 'audio-track';
}

export function resolveSupportedMp3SampleRate(sampleRate: number): number {
  if ((SUPPORTED_MP3_SAMPLE_RATES as readonly number[]).includes(sampleRate)) {
    return sampleRate;
  }
  return 44100;
}

/**
 * Inspects leading bytes to check whether a binary payload is already a genuine MP3 stream
 * (either ID3-tagged or raw MPEG-1/2 Layer III frame sync) rather than WAV/M4A/OGG/FLAC/WebM.
 */
export function isMp3Bytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;

  // Reject known non-MP3 containers explicitly
  // RIFF (WAV)
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return false;
  }
  // ftyp (MP4 / M4A)
  if (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return false;
  }
  // OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return false;
  }
  // fLaC
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return false;
  }
  // EBML (WebM / Matroska)
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return false;
  }

  // ID3v2 tag ("ID3")
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return true;
  }

  // Scan leading bytes (up to 4KB) for valid MPEG Layer III frame sync:
  // 11 sync bits (0xFF, top 3 bits of byte1), version != 01 (reserved), layer == 01 (Layer III), bitrateIdx != 0xF
  const scanLimit = Math.min(bytes.length - 3, 4096);
  for (let i = 0; i < scanLimit; i += 1) {
    if (bytes[i] !== 0xff) continue;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    if ((b1 & 0xe0) !== 0xe0) continue;
    const versionBits = (b1 >> 3) & 0x03;
    const layerBits = (b1 >> 1) & 0x03;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const sampleRateIdx = (b2 >> 2) & 0x03;
    if (versionBits !== 0x01 && layerBits === 0x01 && bitrateIdx !== 0x0f && sampleRateIdx !== 0x03) {
      return true;
    }
  }

  return false;
}

export function float32ToInt16Pcm(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function concatUint8Arrays(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const merged = new Uint8Array(new ArrayBuffer(totalLength));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export async function encodePcmChannelsToMp3(
  channelsData: Float32Array[],
  sampleRate: number,
  kbps = 192,
  options?: {
    signal?: AbortSignal;
    onProgress?: (ratio: number) => void;
    yieldEveryBlocks?: number;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  if (channelsData.length === 0 || channelsData[0].length === 0) {
    throw new Error('音频轨道为空，无法导出 MP3。');
  }

  const numChannels = channelsData.length >= 2 ? 2 : 1;
  const safeSampleRate = resolveSupportedMp3SampleRate(sampleRate);
  const encoder = new Mp3Encoder(numChannels, safeSampleRate, kbps);

  const leftPcm = float32ToInt16Pcm(channelsData[0]);
  const rightPcm = numChannels === 2 ? float32ToInt16Pcm(channelsData[1]) : undefined;

  const mp3Chunks: Uint8Array[] = [];
  const blockSize = 1152;
  const totalSamples = leftPcm.length;
  const yieldEvery = options?.yieldEveryBlocks ?? 80;
  let blockCount = 0;

  for (let i = 0; i < totalSamples; i += blockSize) {
    if (options?.signal?.aborted) {
      throw new DOMException('Export cancelled', 'AbortError');
    }
    const end = Math.min(totalSamples, i + blockSize);
    const leftSlice = leftPcm.subarray(i, end);
    const encoded =
      numChannels === 2 && rightPcm
        ? encoder.encodeBuffer(leftSlice, rightPcm.subarray(i, end))
        : encoder.encodeBuffer(leftSlice);
    if (encoded.length > 0) {
      mp3Chunks.push(new Uint8Array(encoded));
    }

    blockCount += 1;
    if (blockCount % yieldEvery === 0) {
      options?.onProgress?.(Math.min(0.95, end / totalSamples));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  const flushed = encoder.flush();
  if (flushed.length > 0) {
    mp3Chunks.push(new Uint8Array(flushed));
  }

  options?.onProgress?.(1);
  return concatUint8Arrays(mp3Chunks);
}

async function resampleAudioBuffer(
  audioBuffer: AudioBuffer,
  targetSampleRate: number,
): Promise<AudioBuffer> {
  const numChannels = Math.min(2, Math.max(1, audioBuffer.numberOfChannels));
  const targetLength = Math.max(1, Math.ceil(audioBuffer.duration * targetSampleRate));
  const offline = new OfflineAudioContext(numChannels, targetLength, targetSampleRate);
  const src = offline.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(offline.destination);
  src.start(0);
  return offline.startRendering();
}

export async function exportAudioAsMp3({
  projectTitle,
  audioBuffer,
  sourceBlob,
  kbps = 192,
  range,
  signal,
  onProgress,
}: ExportAudioAsMp3Options): Promise<AudioExportResult> {
  if (signal?.aborted) {
    throw new DOMException('Export cancelled', 'AbortError');
  }

  const fileName = buildAudioExportFileName(projectTitle, range);

  // 完整时长且原文件就是 MP3：直接用原文件。片段要从解码后的音轨里截，再编码
  if (!range && sourceBlob && sourceBlob.size > 0) {
    onProgress?.(0.15, '正在准备完整 MP3 音轨...');
    const headBuf = await sourceBlob.slice(0, 4096).arrayBuffer();
    const headBytes = new Uint8Array(headBuf);
    if (isMp3Bytes(headBytes)) {
      onProgress?.(1, '完整 MP3 音轨已就绪');
      const mp3Blob =
        sourceBlob.type === 'audio/mpeg'
          ? sourceBlob
          : new Blob([sourceBlob], { type: 'audio/mpeg' });
      return {
        blob: mp3Blob,
        mimeType: 'audio/mpeg',
        extension: 'mp3',
        fileName,
      };
    }
  }

  const encodingLabel = range ? '正在将所选时段编码为 MP3...' : '正在将完整音轨编码为 MP3...';
  onProgress?.(0.2, encodingLabel);
  const targetRate = resolveSupportedMp3SampleRate(audioBuffer.sampleRate);
  const workingBuffer =
    audioBuffer.sampleRate === targetRate
      ? audioBuffer
      : await resampleAudioBuffer(audioBuffer, targetRate);

  const { from, to } = getExportSampleRange(range, workingBuffer.sampleRate, workingBuffer.length);
  const readChannel = (index: number) => workingBuffer.getChannelData(index).subarray(from, to);
  const channels: Float32Array[] = [readChannel(0)];
  if (workingBuffer.numberOfChannels >= 2) {
    channels.push(readChannel(1));
  }

  const mp3Bytes = await encodePcmChannelsToMp3(channels, workingBuffer.sampleRate, kbps, {
    signal,
    onProgress: (ratio) => {
      onProgress?.(0.2 + ratio * 0.78, encodingLabel);
    },
  });

  onProgress?.(1, range ? '所选时段的 MP3 已就绪' : '完整 MP3 音轨已就绪');
  return {
    blob: new Blob([mp3Bytes], { type: 'audio/mpeg' }),
    mimeType: 'audio/mpeg',
    extension: 'mp3',
    fileName,
  };
}
