import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DIST, startApp, startGemini } from './app.ts';
import { findChrome, launchChrome, until } from './chrome.ts';

const SEED = `(() => { let s = 7; Math.random = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; }; const cid = CanvasRenderingContext2D.prototype.createImageData; CanvasRenderingContext2D.prototype.createImageData = function (...a) { s = 7; return cid.apply(this, a); }; })();
(() => {
  const mix = (h, v) => Math.imul(h ^ v, 16777619) >>> 0;
  window.__v = { frames: 0, hash: 2166136261 }; window.__a = { chunks: 0, hash: 2166136261 };
  const VF = window.VideoFrame, AD = window.AudioData;
  window.VideoFrame = function (canvas, init) {
    const d = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let h = window.__v.hash;
    for (let i = 0; i < d.length; i += 12) h = mix(h, d[i] | (d[i + 1] << 8) | (d[i + 2] << 16));
    window.__v.hash = mix(mix(h, init.timestamp), init.duration);
    if (window.__v.frames % 9 === 0) { const g = []; const W = canvas.width; for (let y = 4; y < canvas.height; y += 8) for (let x = 4; x < W; x += 8) g.push(d[(y * W + x) * 4 + 1]); (window.__sig ??= []).push(init.timestamp, ...g); }
    (window.__fh ??= []).push(h); window.__v.frames++;
    return new VF(canvas, init);
  };
  window.AudioData = function (init) {
    let h = window.__a.hash; const b = new Uint32Array(init.data.buffer);
    for (let i = 0; i < b.length; i++) h = mix(h, b[i]);
    window.__a.hash = mix(mix(h, init.timestamp), init.numberOfFrames); window.__a.chunks++;
    return new AD(init);
  };
})();`;
const AAC_STAND_IN = `(() => {
  const Real = window.AudioEncoder;
  let standIn = false;
  class StandIn {
    constructor({ output }) { this.output = output; this.parts = []; }
    configure(config) { this.config = config; }
    encode(audio) {
      const part = new Float32Array(audio.numberOfFrames);
      audio.copyTo(part, { planeIndex: 0, format: 'f32-planar' });
      this.parts.push(part);
    }
    async flush() {
      const { sampleRate } = this.config;
      const pcm = new Float32Array(this.parts.reduce((sum, part) => sum + part.length, 0));
      let at = 0;
      for (const part of this.parts) { pcm.set(part, at); at += part.length; }
      window.__pcm = pcm;
      window.__pcmRate = sampleRate;
      const description = new Uint8Array(sampleRate === 48000 ? [0x11, 0x88] : [0x12, 0x08]);
      const us = (samples) => Math.round((samples / sampleRate) * 1e6);
      for (let i = 0; i < pcm.length; i += 1024) {
        const data = new Uint8Array([0x01, 0x18, 0x20, 0x07]);
        this.output(
          new EncodedAudioChunk({ type: 'key', timestamp: us(i), duration: us(1024), data }),
          { decoderConfig: { codec: 'mp4a.40.2', sampleRate, numberOfChannels: 1, description } },
        );
      }
    }
  }
  window.AudioEncoder = function (init) { return standIn ? new StandIn(init) : new Real(init); };
  window.AudioEncoder.isConfigSupported = async (config) => {
    const real = await Real.isConfigSupported(config);
    standIn = !real.supported;
    return { config, supported: true };
  };
})();`;
function boxes(buf: Buffer) {
  const out: Record<string, string> = {};
  for (let i = 0; i < buf.length; ) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    if (size === 1) size = Number(buf.readBigUInt64BE(i + 8));
    if (size === 0) size = buf.length - i;
    out[type] = `${size}:${crypto.createHash('sha256').update(buf.subarray(i, i + size)).digest('hex').slice(0, 16)}`;
    i += size;
  }
  return out;
}
test('TEMP default export equals main', { timeout: 600_000 }, async (t) => {
  const results: any[] = [];
  for (const [label, dist] of [['main', process.env.BASE_DIST!], ['main-again', process.env.BASE_DIST!], ['new', DIST]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'base-'));
    const gemini = await startGemini();
    const app = await startApp(gemini.url, path.join(dir, 'data'), dist);
    fs.mkdirSync(path.join(dir, 'p')); fs.mkdirSync(path.join(dir, 'd'));
    const p = await launchChrome(findChrome()!, path.join(dir, 'p'));
    await p.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(dir, 'd') });
    await p.send('Page.addScriptToEvaluateOnNewDocument', { source: SEED + AAC_STAND_IN });
    await p.open(app.base);
    await p.click('示例');
    await p.waitFor(`!!document.querySelector('main[data-stage=player] h1')`);
    await p.click('更换背景');
    await p.click('上传视频');
    await p.waitFor(`!!document.querySelector('#bg-video-upload-input:not(:disabled)')`);
    await p.chooseFile('#bg-video-upload-input', path.resolve('test/fixtures/video/timecode-a-50s.webm'));
    await p.waitFor(`document.querySelectorAll('[data-testid=bg-video-thumb]').length === 1`);
    await p.click('关闭背景设置面板');
    await p.click('导出视频文件');
    await p.waitFor(`!!document.querySelector('[data-testid=export-frame-preview]')`);
    await p.click('开始合成并下载');
    await p.waitFor(`document.querySelector('[role=dialog]').innerText.includes('已准备就绪')`, 200_000);
    await until('two files', () => fs.readdirSync(path.join(dir, 'd')).filter((n) => /\.mp[34]$/.test(n)).length === 2);
    const files = Object.fromEntries(fs.readdirSync(path.join(dir, 'd')).sort().map((n) => {
      const buf = fs.readFileSync(path.join(dir, 'd', n));
      return [n, n.endsWith('.mp4') ? boxes(buf) : crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)];
    }));
    t.diagnostic(`${label} ${JSON.stringify({ files, video: await p.evaluate('window.__v'), audio: await p.evaluate('window.__a'), dialog: await p.text('[role=dialog]') })}`);
    results.push({ files, sig: await p.evaluate('window.__sig'), fh: await p.evaluate('window.__fh') });
    await p.kill(); await app.stop(); gemini.close();
  }
  for (const [a, b] of [[0, 1], [0, 2], [1, 2]]) {
    const x = results[a].sig, y = results[b].sig; let max = 0, sum = 0, n = 0, big = 0;
    const per = x.length / 60;
    let timestamps = true;
    for (let i = 0; i < x.length; i++) {
      if (i % per === 0) { if (x[i] !== y[i]) timestamps = false; continue; }
      const dd = Math.abs(x[i] - y[i]); max = Math.max(max, dd); sum += dd; n++; if (dd > 3) big++;
    }
    t.diagnostic(`CMP ${a}-${b} len ${x.length}/${y.length} timestamps ${timestamps} max ${max} mean ${(sum / n).toFixed(4)} over3 ${big}/${n}`);
  }
});
