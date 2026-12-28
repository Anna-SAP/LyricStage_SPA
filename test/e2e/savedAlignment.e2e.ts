/**
 * 端到端：真实 Chrome + 构建好的前端 + 真实 server.ts + 本地模拟的 Gemini（按调用次数计数）。
 * 验证“对齐结果保存在浏览器里、关掉再打开直接复用、不再调用模型”。
 * 先 `bun run build` 再 `bun run test:e2e`；不需要真实 Key，不访问外网。没有 Chrome 时跳过（CI 上视为失败）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { findChrome, launchChrome, until, type Page } from './chrome.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const DIST = path.join(ROOT, 'dist');
const KEY = 'AIzaSyVISITORkeyForSavedAlignmentE2E0-FAKE';
const LYRICS = '[Verse 1]\n趁面还没坨 我想问你\n几件小事情\n';
const SHOTS = process.env.E2E_SCREENSHOT_DIR;

const listen = (server: http.Server | net.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)),
  );

/** 模拟 Gemini：主模型一直被限流（所以总会降级到 gemini-helium），每次对齐给出不同的时间 */
async function startGemini() {
  const state = { calls: [] as string[], alignments: 0, delayMs: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const model = req.url?.match(/models\/([^:/?]+):generateContent/)?.[1] ?? 'other';
      state.calls.push(model);
      const reply = (status: number, body: unknown, delay = 0) =>
        setTimeout(() => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)), delay);
      const generated = (text: string, delay = 0) =>
        reply(200, { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] }, delay);
      if (model === 'gemini-4-hydrogen') {
        return reply(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details: [] } });
      }
      if (model === 'gemini-3.5-transcribe') return generated('趁面还没坨\n几件小事情');
      state.alignments += 1;
      const prompt = String(raw.match(/Indexed Lyrics JSON:\\n(\[.*?\])"/)?.[1] ?? '[]').replace(/\\"/g, '"');
      const lines = (JSON.parse(prompt) as Array<{ lineIndex: number; tokenCount: number }>).map((line, i) => {
        const start = 1 + i * 3 + state.alignments / 10;
        return {
          lineIndex: line.lineIndex,
          start,
          end: start + 2,
          energyLevel: 0.6,
          tokenStarts: Array.from({ length: line.tokenCount }, (_, k) => start + (k * 2) / line.tokenCount),
        };
      });
      const analysis = {
        directionId: 'velvet_cinema',
        moodLabelZh: '温暖悼念',
        visualRationaleZh: '测试',
        bpmEstimate: 84,
        genreFeelZh: '民谣',
        songTitleGuess: '这里有人',
      };
      generated(JSON.stringify({ analysis, lines }), state.delayMs);
    });
  });
  const port = await listen(server);
  return { state, url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

async function startApp(geminiUrl: string, dataDir: string) {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '',
      NODE_ENV: 'production',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: DIST,
      GEMINI_BASE_URL: geminiUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  await until('服务启动', () => fetch(`${base}/api/health`).then((r) => r.ok, () => false)).catch((err) => {
    throw new Error(`${err.message}\n${output}`);
  });
  return {
    base,
    // 等进程真正退出：它退出前还会写用量账本，抢在前面删目录会失败
    stop: async () => {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
    },
  };
}

/** 12 秒静音 WAV；seed 不同则内容不同 */
function wav(seed: number): Buffer {
  const data = 8000 * 2 * 12;
  const buf = Buffer.alloc(44 + data);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + data, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(data, 40);
  buf.writeInt16LE(seed, 44);
  return buf;
}

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : '没有找到 Chrome（可用 CHROME_PATH 指定）';

test('alignment results survive closing the browser and are reused without calling the model', { skip, timeout: 240_000 }, async (t) => {
  assert.ok(chrome, 'CI 上必须有 Chrome');
  assert.ok(fs.existsSync(path.join(DIST, 'index.html')), '先运行 bun run build');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-e2e-'));
  const file = (name: string, content: string | Buffer) => {
    const full = path.join(dir, name);
    fs.writeFileSync(full, content);
    return full;
  };
  const profile = (name: string) => {
    const full = path.join(dir, `profile-${name}`);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };
  const gemini = await startGemini();
  const app = await startApp(gemini.url, path.join(dir, 'data'));
  let page: Page | null = null;
  t.after(async () => {
    await page?.kill().catch(() => {});
    await app.stop();
    gemini.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const song = file('这里有人.wav', wav(1));
  const lyrics = file('歌词.txt', LYRICS);

  /** 打开（或重新打开）浏览器与网页；withKey = 用户填了自己的 Key（只在本标签页） */
  const reopen = async (name: string, withKey: boolean, initScript?: string) => {
    if (page) {
      assert.deepEqual(page.errors, []);
      await page.kill();
    }
    page = await launchChrome(chrome, profile(name));
    if (initScript) await page.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
    await page.open(app.base);
    if (withKey) {
      await page.evaluate(`sessionStorage.setItem('lyricstage.aiAccess.v1', ${JSON.stringify(JSON.stringify({ geminiApiKey: KEY }))})`);
      await page.open(`${app.base}/?`);
    }
    return page;
  };
  const choose = async (p: Page, audioFile: string, lyricFile: string | null) => {
    await p.chooseFile('#audio-mp3-input', audioFile);
    await p.waitFor(`document.body.innerText.includes('可试听核对音频')`);
    if (lyricFile) await p.chooseFile('#lyric-txt-input', lyricFile);
    if (lyricFile) await p.waitFor(`document.body.innerText.includes(${JSON.stringify(path.basename(lyricFile))})`);
  };
  const generate = async (p: Page) => {
    const before = gemini.state.calls.length;
    await p.click('生成歌词视频');
    await p.waitFor(`!!document.querySelector('main[data-stage=player] h1')`);
    return gemini.state.calls.length - before;
  };
  const lineTimes = async (p: Page): Promise<string[]> => {
    if (!(await p.evaluate(`!!document.querySelector('[aria-label="时间轴微调面板"]')`))) await p.click('微调时间轴');
    await p.waitFor(`!!document.querySelector('[aria-label="时间轴微调面板"]')`);
    return p.evaluate(
      `[...document.querySelectorAll('[aria-label="时间轴微调面板"] span')].map((s) => s.innerText).filter((s) => s.includes('→'))`,
    );
  };
  const hint = (p: Page) => p.text('[data-testid=saved-alignment-hint]');
  const notice = (p: Page) => p.text('[data-testid=saved-alignment-notice]');
  const shot = async (p: Page, name: string) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await p.screenshot(path.join(SHOTS, `${name}.png`));
    const { data } = await p.send('Page.captureScreenshot', { format: 'jpeg', quality: 55, clip: { x: 0, y: 0, width: 1280, height: 1500, scale: 0.7 } });
    for (let i = 0; i < data.length; i += 4000) console.log(`SHOT ${name} ${data.slice(i, i + 4000)}`);
  };
  let edited: string[] = [];
  let original: string[] = [];

  await t.test('first time: the model is called; nudged times are kept too', async () => {
    const p = await reopen('main', true);
    await choose(p, song, lyrics);
    assert.equal(await hint(p), '');
    assert.ok((await generate(p)) > 0);
    assert.match(await p.text('body'), /已自动改用 gemini-helium/);
    assert.equal(await notice(p), '');
    original = await lineTimes(p);
    assert.equal(original.length, 2);
    await p.click('将第 2 行延后 0.1 秒');
    await p.click('将第 2 行延后 0.1 秒');
    await p.click('全局提前 0.1 秒');
    edited = await lineTimes(p);
    assert.notDeepEqual(edited, original);
    await new Promise((r) => setTimeout(r, 500));
  });

  await t.test('browser killed and reopened: reused with no key, no upload, no model call', async () => {
    const p = await reopen('main', false);
    // 改了文件名、换行符、空行，还加了译文：仍是同一首歌、同一份歌词
    await choose(
      p,
      file('改过名字.wav', wav(1)),
      file('歌词 副本.txt', LYRICS.replace('问你', '问你 / Let me ask you').replace(/\n/g, '\r\n\r\n')),
    );
    await p.waitFor(`!!document.querySelector('[data-testid=saved-alignment-hint]')`);
    assert.match(await hint(p), /对齐过.*含你的时间轴微调.*不消耗 tokens/s);
    await shot(p, '制作台-已有结果');
    assert.equal(await generate(p), 0);
    assert.match(await notice(p), /已直接使用.*保存的对齐结果.*由 gemini-helium 对齐，当时 gemini-4-hydrogen 暂时不可用.*含你的时间轴微调.*没有调用模型/s);
    assert.deepEqual(await lineTimes(p), edited);
    const apiCalls: string[] = await p.evaluate(
      `performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => p.startsWith('/api/'))`,
    );
    assert.deepEqual([...new Set(apiCalls)], ['/api/config']);
    assert.ok(await p.evaluate(`[...document.querySelectorAll('input')].some((i) => i.value === 'Let me ask you')`));
    await p.evaluate('scrollTo(0, 0)');
    await shot(p, '播放页-复用结果');

    // 没有 Key 时重新对齐：说明原因，现有的作品不受影响
    await p.click('重新对齐');
    await p.waitFor(`document.querySelector('[data-testid=saved-alignment-notice]')?.innerText.includes('AI 访问')`);
    assert.deepEqual(await lineTimes(p), edited);
    await p.click('关闭 AI 访问窗口');

    await p.click('去掉微调');
    await until('微调已去掉', async () => (await lineTimes(p)).join() === original.join());
    await new Promise((r) => setTimeout(r, 500));
  });

  await t.test('a fresh alignment on request keeps the look and replaces the saved result', async () => {
    const p = await reopen('main', true);
    await choose(p, song, lyrics);
    assert.equal(await generate(p), 0);
    assert.deepEqual(await lineTimes(p), original, 'removed edits stay removed');
    await p.click('歌词颜色');
    await p.waitFor(`!!document.querySelector('[aria-label="歌词颜色设置面板"]')`);
    const colour = await p.evaluate(`(() => {
      const swatch = [...document.querySelectorAll('[aria-label="歌词颜色设置面板"] button[aria-pressed=false]')].at(-1);
      swatch.click();
      return swatch.innerText;
    })()`);
    const before = gemini.state.alignments;
    await p.click('重新对齐');
    await p.waitFor(`!document.querySelector('[data-testid=saved-alignment-notice]')`);
    assert.equal(gemini.state.alignments, before + 1);
    if (!(await p.evaluate(`!!document.querySelector('[aria-label="歌词颜色设置面板"]')`))) await p.click('歌词颜色');
    assert.equal(await p.text('[aria-label="歌词颜色设置面板"] button[aria-pressed=true]'), colour);
    const renewed = await lineTimes(p);
    assert.notDeepEqual(renewed, original);

    await p.click('制作新视频');
    await p.waitFor(`!!document.querySelector('[data-testid=saved-alignment-hint]')`);
    assert.equal(await generate(p), 0);
    assert.deepEqual(await lineTimes(p), renewed);
  });

  await t.test('changed lyrics or changed audio are aligned again', async () => {
    const p = await reopen('main', true);
    await choose(p, song, file('新歌词.txt', LYRICS.replace('几件', '两件')));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await hint(p), '');
    assert.ok((await generate(p)) > 0);
    await p.click('制作新视频');
    await choose(p, file('另一版.wav', wav(2)), lyrics);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await hint(p), '');
    assert.ok((await generate(p)) > 0);
  });

  await t.test('without a lyrics file the recognised lyrics are reused as well', async () => {
    let p = await reopen('main', true);
    await choose(p, song, null);
    assert.ok((await generate(p)) > 0);
    const times = await lineTimes(p);
    p = await reopen('main', false);
    await choose(p, song, null);
    assert.equal(await generate(p), 0);
    assert.deepEqual(await lineTimes(p), times);
  });

  await t.test('closed while aligning: the running job is picked up instead of paying twice', async () => {
    gemini.state.delayMs = 4000;
    const slow = file('慢.txt', LYRICS.replace('几件', '三件'));
    let p = await reopen('main', true);
    await choose(p, song, slow);
    const before = gemini.state.alignments;
    await p.click('生成歌词视频');
    await until('模型已在对齐', () => gemini.state.alignments > before);
    p = await reopen('main', true);
    await choose(p, song, slow);
    await generate(p);
    assert.equal(gemini.state.alignments, before + 1);
    gemini.state.delayMs = 0;
    await p.click('制作新视频');
    await p.waitFor(`!!document.querySelector('[data-testid=saved-alignment-hint]')`);
  });

  for (const [name, script] of [
    ['throws', `Object.defineProperty(IDBFactory.prototype, 'open', { value() { throw new DOMException('no', 'SecurityError'); } })`],
    ['never answers', `Object.defineProperty(IDBFactory.prototype, 'open', { value() { return {}; } })`],
    [
      'is full',
      `const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (...a) { const r = put.apply(this, a); this.transaction.abort(); return r; }`,
    ],
  ]) {
    await t.test(`storage ${name}: alignment still works and says it was not saved`, async () => {
      const p = await reopen(`broken-${name.replace(/\W/g, '')}`, true, script);
      await choose(p, song, lyrics);
      assert.ok((await generate(p)) > 0);
      assert.match(await p.text('body'), /没能保存在这个浏览器里/);
    });
  }
});
