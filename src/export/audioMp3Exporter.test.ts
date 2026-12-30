import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAudioExportFileName,
  encodePcmChannelsToMp3,
  exportAudioAsMp3,
  float32ToInt16Pcm,
  isMp3Bytes,
  resolveStandaloneAudioTitle,
  resolveSupportedMp3SampleRate,
} from './audioMp3Exporter';

test('isMp3Bytes distinguishes MP3 streams from WAV, M4A, OGG, FLAC, and WebM', () => {
  // ID3v2 header
  assert.equal(isMp3Bytes(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00])), true);
  // Raw MPEG-1 Layer III frame sync (0xFF 0xFB 0x90 0x00)
  assert.equal(isMp3Bytes(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), true);
  // Raw MPEG-2 Layer III frame sync (0xFF 0xF3 0x80 0x00)
  assert.equal(isMp3Bytes(new Uint8Array([0xff, 0xf3, 0x80, 0x00])), true);

  // RIFF WAV
  assert.equal(isMp3Bytes(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00])), false);
  // MP4 / M4A ftyp
  assert.equal(isMp3Bytes(new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70])), false);
  // OggS
  assert.equal(isMp3Bytes(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02])), false);
  // fLaC
  assert.equal(isMp3Bytes(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00])), false);
  // WebM EBML
  assert.equal(isMp3Bytes(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42])), false);
});

test('float32ToInt16Pcm clamps out-of-range values and scales linearly', () => {
  const input = new Float32Array([-1.5, -1.0, 0, 0.5, 1.0, 1.5]);
  const pcm = float32ToInt16Pcm(input);
  assert.equal(pcm[0], -32768);
  assert.equal(pcm[1], -32768);
  assert.equal(pcm[2], 0);
  assert.ok(Math.abs(pcm[3] - 16384) <= 1);
  assert.equal(pcm[4], 32767);
  assert.equal(pcm[5], 32767);
});

test('resolveSupportedMp3SampleRate preserves valid MPEG rates and falls back to 44100', () => {
  assert.equal(resolveSupportedMp3SampleRate(22050), 22050);
  assert.equal(resolveSupportedMp3SampleRate(44100), 44100);
  assert.equal(resolveSupportedMp3SampleRate(48000), 48000);
  assert.equal(resolveSupportedMp3SampleRate(96000), 44100);
});

test('buildAudioExportFileName sanitizes invalid filename characters', () => {
  assert.equal(buildAudioExportFileName('做一把火把'), '做一把火把.mp3');
  assert.equal(buildAudioExportFileName('Song: A/B? *1'), 'Song_ A_B_ _1.mp3');
  assert.equal(buildAudioExportFileName('   '), 'lyric-video.mp3');
});

test('resolveStandaloneAudioTitle prefers explicit songTitle and cleans Suno/file extensions', () => {
  assert.equal(resolveStandaloneAudioTitle('自定义歌名', 'track.wav'), '自定义歌名');
  assert.equal(resolveStandaloneAudioTitle('', '你在这里 (Suno)'), '你在这里');
  assert.equal(resolveStandaloneAudioTitle('  ', 'demo-song.m4a'), 'demo-song');
  assert.equal(resolveStandaloneAudioTitle('', ''), 'audio-track');
});

test('encodePcmChannelsToMp3 encodes mono and stereo PCM into valid MP3 frames', async () => {
  const sampleRate = 22050;
  const length = sampleRate; // 1 second
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    mono[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5;
  }

  const monoMp3 = await encodePcmChannelsToMp3([mono], sampleRate, 128);
  assert.ok(monoMp3.length > 1000, 'mono MP3 output should be non-trivial');
  assert.equal(isMp3Bytes(monoMp3), true, 'mono MP3 output should have valid MPEG frame header');

  const stereoRate = 44100;
  const stereoLen = stereoRate / 2; // 0.5s
  const left = new Float32Array(stereoLen);
  const right = new Float32Array(stereoLen);
  for (let i = 0; i < stereoLen; i += 1) {
    left[i] = Math.sin((2 * Math.PI * 440 * i) / stereoRate) * 0.4;
    right[i] = Math.sin((2 * Math.PI * 660 * i) / stereoRate) * 0.4;
  }

  const stereoMp3 = await encodePcmChannelsToMp3([left, right], stereoRate, 192);
  assert.ok(stereoMp3.length > 1000, 'stereo MP3 output should be non-trivial');
  assert.equal(isMp3Bytes(stereoMp3), true, 'stereo MP3 output should have valid MPEG frame header');
});

test('exportAudioAsMp3 passes through genuine MP3 sourceBlob and transcodes WAV sourceBlob', async () => {
  const fakeBuffer = {
    sampleRate: 22050,
    numberOfChannels: 1,
    duration: 0.5,
    length: 11025,
    getChannelData: () => {
      const arr = new Float32Array(11025);
      for (let i = 0; i < arr.length; i += 1) {
        arr[i] = Math.sin((2 * Math.PI * 440 * i) / 22050) * 0.4;
      }
      return arr;
    },
  } as unknown as AudioBuffer;

  // 1. Source is already MP3 -> passed through directly without re-encoding
  const originalMp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x01, 0x02, 0x03]);
  const mp3Source = new Blob([originalMp3Bytes], { type: 'audio/mp3' });
  const passthroughRes = await exportAudioAsMp3({
    projectTitle: '测试歌曲',
    audioBuffer: fakeBuffer,
    sourceBlob: mp3Source,
  });
  assert.equal(passthroughRes.fileName, '测试歌曲.mp3');
  assert.equal(passthroughRes.mimeType, 'audio/mpeg');
  assert.deepEqual(new Uint8Array(await passthroughRes.blob.arrayBuffer()), originalMp3Bytes);

  // 2. Source is WAV -> encoded into genuine MP3
  const wavHeader = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
  const wavSource = new Blob([wavHeader], { type: 'audio/wav' });
  const transcodedRes = await exportAudioAsMp3({
    projectTitle: '示例歌曲',
    audioBuffer: fakeBuffer,
    sourceBlob: wavSource,
  });
  assert.equal(transcodedRes.fileName, '示例歌曲.mp3');
  assert.equal(transcodedRes.mimeType, 'audio/mpeg');
  const outBytes = new Uint8Array(await transcodedRes.blob.arrayBuffer());
  assert.equal(isMp3Bytes(outBytes), true);
  assert.ok(outBytes.length > 1000);
});

test('a clip MP3 contains only that part of the song, even when the source is already an MP3', async () => {
  const sampleRate = 22050;
  const songSeconds = 20;
  // 第 n 秒整秒都是固定的一个值：编码器收到的是哪一段一看便知
  const song = new Float32Array(sampleRate * songSeconds).map((_, i) => (Math.floor(i / sampleRate) + 1) / 100);
  const read: Float32Array[] = [];
  const realSubarray = song.subarray.bind(song);
  song.subarray = ((from?: number, to?: number) => {
    const part = realSubarray(from, to);
    read.push(part);
    return part;
  }) as typeof song.subarray;
  const buffer = {
    sampleRate,
    numberOfChannels: 1,
    duration: songSeconds,
    length: song.length,
    getChannelData: () => song,
  } as unknown as AudioBuffer;
  const source = new Blob([new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00])], { type: 'audio/mpeg' });

  const clip = await exportAudioAsMp3({
    projectTitle: '片段',
    audioBuffer: buffer,
    sourceBlob: source,
    kbps: 128,
    range: { start: 5, end: 12 },
  });
  assert.equal(clip.fileName, '片段_00-05-00-12.mp3');
  assert.equal(read.length, 1);
  assert.equal(read[0].length, 7 * sampleRate);
  assert.ok(Math.abs(read[0][0] - 0.06) < 1e-6, '从第 5 秒开始');
  assert.ok(Math.abs(read[0].at(-1)! - 0.12) < 1e-6, '到第 12 秒之前结束');
  // 固定码率：文件大小就是时长（MP3 首尾最多多出几帧）
  const seconds = (clip.blob.size * 8) / 128_000;
  assert.ok(seconds >= 7 && seconds < 7.2, `MP3 时长 ${seconds}`);
  assert.equal(isMp3Bytes(new Uint8Array(await clip.blob.arrayBuffer())), true);

  // 不给时段：原样使用原文件，不带后缀
  const full = await exportAudioAsMp3({ projectTitle: '片段', audioBuffer: buffer, sourceBlob: source, range: null });
  assert.equal(full.fileName, '片段.mp3');
  assert.equal(full.blob, source);
});
