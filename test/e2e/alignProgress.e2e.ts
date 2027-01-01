/**
 * 端到端：真实 Chrome + 构建好的前端 + 真实 server.ts + 本地模拟的 Gemini。
 * 验证生成按钮下面的对齐进度条：阶段文案跟着服务端走、百分比只增不减、模型还没开始回答时是不确定态（条纹、没有数字）、
 * 模型一句一句返回时百分比跟着前进（流式）、到 100% 才进结果页；模型全部被限流（429）时进度条变红、带着错误文案，可以直接重试。
 * 先 `bun run build` 再 `bun run test:e2e`；不需要真实 Key，不访问外网。没有 Chrome 时跳过（CI 上视为失败）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DIST, KEY, startApp, startGemini } from './app.ts';
import { findChrome, launchChrome, type Page } from './chrome.ts';

/** 12 句：流式返回时每句前进一格 */
const LYRICS = `[Verse 1]\n你把钥匙放在桌边\n说今晚会早点回家\n${Array.from({ length: 10 }, (_, i) => `窗外的灯亮到第 ${i + 1} 盏`).join('\n')}\n`;
const SHOTS = process.env.E2E_SCREENSHOT_DIR;

/** 静音 WAV；70 秒约 1.1 MB，上传时分成 3 片 */
function wav(seconds: number): Buffer {
  const data = 8000 * 2 * seconds;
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
  return buf;
}

interface Sample {
  state: string;
  label: string;
  /** 界面上的百分比数字；不确定态时没有 */
  percent: number | null;
  valueNow: string | null;
  stripes: boolean;
  /** 实心部分的宽度（百分比） */
  filled: number;
  red: boolean;
  text: string;
  button: string;
}

/** 进度条每变一次记一笔（只在制作台记：进了结果页就不该再有进度条） */
const RECORDER = `(() => {
  window.__progress = [];
  let last = '';
  new MutationObserver(() => {
    const el = document.querySelector('main[data-stage=create] [data-testid=align-progress]');
    if (!el) return;
    const bar = el.querySelector('[role=progressbar]');
    const percent = el.querySelector('[data-testid=align-progress-percent]');
    const sample = {
      state: el.dataset.state,
      label: el.querySelector('[data-testid=align-progress-label]').innerText,
      percent: percent ? Number.parseInt(percent.innerText, 10) : null,
      valueNow: bar.getAttribute('aria-valuenow'),
      stripes: !!el.querySelector('[data-testid=align-progress-stripes]'),
      filled: Number.parseFloat(bar.lastElementChild.style.width),
      red: bar.lastElementChild.classList.contains('bg-red-500'),
      text: el.innerText.replace(/已用时 \\d+:\\d+/, ''),
      button: [...document.querySelectorAll('button')].find((b) => b.innerText.includes('生成歌词视频'))?.innerText ?? '',
    };
    const key = JSON.stringify(sample);
    if (key === last) return;
    last = key;
    window.__progress.push(sample);
  }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
})()`;

const chrome = findChrome();
const skip = chrome ? false : process.env.CI ? false : '没有找到 Chrome（可用 CHROME_PATH 指定）';

test('aligning shows a progress bar that only moves forward and turns red when every model is rate limited', { skip, timeout: 180_000 }, async (t) => {
  assert.ok(chrome, 'CI 上必须有 Chrome');
  assert.ok(fs.existsSync(path.join(DIST, 'index.html')), '先运行 bun run build');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-e2e-'));
  const file = (name: string, content: string | Buffer) => {
    const full = path.join(dir, name);
    fs.writeFileSync(full, content);
    return full;
  };
  const gemini = await startGemini();
  // 全部被限流时很快放弃（等一轮约 3 秒，第二轮就超过 5 秒的上限）
  const app = await startApp(gemini.url, path.join(dir, 'data'), {
    AI_RETRY_BASE_MS: '500',
    AI_RETRY_MAX_WAIT_SECONDS: '5',
  });
  const profile = path.join(dir, 'profile');
  fs.mkdirSync(profile);
  const page: Page = await launchChrome(chrome, profile);
  t.after(async () => {
    await page.kill().catch(() => {});
    await app.stop();
    gemini.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  await page.open(app.base);
  await page.evaluate(`sessionStorage.setItem('lyricstage.aiAccess.v1', ${JSON.stringify(JSON.stringify({ geminiApiKey: KEY }))})`);
  await page.open(`${app.base}/?`);
  // 每个请求多等一会儿：上传的每一片、提交任务都看得见
  await page.send('Network.enable');
  await page.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: -1, uploadThroughput: -1 });
  await page.evaluate(RECORDER);

  const samples = (): Promise<Sample[]> => page.evaluate('window.__progress');
  const inPlayer = `!!document.querySelector('main[data-stage=player] h1')`;
  const progressIs = (state: string) => `document.querySelector('[data-testid=align-progress]')?.dataset.state === '${state}'`;
  const shot = async (name: string) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.evaluate(`document.querySelector('[data-testid=align-progress]')?.scrollIntoView({ block: 'center' })`);
    await page.screenshot(path.join(SHOTS, `${name}.png`));
  };
  const assertOnlyForward = (list: Sample[]) => {
    let filled = 0;
    let percent = 0;
    for (const sample of list) {
      assert.ok(sample.filled >= filled, `进度条倒退：${filled} → ${sample.filled}（${sample.label}）`);
      filled = sample.filled;
      if (sample.percent === null) continue;
      assert.ok(sample.percent >= percent, `百分比倒退：${percent} → ${sample.percent}（${sample.label}）`);
      percent = sample.percent;
    }
  };

  await page.chooseFile('#audio-mp3-input', file('你手里的钥匙.wav', wav(70)));
  await page.waitFor(`document.body.innerText.includes('可试听核对音频')`);
  await page.chooseFile('#lyric-txt-input', file('歌词.txt', LYRICS));
  await page.waitFor(`document.body.innerText.includes('歌词.txt')`);

  await t.test('stages follow the server, the number only grows, 100% comes before the result page', async () => {
    // 模型先“听” 3.2 秒，再用 4.8 秒把 12 句分 12 块返回
    gemini.state.delayMs = 8000;
    gemini.state.streamPieces = 12;
    await page.click('生成歌词视频');
    await page.waitFor(`document.querySelector('[data-testid=align-progress-label]')?.innerText === '逐字对齐'`);
    await shot('对齐进度-逐字对齐-等模型开始回答');
    await page.waitFor(
      `document.querySelector('[data-testid=align-progress-label]')?.innerText === '逐字对齐' && !!document.querySelector('[data-testid=align-progress-percent]')`,
    );
    await shot('对齐进度-逐字对齐-百分比');
    await page.waitFor(inPlayer);
    assert.equal(await page.evaluate(`!!document.querySelector('[data-testid=align-progress]')`), false);

    const list = await samples();
    const labels = list.map((s) => s.label).filter((label, i, all) => label !== all[i - 1]);
    assert.deepEqual(labels, ['上传音频', '提交对齐任务', '准备音频', '逐字对齐', '对齐完成']);
    assertOnlyForward(list);
    assert.ok(list.every((s) => s.state !== 'failed' && !s.red));
    assert.ok(list.every((s) => s.button === '' || s.button.includes('正在生成歌词视频')), '按钮不再重复阶段文案');

    // 上传：真实进度，3 片各一个数字
    const upload = list.filter((s) => s.label === '上传音频');
    assert.deepEqual(upload.map((s) => s.percent), [2, 8, 14]);
    assert.ok(upload.every((s) => !s.stripes && s.valueNow === String(s.percent)));

    // 对齐：模型还没开始回答时没有进度 → 条纹，没有数字，也没有 aria-valuenow
    const aligning = list.filter((s) => s.label === '逐字对齐');
    const firstNumber = aligning.findIndex((s) => s.percent !== null);
    assert.ok(firstNumber > 0, `对齐一开始应该是不确定态：${JSON.stringify(aligning.map((s) => s.percent))}`);
    const listening = aligning.slice(0, firstNumber);
    assert.ok(listening.every((s) => s.stripes && s.valueNow === null && s.filled === 45));
    // 模型一句一句返回：百分比是真实的（已返回的句子数），一路往前，不再回到条纹
    const answering = aligning.slice(firstNumber);
    const numbers = answering.map((s) => s.percent);
    assert.ok(answering.every((s) => s.percent !== null && !s.stripes && s.valueNow === String(s.percent) && s.filled === s.percent), JSON.stringify(answering));
    assert.ok(new Set(numbers).size >= 2, `对齐阶段的百分比应该前进：${numbers.join(',')}`);
    assert.ok(numbers.every((n) => n! >= 45 && n! <= 94), numbers.join(','));
    assert.ok(numbers.at(-1)! >= 60, numbers.join(','));

    // 结果页之前的最后一笔是 100%
    const done = list.at(-1)!;
    assert.deepEqual(
      { state: done.state, percent: done.percent, filled: done.filled, stripes: done.stripes },
      { state: 'done', percent: 100, filled: 100, stripes: false },
    );
    assert.ok(list.slice(0, -1).every((s) => s.filled < 100 && s.percent !== 100), '没做完不会显示 100%');
    assert.deepEqual(page.errors, []);
  });

  await t.test('every model rate limited (429): the bar turns red with the error, and retrying works', async () => {
    await page.click('制作新视频');
    await page.waitFor(`!!document.querySelector('main[data-stage=create]')`);
    // 换一份歌词：没有保存的结果，必须调用模型；音频已经在服务器上，不再上传
    await page.chooseFile('#lyric-txt-input', file('新歌词.txt', LYRICS.replace('早点', '晚点')));
    await page.waitFor(`document.body.innerText.includes('新歌词.txt')`);
    await page.evaluate('window.__progress.length = 0');
    gemini.state.delayMs = 0;
    gemini.state.streamPieces = 1;
    gemini.state.limited = true;

    await page.click('生成歌词视频');
    await page.waitFor(`document.querySelector('[data-testid=align-progress-label]')?.innerText === '等待限流恢复'`);
    await shot('对齐进度-等待限流恢复');
    await page.waitFor(progressIs('failed'));
    await shot('对齐进度-失败');

    const list = await samples();
    assertOnlyForward(list);
    assert.ok(list.every((s) => s.label !== '上传音频'));
    const waiting = list.filter((s) => s.label === '等待限流恢复');
    assert.ok(waiting.every((s) => s.stripes && s.percent === null && /约 \d+ 秒后自动重试/.test(s.text)));

    const failed = list.at(-1)!;
    assert.equal(failed.state, 'failed');
    assert.equal(failed.label, '逐字对齐失败');
    assert.ok(failed.red && !failed.stripes && failed.percent === null);
    assert.equal(failed.filled, 45, '停在出错的地方，不退回 0 也不假装完成');
    assert.match(failed.text, /限流|429/);
    // 错误只出现在进度条里一次，生成按钮恢复可用
    assert.equal(await page.evaluate(`document.querySelectorAll('main[data-stage=create] [role=alert]').length`), 1);
    assert.equal(
      await page.evaluate(`[...document.querySelectorAll('button')].find((b) => b.innerText.includes('生成歌词视频')).disabled`),
      false,
    );

    gemini.state.limited = false;
    await page.evaluate('window.__progress.length = 0');
    await page.click('重试');
    await page.waitFor(inPlayer, 60_000);
    const retried = await samples();
    assertOnlyForward(retried);
    assert.ok(retried.every((s) => !s.red));
    assert.equal(retried.at(-1)!.percent, 100);
    assert.deepEqual(page.errors, []);
  });

  await t.test('without a lyrics file: recognising the lyrics is a stage of its own in the same bar', async () => {
    await page.click('制作新视频');
    await page.waitFor(`!!document.querySelector('main[data-stage=create]')`);
    await page.click('清除');
    await page.waitFor(`!document.body.innerText.includes('新歌词.txt')`);
    await page.evaluate('window.__progress.length = 0');
    gemini.state.transcribeDelayMs = 2000;
    gemini.state.delayMs = 2000;

    await page.click('生成歌词视频');
    await page.waitFor(`document.querySelector('[data-testid=align-progress-label]')?.innerText === '识别歌词'`);
    await shot('对齐进度-识别歌词');
    await page.waitFor(inPlayer, 60_000);

    const list = await samples();
    const labels = list.map((s) => s.label).filter((label, i, all) => label !== all[i - 1]);
    assert.deepEqual(labels, ['提交对齐任务', '准备音频', '识别歌词', '逐字对齐', '对齐完成']);
    assertOnlyForward(list);
    assert.ok(list.filter((s) => s.label === '识别歌词').every((s) => s.stripes && s.percent === null));
    assert.equal(list.at(-1)!.percent, 100);
    assert.deepEqual(page.errors, []);
  });
});
