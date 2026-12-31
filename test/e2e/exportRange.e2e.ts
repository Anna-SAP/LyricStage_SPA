/**
 * 端到端：导出窗口的「同时导出 MP3」与「导出时段」，两条导出路径都真的导出文件再读回来核对。
 *
 * 素材自带时间码，所以成片里的每一刻都能反查出它来自歌曲的哪一刻：
 * - 歌曲：第 n 秒是 200 + 15n Hz 的纯音；
 * - 背景视频（test/fixtures/video）：横条码 = 哪一条视频 + 它自己的第几个 0.1 秒，两条共 90 秒，整表循环；
 * - 歌词：每 3 秒一句，用与弹窗预览（同一个渲染器）同一时刻的画面比对。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_QUEUED_FRAMES } from '../../src/export/encoderQueue.ts';
import { DIST, KEY, startApp, startGemini } from './app.ts';
import { findChrome, launchChrome, until, type Page } from './chrome.ts';

const SHOTS = process.env.E2E_SCREENSHOT_DIR;
/**
 * 平时（CI）用一分钟的歌和几秒的片段。设了 E2E_EXPORT_LONG 就跑长的一套：2:10 的歌、1:23–2:05 的片段，
 * 整首另外再导一次不带 MP3 的、实时录制也录一次整首，并把导出的文件留在截图目录里（十几分钟）。
 */
const LONG = Boolean(process.env.E2E_EXPORT_LONG);
const SONG_SECONDS = LONG ? 130 : 60;
const START = LONG ? 83 : 47;
const END = LONG ? 125 : 55;
const mmss = (t: number) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
const VIDEOS = [50, 40];
/** 片段开始多久之后背景换到另一条视频（长短两套都会跨过一次切换） */
const CUT = (START < VIDEOS[0] ? VIDEOS[0] : VIDEOS[0] + VIDEOS[1]) - START;
/** 与预览比对歌词的两个时刻（片段里的秒） */
const COMPARE = [3.5, LONG ? 20.7 : 6.3];
const COVER_TIME = 20;
const FIXTURES = path.resolve(import.meta.dirname, '../fixtures/video');

function timecodeSong(): Buffer {
  const rate = 16_000;
  const samples = rate * SONG_SECONDS;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const hz = 200 + 15 * Math.floor(i / rate);
    buf.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * hz * i) / rate)), 44 + i * 2);
  }
  return buf;
}

/** 歌曲第 t 秒时背景视频该显示的位置 */
function expectedVideo(t: number): { clip: number; time: number } {
  const local = t % (VIDEOS[0] + VIDEOS[1]);
  return local < VIDEOS[0] ? { clip: 0, time: local } : { clip: 1, time: local - VIDEOS[0] };
}

/** 装进页面的读取工具：记住页面触发的每一次下载，并能把文件读回来 */
const PAGE_TOOLS = `
  window.__downloads = [];
  (() => {
    const blobs = new Map();
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { const url = create(blob); blobs.set(url, blob); return url; };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) window.__downloads.push({ name: this.download, blob: blobs.get(this.href) });
      return click.call(this);
    };
  })();
  // 排队等着编码的帧最多到过多少（每一帧都占着整幅没压缩的画面）
  window.__peakQueue = 0;
  if (window.VideoEncoder) {
    const encode = VideoEncoder.prototype.encode;
    VideoEncoder.prototype.encode = function (...args) {
      encode.apply(this, args);
      window.__peakQueue = Math.max(window.__peakQueue, this.encodeQueueSize);
    };
  }
  window.__readVideo = async (index, times) => {
    const video = document.createElement('video');
    video.muted = true;
    video.src = URL.createObjectURL(window.__downloads[index].blob);
    await new Promise((ok, no) => { video.onloadeddata = ok; video.onerror = () => no(new Error('打不开导出的视频')); });
    const seek = async (t) => {
      if (Math.abs(video.currentTime - t) < 1e-4) return;
      const done = new Promise((ok) => { video.onseeked = ok; });
      video.currentTime = t;
      await done;
    };
    if (!Number.isFinite(video.duration)) { await seek(1e7); }
    const duration = Number.isFinite(video.duration) ? video.duration : video.currentTime;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const reads = [];
    for (const t of times) {
      // 第 0 帧也要 seek 过去：刚加载好时 <video> 可能还没有把它交出来
      await seek(Math.max(t, 0.005));
      ctx.drawImage(video, 0, 0);
      // 12 条横码在画面高度的 10%–90%（上下留给遮幅黑边）：白、黑、哪一条视频、9 位的 0.1 秒数
      const row = (canvas.height * 0.8) / 12;
      const level = (r) => {
        const { data } = ctx.getImageData(Math.round(canvas.width * 0.01), Math.round(canvas.height * 0.1 + (r + 0.3) * row), Math.round(canvas.width * 0.03), Math.round(row * 0.4));
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2];
        return sum / (data.length / 4) / 3;
      };
      const white = level(0), black = level(1);
      const bits = Array.from({ length: 10 }, (_, i) => (level(i + 2) > (white + black) / 2 ? 1 : 0));
      const read = { t, clip: bits[0], time: parseInt(bits.slice(1).join(''), 2) / 10, contrast: Math.round(white - black) };
      if (window.__references) {
        // 只看已唱歌词的亮字（背景条码压过遮罩后不到 130）：两幅画面亮字的重合程度，0–1
        const got = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        read.lyrics = window.__references.map((ref) => {
          let both = 0, either = 0;
          for (let i = 1; i < got.length; i += 4) {
            const a = got[i] > 180, b = ref[i] > 180;
            if (a && b) both++;
            if (a || b) either++;
          }
          return either ? Math.round((both / either) * 100) / 100 : 0;
        });
      }
      reads.push(read);
    }
    return { duration, width: canvas.width, height: canvas.height, reads };
  };
  /** 每一秒中段的纯音频率 → 它是歌曲的第几秒；offset = 第一次换音的时刻与整秒差多少 */
  window.__readAudio = async (index) => {
    const { name, blob } = window.__downloads[index];
    let data = window.__pcm;
    let rate = window.__pcmRate;
    if (!data || !name.endsWith('.mp4')) {
      const audio = await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(await blob.arrayBuffer());
      data = audio.getChannelData(0);
      rate = audio.sampleRate;
    }
    const duration = data.length / rate;
    const hz = (from, to) => {
      let first = -1, last = -1, count = 0;
      for (let i = Math.round(from * rate); i < Math.round(to * rate) && i + 1 < data.length; i++) {
        if (data[i] < 0 && data[i + 1] >= 0) {
          const at = i + data[i] / (data[i] - data[i + 1]);
          if (first < 0) first = at; else count++;
          last = at;
        }
      }
      return count ? (count * rate) / (last - first) : 0;
    };
    const seconds = [];
    for (let n = 0; n + 0.8 <= duration; n++) seconds.push((hz(n + 0.3, n + 0.7) - 200) / 15);
    return { duration, seconds };
  };
  window.__setReferences = () => { window.__references = []; };
  window.__addReference = () => {
    const canvas = document.querySelector('[data-testid=export-frame-preview]');
    window.__references.push(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data);
  };
`;

/**
 * Linux 版 Chrome 没有 AAC 编码器，逐帧 MP4 这条路在那里走不通。编码器不支持时换成一个替身：
 * 记下收到的 PCM（声音从它核对），写进文件的是等长的静音 AAC 帧。macOS / Windows 上用真的编码器。
 */
const AAC_STAND_IN = `(() => {
  const Real = window.AudioEncoder;
  let standIn = false;
  class StandIn {
    constructor({ output }) { this.output = output; this.parts = []; }
    configure(config) { this.config = config; }
    close() {}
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

const NO_WEBCODECS = `Object.defineProperty(window, 'VideoEncoder', { value: undefined });`;

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : '没有找到 Chrome（可用 CHROME_PATH 指定）';

for (const mode of ['frame-by-frame', 'realtime'] as const) {
  test(`export options, ${mode}`, { skip, timeout: 900_000 }, async (t) => {
    assert.ok(chrome, 'CI 上必须有 Chrome');
    assert.ok(fs.existsSync(path.join(DIST, 'index.html')), '先运行 bun run build');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-export-'));
    const gemini = await startGemini();
    const app = await startApp(gemini.url, path.join(dir, 'data'));
    let p!: Page;
    t.after(async () => {
      await p?.kill().catch(() => {});
      await app.stop();
      gemini.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const file = (name: string, content: string | Buffer) => {
      const full = path.join(dir, name);
      fs.writeFileSync(full, content);
      return full;
    };
    const shot = async (name: string) => {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await p.screenshot(path.join(SHOTS, `导出-${mode}-${name}.png`));
    };
    const downloads = path.join(dir, 'downloads');
    fs.mkdirSync(downloads);

    fs.mkdirSync(path.join(dir, 'profile'));
    p = await launchChrome(chrome, path.join(dir, 'profile'));
    await p.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    await p.send('Page.addScriptToEvaluateOnNewDocument', {
      source: PAGE_TOOLS + (mode === 'realtime' ? NO_WEBCODECS : AAC_STAND_IN),
    });
    await p.open(app.base);
    await p.evaluate(`sessionStorage.setItem('lyricstage.aiAccess.v1', ${JSON.stringify(JSON.stringify({ geminiApiKey: KEY }))})`);
    await p.open(`${app.base}/?`);

    // 做一首每 3 秒一句的歌，配两条背景视频，并给开头选一帧封面
    await p.chooseFile('#audio-mp3-input', file('时间码.wav', timecodeSong()));
    await p.waitFor(`document.body.innerText.includes('可试听核对音频')`);
    const lines = Array.from({ length: Math.floor(SONG_SECONDS / 3) - 1 }, (_, i) => `第 ${i + 1} 句 歌词在这里`);
    await p.chooseFile('#lyric-txt-input', file('歌词.txt', lines.join('\n')));
    await p.waitFor(`document.body.innerText.includes('歌词.txt')`);
    await p.click('生成歌词视频');
    await p.waitFor(`!!document.querySelector('main[data-stage=player] h1')`);
    await p.click('更换背景');
    await p.click('上传视频');
    for (const [i, name] of ['timecode-a-50s.webm', 'timecode-b-40s.webm'].entries()) {
      await p.waitFor(`!!document.querySelector('#bg-video-upload-input:not(:disabled)')`);
      await p.chooseFile('#bg-video-upload-input', path.join(FIXTURES, name));
      await p.waitFor(`document.querySelectorAll('[data-testid=bg-video-thumb]').length === ${i + 1}`);
    }
    await p.evaluate(`document.querySelector('[aria-label*="编辑视频"][aria-label*="timecode-a"], [aria-label*="编辑视频"]').click()`);
    await p.waitFor(`!!document.querySelector('#bg-video-cover-range:not(:disabled)')`);
    await p.fill('#bg-video-cover-range', String(COVER_TIME + 0.05));
    await p.waitFor(`!!document.querySelector('[data-testid=bg-video-cover-reset]:not(:disabled)')`);
    await p.click('关闭背景设置面板');

    const title: string = await p.evaluate(`document.querySelector('main[data-stage=player] h1').innerText.split('\\n')[0]`);
    const dialog = () => p.text('[role=dialog]');
    const startDisabled = () =>
      p.evaluate(`[...document.querySelectorAll('[role=dialog] button')].find((b) => b.innerText.includes('开始合成并下载')).disabled`);
    const setMp3 = async (on: boolean) => {
      await p.evaluate(`(() => { const box = document.querySelector('[data-testid=export-include-mp3]'); if (box.checked !== ${on}) box.click(); })()`);
    };
    const setRange = async (start: string, end: string) => {
      await p.evaluate(`document.querySelector('input[name=export-range-mode][value=custom]').click()`);
      await p.waitFor(`!!document.querySelector('#export-range-start')`);
      await p.fill('#export-range-start', start);
      await p.fill('#export-range-end', end);
    };
    /** 点开始，等完成；返回这次下载的文件名（磁盘上真的有）与页面里的序号 */
    const runExport = async (expectedCount: number) => {
      await p.evaluate('window.__downloads.length = 0');
      for (const name of fs.readdirSync(downloads)) fs.rmSync(path.join(downloads, name));
      const startedAt = Date.now();
      await p.click('开始合成并下载');
      await p.waitFor(`document.querySelector('[role=dialog]').innerText.includes('已准备就绪') || document.querySelector('[role=dialog] .text-red-200')`, 420_000);
      const seconds = (Date.now() - startedAt) / 1000;
      await new Promise((r) => setTimeout(r, 1000));
      const names: string[] = await p.evaluate('window.__downloads.map((d) => d.name)');
      assert.equal(names.length, expectedCount, `${names} / ${await dialog()}`);
      await until('文件写到磁盘', () => {
        const found = fs.readdirSync(downloads).map((n) => n.normalize('NFC'));
        return names.every((n) => found.includes(n));
      });
      assert.equal(fs.readdirSync(downloads).length, expectedCount);
      // 实时录制存成 MP4 还是 WebM 由浏览器支持什么决定
      if (mode === 'realtime') names[0] = names[0].replace(/\.webm$/, '.mp4');
      return { names, seconds };
    };
    const keep = (label: string) => {
      if (!LONG || !SHOTS) return;
      for (const name of fs.readdirSync(downloads)) fs.copyFileSync(path.join(downloads, name), path.join(SHOTS, `${label}-${name}`));
    };
    const reopenDialog = async () => {
      await p.click('关闭导出窗口');
      await p.click('导出视频文件');
      await p.waitFor(`!!document.querySelector('[data-testid=export-frame-preview]')`);
    };
    /** 成片的第 at 秒，画面与声音都应来自歌曲的第 start + at 秒 */
    const checkVideo = async (index: number, start: number, seconds: number, label: string) => {
      const at = [0, 0.5, CUT - 0.25, CUT + 0.25, ...COMPARE.map((x) => x + 0.01), seconds - 0.45]
        .filter((x) => x < seconds - 0.2)
        .sort((a, b) => a - b);
      const video = await p.evaluate(`window.__readVideo(${index}, ${JSON.stringify(at)})`);
      const audio = await p.evaluate(`window.__readAudio(${index})`);
      t.diagnostic(`${label}: ${JSON.stringify({ video, audio: { duration: audio.duration, first: audio.seconds.slice(0, 3), last: audio.seconds.slice(-2) } })}`);
      const slack = mode === 'realtime' ? 0.5 : 0.1;
      assert.ok(Math.abs(video.duration - seconds) <= slack, `${label} 视频时长 ${video.duration}`);
      // 实时录制的画面跟随歌曲的容差就是预览的对时阈值
      const drift = mode === 'realtime' ? 0.45 : 0.11;
      for (const read of video.reads) {
        if (read.t === 0 && start === 0) {
          assert.deepEqual([read.clip, Math.round(read.time)], [0, COVER_TIME], `${label}：从 0 开始时第一帧是封面`);
          continue;
        }
        const want = expectedVideo(start + read.t);
        assert.ok(
          read.clip === want.clip && Math.abs(read.time - want.time) <= drift,
          `${label} 第 ${read.t} 秒：应是第 ${want.clip + 1} 条的 ${want.time} 秒，读到 ${JSON.stringify(read)}`,
        );
      }
      checkAudio(audio, start, seconds, label);
      return video;
    };
    const checkAudio = (audio: { duration: number; seconds: number[] }, start: number, seconds: number, label: string) => {
      assert.ok(Math.abs(audio.duration - seconds) <= (mode === 'realtime' ? 0.5 : 0.15), `${label} 音频时长 ${audio.duration}`);
      const wrong = audio.seconds
        .map((song, n) => ({ n, song }))
        .filter(({ n, song }) => n < Math.floor(seconds) && Math.abs(song - (start + n)) > 0.2);
      assert.deepEqual(wrong, [], `${label}：每一秒的声音都应来自歌曲的同一秒`);
    };

    await p.click('导出视频文件');
    await p.waitFor(`!!document.querySelector('[data-testid=export-frame-preview]')`);

    if (mode === 'frame-by-frame') {
      await t.test('nothing touched: the whole song plus MP3, same names and wording as before', async () => {
        assert.match(await dialog(), /与完整音轨合成为视频文件，并同步导出一份完整 MP3 音频。/);
        assert.match(await p.text('[data-testid=export-range-summary]'), /导出完整时长\s*时长 0[12]:[01]0/);
        await shot('1-默认');
        const { names, seconds } = await runExport(2);
        t.diagnostic(`完整 + MP3 用时 ${seconds} 秒`);
        assert.deepEqual(names, [`${title}.mp4`, `${title}.mp3`]);
        assert.match(await dialog(), /视频与 MP3 音频已准备就绪\n[\s\S]*下载视频与 MP3/);
        await checkVideo(0, 0, SONG_SECONDS, '完整');
        checkAudio(await p.evaluate('window.__readAudio(1)'), 0, SONG_SECONDS, '完整 MP3');
        keep('逐帧-完整+MP3');
      });

      if (LONG) await t.test('MP3 off: only the video is made and downloaded', async () => {
        await reopenDialog();
        await setMp3(false);
        assert.match(await dialog(), /与完整音轨合成为视频文件，不导出 MP3。/);
        const { names, seconds } = await runExport(1);
        t.diagnostic(`完整、不带 MP3 用时 ${seconds} 秒`);
        assert.deepEqual(names, [`${title}.mp4`]);
        assert.match(await dialog(), /视频文件已准备就绪[\s\S]*下载视频文件/);
        assert.doesNotMatch(await dialog(), /下载视频与 MP3|\.mp3/);
        await checkVideo(0, 0, SONG_SECONDS, '完整、不带 MP3');
      });

      await t.test('a range that is not usable is explained in place and cannot be exported', async () => {
        await reopenDialog();
        await setRange(mmss(END), mmss(START));
        assert.match(await p.text('#export-range-error'), /结束必须比开始晚至少 1 秒/);
        assert.equal(await startDisabled(), true);
        await shot('2-时段非法');
        await p.fill('#export-range-end', 'abc');
        assert.match(await p.text('#export-range-error'), /结束时间请按 mm:ss 填写/);
        assert.equal(await startDisabled(), true);
        // 超过歌曲总时长：钳制到结尾
        await p.fill('#export-range-end', '59:00');
        assert.equal(await p.evaluate(`document.querySelector('#export-range-end').value`), mmss(SONG_SECONDS));
        assert.equal(await startDisabled(), false);
        assert.match(await p.text('[data-testid=export-range-summary]'), new RegExp(`${mmss(END)}–${mmss(SONG_SECONDS)}\\s*时长 00:05`));
      });
    }

    for (const [aspect, label, withMp3, size] of [
      ['16:9 横屏', '横屏片段+MP3', true, [1280, 720]],
      ['9:16 竖屏', '竖屏片段', false, [720, 1280]],
    ] as const) {
      const span = `${mmss(START)}–${mmss(END)}`;
      await t.test(`${span}, ${aspect}, MP3 ${withMp3}`, async () => {
        await reopenDialog();
        await p.evaluate(`[...document.querySelectorAll('[role=dialog] button')].find((b) => b.innerText.includes(${JSON.stringify(aspect)})).click()`);
        await setMp3(withMp3);
        await setRange(mmss(START), mmss(END));
        const intro = await dialog();
        assert.ok(intro.includes(`把 ${span} 的逐字动态画面与同一段音频合成`), intro);
        assert.ok(intro.includes(withMp3 ? '并同步导出这一段的 MP3 音频。' : '不导出 MP3。'), intro);
        const summary = await p.text('[data-testid=export-range-summary]');
        assert.ok(summary.includes(`导出 ${span}`) && summary.includes(`时长 ${mmss(END - START)}`), summary);

        // 预览用同一个渲染器：片段里两个时刻对应的歌曲时间，以及误把片段从 0 重新对齐时会看到的画面
        await p.evaluate('window.__setReferences()');
        for (const time of [START + COMPARE[0], START + COMPARE[1], COMPARE[0]]) {
          await p.fill('#export-preview-time', time.toFixed(1));
          await new Promise((r) => setTimeout(r, 1200));
          await p.evaluate('window.__addReference()');
        }
        await p.fill('#export-range-end', mmss(END));
        await p.fill('#export-range-start', mmss(START));
        await shot(`3-${label}-设置`);

        const { names, seconds } = await runExport(withMp3 ? 2 : 1);
        t.diagnostic(`${label} 用时 ${seconds} 秒`);
        const base = `${title}_${span.replace('–', '-').replaceAll(':', '-')}`;
        assert.deepEqual(names, withMp3 ? [`${base}.mp4`, `${base}.mp3`] : [`${base}.mp4`]);
        assert.ok((await dialog()).includes(`已准备就绪（${span}，时长 ${mmss(END - START)}）`), await dialog());
        await shot(`4-${label}-完成`);
        const video = await checkVideo(0, START, END - START, label);
        assert.deepEqual([video.width, video.height], size);
        for (const [i, time] of COMPARE.entries()) {
          const match: number[] = video.reads.find((read: { t: number }) => read.t === time + 0.01).lyrics;
          assert.ok(match[i] > 0.6 && match[i] > match[2] + 0.2, `${label} 第 ${time} 秒的歌词应与原时间轴一致：${match}`);
        }
        if (withMp3) {
          const mp3 = await p.evaluate('window.__readAudio(1)');
          t.diagnostic(`${label} MP3: ${mp3.duration} 秒，${mp3.seconds.slice(0, 3)} … ${mp3.seconds.slice(-2)}`);
          checkAudio(mp3, START, END - START, `${label} 的 MP3`);
        }
        keep(`${mode === 'realtime' ? '实时' : '逐帧'}-${label}`);
        await p.evaluate('window.__references = undefined');
      });
    }

    await t.test('a clip from 0 still opens on the cover', async () => {
      await reopenDialog();
      await setMp3(false);
      await setRange('00:00', '00:06');
      const { names } = await runExport(1);
      assert.deepEqual(names, [`${title}_00-00-00-06.mp4`]);
      await checkVideo(0, 0, 6, '从 0 开始的片段');
    });

    if (mode === 'realtime' && LONG) {
      await t.test('the whole song, recorded in real time', async () => {
        await reopenDialog();
        await setMp3(true);
        await p.evaluate(`document.querySelector('input[name=export-range-mode][value=full]').click()`);
        const { names } = await runExport(2);
        assert.deepEqual(names, [`${title}.mp4`, `${title}.mp3`]);
        await checkVideo(0, 0, SONG_SECONDS, '实时完整');
      });
    }
    if (mode === 'frame-by-frame') {
      const peak: number = await p.evaluate('window.__peakQueue');
      assert.ok(peak > 0 && peak <= MAX_QUEUED_FRAMES, `排队等编码的帧最多 ${peak} 张`);
    }
    assert.deepEqual(p.errors, []);
  });
}
