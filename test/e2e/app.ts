/** 端到端测试共用：本地模拟的 Gemini，和真实 server.ts + 构建好的前端。 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { until } from './chrome.ts';
import { matchGenerateUrl, sendGenerateReply } from '../fixtures/fakeGeminiReply.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
export const DIST = path.join(ROOT, 'dist');
export const KEY = 'AIzaSyVISITORkeyForSavedAlignmentE2E0-FAKE';

const listen = (server: http.Server | net.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)),
  );

/**
 * 模拟 Gemini：主模型一直被限流（所以总会降级到 gemini-helium），每次对齐给出不同的时间。
 * `state.limited = true` 时每个模型都回每分钟限流的 429（3 秒后恢复）。
 */
export async function startGemini() {
  const state = {
    calls: [] as string[],
    alignments: 0,
    delayMs: 0,
    transcribeDelayMs: 0,
    limited: false,
    /** 流式对齐的回答分几块发回去（1 = 一次发完） */
    streamPieces: 1,
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const target = matchGenerateUrl(req.url);
      const model = target?.model ?? 'other';
      state.calls.push(model);
      // 流式的对齐：先“听”四成的时间，其余时间里把回答分几块发回去
      const pieces = target?.stream ? state.streamPieces : 1;
      const reply = (status: number, body: unknown, delay = 0) =>
        setTimeout(
          () =>
            void sendGenerateReply(res, { status, body }, Boolean(target?.stream), {
              pieces,
              pieceDelayMs: pieces > 1 ? (delay * 0.6) / pieces : 0,
            }),
          pieces > 1 ? delay * 0.4 : delay,
        );
      const generated = (text: string, delay = 0) =>
        reply(200, { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] }, delay);
      if (state.limited) {
        return reply(429, {
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'You exceeded your current quota, please check your plan and billing details.',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '10' }],
              },
              { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3s' },
            ],
          },
        });
      }
      if (model === 'gemini-4-hydrogen') {
        return reply(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details: [] } });
      }
      if (model === 'gemini-3.5-transcribe') return generated('趁面还没坨\n几件小事情', state.transcribeDelayMs);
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

export async function startApp(geminiUrl: string, dataDir: string, extraEnv: Record<string, string> = {}) {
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
      ...extraEnv,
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
