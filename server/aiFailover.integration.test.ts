/**
 * 集成测试：真实的 server.ts 子进程 + 真实的三家 SDK + 本地 mock 上游，验证 429 容错：
 *  - 对齐 / 听写 / 翻译在 Gemini 模型池里按顺序降级，冷却期内不再请求被限的模型
 *  - 翻译在 Gemini、Claude、OpenAI 之间自动切换，SDK 不会在背后悄悄放大请求数
 *  - 全部被限时的错误文案；重复提交同一个对齐任务只调用一次模型
 *  - 三家的 Key 与歌词都不进日志、不落盘
 * 不需要真实 Key，也不访问外网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { decodeAiRunHeader, type AiRunInfo } from '../src/core/aiRun.ts';
import { matchGenerateUrl, sendGenerateReply, type StreamOptions } from '../test/fixtures/fakeGeminiReply.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const GEMINI_KEY = 'AIzaSyVISITORkeyForFailoverTests00000-FAKE';
const CLAUDE_KEY = 'sk-ant-FAKE-claude-key-for-failover-tests-0000';
const OPENAI_KEY = 'sk-proj-FAKE-openai-key-for-failover-tests-0000';
const LYRIC_LINE = 'A blue rim, chipped where you used to drink';
const HYDROGEN = 'gemini-4-hydrogen';
const HELIUM = 'gemini-helium';
const LITE = 'gemini-3.5-flash-lite';
const TRANSCRIBE = 'gemini-3.5-transcribe';

interface UpstreamCall {
  engine: 'gemini' | 'claude' | 'openai';
  kind: 'generate' | 'interaction' | 'messages' | 'responses';
  /** generateContent 走的是流式接口（对齐任务） */
  stream: boolean;
  model: string;
  key: string;
  body: Record<string, any>;
}
interface UpstreamReply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
  /** 流式接口怎么把回答切块发回去 */
  stream?: StreamOptions;
}
type Behavior = (call: UpstreamCall, nth: number) => UpstreamReply;

async function startUpstream() {
  const calls: UpstreamCall[] = [];
  const state: { behavior: Behavior } = { behavior: () => ({ status: 500, body: {} }) };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url || '';
      const gen = matchGenerateUrl(url);
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const call: UpstreamCall = url.includes('/v1/messages')
        ? { engine: 'claude', kind: 'messages', stream: false, model: body.model, key: String(req.headers['x-api-key'] || bearer), body }
        : url.includes('/v1/responses')
          ? { engine: 'openai', kind: 'responses', stream: false, model: body.model, key: bearer, body }
          : {
              engine: 'gemini',
              kind: gen ? 'generate' : 'interaction',
              stream: Boolean(gen?.stream),
              model: gen ? gen.model : String(body.model || ''),
              key: String(req.headers['x-goog-api-key'] || ''),
              body,
            };
      calls.push(call);
      const out = state.behavior(call, calls.filter((c) => c.model === call.model).length);
      setTimeout(() => void sendGenerateReply(res, out, call.stream, out.stream), out.delayMs ?? 0);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return {
    calls,
    state,
    env: { GEMINI_BASE_URL: url, CLAUDE_BASE_URL: url, OPENAI_BASE_URL: `${url}/v1` },
    models: () => calls.map((c) => c.model),
    reset(behavior: Behavior) {
      calls.length = 0;
      state.behavior = behavior;
    },
    close: () => server.close(),
  };
}

function limited(period: 'Minute' | 'Day' | null = 'Minute', retryDelay?: string): UpstreamReply {
  return {
    status: 429,
    body: {
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'You exceeded your current quota, please check your plan and billing details.',
        details: [
          ...(period
            ? [
                {
                  '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                  violations: [{ quotaId: `GenerateRequestsPer${period}PerProjectPerModel-FreeTier`, quotaValue: '10' }],
                },
              ]
            : []),
          ...(retryDelay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] : []),
        ],
      },
    },
  };
}

/** 预付余额用尽：HTTP 402；generateContent 与 interactions 的错误体不同（按官方文档） */
const outOfPrepay = (call: UpstreamCall): UpstreamReply => ({
  status: 402,
  body: {
    error:
      call.kind === 'interaction'
        ? { code: 'payment_required', message: 'Your Prepay credit balance is depleted.' }
        : { code: 402, status: 'RESOURCE_EXHAUSTED', message: 'Your prepayment credits are depleted.' },
  },
});

const generated = (text: string, delayMs = 0): UpstreamReply => ({
  status: 200,
  delayMs,
  body: {
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { totalTokenCount: 100 },
  },
});

const alignment = (lineCount = 1) =>
  JSON.stringify({
    analysis: {
      directionId: 'nocturne_editorial',
      moodLabelZh: '午夜倾诉',
      visualRationaleZh: '测试',
      bpmEstimate: 90,
      genreFeelZh: '独立流行',
      songTitleGuess: '测试曲目',
    },
    lines: Array.from({ length: lineCount }, (_, i) => ({ lineIndex: i, start: i, end: i + 0.5, tokenStarts: [i] })),
  });

const translation = JSON.stringify({
  detectedSourceLanguage: 'English',
  translations: [{ lineIndex: 0, translation: '蓝色的杯沿磕缺了一角' }],
});

/** 三家各自的成功响应 */
function translated(call: UpstreamCall): UpstreamReply {
  if (call.engine === 'claude') {
    return {
      status: 200,
      body: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: call.model,
        content: [{ type: 'text', text: translation }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    };
  }
  if (call.engine === 'openai') {
    return {
      status: 200,
      body: {
        id: 'resp_1',
        object: 'response',
        status: 'completed',
        model: call.model,
        output: [
          {
            type: 'message',
            id: 'm1',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: translation, annotations: [] }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 },
      },
    };
  }
  return {
    status: 200,
    body: {
      id: 'it',
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: translation }] }],
      usage: { total_tokens: 40 },
    },
  };
}

const claudeLimited: UpstreamReply = {
  status: 429,
  headers: { 'retry-after': '90' },
  body: { type: 'error', error: { type: 'rate_limit_error', message: 'would exceed your limit of 50 requests per minute' } },
};
const openaiOutOfCredit: UpstreamReply = {
  status: 429,
  body: { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } },
};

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

async function startApp(env: Record<string, string>) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyricstage-failover-'));
  fs.writeFileSync(path.join(dataDir, 'index.html'), '<!doctype html><title>t</title>');
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '',
      NODE_ENV: 'production',
      PORT: String(port),
      DATA_DIR: dataDir,
      STATIC_DIR: dataDir,
      AI_RATE_LIMIT_PER_IP_PER_HOUR: '1000',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (d) => (output += d));
  child.stderr?.on('data', (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i += 1) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base,
    dataDir,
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

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any>, headers: res.headers };
}

/** 1 秒静音 WAV；seed 不同则内容不同（冷却与去重都按音频内容 / Key 区分） */
async function uploadAudio(base: string, seed = 0): Promise<string> {
  const buf = Buffer.alloc(44 + 16_000);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + 16_000, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(16_000, 40);
  buf.writeInt16LE(seed, 44);
  const r = await postJson(`${base}/api/upload-audio/chunk`, {
    uploadId: `failover_${seed}_${Math.random().toString(36).slice(2, 8)}`,
    chunkIndex: 0,
    totalChunks: 1,
    chunkBase64: buf.toString('base64'),
    mimeType: 'audio/wav',
    fileName: 'silence.wav',
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return String(r.json.serverAudioId);
}

const indexedLyrics = [{ lineIndex: 0, text: LYRIC_LINE, tokens: [{ tokenIndex: 0, token: 'A' }] }];
/** 每个用例换一个 Key：冷却按 Key 分桶，用例之间互不影响 */
const geminiKey = (n: number) => ({ 'x-gemini-api-key': `${GEMINI_KEY}${n}` });

function startAlign(base: string, serverAudioId: string, headers: Record<string, string>, lyrics: unknown = indexedLyrics) {
  return postJson(`${base}/api/align/start`, { serverAudioId, duration: 1, indexedLyrics: lyrics, fileName: 'song.wav' }, headers);
}

async function waitForJob(
  base: string,
  jobId: string,
  onStage?: (stage: string) => void,
  onStatus?: (status: Record<string, any>) => void,
) {
  for (let i = 0; i < 400; i += 1) {
    const json = (await (await fetch(`${base}/api/align/status/${jobId}`)).json()) as Record<string, any>;
    onStage?.(String(json.stage));
    onStatus?.(json);
    if (json.status !== 'pending') return json;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('job timeout');
}

const translateBody = { targetLanguage: 'zh-Hans', lines: [{ lineIndex: 0, originalText: LYRIC_LINE }] };

function assertNoSecrets(app: { logs: () => string; dataDir: string }) {
  const logs = app.logs();
  for (const secret of [GEMINI_KEY, CLAUDE_KEY, OPENAI_KEY, LYRIC_LINE, '蓝色的杯沿']) {
    assert.ok(!logs.includes(secret), `leaked into logs: ${secret.slice(0, 12)}…`);
  }
  for (const f of fs.readdirSync(app.dataDir, { recursive: true }) as string[]) {
    const full = path.join(app.dataDir, f);
    if (!fs.statSync(full).isFile()) continue;
    const text = fs.readFileSync(full, 'latin1');
    for (const key of [GEMINI_KEY, CLAUDE_KEY, OPENAI_KEY]) assert.ok(!text.includes(key), `key written to ${f}`);
  }
}

test('align and transcribe: Gemini model pool failover', async (t) => {
  const up = await startUpstream();
  const app = await startApp({ ...up.env, AI_RETRY_BASE_MS: '120' });
  t.after(async () => {
    await app.stop();
    up.close();
  });

  await t.test('primary 429 -> Helium finishes the job; the limited model is skipped next time', async () => {
    up.reset((call) => (call.model === HYDROGEN ? limited('Minute', '37s') : generated(alignment(), 150)));
    const audioId = await uploadAudio(app.base, 1);
    const start = await startAlign(app.base, audioId, geminiKey(1));
    const stages = new Set<string>();
    const job = await waitForJob(app.base, start.json.jobId, (s) => stages.add(s));
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(up.models(), [HYDROGEN, HELIUM]);
    assert.equal(up.calls[1].body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
    assert.ok([...stages].some((s) => s.includes(`${HYDROGEN} 被限流（每分钟请求数超限），已自动改用 ${HELIUM}`)), [...stages].join('|'));
    const [run] = job.result.aiRuns as AiRunInfo[];
    assert.equal(run.feature, 'align');
    assert.equal(run.model, HELIUM);
    assert.equal(run.switched, true);

    const log = app.logs().split('\n').find((l) => l.includes('"outcome":"error"') && l.includes(HYDROGEN)) ?? '';
    assert.match(log, /"errorKind":"http_429".*"limit":"rpm".*"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier".*"retryAfterSec":37/);
    assert.match(app.logs(), /"event":"ai_switch".*"fromModel":"gemini-4-hydrogen".*"toModel":"gemini-helium"/);

    up.calls.length = 0;
    const again = await startAlign(app.base, audioId, geminiKey(1));
    const second = await waitForJob(app.base, again.json.jobId);
    assert.equal(second.status, 'completed');
    assert.deepEqual(up.models(), [HELIUM], 'no request to the cooling model');
    assert.equal(second.result.aiRuns[0].attempts[0].outcome, 'skipped');
  });

  await t.test('every model limited without a hint: backs off and recovers by itself', async () => {
    up.reset((_call, nth) => (nth <= 2 ? limited(null) : generated(alignment())));
    const start = await startAlign(app.base, await uploadAudio(app.base, 2), geminiKey(2));
    const stages = new Set<string>();
    const job = await waitForJob(app.base, start.json.jobId, (s) => stages.add(s));
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(up.models(), [HYDROGEN, HELIUM, LITE, HYDROGEN, HELIUM, LITE, HYDROGEN]);
    assert.ok([...stages].some((s) => /Gemini 的模型都被限流，约 \d+ 秒后自动重试（第 [12]\/3 次）/.test(s)), [...stages].join('|'));
    assert.ok(job.waitedMs >= 120 + 240, `waited ${job.waitedMs}ms`);
    assert.equal(job.result.aiRuns[0].switched, false);
  });

  await t.test('daily quota on every model: one request each, error names models, reset time and actions', async () => {
    up.reset(() => limited('Day', '10s'));
    const start = await startAlign(app.base, await uploadAudio(app.base, 3), geminiKey(3));
    const job = await waitForJob(app.base, start.json.jobId);
    assert.equal(job.status, 'failed');
    assert.equal(job.statusCode, 429);
    assert.equal(job.code, 'UPSTREAM_RATE_LIMITED');
    assert.deepEqual(up.models(), [HYDROGEN, HELIUM, LITE]);
    assert.match(job.error, /^Gemini 的 3 个模型都被限流（429）：gemini-4-hydrogen、gemini-helium、gemini-3\.5-flash-lite 今日请求配额已用尽，约 .+后（太平洋时间 0 点）恢复。建议：/);
    assert.match(job.error, /换用另一个 Google Cloud 项目下、已开启计费的 Gemini Key/);
  });

  await t.test('prepaid credit used up (402): one request for the whole key, error says whose key and where to top up', async () => {
    up.reset(outOfPrepay);
    const audioId = await uploadAudio(app.base, 21);
    const { json } = await startAlign(app.base, audioId, geminiKey(21));
    const done = await waitForJob(app.base, json.jobId);
    assert.equal(done.status, 'failed');
    assert.deepEqual(up.models(), [HYDROGEN]);
    assert.match(done.error, /你在「AI 访问」里填的 Gemini Key 所属结算账号的预付余额已用尽.*aistudio\.google\.com\/billing/);
    assert.doesNotMatch(done.error, /限流/);
    const log = app.logs().split('\n').find((l) => l.includes('"spendScope":"prepay"')) ?? '';
    assert.match(log, /"limit":"spend".*"httpStatus":402/);
  });

  await t.test('auto lyrics: transcribe model first, then the pool; a retry does not pay for transcription twice', async () => {
    const lyricsJson = JSON.stringify({ hasVocals: true, lines: [LYRIC_LINE] });
    const isTranscription = (call: UpstreamCall) => !JSON.stringify(call.body).includes('Indexed Lyrics JSON');
    let alignBroken = true;
    up.reset((call) => {
      if (call.model === TRANSCRIBE || (isTranscription(call) && call.model === HYDROGEN)) return limited('Day');
      if (isTranscription(call)) return generated(lyricsJson);
      return alignBroken ? limited('Day') : generated(alignment());
    });
    const audioId = await uploadAudio(app.base, 4);
    const first = await waitForJob(app.base, (await startAlign(app.base, audioId, geminiKey(4), [])).json.jobId);
    assert.equal(first.status, 'failed');
    assert.deepEqual(up.models(), [TRANSCRIBE, HYDROGEN, HELIUM, HELIUM, LITE]);
    assert.equal(up.calls[1].body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');

    // 同一个访客换上另一个还有配额的 Key 时重新听写；同一个 Key 重试则直接用上次识别的歌词
    alignBroken = false;
    up.calls.length = 0;
    const other = await waitForJob(app.base, (await startAlign(app.base, audioId, geminiKey(40), [])).json.jobId);
    assert.equal(other.status, 'completed', JSON.stringify(other));
    assert.equal(other.result.recognizedRawLyrics, LYRIC_LINE);
    assert.deepEqual((other.result.aiRuns as AiRunInfo[]).map((r) => `${r.feature}/${r.model}`), [
      `transcribe/${HELIUM}`,
      `align/${HELIUM}`,
    ]);
    assert.ok(up.calls.filter(isTranscription).length > 0);
  });

  await t.test('idempotent submit: duplicates share one job and one model call', async () => {
    up.reset(() => generated(alignment(), 400));
    const audioId = await uploadAudio(app.base, 5);
    const [a, b] = await Promise.all([
      startAlign(app.base, audioId, geminiKey(5)),
      startAlign(app.base, audioId, geminiKey(5)),
    ]);
    // 重新上传同一段音频（id 变了、内容没变）也算同一个任务
    const c = await startAlign(app.base, await uploadAudio(app.base, 5), geminiKey(5));
    assert.equal(a.json.jobId, b.json.jobId);
    assert.equal(a.json.jobId, c.json.jobId);
    assert.equal(c.json.reused, true);
    const otherKey = await startAlign(app.base, audioId, geminiKey(50));
    assert.notEqual(otherKey.json.jobId, a.json.jobId, "never hands out another visitor's job");

    // 结果还没取走（例如浏览器超时）时再次提交：直接拿到已完成的任务，不再调用模型
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(up.calls.length, 2);
    const late = await startAlign(app.base, audioId, geminiKey(5));
    assert.equal(late.json.jobId, a.json.jobId);
    assert.equal((await waitForJob(app.base, late.json.jobId)).status, 'completed');
    assert.equal(up.calls.length, 2);

    // 结果已经取走：用户主动重新生成，照常发起新任务
    const fresh = await startAlign(app.base, audioId, geminiKey(5));
    assert.notEqual(fresh.json.jobId, a.json.jobId);
    await waitForJob(app.base, fresh.json.jobId);
    assert.equal(up.calls.length, 3);
  });

  assertNoSecrets(app);
});

test('align: the model answer is streamed and the job reports how many lines have come back', async (t) => {
  const up = await startUpstream();
  const app = await startApp({ ...up.env, ACCESS_MODE: 'byok', AI_RETRY_BASE_MS: '100', AI_RETRY_MAX_WAIT_SECONDS: '10' });
  t.after(async () => {
    await app.stop();
    up.close();
  });
  const LINES = 20;
  const lyrics = Array.from({ length: LINES }, (_, i) => ({
    lineIndex: i,
    text: `${LYRIC_LINE} ${i}`,
    tokens: [{ tokenIndex: 0, token: 'A' }],
  }));
  /** 任务进行中每次查询看到的对齐进度（没有数字记 null） */
  const watch = async (jobId: string) => {
    const seen: Array<number | null> = [];
    const job = await waitForJob(app.base, jobId, undefined, (s) => {
      if (s.status === 'pending' && s.phase === 'align') seen.push(typeof s.progress === 'number' ? s.progress : null);
    });
    return { job, seen, numbers: seen.filter((p): p is number => p !== null) };
  };
  const nonDecreasing = (values: number[]) => values.every((v, i) => i === 0 || v >= values[i - 1]);

  await t.test('progress follows the lines as they arrive; nothing is shown before the first one', async () => {
    up.reset(() => ({ ...generated(alignment(LINES), 300), stream: { pieces: 10, pieceDelayMs: 80 } }));
    const start = await startAlign(app.base, await uploadAudio(app.base, 31), geminiKey(31), lyrics);
    assert.equal(start.json.progress, undefined);
    const { job, seen, numbers } = await watch(start.json.jobId);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.equal(job.progress, undefined, 'a finished job has a result, not a progress');
    assert.equal(up.calls.length, 1);
    assert.equal(up.calls[0].stream, true);
    assert.equal(up.calls[0].model, HYDROGEN);

    assert.equal(seen[0], null, '模型还没开始返回时没有数字');
    assert.ok(numbers.length >= 5, `只看到 ${numbers.length} 次进度`);
    assert.ok(nonDecreasing(numbers), numbers.join(','));
    assert.ok(numbers.every((p) => p >= 0 && p <= 0.99), numbers.join(','));
    assert.ok(numbers.some((p) => p > 0.2 && p < 0.8), `中间没有看到进度：${numbers.join(',')}`);
    assert.ok(numbers.at(-1)! >= 0.7, numbers.join(','));

    // 结果与一次性返回时相同：每一句、歌曲分析、用量都在
    assert.equal(job.result.lines.length, LINES);
    assert.deepEqual(job.result.lines[7], { lineIndex: 7, start: 7, end: 7.5, tokens: [{ tokenIndex: 0, start: 7, end: 7.5 }] });
    assert.equal(job.result.analysis.moodLabelZh, '午夜倾诉');
    assert.equal(job.result.aiRuns[0].model, HYDROGEN);
    assert.match(app.logs(), /"event":"ai_call".*"feature":"align".*"outcome":"ok".*"tokens":100/);
  });

  await t.test('an error in the middle of the stream: the next model starts from nothing and still finishes', async () => {
    const overloaded = { error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded.' } };
    up.reset((call) => ({
      ...generated(alignment(LINES), 100),
      stream:
        call.model === HYDROGEN
          ? { pieces: 10, pieceDelayMs: 60, failAfter: { piece: 6, body: overloaded } }
          : { pieces: 4, pieceDelayMs: 150 },
    }));
    const start = await startAlign(app.base, await uploadAudio(app.base, 32), geminiKey(32), lyrics);
    const { job, seen, numbers } = await watch(start.json.jobId);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(up.models(), [HYDROGEN, LITE], '503 后按原有的重试序列换到兜底模型');
    assert.equal(job.result.lines.length, LINES);
    assert.equal(job.result.aiRuns[0].model, LITE);
    assert.ok(numbers.some((p) => p >= 0.2), `第一次尝试应该已经有进度：${numbers.join(',')}`);
    // 换模型后进度从头来过（界面上的百分比只增不减，由前端保证）
    const dropped = seen.findIndex((p, i) => i > 0 && typeof seen[i - 1] === 'number' && (p === null || p < (seen[i - 1] as number)));
    assert.ok(dropped > 0, `没有看到进度重新开始：${seen.join(',')}`);
    assert.match(app.logs(), /"event":"ai_call".*"feature":"align".*"model":"gemini-4-hydrogen".*"outcome":"error".*"errorKind":"http_503"/);
  });

  await t.test('the connection drops in the middle of the answer: the job ends with a message, nothing is left hanging', async () => {
    up.reset(() => ({ ...generated(alignment(LINES), 100), stream: { pieces: 10, pieceDelayMs: 40, failAfter: { piece: 5 } } }));
    const start = await startAlign(app.base, await uploadAudio(app.base, 37), geminiKey(37), lyrics);
    const { job } = await watch(start.json.jobId);
    assert.equal(job.status, 'failed', JSON.stringify(job));
    assert.equal(job.error, '与 Gemini 的连接在返回对齐结果的途中断开了，这一次没有完成。请直接重试。');
    assert.deepEqual(up.models(), [HYDROGEN], '和一次性返回时一样，连接断了不自动重发');
    assert.match(app.logs(), /"event":"ai_call".*"feature":"align".*"outcome":"error".*"errorKind":"stream_interrupted"/);
    assert.equal(job.progress, undefined);
    assert.ok(up.calls.every((c) => c.stream));
    // 服务器还活着，下一个任务照常完成
    up.reset(() => ({ ...generated(alignment(LINES)), stream: { pieces: 3 } }));
    const next = await startAlign(app.base, await uploadAudio(app.base, 38), geminiKey(37), lyrics);
    assert.equal((await waitForJob(app.base, next.json.jobId)).status, 'completed');
  });

  await t.test('a limit on the first request is handled exactly as before', async () => {
    up.reset((call) => (call.model === HYDROGEN ? limited('Minute', '37s') : { ...generated(alignment(LINES), 150), stream: { pieces: 3 } }));
    const start = await startAlign(app.base, await uploadAudio(app.base, 33), geminiKey(33), lyrics);
    const stages = new Set<string>();
    const job = await waitForJob(app.base, start.json.jobId, (s) => stages.add(s));
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(up.models(), [HYDROGEN, HELIUM]);
    assert.ok(up.calls.every((c) => c.stream));
    assert.ok([...stages].some((s) => s.includes(`${HYDROGEN} 被限流（每分钟请求数超限），已自动改用 ${HELIUM}`)), [...stages].join('|'));
    const log = app.logs().split('\n').find((l) => l.includes('"outcome":"error"') && l.includes(HYDROGEN) && l.includes('http_429')) ?? '';
    assert.match(log, /"limit":"rpm".*"retryAfterSec":37/);
  });

  await t.test('auto lyrics: only the alignment call is streamed', async () => {
    const isTranscription = (call: UpstreamCall) => !JSON.stringify(call.body).includes('Indexed Lyrics JSON');
    up.reset((call) =>
      isTranscription(call)
        ? generated(JSON.stringify({ hasVocals: true, lines: [LYRIC_LINE, 'Second line of the song'] }))
        : { ...generated(alignment(2), 100), stream: { pieces: 2, pieceDelayMs: 80 } },
    );
    const start = await startAlign(app.base, await uploadAudio(app.base, 34), geminiKey(34), []);
    const job = await waitForJob(app.base, start.json.jobId);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(up.calls.map((c) => `${c.model}${c.stream ? '/stream' : ''}`), [TRANSCRIBE, `${HYDROGEN}/stream`]);
  });

  await t.test('the synchronous fallback endpoint still gets the answer in one piece', async () => {
    up.reset(() => generated(alignment(LINES)));
    const res = await postJson(
      `${app.base}/api/align`,
      { serverAudioId: await uploadAudio(app.base, 35), duration: 1, indexedLyrics: lyrics, fileName: 'song.wav' },
      geminiKey(35),
    );
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.lines.length, LINES);
    assert.deepEqual(up.calls.map((c) => c.stream), [false]);
  });

  assertNoSecrets(app);
});

test('align: ALIGN_STREAM_PROGRESS=false goes back to one answer in one piece, without a progress number', async (t) => {
  const up = await startUpstream();
  const app = await startApp({ ...up.env, ACCESS_MODE: 'byok', ALIGN_STREAM_PROGRESS: 'false' });
  t.after(async () => {
    await app.stop();
    up.close();
  });
  up.reset(() => generated(alignment(), 300));
  const start = await startAlign(app.base, await uploadAudio(app.base, 36), geminiKey(36));
  const seen: unknown[] = [];
  const job = await waitForJob(app.base, start.json.jobId, undefined, (s) => seen.push(s.progress));
  assert.equal(job.status, 'completed', JSON.stringify(job));
  assert.deepEqual(up.calls.map((c) => c.stream), [false]);
  assert.ok(seen.length >= 3 && seen.every((p) => p === undefined), JSON.stringify(seen));
});

test('align: transcription is remembered when only the alignment step was limited', async (t) => {
  const up = await startUpstream();
  const app = await startApp({ ...up.env, AI_RETRY_BASE_MS: '20', AI_RETRY_MAX_WAIT_SECONDS: '0' });
  t.after(async () => {
    await app.stop();
    up.close();
  });
  let alignBroken = true;
  up.reset((call) => {
    if (call.model === TRANSCRIBE) return generated(LYRIC_LINE);
    return alignBroken ? limited(null) : generated(alignment());
  });
  const audioId = await uploadAudio(app.base, 6);
  const first = await waitForJob(app.base, (await startAlign(app.base, audioId, geminiKey(6), [])).json.jobId);
  assert.equal(first.status, 'failed');
  assert.match(first.error, /请求频率受限，通常 1 分钟内恢复/);
  assert.equal(up.calls.filter((c) => c.model === TRANSCRIBE).length, 1);
  alignBroken = false;
  await new Promise((r) => setTimeout(r, 100));
  const second = await waitForJob(app.base, (await startAlign(app.base, audioId, geminiKey(6), [])).json.jobId);
  assert.equal(second.status, 'completed', JSON.stringify(second));
  assert.equal(second.result.recognizedRawLyrics, LYRIC_LINE);
  assert.equal(up.calls.filter((c) => c.model === TRANSCRIBE).length, 1, 'not transcribed again');
});

test('primary model configured to one that does not exist: alignment still succeeds on the pool', async (t) => {
  const up = await startUpstream();
  const app = await startApp({ ...up.env, GEMINI_MODEL_PRIMARY: 'gemini-does-not-exist' });
  t.after(async () => {
    await app.stop();
    up.close();
  });
  up.reset((call) =>
    call.model === 'gemini-does-not-exist'
      ? { status: 404, body: { error: { code: 404, status: 'NOT_FOUND', message: 'model not found' } } }
      : generated(alignment()),
  );
  const start = await startAlign(app.base, await uploadAudio(app.base, 7), geminiKey(7));
  const job = await waitForJob(app.base, start.json.jobId);
  assert.equal(job.status, 'completed', JSON.stringify(job));
  assert.deepEqual(up.models(), ['gemini-does-not-exist', HELIUM]);
});

test('translate: engines, automatic switching and errors', async (t) => {
  const up = await startUpstream();
  const app = await startApp(up.env);
  t.after(async () => {
    await app.stop();
    up.close();
  });
  const translate = async (headers: Record<string, string>, body: unknown = translateBody) => {
    const r = await postJson(`${app.base}/api/translate-lyrics`, body, headers);
    return { ...r, run: decodeAiRunHeader(r.headers.get('x-ai-run')) };
  };
  const claude = { 'x-anthropic-api-key': CLAUDE_KEY };
  const openai = { 'x-openai-api-key': OPENAI_KEY };

  await t.test('Gemini limited, Claude key present: one request per Gemini model, then Claude', async () => {
    up.reset((call) => (call.engine === 'gemini' ? limited('Minute', '37s') : translated(call)));
    const r = await translate({ ...geminiKey(1), ...claude, ...openai });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    // 以前 SDK 会在背后把每次调用放大成 5 次；现在每个模型恰好一次
    assert.deepEqual(up.models(), [HYDROGEN, HELIUM, LITE, 'claude-opus-5-6']);
    assert.deepEqual(Object.keys(r.json).sort(), ['detectedSourceLanguage', 'translations']);
    assert.equal(r.json.translations[0].translation, '蓝色的杯沿磕缺了一角');
    assert.equal(r.run?.engine, 'claude');
    assert.equal(r.run?.requestedEngine, 'gemini');
    assert.equal(r.run?.switched, true);

    const request = up.calls[3];
    assert.equal(request.key, CLAUDE_KEY);
    assert.equal(request.body.output_config.effort, 'low');
    assert.equal(request.body.output_config.format.type, 'json_schema');
    assert.equal(request.body.output_config.format.schema.additionalProperties, false);
    assert.equal(request.body.output_config.format.schema.properties.translations.items.additionalProperties, false);

    // 冷却期内的下一批：直接用 Claude，不再去碰被限的 Gemini
    up.calls.length = 0;
    const next = await translate({ ...geminiKey(1), ...claude });
    assert.equal(next.status, 200);
    assert.deepEqual(up.models(), ['claude-opus-5-6']);
  });

  await t.test('Gemini prepaid credit used up (402): one Gemini request, then Claude', async () => {
    up.reset((call) => (call.engine === 'gemini' ? outOfPrepay(call) : translated(call)));
    const both = { ...geminiKey(22), 'x-anthropic-api-key': CLAUDE_KEY };
    const r = await postJson(`${app.base}/api/translate-lyrics`, translateBody, both);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(up.calls.map((c) => c.engine), ['gemini', 'claude']);
  });

  await t.test('Gemini limited, only an OpenAI key: switches to OpenAI', async () => {
    up.reset((call) => (call.engine === 'gemini' ? limited('Day') : translated(call)));
    const r = await translate({ ...geminiKey(2), ...openai });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.run?.engine, 'openai');
    const request = up.calls.at(-1)!;
    assert.equal(request.key, OPENAI_KEY);
    assert.equal(request.model, 'gpt-6.2-sol');
    assert.equal(request.body.store, false);
    assert.equal(request.body.text.format.strict, true);
    assert.equal(request.body.text.format.schema.additionalProperties, false);
  });

  await t.test('the chosen engine goes first; when limited it falls back to Gemini', async () => {
    up.reset(translated);
    const chosen = await translate({ ...geminiKey(3), ...claude, ...openai, 'x-translate-engine': 'openai' });
    assert.equal(chosen.run?.engine, 'openai');
    assert.equal(chosen.run?.switched, false);
    assert.equal(up.calls.length, 1);

    up.reset((call) => (call.engine === 'openai' ? openaiOutOfCredit : translated(call)));
    const back = await translate({ ...geminiKey(3), ...openai, 'x-translate-engine': 'openai' });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.deepEqual(up.models(), ['gpt-6.2-sol', HYDROGEN]);
    assert.equal(back.run?.engine, 'gemini');
  });

  await t.test('a Claude key alone is enough for translation, but not for alignment', async () => {
    up.reset(translated);
    const r = await translate({ 'x-anthropic-api-key': `${CLAUDE_KEY}-solo` });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.run?.engine, 'claude');
    const align = await startAlign(app.base, await uploadAudio(app.base, 8), claude);
    assert.equal(align.status, 401);
    assert.equal(align.json.code, 'AI_ACCESS_REQUIRED');
    const none = await translate({});
    assert.equal(none.status, 401);
    assert.match(none.json.error, /Gemini、Claude、OpenAI 任填一家/);
  });

  await t.test('every engine limited: the error names each engine and model and what to do', async () => {
    up.reset((call) =>
      call.engine === 'gemini' ? limited('Day') : call.engine === 'claude' ? claudeLimited : openaiOutOfCredit,
    );
    const r = await translate({
      ...geminiKey(4),
      'x-anthropic-api-key': `${CLAUDE_KEY}-limited`,
      'x-openai-api-key': `${OPENAI_KEY}-limited`,
    });
    assert.equal(r.status, 429);
    assert.equal(r.json.code, 'UPSTREAM_RATE_LIMITED');
    assert.equal(up.calls.length, 5, 'one request per model');
    assert.ok(Number(r.headers.get('retry-after')) > 60 && r.json.retryAfterSec <= 90);
    assert.match(r.json.error, /已填 Key 的引擎（Gemini、Claude、OpenAI）都被限流/);
    assert.match(r.json.error, /Claude claude-opus-5-6 每分钟请求数超限，约 2 分钟后恢复/);
    assert.match(r.json.error, /OpenAI gpt-6\.2-sol 余额或消费上限已用尽/);
  });

  await t.test('Gemini only, long wait: returns Retry-After at once instead of holding the request', async () => {
    up.reset(() => limited('Minute', '45s'));
    const started = Date.now();
    const r = await translate(geminiKey(5));
    assert.ok(Date.now() - started < 5000);
    assert.equal(r.status, 429);
    assert.ok(r.json.retryAfterSec > 40 && r.json.retryAfterSec <= 45);
    assert.match(r.json.error, /填写 Claude 或 OpenAI 的 Key，被限流时会自动切换过去/);
  });

  await t.test('invalid and malformed engine keys are reported by name, without echoing the key', async () => {
    up.reset((call) =>
      call.engine === 'claude'
        ? { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${call.key}` } } }
        : translated(call),
    );
    const bad = await translate({ ...geminiKey(6), 'x-anthropic-api-key': `${CLAUDE_KEY}-bad`, 'x-translate-engine': 'claude' });
    assert.equal(bad.status, 403);
    assert.equal(bad.json.code, 'BYOK_KEY_INVALID');
    assert.match(bad.json.error, /Claude API Key 无效/);
    assert.ok(!JSON.stringify(bad.json).includes(CLAUDE_KEY));
    // 把 Claude 的 Key 填进了 OpenAI 那一栏
    const swapped = await translate({ ...geminiKey(6), 'x-openai-api-key': CLAUDE_KEY });
    assert.equal(swapped.status, 400);
    assert.equal(swapped.json.code, 'BYOK_KEY_MALFORMED');
    assert.match(swapped.json.error, /OpenAI/);
  });

  await t.test('refusals and truncated output fail with a clear message instead of retrying', async () => {
    up.reset((call) => {
      const ok = translated(call);
      return { ...ok, body: { ...(ok.body as object), content: [], stop_reason: 'refusal' } };
    });
    const r = await translate({ 'x-anthropic-api-key': `${CLAUDE_KEY}-refused` });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /Claude 拒绝翻译这一批歌词/);
    assert.equal(up.calls.length, 1);
  });

  await t.test('cancelling in the browser stops further upstream requests', async () => {
    up.reset(() => ({ status: 503, body: { error: { code: 503, status: 'UNAVAILABLE', message: 'overloaded' } } }));
    const controller = new AbortController();
    const pending = fetch(`${app.base}/api/translate-lyrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...geminiKey(7) },
      body: JSON.stringify(translateBody),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 300);
    await assert.rejects(pending, { name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(up.calls.length, 1);
  });

  assertNoSecrets(app);
});

test('invite mode: visitor Claude / OpenAI keys are not accepted; the owner key is only charged when used', async (t) => {
  const up = await startUpstream();
  const ownerKey = 'AIzaSyOWNERkeyForFailoverTests000000-FAKE';
  const invite = { ACCESS_CODES: 'alice:alice-code', GEMINI_API_KEY: ownerKey };
  const [inviteApp, hybridApp] = await Promise.all([
    startApp({ ...up.env, ...invite, ACCESS_MODE: 'invite' }),
    startApp({ ...up.env, ...invite, ACCESS_MODE: 'hybrid', AI_DAILY_LIMIT_PER_CODE: '1' }),
  ]);
  t.after(async () => {
    await Promise.all([inviteApp.stop(), hybridApp.stop()]);
    up.close();
  });
  up.reset(translated);
  const denied = await postJson(`${inviteApp.base}/api/translate-lyrics`, translateBody, { 'x-anthropic-api-key': CLAUDE_KEY });
  assert.equal(denied.status, 401);
  assert.equal(up.calls.length, 0);

  // hybrid：首选 Claude 时不消耗邀请码次数；之后仍能用邀请码走 Gemini 一次，再用就到上限
  const headers = { 'x-access-code': 'alice-code', 'x-anthropic-api-key': CLAUDE_KEY };
  for (let i = 0; i < 2; i += 1) {
    const r = await postJson(`${hybridApp.base}/api/translate-lyrics`, translateBody, { ...headers, 'x-translate-engine': 'claude' });
    assert.equal(decodeAiRunHeader(r.headers.get('x-ai-run'))?.engine, 'claude');
  }
  const code = { 'x-access-code': 'alice-code' };
  const owner = await postJson(`${hybridApp.base}/api/translate-lyrics`, translateBody, code);
  assert.equal(owner.status, 200, JSON.stringify(owner.json));
  assert.equal(up.calls.at(-1)?.key, ownerKey);
  const over = await postJson(`${hybridApp.base}/api/translate-lyrics`, translateBody, code);
  assert.equal(over.json.code, 'CODE_DAILY_LIMIT');
});
