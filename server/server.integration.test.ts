/**
 * 集成测试：启动真实的 server.ts 子进程 + 本地 mock Gemini（GEMINI_BASE_URL），
 * 不需要真实 API Key，也不访问外网。验证：
 *  - 未授权 / 超限请求不会触达 Gemini（mock 收不到请求）
 *  - 原版模型兜底顺序与 thinking 档位
 *  - BYOK Key 只随请求转发，不进日志
 *  - 熔断、上限与分享体积超限返回清楚的中文 JSON 错误
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildSharePayload } from '../src/core/sharePayload.ts';
import { readTitleCardControls, resolveMoodLabel } from '../src/core/titleCard.ts';
import { readLyricColor, resolveLyricInk } from '../src/core/lyricColor.ts';
import { getBackgroundVideos, getVideoBackgroundCover } from '../src/core/backgroundVideo.ts';
import type { CustomBackground, LyricVideoProject } from '../src/types/lyricVideo';
import { matchGenerateUrl, sendGenerateReply } from '../test/fixtures/fakeGeminiReply.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const OWNER_KEY = 'AIzaSyOWNERkeyForIntegrationTests000000-FAKE';
const VISITOR_KEY = 'AIzaSyVISITORkeyForIntegrationTests1111-FAKE';
const LYRIC_LINE = 'A blue rim, chipped where you used to drink';

interface MockCall {
  kind: 'generate' | 'interaction';
  model: string;
  apiKey: string;
  thinking: string;
}

type MockBehavior = (
  call: MockCall,
  body: Record<string, unknown>,
) => { status: number; body: unknown; delayMs?: number };

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function alignmentJson(lineCount: number) {
  return JSON.stringify({
    analysis: {
      directionId: 'nocturne_editorial',
      moodLabelZh: '午夜倾诉',
      visualRationaleZh: '测试',
      bpmEstimate: 90,
      genreFeelZh: '独立流行',
      songTitleGuess: 'Test Song',
    },
    lines: Array.from({ length: lineCount }, (_, i) => ({
      lineIndex: i,
      start: i * 2,
      end: i * 2 + 1.5,
      energyLevel: 0.5,
      tokenStarts: [i * 2, i * 2 + 0.5],
    })),
  });
}

async function startMockGemini(behavior: { current: MockBehavior }) {
  const calls: MockCall[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url || '';
      const genMatch = matchGenerateUrl(url);
      const isInteraction = /\/interactions(\?|$)/.test(url);
      const gc = (body.generationConfig as { thinkingConfig?: { thinkingLevel?: string } }) || {};
      const ic = (body.generation_config as { thinking_level?: string }) || {};
      const call: MockCall = {
        kind: isInteraction ? 'interaction' : 'generate',
        model: genMatch ? genMatch.model : String(body.model || ''),
        apiKey: String(req.headers['x-goog-api-key'] || ''),
        thinking: String(gc.thinkingConfig?.thinkingLevel || ic.thinking_level || '').toUpperCase(),
      };
      calls.push(call);
      const out = behavior.current(call, body);
      setTimeout(() => void sendGenerateReply(res, out, Boolean(genMatch?.stream)), out.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { server, calls, baseUrl: `http://127.0.0.1:${port}` };
}

function okGenerate(text: string, tokens = 100) {
  return {
    status: 200,
    body: {
      candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
      usageMetadata: { totalTokenCount: tokens },
    },
  };
}

function unavailable() {
  return { status: 503, body: { error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' } } };
}

async function startApp(env: Record<string, string>) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-it-'));
  const staticDir = path.join(dataDir, 'static');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>t</title>');
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '',
      NODE_ENV: 'production',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: staticDir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (d) => (output += d));
  child.stderr?.on('data', (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return {
    base,
    dataDir,
    child,
    exited,
    logs: () => output,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((r) => child.once('exit', r));
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** 1 秒静音 WAV，足够走通上传与对齐流程（< 600KB 不触发 ffmpeg 降采样） */
function silentWav(seconds = 1, sampleRate = 8000): Buffer {
  const samples = seconds * sampleRate;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { nonJson: text.slice(0, 80) };
  }
  return { status: res.status, json, headers: res.headers };
}

async function uploadAudio(base: string): Promise<string> {
  const wav = silentWav();
  const r = await postJson(`${base}/api/upload-audio/chunk`, {
    uploadId: 'it_upload_1',
    chunkIndex: 0,
    totalChunks: 1,
    chunkBase64: wav.toString('base64'),
    mimeType: 'audio/wav',
    fileName: 'silence.wav',
  });
  assert.equal(r.status, 200);
  return String(r.json.serverAudioId);
}

/** 分片上传一段“视频”字节，返回 serverVideoId。 */
async function uploadVideo(
  base: string,
  bytes: Buffer,
  opts: { uploadId: string; chunkBytes?: number; mimeType?: string; fileName?: string },
): Promise<string> {
  const chunkBytes = opts.chunkBytes ?? 1024 * 1024;
  const totalChunks = Math.max(1, Math.ceil(bytes.byteLength / chunkBytes));
  let id = '';
  for (let idx = 0; idx < totalChunks; idx += 1) {
    const r = await postJson(`${base}/api/upload-video/chunk`, {
      uploadId: opts.uploadId,
      chunkIndex: idx,
      totalChunks,
      totalBytes: bytes.byteLength,
      chunkBase64: bytes.subarray(idx * chunkBytes, (idx + 1) * chunkBytes).toString('base64'),
      mimeType: opts.mimeType ?? 'video/webm',
      fileName: opts.fileName ?? 'clip.webm',
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.complete, idx === totalChunks - 1);
    if (r.json.serverVideoId) id = String(r.json.serverVideoId);
  }
  assert.ok(id);
  return id;
}

const HAS_FFMPEG_FOR_TESTS =
  spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

/** 假 yt-dlp（不联网，按链接参数表演各种情况），见 test/fixtures/fake-yt-dlp.mjs */
const FAKE_YTDLP = path.join(ROOT, 'test/fixtures/fake-yt-dlp.mjs');

async function waitForUrlImport(base: string, jobId: string) {
  for (let i = 0; i < 300; i += 1) {
    const r = await fetch(`${base}/api/video/import-url/${jobId}`);
    const json = (await r.json()) as Record<string, unknown>;
    if (json.status !== 'pending') return json;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('url import timeout');
}

const indexedLyrics = [
  { lineIndex: 0, text: LYRIC_LINE, tokens: [{ tokenIndex: 0, token: 'A' }, { tokenIndex: 1, token: 'blue' }] },
  { lineIndex: 1, text: 'Second line here', tokens: [{ tokenIndex: 0, token: 'Second' }, { tokenIndex: 1, token: 'line' }] },
];

async function waitForJob(base: string, jobId: string, headers: Record<string, string> = {}) {
  for (let i = 0; i < 200; i += 1) {
    const r = await fetch(`${base}/api/align/status/${jobId}`, { headers });
    const json = (await r.json()) as Record<string, unknown>;
    if (json.status !== 'pending') return json;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('job timeout');
}

test('server integration with mock Gemini', async (t) => {
  const behavior: { current: MockBehavior } = { current: () => okGenerate(alignmentJson(2)) };
  const mock = await startMockGemini(behavior);
  t.after(() => mock.server.close());

  await t.test('byok (default): no credentials -> 401 and Gemini is never called', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, GEMINI_API_KEY: OWNER_KEY, ACCESS_CODES: 'a:alice-code' });
    try {
      const audioId = await uploadAudio(app.base);
      const before = mock.calls.length;
      const r1 = await postJson(`${app.base}/api/align/start`, { serverAudioId: audioId, duration: 1, indexedLyrics });
      assert.equal(r1.status, 401);
      assert.equal(r1.json.code, 'AI_ACCESS_REQUIRED');
      const r2 = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines: [{ lineIndex: 0, originalText: LYRIC_LINE }] },
        { 'x-access-code': 'alice-code' },
      );
      assert.equal(r2.status, 401, 'invite code is ignored in byok mode');
      assert.equal(mock.calls.length, before, 'owner key must not be used');
    } finally {
      await app.stop();
    }
  });

  await t.test('owner key via invite: original fallback order and thinking levels; logs are clean', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      GEMINI_API_KEY: OWNER_KEY,
      ACCESS_MODE: 'invite',
      ACCESS_CODES: 'alice:alice-code',
    });
    try {
      const audioId = await uploadAudio(app.base);
      mock.calls.length = 0;
      behavior.current = (call) =>
        call.model === 'gemini-4-hydrogen' ? unavailable() : okGenerate(alignmentJson(2));
      const start = await postJson(
        `${app.base}/api/align/start`,
        { serverAudioId: audioId, duration: 1, indexedLyrics, fileName: 'secret-song.wav' },
        { 'x-access-code': 'alice-code' },
      );
      assert.equal(start.status, 202);
      const job = await waitForJob(app.base, String(start.json.jobId));
      assert.equal(job.status, 'completed');
      const result = job.result as { lines: unknown[]; analysis: { directionId: string } };
      assert.equal(result.lines.length, 2);
      assert.equal(result.analysis.directionId, 'nocturne_editorial');
      assert.deepEqual(
        mock.calls.map((c) => `${c.model}/${c.thinking}`),
        ['gemini-4-hydrogen/LOW', 'gemini-3.5-flash-lite/MINIMAL'],
      );
      assert.ok(mock.calls.every((c) => c.apiKey === OWNER_KEY));

      const logs = app.logs();
      assert.ok(!logs.includes(OWNER_KEY), 'owner key must not be logged');
      assert.ok(!logs.includes('alice-code'), 'invite code must not be logged');
      assert.ok(!logs.includes(LYRIC_LINE), 'lyrics must not be logged');
      assert.match(logs, /"event":"ai_feature".*"feature":"align".*"outcome":"fallback_success"/);
    } finally {
      await app.stop();
    }
  });

  await t.test('byok: visitor key is forwarded to Gemini, never logged, never written to disk', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, GEMINI_API_KEY: OWNER_KEY });
    try {
      mock.calls.length = 0;
      behavior.current = (call) => {
        if (call.kind !== 'interaction') return okGenerate('{}');
        return {
          status: 200,
          body: {
            id: 'it',
            status: 'completed',
            steps: [
              {
                type: 'model_output',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      detectedSourceLanguage: 'English',
                      translations: [
                        { lineIndex: 7, translation: '蓝色的杯沿，你常喝的地方磕缺了一角' },
                        { lineIndex: 3, translation: '第二行' },
                      ],
                    }),
                  },
                ],
              },
            ],
            usage: { total_tokens: 55 },
          },
        };
      };
      const r = await postJson(
        `${app.base}/api/translate-lyrics`,
        {
          targetLanguage: 'zh-Hans',
          lines: [
            { lineIndex: 3, originalText: 'Second line' },
            { lineIndex: 7, originalText: LYRIC_LINE },
          ],
        },
        { 'x-gemini-api-key': VISITOR_KEY },
      );
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(r.json.translations, [
        { lineIndex: 3, translation: '第二行' },
        { lineIndex: 7, translation: '蓝色的杯沿，你常喝的地方磕缺了一角' },
      ]);
      assert.deepEqual(
        mock.calls.map((c) => `${c.kind}/${c.model}/${c.thinking}/${c.apiKey === VISITOR_KEY ? 'visitor' : 'other'}`),
        ['interaction/gemini-4-hydrogen/LOW/visitor'],
      );
      assert.ok(!app.logs().includes(VISITOR_KEY));
      const files = fs.readdirSync(app.dataDir, { recursive: true }) as string[];
      for (const f of files) {
        const full = path.join(app.dataDir, f);
        if (fs.statSync(full).isFile()) {
          assert.ok(!fs.readFileSync(full, 'utf-8').includes(VISITOR_KEY), `key leaked into ${f}`);
        }
      }

      // 访客 Key 无效时提示检查「AI 访问」，并返回可识别的错误码
      behavior.current = () => ({
        status: 400,
        body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } },
      });
      const bad = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines: [{ lineIndex: 0, originalText: 'x y' }] },
        { 'x-gemini-api-key': VISITOR_KEY },
      );
      assert.equal(bad.status, 403);
      assert.equal(bad.json.code, 'BYOK_KEY_INVALID');
      assert.ok(!JSON.stringify(bad.json).includes(VISITOR_KEY));
    } finally {
      await app.stop();
    }
  });

  await t.test('daily budget breaker and kill switch give clear Chinese errors and stop Gemini calls', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      GEMINI_API_KEY: OWNER_KEY,
      ACCESS_MODE: 'invite',
      ACCESS_CODES: 'alice:alice-code',
      AI_DAILY_BUDGET_CALLS: '1',
    });
    try {
      behavior.current = () => ({
        status: 200,
        body: {
          id: 'x',
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify({ detectedSourceLanguage: 'English', translations: [{ lineIndex: 0, translation: '一' }] }) }] }],
        },
      });
      const first = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines: [{ lineIndex: 0, originalText: 'one' }] },
        { 'x-access-code': 'alice-code' },
      );
      assert.equal(first.status, 200);
      const before = mock.calls.length;
      const second = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines: [{ lineIndex: 0, originalText: 'one' }] },
        { 'x-access-code': 'alice-code' },
      );
      assert.equal(second.status, 503);
      assert.equal(second.json.code, 'AI_BUDGET_EXHAUSTED');
      assert.match(String(second.json.error), /额度已用尽/);
      assert.equal(mock.calls.length, before);
    } finally {
      await app.stop();
    }

    const off = await startApp({ GEMINI_BASE_URL: mock.baseUrl, AI_DISABLED: 'true' });
    try {
      const audioId = await uploadAudio(off.base);
      const r = await postJson(
        `${off.base}/api/align/start`,
        { serverAudioId: audioId, duration: 1, indexedLyrics },
        { 'x-gemini-api-key': VISITOR_KEY },
      );
      assert.equal(r.status, 503);
      assert.equal(r.json.code, 'AI_DISABLED');
      const cfg = (await (await fetch(`${off.base}/api/config`)).json()) as { aiDisabled: boolean };
      assert.equal(cfg.aiDisabled, true);
    } finally {
      await off.stop();
    }
  });

  await t.test('limits: audio size/duration, share size and body size return JSON 413', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      MAX_AUDIO_MB: '1',
      MAX_AUDIO_MINUTES: '1',
      SHARE_MAX_MB: '1',
      JSON_BODY_LIMIT_MB: '2',
    });
    try {
      const big = await postJson(`${app.base}/api/upload-audio/chunk`, {
        uploadId: 'it_big_1',
        chunkIndex: 0,
        totalChunks: 10,
        chunkBase64: 'AAAA',
      });
      assert.equal(big.status, 413);
      assert.equal(big.json.code, 'AUDIO_TOO_LARGE');

      const audioId = await uploadAudio(app.base);
      const long = await postJson(
        `${app.base}/api/align/start`,
        { serverAudioId: audioId, duration: 3600, indexedLyrics },
        { 'x-gemini-api-key': VISITOR_KEY },
      );
      // ffprobe 可用时按实测时长（1 秒）放行；不可用时按客户端上报的 3600 秒拒绝
      if (long.status === 413) {
        assert.equal(long.json.code, 'AUDIO_TOO_LONG');
      } else {
        assert.equal(long.status, 202);
      }

      const image = `data:image/jpeg;base64,${'A'.repeat(600 * 1024)}`;
      const share = await postJson(`${app.base}/api/shares`, {
        title: 't',
        rawLyrics: 'x',
        lines: [],
        serverAudioId: audioId,
        customBackground: {
          type: 'image',
          imageDataUrl: image,
          images: [
            { id: '1', dataUrl: image },
            { id: '2', dataUrl: `${image}B` },
          ],
          scrimOpacity: 0.5,
          blurPx: 0,
        },
      });
      assert.equal(share.status, 413);
      assert.equal(share.json.code, 'SHARE_TOO_LARGE');
      assert.match(String(share.json.error), /2 张背景图/);

      const huge = await postJson(`${app.base}/api/shares`, { rawLyrics: 'A'.repeat(3 * 1024 * 1024), lines: [] });
      assert.equal(huge.status, 413);
      assert.equal(huge.json.code, 'SHARE_TOO_LARGE');
    } finally {
      await app.stop();
    }
  });

  await t.test('deep health check reports data and temp dir writability (used by the deploy pipeline)', async () => {
    const good = await startApp({ APP_COMMIT: 'abc1234' });
    try {
      const r = await fetch(`${good.base}/api/health?deep=1`);
      assert.equal(r.status, 200);
      const json = (await r.json()) as Record<string, unknown>;
      assert.equal(json.commit, 'abc1234');
      assert.equal(json.storage, 'writable');
      assert.equal(json.dataDir, 'writable');
      assert.equal(json.tempDir, 'writable');
    } finally {
      await good.stop();
    }

    // 启动后临时目录变得不可写（这里把它换成普通文件）：浅检查仍 200，深度检查必须 503
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-temp-'));
    const tempDir = path.join(tempRoot, 'temp');
    const bad = await startApp({ TEMP_DIR: tempDir });
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      fs.writeFileSync(tempDir, 'not a directory');
      const shallow = await fetch(`${bad.base}/api/health`);
      assert.equal(shallow.status, 200);
      const r = await fetch(`${bad.base}/api/health?deep=1`);
      assert.equal(r.status, 503);
      const json = (await r.json()) as Record<string, unknown>;
      assert.equal(json.ok, false);
      assert.equal(json.storage, 'unavailable');
      assert.equal(json.dataDir, 'writable');
      assert.equal(json.tempDir, 'unavailable');
    } finally {
      await bad.stop();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  await t.test('shares round-trip with translations, display mode and background; legacy meta stays readable', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    try {
      const audioId = await uploadAudio(app.base);
      const lines = [
        { lineIndex: 0, rawText: LYRIC_LINE, translation: '蓝色的杯沿', isBlank: false, isDirective: false, tokens: [] },
      ];
      const created = await postJson(`${app.base}/api/shares`, {
        title: 'Keep One Chair Beside the Door',
        rawLyrics: `${LYRIC_LINE} / 蓝色的杯沿`,
        lines,
        bilingualDisplayMode: 'translation',
        customBackground: { type: 'solid', color: '#123456' },
        serverAudioId: audioId,
        lyricPosition: 'top_right',
      });
      assert.equal(created.status, 200);
      assert.match(String(created.json.sharePath), /^\/\?share=[A-Za-z0-9_-]{6,32}$/);
      const id = String(created.json.id);
      const meta = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Record<string, unknown>;
      assert.equal(meta.bilingualDisplayMode, 'translation');
      assert.deepEqual(meta.customBackground, { type: 'solid', color: '#123456' });
      assert.equal(meta.lyricPosition, 'top_right');
      assert.equal((meta.lines as Array<{ translation: string }>)[0].translation, '蓝色的杯沿');
      const audio = await fetch(`${app.base}/api/shares/${id}/audio`, { headers: { Range: 'bytes=0-3' } });
      assert.equal(audio.status, 206);
      assert.equal(Buffer.from(await audio.arrayBuffer()).toString('ascii'), 'RIFF');

      // baseline（AI Studio 时期）写入的旧分享：无译文/显示模式/背景字段
      const legacyId = 'LegacyAb12';
      const legacyDir = path.join(app.dataDir, 'shares', legacyId);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, 'meta.json'),
        JSON.stringify({ id: legacyId, title: '旧作品', rawLyrics: '一年', duration: 1, lines: [], timingOffset: 0, createdAt: '2026-12-18T00:00:00Z' }),
      );
      fs.writeFileSync(path.join(legacyDir, 'audio.bin'), silentWav());
      const legacy = await fetch(`${app.base}/api/shares/${legacyId}`);
      assert.equal(legacy.status, 200);
      assert.equal(((await legacy.json()) as { audioUrl: string }).audioUrl, `/api/shares/${legacyId}/audio`);
    } finally {
      await app.stop();
    }
  });

  await t.test('translate: song title is translated with the lyrics; title failure never fails the lyric lines', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    const interaction = (payload: unknown) => ({
      status: 200,
      body: {
        id: 'it',
        status: 'completed',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(payload) }] }],
        usage: { total_tokens: 40 },
      },
    });
    const visitorHeaders = { 'x-gemini-api-key': VISITOR_KEY };
    const lines = [
      { lineIndex: 21, originalText: 'Say it to me, say it straight', sectionHint: '[Chorus]' },
      { lineIndex: 22, originalText: 'We can mend what we don’t name', sectionHint: '[Chorus]' },
    ];
    const lineTranslations = [
      { lineIndex: 21, translation: '对我说吧，有话直说' },
      { lineIndex: 22, translation: '不必点破，也能修补' },
    ];
    let lastBody: Record<string, unknown> = {};
    const schemaOf = (body: Record<string, unknown>) =>
      (body.response_format as { schema: { properties: Record<string, unknown>; required: string[] } }).schema;

    try {
      // 1) 歌词 + 歌名一起翻译：一次模型调用，结构化输出里多一个必填的 titleTranslation
      mock.calls.length = 0;
      behavior.current = (_call, body) => {
        lastBody = body;
        return interaction({
          detectedSourceLanguage: 'English',
          translations: lineTranslations,
          titleTranslation: '《有话直说》',
        });
      };
      const both = await postJson(
        `${app.base}/api/translate-lyrics`,
        {
          targetLanguage: 'zh-Hans',
          fullLyricsContext: '[Chorus]\nSay it to me, say it straight\nWe can mend what we don’t name',
          lines,
          songTitle: '  Say It   Straight ',
          translateTitle: true,
        },
        visitorHeaders,
      );
      assert.equal(both.status, 200, JSON.stringify(both.json));
      assert.deepEqual(both.json.translations, lineTranslations);
      assert.equal(both.json.titleTranslation, '有话直说', 'book-title marks are stripped');
      assert.equal(mock.calls.length, 1, 'title rides along with the batch: no extra model call');
      assert.deepEqual(
        mock.calls.map((c) => `${c.model}/${c.thinking}`),
        ['gemini-4-hydrogen/LOW'],
        'model and thinking level are unchanged',
      );
      assert.ok('titleTranslation' in schemaOf(lastBody).properties);
      assert.ok(schemaOf(lastBody).required.includes('titleTranslation'));
      assert.match(String(lastBody.input), /=== SONG TITLE ===\nSay It Straight\n/);
      assert.match(String(lastBody.system_instruction), /SONG TITLE/);

      // 2) 旧客户端（不带歌名字段）：请求与响应都和以前一样，没有 titleTranslation
      const legacy = await postJson(`${app.base}/api/translate-lyrics`, { targetLanguage: 'zh-Hans', lines }, visitorHeaders);
      assert.equal(legacy.status, 200);
      assert.deepEqual(Object.keys(legacy.json).sort(), ['detectedSourceLanguage', 'translations']);
      assert.ok(!('titleTranslation' in schemaOf(lastBody).properties));
      assert.deepEqual(schemaOf(lastBody).required, ['detectedSourceLanguage', 'translations']);
      assert.doesNotMatch(String(lastBody.input), /SONG TITLE/);
      assert.doesNotMatch(String(lastBody.system_instruction), /SONG TITLE/);

      // 只带歌名作语境、不要求翻译：不改变输出结构
      const contextOnly = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines, songTitle: 'Say It Straight' },
        visitorHeaders,
      );
      assert.equal(contextOnly.status, 200);
      assert.ok(!('titleTranslation' in contextOnly.json));
      assert.match(String(lastBody.input), /=== SONG TITLE ===\nSay It Straight\n/);

      // 3) 歌名译文缺失 / 无效：歌词照常返回，歌名留空（前端提示可重试）
      for (const badTitle of [undefined, '', '  ', '“”', 42]) {
        behavior.current = () =>
          interaction({ detectedSourceLanguage: 'English', translations: lineTranslations, titleTranslation: badTitle });
        const partial = await postJson(
          `${app.base}/api/translate-lyrics`,
          { lines, songTitle: 'Say It Straight', translateTitle: true },
          visitorHeaders,
        );
        assert.equal(partial.status, 200, `bad title ${JSON.stringify(badTitle)}`);
        assert.deepEqual(partial.json.translations, lineTranslations);
        assert.equal(partial.json.titleTranslation, '');
      }
      assert.match(app.logs(), /"feature":"translate".*"titleOutcome":"missing"/);
      assert.match(app.logs(), /"feature":"translate".*"titleOutcome":"translated"/);

      // 歌词行缺失仍按原规则整批报错（歌名译文再好也不放行）
      behavior.current = () =>
        interaction({ detectedSourceLanguage: 'English', translations: lineTranslations.slice(0, 1), titleTranslation: '有话直说' });
      const missingLine = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines, songTitle: 'Say It Straight', translateTitle: true },
        visitorHeaders,
      );
      assert.equal(missingLine.status, 500);
      assert.match(String(missingLine.json.error), /缺少 1 行译文/);

      // 4) 单独重译歌名：不带歌词行也能调用
      behavior.current = (_call, body) => {
        lastBody = body;
        return interaction({ detectedSourceLanguage: 'English', translations: [], titleTranslation: '直言不讳' });
      };
      const titleOnly = await postJson(
        `${app.base}/api/translate-lyrics`,
        {
          targetLanguage: 'zh-Hans',
          fullLyricsContext: 'Say it to me, say it straight',
          lines: [],
          knownTranslations: [{ originalText: 'Say it to me, say it straight', translation: '对我说吧，有话直说' }],
          songTitle: 'Say It Straight',
          translateTitle: true,
        },
        visitorHeaders,
      );
      assert.equal(titleOnly.status, 200, JSON.stringify(titleOnly.json));
      assert.deepEqual(titleOnly.json.translations, []);
      assert.equal(titleOnly.json.titleTranslation, '直言不讳');
      assert.match(String(lastBody.input), /对我说吧，有话直说/, 'existing lyric translations are sent as context');

      // 只译歌名却没有译文：没有别的可返回，报错让用户重试
      behavior.current = () => interaction({ detectedSourceLanguage: 'English', translations: [] });
      const titleOnlyFailed = await postJson(
        `${app.base}/api/translate-lyrics`,
        { lines: [], songTitle: 'Say It Straight', translateTitle: true },
        visitorHeaders,
      );
      assert.equal(titleOnlyFailed.status, 500);
      assert.match(String(titleOnlyFailed.json.error), /缺少歌名译文/);

      // 5) 既没有歌词行也没有要翻译的歌名：与以前一样 400，且不调用模型
      const before = mock.calls.length;
      for (const body of [{ lines: [] }, { lines: [], songTitle: 'Say It Straight' }, { lines: [], translateTitle: true }, { songTitle: '   ', translateTitle: true }]) {
        const r = await postJson(`${app.base}/api/translate-lyrics`, body, visitorHeaders);
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.match(String(r.json.error), /缺少待翻译的歌词行/);
      }
      assert.equal(mock.calls.length, before);

      // 日志里不出现歌名、歌词或译文
      const logs = app.logs();
      for (const secret of ['Say It Straight', 'say it straight', '有话直说', '直言不讳', VISITOR_KEY]) {
        assert.ok(!logs.includes(secret), `"${secret}" must not be logged`);
      }
    } finally {
      behavior.current = () => okGenerate(alignmentJson(2));
      await app.stop();
    }
  });

  await t.test('shares keep the title translation; shares written before the field existed open as original-only', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    try {
      const audioId = await uploadAudio(app.base);
      const untranslatedLines = [
        { lineIndex: 0, rawText: LYRIC_LINE, isBlank: false, isDirective: false, tokens: [] },
      ];
      const readMeta = async (id: string) =>
        (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Record<string, unknown>;

      // 手动改过的歌名译文随分享保存；只有歌名有译文时也保留双语显示模式
      const created = await postJson(`${app.base}/api/shares`, {
        title: 'Say It Straight',
        titleTranslation: '  有话   直说  ',
        rawLyrics: LYRIC_LINE,
        lines: untranslatedLines,
        bilingualDisplayMode: 'bilingual',
        serverAudioId: audioId,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const meta = await readMeta(String(created.json.id));
      assert.equal(meta.title, 'Say It Straight');
      assert.equal(meta.titleTranslation, '有话 直说');
      assert.equal(meta.bilingualDisplayMode, 'bilingual');
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(app.dataDir, 'shares', String(created.json.id), 'meta.json'), 'utf-8'),
      ) as Record<string, unknown>;
      assert.equal(onDisk.titleTranslation, '有话 直说');

      // 两端白名单往返：前端真正提交的 sharePayload（buildSharePayload）→ 服务端 meta → 读回。
      // 任何一端漏掉 titleTranslation，这里都会读不回来。只有歌名有译文时，双语模式也不被打回仅原文。
      const clientPayload = buildSharePayload(
        {
          id: 'local',
          title: 'Say It Straight',
          titleTranslation: '把话说直',
          artist: 'Demo Artist',
          rawLyrics: LYRIC_LINE,
          duration: 1,
          lines: untranslatedLines,
          timingOffset: 0,
          bilingualDisplayMode: 'bilingual',
          createdAt: new Date(0).toISOString(),
        } as unknown as LyricVideoProject,
        { serverAudioId: audioId, mimeType: 'audio/mpeg' },
      );
      assert.equal(clientPayload.titleTranslation, '把话说直');
      assert.equal(clientPayload.bilingualDisplayMode, 'bilingual');
      const viaClient = await postJson(`${app.base}/api/shares`, clientPayload);
      assert.equal(viaClient.status, 200, JSON.stringify(viaClient.json));
      const viaClientMeta = await readMeta(String(viaClient.json.id));
      assert.equal(viaClientMeta.titleTranslation, '把话说直');
      assert.equal(viaClientMeta.artist, 'Demo Artist', 'artist is stored as typed, never translated');
      assert.equal(viaClientMeta.bilingualDisplayMode, 'bilingual');

      // 旧客户端不带歌名译文：字段取默认值（空），没有任何译文时仍是仅原文
      const withoutField = await postJson(`${app.base}/api/shares`, {
        title: 'Say It Straight',
        rawLyrics: LYRIC_LINE,
        lines: untranslatedLines,
        bilingualDisplayMode: 'bilingual',
        serverAudioId: audioId,
      });
      assert.equal(withoutField.status, 200);
      const plainMeta = await readMeta(String(withoutField.json.id));
      assert.equal(plainMeta.titleTranslation, '');
      assert.equal(plainMeta.bilingualDisplayMode, 'original');

      // 非字符串 / 与原文相同的歌名译文不会让分享进入双语模式
      for (const bogus of [{ text: '有话直说' }, 123, 'say it straight']) {
        const r = await postJson(`${app.base}/api/shares`, {
          title: 'Say It Straight',
          titleTranslation: bogus,
          rawLyrics: LYRIC_LINE,
          lines: untranslatedLines,
          bilingualDisplayMode: 'translation',
          serverAudioId: audioId,
        });
        assert.equal(r.status, 200);
        assert.equal((await readMeta(String(r.json.id))).bilingualDisplayMode, 'original');
      }

      // 歌名译文字段出现之前写入的分享（有歌词译文、没有 titleTranslation）：原样可读，不补字段
      const oldId = 'OldTitle01';
      const oldDir = path.join(app.dataDir, 'shares', oldId);
      fs.mkdirSync(oldDir, { recursive: true });
      const oldMeta = {
        id: oldId,
        title: 'Keep One Chair Beside the Door',
        artist: '',
        rawLyrics: `${LYRIC_LINE} / 蓝色的杯沿`,
        lyricsSource: 'user',
        duration: 1,
        lines: [{ lineIndex: 0, rawText: LYRIC_LINE, translation: '蓝色的杯沿', isBlank: false, isDirective: false, tokens: [] }],
        timingOffset: 0,
        lyricPosition: 'center',
        bilingualDisplayMode: 'bilingual',
        customBackground: { type: 'theme' },
        audioMimeType: 'audio/wav',
        createdAt: '2026-12-18T00:00:00Z',
      };
      fs.writeFileSync(path.join(oldDir, 'meta.json'), JSON.stringify(oldMeta));
      fs.writeFileSync(path.join(oldDir, 'audio.bin'), silentWav());
      const old = await fetch(`${app.base}/api/shares/${oldId}`);
      assert.equal(old.status, 200);
      const oldJson = (await old.json()) as Record<string, unknown>;
      assert.equal(oldJson.title, 'Keep One Chair Beside the Door');
      assert.ok(!('titleTranslation' in oldJson), 'legacy meta is returned untouched');
      assert.equal(oldJson.bilingualDisplayMode, 'bilingual');
      assert.equal((await fetch(`${app.base}/api/shares/${oldId}/audio`)).status, 200);
    } finally {
      await app.stop();
    }
  });

  await t.test('shares keep the mood label and title card controls; shares written before them open with defaults', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    try {
      const audioId = await uploadAudio(app.base);
      const lines = [{ lineIndex: 0, rawText: LYRIC_LINE, isBlank: false, isDirective: false, tokens: [] }];
      const analysis = { directionId: 'nocturne_editorial', moodLabelZh: '深夜守候' };
      const readMeta = async (id: string) =>
        (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Record<string, unknown>;
      const project = (extra: Record<string, unknown>) =>
        ({
          id: 'local',
          title: 'Porch Lamp',
          rawLyrics: LYRIC_LINE,
          duration: 1,
          lines,
          analysis,
          timingOffset: 0,
          createdAt: new Date(0).toISOString(),
          ...extra,
        }) as unknown as LyricVideoProject;

      // 两端白名单往返：前端 buildSharePayload → 服务端 meta.json → 读回 → 读取端规范化。
      // 任何一端漏掉某个字段，这里都会读不回来。
      const tuned = buildSharePayload(
        project({ moodLabel: '  门廊   灯火 ', showMoodLabel: false, showTitleCard: false, titleCardPosition: 'bottom' }),
        { serverAudioId: audioId, mimeType: 'audio/mpeg' },
      );
      const created = await postJson(`${app.base}/api/shares`, tuned);
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const meta = await readMeta(String(created.json.id));
      assert.equal(meta.moodLabel, '门廊 灯火');
      assert.equal(meta.showMoodLabel, false);
      assert.equal(meta.showTitleCard, false);
      assert.equal(meta.titleCardPosition, 'bottom');
      assert.deepEqual(meta.analysis, analysis, 'the AI analysis is stored untouched');
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(app.dataDir, 'shares', String(created.json.id), 'meta.json'), 'utf-8'),
      ) as Record<string, unknown>;
      assert.equal(onDisk.moodLabel, '门廊 灯火');
      assert.equal(onDisk.titleCardPosition, 'bottom');
      assert.deepEqual(readTitleCardControls(meta), {
        moodLabel: '门廊 灯火',
        showMoodLabel: false,
        showTitleCard: false,
        titleCardPosition: 'bottom',
      });

      // 清空的标签（空字符串）也要原样往返，才能在分享页继续隐藏
      const cleared = await postJson(
        `${app.base}/api/shares`,
        buildSharePayload(project({ moodLabel: '', titleCardPosition: 'top' }), { serverAudioId: audioId, mimeType: 'audio/mpeg' }),
      );
      assert.equal(cleared.status, 200);
      const clearedMeta = await readMeta(String(cleared.json.id));
      assert.equal(clearedMeta.moodLabel, '');
      assert.equal(clearedMeta.titleCardPosition, 'top');
      assert.equal(resolveMoodLabel(clearedMeta, '占位'), undefined);

      // 旧客户端不带这些字段 / 带了非法值：存默认值，没改过的标签不写 moodLabel
      for (const extra of [{}, { moodLabel: { text: 'x' }, showMoodLabel: 'no', showTitleCard: 0, titleCardPosition: 'left' }]) {
        const r = await postJson(`${app.base}/api/shares`, {
          title: 'Porch Lamp',
          rawLyrics: LYRIC_LINE,
          lines,
          analysis,
          serverAudioId: audioId,
          ...extra,
        });
        assert.equal(r.status, 200);
        const m = await readMeta(String(r.json.id));
        assert.ok(!('moodLabel' in m));
        assert.equal(m.showMoodLabel, true);
        assert.equal(m.showTitleCard, true);
        assert.equal(m.titleCardPosition, 'center');
        assert.equal(resolveMoodLabel(m, '占位'), '深夜守候');
      }

      // 这些字段出现之前写入的分享：原样可读、不补字段，读取端按默认显示原标签、居中、显示
      const oldId = 'OldCard001';
      const oldDir = path.join(app.dataDir, 'shares', oldId);
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(
        path.join(oldDir, 'meta.json'),
        JSON.stringify({
          id: oldId,
          title: 'Porch Lamp',
          titleTranslation: '门廊的灯',
          artist: '',
          rawLyrics: LYRIC_LINE,
          lyricsSource: 'user',
          duration: 1,
          lines,
          analysis,
          timingOffset: 0,
          lyricPosition: 'center',
          bilingualDisplayMode: 'bilingual',
          customBackground: { type: 'theme' },
          audioMimeType: 'audio/wav',
          createdAt: '2026-12-19T00:00:00Z',
        }),
      );
      fs.writeFileSync(path.join(oldDir, 'audio.bin'), silentWav());
      const old = await fetch(`${app.base}/api/shares/${oldId}`);
      assert.equal(old.status, 200);
      const oldJson = (await old.json()) as Record<string, unknown>;
      for (const field of ['moodLabel', 'showMoodLabel', 'showTitleCard', 'titleCardPosition']) {
        assert.ok(!(field in oldJson), `legacy meta is returned untouched (${field})`);
      }
      assert.deepEqual(readTitleCardControls(oldJson), {
        showMoodLabel: true,
        showTitleCard: true,
        titleCardPosition: 'center',
      });
      assert.equal(resolveMoodLabel({ ...oldJson, ...readTitleCardControls(oldJson) }, '占位'), '深夜守候');
    } finally {
      await app.stop();
    }
  });

  await t.test('shares keep the chosen lyric colour; shares written before it open with the default ink', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    try {
      const audioId = await uploadAudio(app.base);
      const lines = [{ lineIndex: 0, rawText: LYRIC_LINE, isBlank: false, isDirective: false, tokens: [] }];
      const analysis = { directionId: 'nocturne_editorial', moodLabelZh: '深夜守候' };
      const readMeta = async (id: string) =>
        (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Record<string, unknown>;
      const project = (extra: Record<string, unknown>) =>
        ({
          id: 'local',
          title: 'Porch Lamp',
          rawLyrics: LYRIC_LINE,
          duration: 1,
          lines,
          analysis,
          timingOffset: 0,
          createdAt: new Date(0).toISOString(),
          ...extra,
        }) as unknown as LyricVideoProject;

      // 两端白名单往返：前端 buildSharePayload → 服务端 meta.json → 读回 → 读取端规范化
      const payload = buildSharePayload(project({ lyricColor: 'deep_navy' }), {
        serverAudioId: audioId,
        mimeType: 'audio/mpeg',
      });
      assert.equal(payload.lyricColor, 'deep_navy');
      const created = await postJson(`${app.base}/api/shares`, payload);
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const meta = await readMeta(String(created.json.id));
      assert.equal(meta.lyricColor, 'deep_navy');
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(app.dataDir, 'shares', String(created.json.id), 'meta.json'), 'utf-8'),
      ) as Record<string, unknown>;
      assert.equal(onDisk.lyricColor, 'deep_navy');
      assert.deepEqual(readLyricColor(meta), { lyricColor: 'deep_navy' });
      assert.equal(resolveLyricInk(meta.lyricColor)?.inkActive, '#14285A');

      // 没选过颜色的项目不带该字段，meta 里也不写
      const plainPayload = buildSharePayload(project({}), { serverAudioId: audioId, mimeType: 'audio/mpeg' });
      assert.ok(!('lyricColor' in plainPayload));
      const plain = await postJson(`${app.base}/api/shares`, plainPayload);
      assert.equal(plain.status, 200);
      assert.ok(!('lyricColor' in (await readMeta(String(plain.json.id)))));

      // 服务端自己也校验：不在色板里的值（任意颜色、脚本、非字符串）一律不写进 meta
      for (const bogus of ['#FF0000', 'red', '<script>', 'macaron_pink ', 7, { id: 'macaron_pink' }, ['macaron_pink']]) {
        const r = await postJson(`${app.base}/api/shares`, {
          title: 'Porch Lamp',
          rawLyrics: LYRIC_LINE,
          lines,
          analysis,
          serverAudioId: audioId,
          lyricColor: bogus,
        });
        assert.equal(r.status, 200);
        const m = await readMeta(String(r.json.id));
        assert.ok(!('lyricColor' in m), `bogus lyricColor ${JSON.stringify(bogus)} is dropped`);
      }

      // 该字段出现之前写入的分享：原样可读、不补字段，读取端按默认字色显示
      const oldId = 'OldColor01';
      const oldDir = path.join(app.dataDir, 'shares', oldId);
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(
        path.join(oldDir, 'meta.json'),
        JSON.stringify({
          id: oldId,
          title: 'Porch Lamp',
          artist: '',
          rawLyrics: LYRIC_LINE,
          lyricsSource: 'user',
          duration: 1,
          lines,
          analysis,
          timingOffset: 0,
          lyricPosition: 'bottom_center',
          bilingualDisplayMode: 'original',
          customBackground: { type: 'theme' },
          showMoodLabel: true,
          showTitleCard: true,
          titleCardPosition: 'center',
          audioMimeType: 'audio/wav',
          createdAt: '2026-12-20T00:00:00Z',
        }),
      );
      fs.writeFileSync(path.join(oldDir, 'audio.bin'), silentWav());
      const old = await fetch(`${app.base}/api/shares/${oldId}`);
      assert.equal(old.status, 200);
      const oldJson = (await old.json()) as Record<string, unknown>;
      assert.ok(!('lyricColor' in oldJson), 'legacy meta is returned untouched');
      assert.equal(oldJson.lyricPosition, 'bottom_center');
      assert.deepEqual(readLyricColor(oldJson), {});
      assert.equal(resolveLyricInk(oldJson.lyricColor), null);
    } finally {
      await app.stop();
    }
  });

  const isRunning = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const visitor = { 'x-gemini-api-key': VISITOR_KEY };

  await t.test('video background: chunked upload, share round-trip with Range, whitelist and limits', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      MAX_VIDEO_UPLOAD_MB: '2',
      SHARE_VIDEO_MAX_MB: '1',
    });
    try {
      const cfg = (await (await fetch(`${app.base}/api/config`)).json()) as {
        videoTranscode: boolean;
        limits: Record<string, number>;
      };
      assert.equal(cfg.limits.maxVideoUploadBytes, 2 * 1024 * 1024);
      assert.equal(cfg.limits.shareVideoMaxBytes, 1024 * 1024);
      assert.equal(typeof cfg.videoTranscode, 'boolean');

      // 两片上传；内容不要求是真视频（服务端只在转码时才解析）
      const bytes = Buffer.concat([Buffer.from('VIDEOHEAD'), Buffer.alloc(300 * 1024, 7), Buffer.from('VIDEOTAIL')]);
      const videoId = await uploadVideo(app.base, bytes, { uploadId: 'it_video_ok', chunkBytes: 200 * 1024 });

      const head = await fetch(`${app.base}/api/temp-video/${videoId}`, { headers: { Range: 'bytes=0-8' } });
      assert.equal(head.status, 206);
      assert.equal(head.headers.get('content-type'), 'video/webm');
      assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(Buffer.from(await head.arrayBuffer()).toString('ascii'), 'VIDEOHEAD');

      // 临时视频不能被当成音频读取，也不能拿去当分享音频
      assert.equal((await fetch(`${app.base}/api/temp-audio/${videoId}`)).status, 404);
      const asAudio = await postJson(`${app.base}/api/shares`, { rawLyrics: 'x', lines: [], serverAudioId: videoId });
      assert.equal(asAudio.status, 400);

      // 乱序分片、超出上传上限
      const outOfOrder = await postJson(`${app.base}/api/upload-video/chunk`, {
        uploadId: 'it_video_order',
        chunkIndex: 1,
        totalChunks: 2,
        totalBytes: 10,
        chunkBase64: 'AAAA',
      });
      assert.equal(outOfOrder.status, 409);
      assert.equal(outOfOrder.json.code, 'UPLOAD_OUT_OF_ORDER');
      const tooLarge = await postJson(`${app.base}/api/upload-video/chunk`, {
        uploadId: 'it_video_big',
        chunkIndex: 0,
        totalChunks: 3,
        totalBytes: 3 * 1024 * 1024,
        chunkBase64: 'AAAA',
      });
      assert.equal(tooLarge.status, 413);
      assert.equal(tooLarge.json.code, 'VIDEO_TOO_LARGE');

      // 前端白名单（buildSharePayload）→ 服务端白名单 → 读回
      const audioId = await uploadAudio(app.base);
      const project = {
        title: 'Video Share',
        rawLyrics: LYRIC_LINE,
        duration: 1,
        lines: [],
        analysis: null,
        timingOffset: 0,
        lyricPosition: 'center',
        customBackground: {
          type: 'video',
          videoId: 'vid_local_only',
          fileName: 'clip.webm',
          mimeType: 'video/webm',
          duration: 2.5,
          width: 320,
          height: 180,
          hasAudio: true,
          posterDataUrl: 'data:image/jpeg;base64,AAAA',
          audioMode: 'keep',
          audioReductionPercent: 35,
          focalX: 0.3,
          focalY: 0.6,
          fit: 'contain_blur',
          scrimOpacity: 0.4,
          blurPx: 2,
          injected: '<script>',
        },
        createdAt: '2026-12-21T00:00:00.000Z',
      } as unknown as LyricVideoProject;
      const payload = buildSharePayload(project, { serverAudioId: audioId, mimeType: 'audio/wav' }, { serverVideoId: videoId });
      assert.equal((payload.customBackground as { videoId?: string }).videoId, undefined);
      const created = await postJson(`${app.base}/api/shares`, payload);
      assert.equal(created.status, 200);
      assert.match(String(created.json.sharePath), /^\/\?share=[A-Za-z0-9_-]{6,32}$/);
      const id = String(created.json.id);

      const shared = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as {
        videoUrl?: string;
        videoUrls?: string[];
        customBackground: Record<string, unknown>;
      };
      // 一条视频也存成播放列表：文件是 video-0.bin，地址按序号取
      assert.equal(shared.videoUrl, `/api/shares/${id}/video/0`);
      assert.deepEqual(shared.videoUrls, [`/api/shares/${id}/video/0`]);
      assert.deepEqual(shared.customBackground, {
        type: 'video',
        videos: [
          {
            id: 'video-1',
            fileName: 'clip.webm',
            mimeType: 'video/webm',
            duration: 2.5,
            width: 320,
            height: 180,
            sizeBytes: bytes.byteLength,
            hasAudio: true,
            posterDataUrl: 'data:image/jpeg;base64,AAAA',
            audioMode: 'keep',
            audioReductionPercent: 35,
            focalX: 0.3,
            focalY: 0.6,
            fit: 'contain_blur',
          },
        ],
        scrimOpacity: 0.4,
        blurPx: 2,
      });
      const shareDir = path.join(app.dataDir, 'shares', id);
      const metaOnDisk = JSON.parse(fs.readFileSync(path.join(shareDir, 'meta.json'), 'utf-8'));
      assert.deepEqual(metaOnDisk.videoMimeTypes, ['video/webm']);
      assert.equal(fs.statSync(path.join(shareDir, 'video-0.bin')).size, bytes.byteLength);
      assert.equal(fs.existsSync(path.join(shareDir, 'video.bin')), false);

      // 临时文件被清理后，分享里的视频仍然可读（支持 Range）
      const tempDir = path.join(app.dataDir, 'temp');
      for (const name of fs.readdirSync(tempDir)) {
        if (name.startsWith(videoId)) fs.rmSync(path.join(tempDir, name), { force: true });
      }
      assert.equal((await fetch(`${app.base}/api/temp-video/${videoId}`)).status, 404);
      const tail = await fetch(`${app.base}/api/shares/${id}/video`, {
        headers: { Range: `bytes=${bytes.byteLength - 9}-` },
      });
      assert.equal(tail.status, 206);
      assert.equal(tail.headers.get('content-type'), 'video/webm');
      assert.equal(tail.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(Buffer.from(await tail.arrayBuffer()).toString('ascii'), 'VIDEOTAIL');
      const whole = await fetch(`${app.base}/api/shares/${id}/video`);
      assert.equal(whole.status, 200);
      assert.equal((await whole.arrayBuffer()).byteLength, bytes.byteLength);
      // 按序号取是同一个文件；不存在的序号 / 不是序号的路径是 404
      const byIndex = await fetch(`${app.base}/api/shares/${id}/video/0`, { headers: { Range: 'bytes=0-8' } });
      assert.equal(byIndex.status, 206);
      assert.equal(byIndex.headers.get('content-type'), 'video/webm');
      assert.equal(Buffer.from(await byIndex.arrayBuffer()).toString('ascii'), 'VIDEOHEAD');
      for (const bad of ['1', '20', '999', '-1', 'abc', '0x1', '..%2Fmeta.json']) {
        assert.equal((await fetch(`${app.base}/api/shares/${id}/video/${bad}`)).status, 404, bad);
      }

      // 临时视频已过期：明确告诉前端重新上传
      const expired = await postJson(`${app.base}/api/shares`, payload);
      assert.equal(expired.status, 410);
      assert.equal(expired.json.code, 'VIDEO_EXPIRED');

      // 超过分享视频上限（上传上限内）
      const bigId = await uploadVideo(app.base, Buffer.alloc(1024 * 1024 + 4096, 1), {
        uploadId: 'it_video_share_big',
        chunkBytes: 512 * 1024,
      });
      const bigShare = await postJson(
        `${app.base}/api/shares`,
        buildSharePayload(project, { serverAudioId: audioId, mimeType: 'audio/wav' }, { serverVideoId: bigId }),
      );
      assert.equal(bigShare.status, 413);
      assert.equal(bigShare.json.code, 'SHARE_VIDEO_TOO_LARGE');

      // 非视频背景的分享没有 videoUrl；视频文件丢失的分享退回默认背景而不是打不开
      const plain = await postJson(`${app.base}/api/shares`, { rawLyrics: 'x', lines: [], serverAudioId: audioId });
      const plainMeta = (await (await fetch(`${app.base}/api/shares/${plain.json.id}`)).json()) as Record<string, unknown>;
      assert.equal('videoUrl' in plainMeta, false);
      assert.equal('videoUrls' in plainMeta, false);
      assert.equal((await fetch(`${app.base}/api/shares/${plain.json.id}/video`)).status, 404);
      assert.equal((await fetch(`${app.base}/api/shares/${plain.json.id}/video/0`)).status, 404);
      fs.rmSync(path.join(shareDir, 'video-0.bin'));
      const broken = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Record<string, unknown>;
      assert.deepEqual(broken.customBackground, { type: 'theme' });
      assert.equal('videoUrl' in broken, false);
      assert.equal('videoUrls' in broken, false);

      // 日志不记录文件名、封面等内容
      assert.ok(!app.logs().includes('clip.webm'));
    } finally {
      await app.stop();
    }
  });

  await t.test('video playlist: every video is stored as video-<n>.bin and served by index; count and total limits', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      MAX_VIDEO_UPLOAD_MB: '2',
      SHARE_VIDEO_MAX_MB: '1',
      SHARE_VIDEO_MAX_COUNT: '3',
    });
    try {
      const cfg = (await (await fetch(`${app.base}/api/config`)).json()) as { limits: Record<string, number> };
      assert.equal(cfg.limits.shareVideoMaxCount, 3);
      assert.equal(cfg.limits.shareVideoMaxBytes, 1024 * 1024);

      const audioId = await uploadAudio(app.base);
      const clip = (tag: string, kb: number) =>
        Buffer.concat([Buffer.from(`HEAD-${tag}`), Buffer.alloc(kb * 1024, tag.charCodeAt(0)), Buffer.from(`TAIL-${tag}`)]);
      const files = [clip('A', 200), clip('B', 300), clip('C', 100)];
      const ids = [
        await uploadVideo(app.base, files[0], { uploadId: 'it_pl_a', mimeType: 'video/mp4', fileName: 'a.mp4' }),
        await uploadVideo(app.base, files[1], { uploadId: 'it_pl_b', mimeType: 'video/webm', fileName: 'b.webm' }),
        await uploadVideo(app.base, files[2], { uploadId: 'it_pl_c', mimeType: 'video/mp4', fileName: 'c.mp4' }),
      ];
      const coverDataUrl = `data:image/jpeg;base64,${Buffer.alloc(3000, 9).toString('base64')}`;
      const item = (id: string, extra: Record<string, unknown>) => ({
        id,
        videoId: `local_${id}`,
        duration: 2,
        width: 320,
        height: 180,
        posterDataUrl: 'data:image/jpeg;base64,AAAA',
        ...extra,
      });
      const projectWith = (videos: unknown[]) =>
        ({
          title: 'Playlist Share',
          rawLyrics: LYRIC_LINE,
          duration: 30,
          lines: [],
          analysis: null,
          timingOffset: 0,
          customBackground: { type: 'video', videos, scrimOpacity: 0.4, blurPx: 3, injected: '<script>' },
          createdAt: '2026-12-22T00:00:00.000Z',
        }) as unknown as LyricVideoProject;
      const videos = [
        item('v_a', {
          fileName: 'a.mp4',
          audioMode: 'keep',
          audioReductionPercent: 20,
          hasAudio: true,
          coverTimeSec: 1,
          coverDataUrl,
        }),
        item('v_b', { fileName: 'b.webm', fit: 'contain_blur', duration: 3.5, coverTimeSec: 1, coverDataUrl }),
        item('v_c', {
          fileName: 'c.mp4',
          focalX: 0.1,
          focalY: 0.9,
          crop: { x: 0.08, y: 0.12, width: 0.8, height: 0.7, injected: '<script>' },
          secret: 'nope',
        }),
      ];
      const audio = { serverAudioId: audioId, mimeType: 'audio/wav' };
      const payload = buildSharePayload(projectWith(videos), audio, { serverVideoIds: ids });
      const created = await postJson(`${app.base}/api/shares`, payload);
      assert.equal(created.status, 200, JSON.stringify(created.json));
      assert.match(String(created.json.sharePath), /^\/\?share=[A-Za-z0-9_-]{6,32}$/);
      const id = String(created.json.id);
      const shareDir = path.join(app.dataDir, 'shares', id);

      // 落盘：每条视频一个文件，序号 = 列表里的位置
      files.forEach((bytes, index) => {
        assert.equal(fs.statSync(path.join(shareDir, `video-${index}.bin`)).size, bytes.byteLength);
      });
      assert.equal(fs.existsSync(path.join(shareDir, 'video.bin')), false);
      const metaOnDisk = JSON.parse(fs.readFileSync(path.join(shareDir, 'meta.json'), 'utf-8'));
      assert.deepEqual(metaOnDisk.videoMimeTypes, ['video/mp4', 'video/webm', 'video/mp4']);
      assert.equal('videoMimeType' in metaOnDisk, false);

      type Shared = {
        videoUrl?: string;
        videoUrls?: string[];
        customBackground: { type: string; videos?: Array<Record<string, unknown>>; scrimOpacity?: number; blurPx?: number };
      };
      const shared = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Shared;
      assert.deepEqual(shared.videoUrls, [0, 1, 2].map((n) => `/api/shares/${id}/video/${n}`));
      assert.equal(shared.videoUrl, `/api/shares/${id}/video/0`);
      assert.deepEqual(Object.keys(shared.customBackground).sort(), ['blurPx', 'scrimOpacity', 'type', 'videos']);
      assert.equal(shared.customBackground.scrimOpacity, 0.4);
      assert.equal(shared.customBackground.blurPx, 3);
      assert.deepEqual(shared.customBackground.videos, [
        {
          id: 'v_a',
          fileName: 'a.mp4',
          duration: 2,
          width: 320,
          height: 180,
          sizeBytes: files[0].byteLength,
          hasAudio: true,
          posterDataUrl: 'data:image/jpeg;base64,AAAA',
          audioMode: 'keep',
          audioReductionPercent: 20,
          focalX: 0.5,
          focalY: 0.5,
          fit: 'cover',
          coverTimeSec: 1,
          coverDataUrl,
        },
        {
          // 封面只随第一条保存
          id: 'v_b',
          fileName: 'b.webm',
          duration: 3.5,
          width: 320,
          height: 180,
          sizeBytes: files[1].byteLength,
          posterDataUrl: 'data:image/jpeg;base64,AAAA',
          audioMode: 'mute',
          audioReductionPercent: 0,
          focalX: 0.5,
          focalY: 0.5,
          fit: 'contain_blur',
        },
        {
          id: 'v_c',
          fileName: 'c.mp4',
          duration: 2,
          width: 320,
          height: 180,
          sizeBytes: files[2].byteLength,
          posterDataUrl: 'data:image/jpeg;base64,AAAA',
          audioMode: 'mute',
          audioReductionPercent: 0,
          focalX: 0.1,
          focalY: 0.9,
          fit: 'cover',
          // 画面裁切随分享保存，只留四个数字
          crop: { x: 0.08, y: 0.12, width: 0.8, height: 0.7 },
        },
      ]);

      // 按序号取到的就是对应那一条（支持 Range），类型各自正确
      for (const [index, tag] of ['A', 'B', 'C'].entries()) {
        const headRes = await fetch(`${app.base}/api/shares/${id}/video/${index}`, { headers: { Range: 'bytes=0-5' } });
        assert.equal(headRes.status, 206);
        assert.equal(headRes.headers.get('content-type'), index === 1 ? 'video/webm' : 'video/mp4');
        assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(Buffer.from(await headRes.arrayBuffer()).toString('ascii'), `HEAD-${tag}`);
        const tailRes = await fetch(`${app.base}/api/shares/${id}/video/${index}`, {
          headers: { Range: `bytes=${files[index].byteLength - 6}-` },
        });
        assert.equal(Buffer.from(await tailRes.arrayBuffer()).toString('ascii'), `TAIL-${tag}`);
      }
      assert.equal((await fetch(`${app.base}/api/shares/${id}/video/3`)).status, 404);
      // 单个视频的旧路径 = 第一条
      const legacyPath = await fetch(`${app.base}/api/shares/${id}/video`, { headers: { Range: 'bytes=0-5' } });
      assert.equal(Buffer.from(await legacyPath.arrayBuffer()).toString('ascii'), 'HEAD-A');

      // 临时文件清掉后分享照常可读（硬链接 / 复制出来的那一份还在）
      const tempDir = path.join(app.dataDir, 'temp');
      for (const name of fs.readdirSync(tempDir)) {
        if (ids.some((vid) => name.startsWith(vid))) fs.rmSync(path.join(tempDir, name), { force: true });
      }
      assert.equal((await fetch(`${app.base}/api/shares/${id}/video/2`)).status, 200);

      // 其中一条的临时文件过期：整个分享拒绝，不留下半个分享
      const sharesBefore = fs.readdirSync(path.join(app.dataDir, 'shares')).length;
      const expired = await postJson(`${app.base}/api/shares`, payload);
      assert.equal(expired.status, 410);
      assert.equal(expired.json.code, 'VIDEO_EXPIRED');
      assert.equal(fs.readdirSync(path.join(app.dataDir, 'shares')).length, sharesBefore);

      // 中间一条的文件丢了（被手动清理）：跳过它，其余两条照常，地址仍然指向各自原来的文件
      fs.rmSync(path.join(shareDir, 'video-1.bin'));
      const partial = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Shared;
      assert.deepEqual(
        partial.customBackground.videos?.map((v) => v.id),
        ['v_a', 'v_c'],
      );
      assert.deepEqual(partial.videoUrls, [`/api/shares/${id}/video/0`, `/api/shares/${id}/video/2`]);
      assert.equal((await fetch(`${app.base}/api/shares/${id}/video/1`)).status, 404);
      // 全丢了：退回默认背景，其余照常
      fs.rmSync(path.join(shareDir, 'video-0.bin'));
      fs.rmSync(path.join(shareDir, 'video-2.bin'));
      const none = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Shared & { audioUrl?: string };
      assert.deepEqual(none.customBackground, { type: 'theme' });
      assert.equal('videoUrls' in none, false);
      assert.equal(none.audioUrl, `/api/shares/${id}/audio`);

      // ---- 上限 ----
      const small = async (tag: string) =>
        uploadVideo(app.base, Buffer.alloc(8 * 1024, 3), { uploadId: `it_pl_small_${tag}`, chunkBytes: 8 * 1024 });
      const smallIds = [await small('1'), await small('2'), await small('3'), await small('4')];
      const four = [item('s1', {}), item('s2', {}), item('s3', {}), item('s4', {})];

      // 条数超过上限（3 条）
      const tooMany = await postJson(
        `${app.base}/api/shares`,
        buildSharePayload(projectWith(four), audio, { serverVideoIds: smallIds }),
      );
      assert.equal(tooMany.status, 413);
      assert.equal(tooMany.json.code, 'SHARE_VIDEO_TOO_MANY');
      assert.match(String(tooMany.json.error), /4 条.*上限 3 条/);

      // 文件 id 的个数与列表对不上（少传 / 多传 / 不是数组）
      for (const serverVideoIds of [smallIds.slice(0, 2), smallIds, 'nope', []]) {
        const mismatch = await postJson(`${app.base}/api/shares`, {
          ...buildSharePayload(projectWith(four.slice(0, 3)), audio, { serverVideoIds: smallIds.slice(0, 3) }),
          serverVideoIds,
        });
        assert.equal(mismatch.status, 400, JSON.stringify(serverVideoIds));
      }

      // 合计体积超过上限：每条都不大（各 400 KB），三条合计 1.2 MB > 1 MB
      const midIds = [
        await uploadVideo(app.base, Buffer.alloc(400 * 1024, 4), { uploadId: 'it_pl_mid_1' }),
        await uploadVideo(app.base, Buffer.alloc(400 * 1024, 4), { uploadId: 'it_pl_mid_2' }),
        await uploadVideo(app.base, Buffer.alloc(400 * 1024, 4), { uploadId: 'it_pl_mid_3' }),
      ];
      const tooBig = await postJson(
        `${app.base}/api/shares`,
        buildSharePayload(projectWith(four.slice(0, 3)), audio, { serverVideoIds: midIds }),
      );
      assert.equal(tooBig.status, 413);
      assert.equal(tooBig.json.code, 'SHARE_VIDEO_TOO_LARGE');
      assert.match(String(tooBig.json.error), /3 条背景视频合计/);
      // 去掉一条就在上限内
      const fits = await postJson(
        `${app.base}/api/shares`,
        buildSharePayload(projectWith(four.slice(0, 2)), audio, { serverVideoIds: midIds.slice(0, 2) }),
      );
      assert.equal(fits.status, 200, JSON.stringify(fits.json));
      assert.equal(sharesBefore + 1, fs.readdirSync(path.join(app.dataDir, 'shares')).length);

      // 空列表 / 列表里有不是对象的东西：400
      for (const bad of [[], [item('x', {}), 'nope']]) {
        const invalid = await postJson(`${app.base}/api/shares`, {
          ...projectWith(bad),
          serverAudioId: audioId,
          serverVideoIds: smallIds.slice(0, bad.length),
        });
        assert.equal(invalid.status, 400);
      }

      // 日志只有条数与体积，不记录文件名
      const logs = app.logs();
      assert.ok(logs.includes('"videoCount":3'));
      assert.ok(!logs.includes('a.mp4') && !logs.includes('b.webm'));
    } finally {
      await app.stop();
    }
  });

  await t.test('video share from before playlists (single video.bin, flat settings) still opens the same way', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    try {
      // 按改动前服务端写盘的样子直接造一个分享
      const id = 'legacyVid01';
      const shareDir = path.join(app.dataDir, 'shares', id);
      fs.mkdirSync(shareDir, { recursive: true });
      const video = Buffer.concat([Buffer.from('OLDHEAD'), Buffer.alloc(64 * 1024, 2), Buffer.from('OLDTAIL')]);
      const legacyBackground = {
        type: 'video',
        fileName: 'old.mp4',
        mimeType: 'video/mp4',
        duration: 12.5,
        width: 1280,
        height: 720,
        sizeBytes: video.byteLength,
        hasAudio: true,
        posterDataUrl: 'data:image/jpeg;base64,AAAA',
        coverTimeSec: 3,
        coverDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==',
        audioMode: 'keep',
        audioReductionPercent: 35,
        focalX: 0.3,
        focalY: 0.6,
        fit: 'contain_blur',
        scrimOpacity: 0.4,
        blurPx: 2,
      };
      fs.writeFileSync(path.join(shareDir, 'audio.bin'), Buffer.alloc(2048, 1));
      fs.writeFileSync(path.join(shareDir, 'video.bin'), video);
      fs.writeFileSync(
        path.join(shareDir, 'meta.json'),
        JSON.stringify({
          id,
          title: 'Old Video Share',
          artist: '',
          rawLyrics: LYRIC_LINE,
          lyricsSource: 'user',
          duration: 30,
          lines: [],
          analysis: null,
          timingOffset: 0,
          lyricPosition: 'center',
          bilingualDisplayMode: 'original',
          customBackground: legacyBackground,
          audioMimeType: 'audio/mp3',
          videoMimeType: 'video/mp4',
          createdAt: '2026-12-20T00:00:00.000Z',
        }),
      );

      const shared = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as {
        videoUrl?: string;
        videoUrls?: string[];
        customBackground: Record<string, unknown>;
      };
      // 数据原样返回（不改写旧 meta），地址还是原来的单文件路径
      assert.deepEqual(shared.customBackground, legacyBackground);
      assert.equal(shared.videoUrl, `/api/shares/${id}/video`);
      assert.deepEqual(shared.videoUrls, [`/api/shares/${id}/video`]);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(shareDir, 'meta.json'), 'utf-8')).customBackground, legacyBackground);

      // 前端把它当成只有一条的列表：每项设置都在，封面仍是它选定的那一帧
      const items = getBackgroundVideos(shared.customBackground as unknown as CustomBackground);
      assert.equal(items.length, 1);
      assert.equal(items[0].duration, 12.5);
      assert.equal(items[0].audioMode, 'keep');
      assert.equal(items[0].audioReductionPercent, 35);
      assert.equal(items[0].fit, 'contain_blur');
      assert.equal(items[0].focalX, 0.3);
      assert.deepEqual(getVideoBackgroundCover(shared.customBackground as unknown as CustomBackground), {
        coverTimeSec: 3,
        coverDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==',
      });

      // 旧路径照常可读（支持 Range）；按序号 0 取到的是同一个文件
      for (const url of [`/api/shares/${id}/video`, `/api/shares/${id}/video/0`]) {
        const head = await fetch(`${app.base}${url}`, { headers: { Range: 'bytes=0-6' } });
        assert.equal(head.status, 206, url);
        assert.equal(head.headers.get('content-type'), 'video/mp4');
        assert.equal(Buffer.from(await head.arrayBuffer()).toString('ascii'), 'OLDHEAD');
        const tail = await fetch(`${app.base}${url}`, { headers: { Range: `bytes=${video.byteLength - 7}-` } });
        assert.equal(Buffer.from(await tail.arrayBuffer()).toString('ascii'), 'OLDTAIL');
      }
      assert.equal((await fetch(`${app.base}/api/shares/${id}/video/1`)).status, 404);

      // 文件丢了：退回默认背景（与改动前相同）
      fs.rmSync(path.join(shareDir, 'video.bin'));
      const broken = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as Record<string, unknown>;
      assert.deepEqual(broken.customBackground, { type: 'theme' });
      assert.equal('videoUrl' in broken, false);
      assert.equal('videoUrls' in broken, false);
    } finally {
      await app.stop();
    }
  });

  await t.test('video background: a chosen cover is saved with the share; invalid ones are dropped', async () => {
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl });
    try {
      const audioId = await uploadAudio(app.base);
      const coverDataUrl = `data:image/jpeg;base64,${Buffer.alloc(30_000, 9).toString('base64')}`;
      const projectWith = (cover: Record<string, unknown>) =>
        ({
          title: 'Cover Share',
          rawLyrics: LYRIC_LINE,
          duration: 1,
          lines: [],
          analysis: null,
          timingOffset: 0,
          customBackground: {
            type: 'video',
            videoId: 'vid_local_only',
            duration: 2.5,
            width: 320,
            height: 180,
            scrimOpacity: 0.4,
            blurPx: 0,
            ...cover,
          },
          createdAt: '2026-12-21T00:00:00.000Z',
        }) as unknown as LyricVideoProject;
      const share = async (cover: Record<string, unknown>, uploadId: string, viaClientWhitelist = true) => {
        const videoId = await uploadVideo(app.base, Buffer.alloc(4096, 5), { uploadId, chunkBytes: 4096 });
        const project = projectWith(cover);
        // 不经前端白名单直接提交：服务端自己也要过滤
        const payload = viaClientWhitelist
          ? buildSharePayload(project, { serverAudioId: audioId, mimeType: 'audio/wav' }, { serverVideoId: videoId })
          : { ...project, serverAudioId: audioId, serverVideoId: videoId };
        const created = await postJson(`${app.base}/api/shares`, payload);
        assert.equal(created.status, 200);
        const id = String(created.json.id);
        const read = (await (await fetch(`${app.base}/api/shares/${id}`)).json()) as {
          customBackground: { type: string; videos: Array<Record<string, unknown>> };
        };
        const onDisk = JSON.parse(fs.readFileSync(path.join(app.dataDir, 'shares', id, 'meta.json'), 'utf-8'));
        assert.deepEqual(onDisk.customBackground, read.customBackground);
        assert.equal(read.customBackground.type, 'video');
        assert.equal(read.customBackground.videos.length, 1);
        // 封面是列表第一条的设置
        return read.customBackground.videos[0];
      };

      // 选了封面：时间点与画面原样读回
      const kept = await share({ coverTimeSec: 1.25, coverDataUrl }, 'it_cover_ok');
      assert.equal(kept.coverTimeSec, 1.25);
      assert.equal(kept.coverDataUrl, coverDataUrl);
      assert.equal('videoId' in kept, false);

      // 时间超出视频长度：夹回时间线内
      const clamped = await share({ coverTimeSec: 99, coverDataUrl }, 'it_cover_clamp', false);
      assert.equal(clamped.coverTimeSec, 2.5);

      // 没选过封面（也是这个功能之前的分享的样子）：不出现这两个字段
      const none = await share({}, 'it_cover_none');
      assert.equal('coverTimeSec' in none, false);
      assert.equal('coverDataUrl' in none, false);

      // 不是图片 dataUrl / 超长：整个封面丢弃，分享照常生成
      for (const [index, bad] of [
        'https://evil.example/cover.jpg',
        'data:text/html;base64,PHNjcmlwdD4=',
        `data:image/jpeg;base64,${'A'.repeat(1_400_001)}`,
      ].entries()) {
        const dropped = await share({ coverTimeSec: 1, coverDataUrl: bad }, `it_cover_bad_${index}`, false);
        assert.equal('coverTimeSec' in dropped, false);
        assert.equal('coverDataUrl' in dropped, false);
        assert.equal(dropped.duration, 2.5);
      }

      // 日志不记录封面内容
      assert.ok(!app.logs().includes(coverDataUrl.slice(0, 64)));
    } finally {
      await app.stop();
    }
  });

  await t.test('video background: low disk space refuses video uploads only; everything else keeps working', async (st) => {
    const reserveMb = 100_000;
    const probe = fs.statfsSync(os.tmpdir());
    if ((probe.bavail * probe.bsize) / 1024 / 1024 >= reserveMb) {
      st.diagnostic('more than 100 GB free: cannot simulate a full disk here');
      return;
    }
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, VIDEO_DISK_RESERVE_MB: String(reserveMb) });
    try {
      const refused = await postJson(`${app.base}/api/upload-video/chunk`, {
        uploadId: 'it_video_full',
        chunkIndex: 0,
        totalChunks: 1,
        totalBytes: 2048,
        chunkBase64: Buffer.alloc(2048, 5).toString('base64'),
        mimeType: 'video/mp4',
        fileName: 'clip.mp4',
      });
      assert.equal(refused.status, 507);
      assert.equal(refused.json.code, 'STORAGE_FULL');
      assert.match(String(refused.json.error), /存储空间不足/);
      assert.deepEqual(fs.readdirSync(path.join(app.dataDir, 'temp')).filter((n) => n.includes('it_video_full')), []);

      // 音频上传与普通分享不受影响
      const audioId = await uploadAudio(app.base);
      const share = await postJson(`${app.base}/api/shares`, { rawLyrics: 'x', lines: [], serverAudioId: audioId });
      assert.equal(share.status, 200);
    } finally {
      await app.stop();
    }
  });

  await t.test('video transcode: unsupported formats become a playable MP4 within the share limit', async (st) => {
    const off = await startApp({ GEMINI_BASE_URL: mock.baseUrl, VIDEO_TRANSCODE_ENABLED: 'false' });
    try {
      const cfg = (await (await fetch(`${off.base}/api/config`)).json()) as { videoTranscode: boolean };
      assert.equal(cfg.videoTranscode, false);
      const id = await uploadVideo(off.base, Buffer.alloc(2048, 3), { uploadId: 'it_video_off' });
      const refused = await postJson(`${off.base}/api/video/transcode`, { serverVideoId: id });
      assert.equal(refused.status, 503);
      assert.equal(refused.json.code, 'TRANSCODE_UNAVAILABLE');
    } finally {
      await off.stop();
    }

    if (!HAS_FFMPEG_FOR_TESTS) {
      st.diagnostic('ffmpeg / ffprobe not installed: real transcode run skipped');
      return;
    }
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, SHARE_VIDEO_MAX_MB: '5' });
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-vt-'));
    try {
      // 浏览器播不了的组合：AVI + MPEG-4 Part 2 + MP3，640×360，2 秒
      const source = path.join(work, 'clip.avi');
      const made = spawnSync(
        'ffmpeg',
        [
          '-v', 'error', '-y',
          '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=2',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
          '-c:v', 'mpeg4', '-c:a', 'libmp3lame', '-shortest', source,
        ],
        { encoding: 'utf-8' },
      );
      assert.equal(made.status, 0, made.stderr);

      const cfg = (await (await fetch(`${app.base}/api/config`)).json()) as { videoTranscode: boolean };
      assert.equal(cfg.videoTranscode, true);
      const sourceId = await uploadVideo(app.base, fs.readFileSync(source), {
        uploadId: 'it_video_avi',
        mimeType: 'video/x-msvideo',
        fileName: 'clip.avi',
      });
      const started = await postJson(`${app.base}/api/video/transcode`, { serverVideoId: sourceId });
      assert.equal(started.status, 202);
      let status: Record<string, unknown> = {};
      for (let i = 0; i < 300; i += 1) {
        status = (await (await fetch(`${app.base}/api/video/transcode/${started.json.jobId}`)).json()) as Record<string, unknown>;
        if (status.status !== 'pending') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(status.status, 'completed', JSON.stringify(status));
      assert.equal(status.mimeType, 'video/mp4');
      assert.ok(Number(status.sizeBytes) > 1024 && Number(status.sizeBytes) < 5 * 1024 * 1024);

      const out = await fetch(`${app.base}${status.serverVideoUrl}`);
      assert.equal(out.status, 200);
      assert.equal(out.headers.get('content-type'), 'video/mp4');
      const outPath = path.join(work, 'out.mp4');
      fs.writeFileSync(outPath, Buffer.from(await out.arrayBuffer()));
      const probed = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', outPath],
        { encoding: 'utf-8' },
      );
      assert.equal(probed.status, 0, probed.stderr);
      const streams = (JSON.parse(probed.stdout) as { streams: Array<{ codec_name: string; width?: number }> }).streams;
      assert.deepEqual(streams.map((s) => s.codec_name).sort(), ['aac', 'h264']);
      assert.equal(streams.find((s) => s.codec_name === 'h264')?.width, 640);

      // 源文件用完即删；转码结果可以直接用于分享
      assert.equal((await fetch(`${app.base}/api/temp-video/${sourceId}`)).status, 404);
      const again = await postJson(`${app.base}/api/video/transcode`, { serverVideoId: sourceId });
      assert.equal(again.status, 410);
      const audioId = await uploadAudio(app.base);
      const share = await postJson(`${app.base}/api/shares`, {
        rawLyrics: 'x',
        lines: [],
        serverAudioId: audioId,
        serverVideoId: status.serverVideoId,
        customBackground: { type: 'video', duration: 2, width: 640, height: 360, scrimOpacity: 0.48, blurPx: 0 },
      });
      assert.equal(share.status, 200);
      const video = await fetch(`${app.base}/api/shares/${share.json.id}/video`, { headers: { Range: 'bytes=4-7' } });
      assert.equal(video.status, 206);
      assert.equal(Buffer.from(await video.arrayBuffer()).toString('ascii'), 'ftyp');

      // 播放列表里按份额压缩：targetBytes 比站点上限小时按它压；份额小到画质没法看时明确拒绝
      const waitTranscode = async (jobId: unknown) => {
        let result: Record<string, unknown> = {};
        for (let i = 0; i < 300; i += 1) {
          result = (await (await fetch(`${app.base}/api/video/transcode/${jobId}`)).json()) as Record<string, unknown>;
          if (result.status !== 'pending') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        return result;
      };
      const noisy = path.join(work, 'noisy.mp4');
      const madeNoisy = spawnSync(
        'ffmpeg',
        [
          '-v', 'error', '-y',
          '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2',
          '-c:v', 'libx264', '-b:v', '3000k', '-pix_fmt', 'yuv420p', noisy,
        ],
        { encoding: 'utf-8' },
      );
      assert.equal(madeNoisy.status, 0, madeNoisy.stderr);
      const targetBytes = 150 * 1024;
      assert.ok(fs.statSync(noisy).size > targetBytes, 'the source is larger than its share of the limit');
      const noisyId = await uploadVideo(app.base, fs.readFileSync(noisy), {
        uploadId: 'it_video_target',
        mimeType: 'video/mp4',
        fileName: 'noisy.mp4',
      });
      const squeezed = await postJson(`${app.base}/api/video/transcode`, { serverVideoId: noisyId, targetBytes });
      assert.equal(squeezed.status, 202);
      const squeezedStatus = await waitTranscode(squeezed.json.jobId);
      assert.equal(squeezedStatus.status, 'completed', JSON.stringify(squeezedStatus));
      assert.ok(Number(squeezedStatus.sizeBytes) <= targetBytes, `${squeezedStatus.sizeBytes} ≤ ${targetBytes}`);
      const tiny = await postJson(`${app.base}/api/video/transcode`, {
        serverVideoId: squeezedStatus.serverVideoId,
        targetBytes: 20 * 1024,
      });
      assert.equal(tiny.status, 202);
      const tinyStatus = await waitTranscode(tiny.json.jobId);
      assert.equal(tinyStatus.status, 'failed');
      assert.equal(tinyStatus.code, 'VIDEO_TOO_LONG');
      assert.match(String(tinyStatus.error), /播放列表/);

      // 不是视频的文件：任务失败并给出清楚的中文提示，而不是挂住
      const junkId = await uploadVideo(app.base, Buffer.from('this is not a video file\n'.repeat(200)), {
        uploadId: 'it_video_junk',
      });
      const junk = await postJson(`${app.base}/api/video/transcode`, { serverVideoId: junkId });
      assert.equal(junk.status, 202);
      let junkStatus: Record<string, unknown> = {};
      for (let i = 0; i < 200; i += 1) {
        junkStatus = (await (await fetch(`${app.base}/api/video/transcode/${junk.json.jobId}`)).json()) as Record<string, unknown>;
        if (junkStatus.status !== 'pending') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(junkStatus.status, 'failed');
      assert.match(String(junkStatus.error), /视频/);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      await app.stop();
    }
  });

  await t.test('video URL import: unavailable without yt-dlp or when switched off; bad links are refused up front', async () => {
    const missing = await startApp({ GEMINI_BASE_URL: mock.baseUrl, YTDLP_PATH: '/nonexistent/yt-dlp' });
    try {
      const cfg = (await (await fetch(`${missing.base}/api/config`)).json()) as { videoUrlImport: boolean };
      assert.equal(cfg.videoUrlImport, false);
      const health = (await (await fetch(`${missing.base}/api/health`)).json()) as { ytdlp: boolean };
      assert.equal(health.ytdlp, false);
      const refused = await postJson(`${missing.base}/api/video/import-url`, { url: 'https://video.test/watch?v=1' });
      assert.equal(refused.status, 503);
      assert.equal(refused.json.code, 'VIDEO_URL_IMPORT_UNAVAILABLE');
      assert.match(String(refused.json.error), /选择本地视频/);
    } finally {
      await missing.stop();
    }

    const off = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      YTDLP_PATH: FAKE_YTDLP,
      VIDEO_URL_IMPORT_ENABLED: 'false',
    });
    try {
      const cfg = (await (await fetch(`${off.base}/api/config`)).json()) as { videoUrlImport: boolean };
      assert.equal(cfg.videoUrlImport, false);
      const refused = await postJson(`${off.base}/api/video/import-url`, { url: 'https://video.test/watch?v=1' });
      assert.equal(refused.status, 503);
    } finally {
      await off.stop();
    }

    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, YTDLP_PATH: FAKE_YTDLP });
    try {
      const cfg = (await (await fetch(`${app.base}/api/config`)).json()) as {
        videoUrlImport: boolean;
        limits: { videoUrlMaxMinutes: number };
      };
      assert.equal(cfg.videoUrlImport, true);
      assert.equal(cfg.limits.videoUrlMaxMinutes, 15);
      const health = (await (await fetch(`${app.base}/api/health`)).json()) as { ytdlp: boolean };
      assert.equal(health.ytdlp, true);

      for (const [url, code] of [
        ['', 'VIDEO_URL_INVALID'],
        ['file:///etc/passwd', 'VIDEO_URL_INVALID'],
        ['javascript:alert(1)', 'VIDEO_URL_INVALID'],
        ['https://user:pass@video.test/watch', 'VIDEO_URL_INVALID'],
        ['http://127.0.0.1:3000/api/health', 'VIDEO_URL_PRIVATE_HOST'],
        ['http://169.254.169.254/latest/meta-data/', 'VIDEO_URL_PRIVATE_HOST'],
        ['http://localhost/video.mp4', 'VIDEO_URL_PRIVATE_HOST'],
        ['http://lyricstage-spa.internal:3000/', 'VIDEO_URL_PRIVATE_HOST'],
        ['http://[::1]/video.mp4', 'VIDEO_URL_PRIVATE_HOST'],
      ] as const) {
        const r = await postJson(`${app.base}/api/video/import-url`, { url });
        assert.equal(r.status, 400, url);
        assert.equal(r.json.code, code, url);
        assert.ok(String(r.json.error).length > 0);
      }
      // 被拒绝的链接没有启动任何下载
      assert.deepEqual(fs.readdirSync(path.join(app.dataDir, 'temp')).filter((n) => n.startsWith('ds_url_')), []);
      assert.equal((await fetch(`${app.base}/api/video/import-url/nope`)).status, 404);
    } finally {
      await app.stop();
    }
  });

  await t.test('video URL import: a page link becomes a temp video that shares like an upload; logs carry no link or title', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-vu-'));
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, YTDLP_PATH: FAKE_YTDLP, GEMINI_API_KEY: 'AIzaSy-owner-secret-0001' });
    try {
      // 有 ffmpeg 时用一段真的 MP4（服务端会用 ffprobe 确认里面有画面）；没有时服务端不探测，随便什么字节都行
      const query = new URLSearchParams({ title: 'Secret Song Title', dur: '2', log: path.join(work, 'calls.log') });
      if (HAS_FFMPEG_FOR_TESTS) {
        const source = path.join(work, 'clip.mp4');
        const made = spawnSync(
          'ffmpeg',
          [
            '-v', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=2',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', source,
          ],
          { encoding: 'utf-8' },
        );
        assert.equal(made.status, 0, made.stderr);
        query.set('src', source);
      }
      const pageUrl = `https://video.test/watch?${query}&v=abc123&list=RDabc123&start_radio=1`;
      const started = await postJson(`${app.base}/api/video/import-url`, { url: pageUrl });
      assert.equal(started.status, 202, JSON.stringify(started.json));
      const status = await waitForUrlImport(app.base, String(started.json.jobId));
      assert.equal(status.status, 'completed', JSON.stringify(status));
      assert.equal(status.mimeType, 'video/mp4');
      assert.equal(status.fileName, 'Secret Song Title.mp4');
      assert.equal(status.progress, 1);
      assert.equal(status.serverVideoUrl, `/api/temp-video/${status.serverVideoId}`);

      // 浏览器把它取回去（支持 Range），之后就是一个普通的临时视频
      const whole = await fetch(`${app.base}${status.serverVideoUrl}`);
      assert.equal(whole.status, 200);
      assert.equal(whole.headers.get('content-type'), 'video/mp4');
      assert.equal(Buffer.from(await whole.arrayBuffer()).byteLength, status.sizeBytes);
      const ranged = await fetch(`${app.base}${status.serverVideoUrl}`, { headers: { Range: 'bytes=0-9' } });
      assert.equal(ranged.status, 206);

      // 下载用的工作目录已清掉，临时目录里只剩这个视频
      const tempNames = fs.readdirSync(path.join(app.dataDir, 'temp'));
      assert.deepEqual(tempNames.filter((n) => n.startsWith('ds_')), []);
      assert.ok(tempNames.includes(`${status.serverVideoId}.bin`));

      // yt-dlp 子进程拿不到所有者的 Key
      const calls = fs
        .readFileSync(path.join(work, 'calls.log'), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { kind: string; env: string[]; proxy: boolean });
      assert.deepEqual(calls.map((c) => c.kind), ['probe', 'download']);
      assert.ok(calls.every((c) => c.proxy && !c.env.includes('GEMINI_API_KEY') && !c.env.includes('DATA_DIR')));

      // 分享：直接用服务器上这份，不用再上传
      const audioId = await uploadAudio(app.base);
      const share = await postJson(`${app.base}/api/shares`, {
        rawLyrics: 'x',
        lines: [],
        serverAudioId: audioId,
        serverVideoId: status.serverVideoId,
        customBackground: { type: 'video', duration: 2, width: 320, height: 180, audioMode: 'keep', audioReductionPercent: 30 },
      });
      assert.equal(share.status, 200, JSON.stringify(share.json));
      const meta = (await (await fetch(`${app.base}/api/shares/${share.json.id}`)).json()) as {
        videoUrl: string;
        customBackground: { type: string; videos: Array<{ audioMode: string; audioReductionPercent: number }> };
      };
      // 这里按旧客户端的样子提交（设置写在背景这一层 + 单个 serverVideoId）：照样接受，存成只有一条的列表
      assert.equal(meta.videoUrl, `/api/shares/${share.json.id}/video/0`);
      assert.equal(meta.customBackground.type, 'video');
      assert.equal(meta.customBackground.videos.length, 1);
      assert.equal(meta.customBackground.videos[0].audioMode, 'keep');
      assert.equal(meta.customBackground.videos[0].audioReductionPercent, 30);
      const shared = await fetch(`${app.base}${meta.videoUrl}`, { headers: { Range: 'bytes=4-7' } });
      assert.equal(shared.status, 206);
      if (HAS_FFMPEG_FOR_TESTS) assert.equal(Buffer.from(await shared.arrayBuffer()).toString('ascii'), 'ftyp');

      if (HAS_FFMPEG_FOR_TESTS) {
        // 服务器压缩：从已有的这份开始，不需要浏览器重新上传
        const transcode = await postJson(`${app.base}/api/video/transcode`, { serverVideoId: status.serverVideoId });
        assert.equal(transcode.status, 202, JSON.stringify(transcode.json));
        let job: Record<string, unknown> = {};
        for (let i = 0; i < 300; i += 1) {
          job = (await (await fetch(`${app.base}/api/video/transcode/${transcode.json.jobId}`)).json()) as Record<string, unknown>;
          if (job.status !== 'pending') break;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(job.status, 'completed', JSON.stringify(job));
        assert.equal(job.mimeType, 'video/mp4');

        // 下载到的不是视频（比如只有音频 / 一个网页）：给出清楚的提示，不留文件
        const junk = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?bytes=3000' });
        assert.equal(junk.status, 202);
        const junkStatus = await waitForUrlImport(app.base, String(junk.json.jobId));
        assert.equal(junkStatus.status, 'failed');
        assert.equal(junkStatus.code, 'NOT_A_VIDEO');
        assert.match(String(junkStatus.error), /没有视频画面/);
      }

      // 网站要求登录 / 不支持的页面：任务失败并带原因
      const priv = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?mode=private' });
      const privStatus = await waitForUrlImport(app.base, String(priv.json.jobId));
      assert.equal(privStatus.status, 'failed');
      assert.equal(privStatus.code, 'VIDEO_LOGIN_REQUIRED');
      assert.equal(privStatus.serverVideoId, undefined);
      const tooLong = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?dur=901' });
      const tooLongStatus = await waitForUrlImport(app.base, String(tooLong.json.jobId));
      assert.equal(tooLongStatus.code, 'VIDEO_TOO_LONG');
      assert.match(String(tooLongStatus.error), /15 分钟/);
      assert.deepEqual(fs.readdirSync(path.join(app.dataDir, 'temp')).filter((n) => n.startsWith('ds_')), []);

      // 日志：只有类别与数字，没有链接、标题、Key
      const logs = app.logs();
      assert.match(logs, /"event":"video_url_import"/);
      assert.match(logs, /"outcome":"ok"/);
      assert.match(logs, /"extractor":"fake"/);
      assert.match(logs, /"code":"VIDEO_LOGIN_REQUIRED"/);
      for (const secret of ['video.test', 'Secret Song Title', 'abc123', 'start_radio', 'AIzaSy-owner-secret-0001']) {
        assert.equal(logs.includes(secret), false, `logs must not contain ${secret}`);
      }
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      await app.stop();
    }
  });

  await t.test('video URL import: one download at a time, cancel frees the slot, per-IP and daily limits apply', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      YTDLP_PATH: FAKE_YTDLP,
      FFPROBE_PATH: '/nonexistent/ffprobe',
      VIDEO_URL_IMPORT_PER_IP_PER_HOUR: '4',
      VIDEO_URL_IMPORT_DAILY_MB: '1',
    });
    try {
      // 1：一个慢的下载占着名额
      const slow = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?mode=slow' });
      assert.equal(slow.status, 202);
      const busy = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?v=2' });
      assert.equal(busy.status, 503);
      assert.equal(busy.json.code, 'VIDEO_URL_IMPORT_BUSY');
      assert.equal(busy.headers.get('retry-after'), '20');

      // 进入下载阶段后取消：任务结束，名额让出来，工作目录清掉
      for (let i = 0; i < 100; i += 1) {
        const s = (await (await fetch(`${app.base}/api/video/import-url/${slow.json.jobId}`)).json()) as { stage: string };
        if (s.stage === 'downloading') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const cancel = await fetch(`${app.base}/api/video/import-url/${slow.json.jobId}`, { method: 'DELETE' });
      assert.equal(cancel.status, 204);
      const cancelled = await waitForUrlImport(app.base, String(slow.json.jobId));
      assert.equal(cancelled.status, 'failed');
      assert.equal(cancelled.code, 'VIDEO_URL_IMPORT_CANCELLED');
      assert.deepEqual(fs.readdirSync(path.join(app.dataDir, 'temp')).filter((n) => n.startsWith('ds_')), []);
      // 对已结束 / 不存在的任务再取消一次也没事
      assert.equal((await fetch(`${app.base}/api/video/import-url/${slow.json.jobId}`, { method: 'DELETE' })).status, 204);
      assert.equal((await fetch(`${app.base}/api/video/import-url/unknown`, { method: 'DELETE' })).status, 204);

      // 2、3：两个 600 KB 的视频，第二个之后当天的 1 MB 额度用完
      for (const n of [1, 2]) {
        const ok = await postJson(`${app.base}/api/video/import-url`, { url: `https://video.test/watch?bytes=600000&n=${n}` });
        assert.equal(ok.status, 202, JSON.stringify(ok.json));
        const done = await waitForUrlImport(app.base, String(ok.json.jobId));
        assert.equal(done.status, 'completed', JSON.stringify(done));
        assert.equal(done.sizeBytes, 600000);
      }
      const overBudget = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?v=4' });
      assert.equal(overBudget.status, 429);
      assert.equal(overBudget.json.code, 'VIDEO_URL_IMPORT_BUDGET');
      assert.match(String(overBudget.json.error), /选择本地视频/);
      // 额度记在数据目录里，停机唤醒后仍然有效
      const ledger = JSON.parse(fs.readFileSync(path.join(app.dataDir, 'state', 'video-url-import.json'), 'utf-8')) as { bytes: number };
      assert.equal(ledger.bytes, 1_200_000);
    } finally {
      await app.stop();
    }

    // 每个 IP 每小时的次数上限（被拒绝的链接不计数，真正发起的才计）
    const limited = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      YTDLP_PATH: FAKE_YTDLP,
      FFPROBE_PATH: '/nonexistent/ffprobe',
      VIDEO_URL_IMPORT_PER_IP_PER_HOUR: '2',
    });
    try {
      assert.equal((await postJson(`${limited.base}/api/video/import-url`, { url: 'not a url' })).status, 400);
      for (const n of [1, 2]) {
        const ok = await postJson(`${limited.base}/api/video/import-url`, { url: `https://video.test/watch?n=${n}` });
        assert.equal(ok.status, 202);
        assert.equal((await waitForUrlImport(limited.base, String(ok.json.jobId))).status, 'completed');
      }
      const third = await postJson(`${limited.base}/api/video/import-url`, { url: 'https://video.test/watch?n=3' });
      assert.equal(third.status, 429);
      assert.equal(third.json.code, 'RATE_LIMITED');
    } finally {
      await limited.stop();
    }
  });

  await t.test('video URL import: idle shutdown waits for a running download', async () => {
    const app = await startApp({
      GEMINI_BASE_URL: mock.baseUrl,
      YTDLP_PATH: FAKE_YTDLP,
      FFPROBE_PATH: '/nonexistent/ffprobe',
      IDLE_SHUTDOWN_MINUTES: '0.03',
    });
    try {
      const slow = await postJson(`${app.base}/api/video/import-url`, { url: 'https://video.test/watch?mode=slow' });
      assert.equal(slow.status, 202);
      // 远超空闲阈值（1.8 秒）：下载进行中不得停机
      await new Promise((r) => setTimeout(r, 4500));
      assert.equal(app.child.exitCode, null, 'the machine must stay up while a download is running');
      await fetch(`${app.base}/api/video/import-url/${slow.json.jobId}`, { method: 'DELETE' });
      // 取消之后没有事可做，照常空闲停机
      const code = await Promise.race([app.exited, new Promise<string>((r) => setTimeout(() => r('timeout'), 15_000))]);
      assert.equal(code, 0);
    } finally {
      await app.stop();
    }
  });

  await t.test('idle shutdown: exits 0 when idle; health checks do not keep the machine awake', async () => {
    // 0.05 分钟 = 3 秒，检查间隔 750ms→1s
    const app = await startApp({ IDLE_SHUTDOWN_MINUTES: '0.05' });
    try {
      const started = Date.now();
      // 模拟平台健康检查：每 500ms 打一次 /api/health，不应阻止空闲退出
      while (isRunning(app.child) && Date.now() - started < 10_000) {
        await fetch(`${app.base}/api/health`).catch(() => undefined);
        await sleep(500);
      }
      const code = await app.exited;
      const elapsed = Date.now() - started;
      assert.equal(code, 0, 'idle exit uses code 0 so restart policy on-failure leaves the Machine stopped');
      assert.ok(elapsed >= 2_500 && elapsed < 9_000, `exited after ${elapsed}ms`);
      assert.match(app.logs(), /"event":"idle_shutdown"/);
    } finally {
      await app.stop();
    }
  });

  await t.test('idle shutdown never happens while an alignment job is running', async () => {
    behavior.current = (call) => ({ ...okGenerate(alignmentJson(2)), delayMs: call.kind === 'generate' ? 6_000 : 0 });
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, IDLE_SHUTDOWN_MINUTES: '0.05' });
    try {
      const audioId = await uploadAudio(app.base);
      const start = await postJson(`${app.base}/api/align/start`, { serverAudioId: audioId, duration: 1, indexedLyrics }, visitor);
      assert.equal(start.status, 202);
      // 不轮询，只等：空闲阈值 3 秒早已过去，但模型调用要 6 秒，进程必须还活着
      await sleep(5_000);
      assert.ok(isRunning(app.child), 'process must stay up while the job runs');
      await sleep(2_000);
      const status = (await (await fetch(`${app.base}/api/align/status/${start.json.jobId}`)).json()) as Record<string, unknown>;
      assert.equal(status.status, 'completed');
      const code = await Promise.race([app.exited, sleep(8_000).then(() => 'timeout')]);
      assert.equal(code, 0, 'after the job finishes and the result is fetched, the idle exit happens');
    } finally {
      behavior.current = () => okGenerate(alignmentJson(2));
      await app.stop();
    }
  });

  await t.test('SIGTERM (deploy / platform stop) waits for a running job and its result to be fetched', async () => {
    behavior.current = (call) => ({ ...okGenerate(alignmentJson(2)), delayMs: call.kind === 'generate' ? 3_000 : 0 });
    const app = await startApp({ GEMINI_BASE_URL: mock.baseUrl, SHUTDOWN_GRACE_SECONDS: '30' });
    try {
      const audioId = await uploadAudio(app.base);
      const start = await postJson(`${app.base}/api/align/start`, { serverAudioId: audioId, duration: 1, indexedLyrics }, visitor);
      assert.equal(start.status, 202);
      app.child.kill('SIGTERM');
      await sleep(800);
      assert.ok(isRunning(app.child), 'still draining');
      const refused = await postJson(`${app.base}/api/align/start`, { serverAudioId: audioId, duration: 1, indexedLyrics }, visitor);
      assert.equal(refused.status, 503);
      assert.equal(refused.json.code, 'SERVER_RESTARTING');
      assert.match(String(refused.json.error), /服务正在更新/);
      await sleep(3_000);
      assert.ok(isRunning(app.child), 'waits until the finished result has been fetched');
      const job = await waitForJob(app.base, String(start.json.jobId));
      assert.equal(job.status, 'completed');
      const code = await Promise.race([app.exited, sleep(10_000).then(() => 'timeout')]);
      assert.equal(code, 0);
      assert.match(app.logs(), /"event":"server_drained".*"completed":true/);
    } finally {
      behavior.current = () => okGenerate(alignmentJson(2));
      await app.stop();
    }
  });
});
