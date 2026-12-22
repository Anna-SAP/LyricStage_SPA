import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTranscodeArgs,
  normalizeVideoMimeType,
  parseFfmpegProgressSeconds,
  parseFfprobeJson,
  planVideoTranscode,
  playableVideoMimeType,
  resolveTranscodeTargetBytes,
  transcodedFileName,
} from './backgroundVideo.ts';

test('uploaded video types: whitelist by MIME, then extension; everything else is opaque', () => {
  assert.equal(normalizeVideoMimeType('video/mp4', 'a.mp4'), 'video/mp4');
  assert.equal(normalizeVideoMimeType('video/quicktime', 'a.mov'), 'video/quicktime');
  assert.equal(normalizeVideoMimeType('video/webm; codecs="vp9"', 'a.webm'), 'video/webm');
  assert.equal(normalizeVideoMimeType('video/x-m4v', 'a.m4v'), 'video/mp4');
  assert.equal(normalizeVideoMimeType('', 'clip.MKV'), 'video/x-matroska');
  assert.equal(normalizeVideoMimeType('video/x-msvideo', 'a.avi'), 'application/octet-stream');
  // 伪装成网页的上传不会以 text/html 存下来
  assert.equal(normalizeVideoMimeType('text/html', 'a.html'), 'application/octet-stream');
  assert.equal(normalizeVideoMimeType(undefined, undefined), 'application/octet-stream');
  assert.equal(playableVideoMimeType('video/webm'), 'video/webm');
  assert.equal(playableVideoMimeType('text/html'), 'video/mp4');
  assert.equal(playableVideoMimeType('application/octet-stream'), 'video/mp4');
});

test('ffprobe output: finds the video stream, duration and frame rate; cover art is not video', () => {
  const info = parseFfprobeJson(
    JSON.stringify({
      streams: [
        { codec_type: 'video', avg_frame_rate: '30000/1001', duration: '12.5' },
        { codec_type: 'audio', avg_frame_rate: '0/0' },
      ],
      format: { duration: '12.512000' },
    }),
  );
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.ok(Math.abs((info.durationSec ?? 0) - 12.512) < 1e-9);
  assert.ok(Math.abs((info.fps ?? 0) - 29.97) < 0.01);

  const audioOnly = parseFfprobeJson(
    JSON.stringify({
      streams: [
        { codec_type: 'audio' },
        { codec_type: 'video', disposition: { attached_pic: 1 }, avg_frame_rate: '0/0' },
      ],
      format: { duration: '200' },
    }),
  );
  assert.equal(audioOnly.hasVideo, false);
  assert.equal(audioOnly.hasAudio, true);
  assert.deepEqual(parseFfprobeJson('not json'), {
    hasVideo: false,
    hasAudio: false,
    durationSec: null,
    fps: null,
  });
});

test('transcode budget fits the share limit; long videos get a lower bitrate, very long ones are refused', () => {
  const MB = 1024 * 1024;
  const short = planVideoTranscode({ durationSec: 10, fps: 30, hasAudio: true, maxBytes: 30 * MB });
  assert.deepEqual(short, { ok: true, videoKbps: 2500, audioKbps: 128, limitFps: false, maxSeconds: 600 });

  const long = planVideoTranscode({ durationSec: 240, fps: 60, hasAudio: true, maxBytes: 30 * MB });
  assert.ok(long.ok);
  if (long.ok) {
    assert.ok(long.videoKbps < 2500 && long.videoKbps >= 250);
    assert.equal(long.limitFps, true);
    // 预算内：码率 × 时长不超过上限
    assert.ok(((long.videoKbps + long.audioKbps) * 1000 * 240) / 8 <= 30 * MB);
  }

  const tooLong = planVideoTranscode({ durationSec: 3600, fps: 24, hasAudio: true, maxBytes: 10 * MB });
  assert.deepEqual(tooLong, { ok: false, reason: 'too_long', minutes: 10 });

  const silent = planVideoTranscode({ durationSec: 5, fps: null, hasAudio: false, maxBytes: 30 * MB });
  assert.ok(silent.ok && silent.audioKbps === 0 && silent.limitFps === true);
});

test('transcode target: a playlist item may ask for less than the site limit, never for more', () => {
  const MB = 1024 * 1024;
  assert.equal(resolveTranscodeTargetBytes(undefined, 30 * MB), 30 * MB);
  assert.equal(resolveTranscodeTargetBytes(10 * MB, 30 * MB), 10 * MB);
  assert.equal(resolveTranscodeTargetBytes(10.7 * MB + 0.5, 30 * MB), Math.floor(10.7 * MB + 0.5));
  assert.equal(resolveTranscodeTargetBytes(300 * MB, 30 * MB), 30 * MB);
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '5000000', null, {}]) {
    assert.equal(resolveTranscodeTargetBytes(bad, 30 * MB), 30 * MB, String(bad));
  }
  // 三条视频按时长分摊 30 MB：每条按自己的份额算码率，合计仍在 30 MB 内
  const durations = [60, 120, 180];
  const total = durations.reduce((a, b) => a + b, 0);
  let bytes = 0;
  for (const d of durations) {
    const plan = planVideoTranscode({
      durationSec: d,
      fps: 30,
      hasAudio: true,
      maxBytes: resolveTranscodeTargetBytes((30 * MB * d) / total, 30 * MB),
    });
    assert.ok(plan.ok);
    if (plan.ok) bytes += ((plan.videoKbps + plan.audioKbps) * 1000 * d) / 8;
  }
  assert.ok(bytes <= 30 * MB);
});

test('ffmpeg arguments: H.264 + AAC MP4, capped size / fps / bitrate, no shell interpolation', () => {
  const args = buildTranscodeArgs('/tmp/in file.bin', '/tmp/out.mp4', {
    ok: true,
    videoKbps: 1800,
    audioKbps: 128,
    limitFps: true,
    maxSeconds: 600,
  });
  assert.equal(args[args.indexOf('-i') + 1], '/tmp/in file.bin');
  assert.equal(args[args.length - 1], '/tmp/out.mp4');
  assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
  assert.equal(args[args.indexOf('-maxrate') + 1], '1800k');
  assert.equal(args[args.indexOf('-bufsize') + 1], '3600k');
  assert.equal(args[args.indexOf('-r') + 1], '30');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
  assert.equal(args[args.indexOf('-t') + 1], '600');
  assert.ok(args[args.indexOf('-vf') + 1].includes('min(1280,iw)'));
  assert.ok(args.includes('+faststart'));

  const noAudio = buildTranscodeArgs('in', 'out', {
    ok: true,
    videoKbps: 2500,
    audioKbps: 0,
    limitFps: false,
    maxSeconds: 600,
  });
  assert.ok(noAudio.includes('-an'));
  assert.equal(noAudio.includes('-r'), false);
});

test('ffmpeg progress and output file name', () => {
  assert.equal(parseFfmpegProgressSeconds('frame=10\nout_time_us=2500000\nprogress=continue\n'), 2.5);
  assert.equal(parseFfmpegProgressSeconds('out_time_ms=1000000\nout_time_ms=4000000\n'), 4);
  assert.equal(parseFfmpegProgressSeconds('progress=end\n'), null);
  assert.equal(transcodedFileName('My Clip.final.AVI'), 'My Clip.final.mp4');
  assert.equal(transcodedFileName('../../etc/passwd'), 'passwd.mp4');
  assert.equal(transcodedFileName(undefined), 'background.mp4');
});
