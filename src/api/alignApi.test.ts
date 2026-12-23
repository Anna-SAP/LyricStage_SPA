import test from 'node:test';
import assert from 'node:assert/strict';
import { ALIGN_TIMEOUT_MS, requestAlignment } from './alignApi.ts';
import { getAiRunLog } from './aiRunLog.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const request = { mimeType: 'audio/mp3', duration: 10, indexedLyrics: [], fileName: 'a.mp3' };
const okResult = { analysis: {}, lines: [] };

function io(start: () => Response, status: (poll: number) => Response | Error) {
  let clock = 0;
  let polls = 0;
  const submitted: Array<Record<string, unknown>> = [];
  return {
    submitted,
    polls: () => polls,
    deps: {
      aiFetch: async (_url: string, init?: RequestInit) => {
        submitted.push(JSON.parse(String(init?.body)));
        return start();
      },
      fetch: async () => {
        polls += 1;
        const out = status(polls);
        if (out instanceof Error) throw out;
        return out;
      },
      sleep: async (ms: number) => void (clock += ms),
      now: () => clock,
    },
  };
}

function run(deps: ReturnType<typeof io>['deps'], stages: string[] = []) {
  const uploads: boolean[] = [];
  const promise = requestAlignment(
    {
      request,
      getServerAudioId: async (force) => {
        uploads.push(force);
        return force ? 'fresh' : 'cached';
      },
      onStage: (s) => stages.push(s),
      submitStage: '提交',
    },
    deps,
  );
  return { promise, uploads };
}

test('reports the downgrade notice and records which model was used', async () => {
  const aiRun = {
    feature: 'align',
    engine: 'gemini',
    model: 'gemini-helium',
    requestedEngine: 'gemini',
    requestedModel: 'gemini-4-hydrogen',
    switched: true,
    attempts: [{ engine: 'gemini', model: 'gemini-4-hydrogen', outcome: 'rate_limited', dimension: 'rpm' }],
  };
  const h = io(
    () => json({ jobId: 'j', stage: '开始' }, 202),
    (n) => (n < 2 ? json({ status: 'pending', stage: '对齐中' }) : json({ status: 'completed', result: { ...okResult, aiRuns: [aiRun] } })),
  );
  const stages: string[] = [];
  const { result, switchNotice } = await run(h.deps, stages).promise;
  assert.deepEqual(result.lines, []);
  assert.match(switchNotice ?? '', /已自动改用 gemini-helium。/);
  assert.equal(getAiRunLog()[0].run.model, 'gemini-helium');
  assert.deepEqual(stages, ['提交', '开始', '对齐中']);
});

test('works with a server that does not report the model', async () => {
  const h = io(() => json({ jobId: 'j' }, 202), () => json({ status: 'completed', result: okResult }));
  assert.equal((await run(h.deps).promise).switchNotice, null);
});

test('time spent waiting for a rate limit to clear extends the deadline', async () => {
  const waitedMs = 100_000;
  const done = (ALIGN_TIMEOUT_MS + 50_000) / 1000;
  const slow = (waited: number) =>
    io(
      () => json({ jobId: 'j' }, 202),
      (n) => (n < done ? json({ status: 'pending', waitedMs: waited }) : json({ status: 'completed', result: okResult })),
    );
  assert.ok(await run(slow(waitedMs).deps).promise);
  await assert.rejects(run(slow(0).deps).promise, /超时.*不会重复提交/);
});

test('expired audio is uploaded again; short network drops while polling do not lose the job', async () => {
  let first = true;
  const h = io(
    () => {
      if (!first) return json({ jobId: 'j' }, 202);
      first = false;
      return json({ error: 'expired' }, 410);
    },
    (n) => (n <= 3 ? new TypeError('Failed to fetch') : json({ status: 'completed', result: okResult })),
  );
  const { promise, uploads } = run(h.deps);
  await promise;
  assert.deepEqual(uploads, [false, true]);
  assert.deepEqual(h.submitted.map((b) => b.serverAudioId), ['cached', 'fresh']);

  const offline = io(() => json({ jobId: 'j' }, 202), () => new TypeError('Failed to fetch'));
  await assert.rejects(run(offline.deps).promise, TypeError);
  assert.equal(offline.polls(), 4);
});

test('server errors are shown as they are', async () => {
  const failed = io(() => json({ jobId: 'j' }, 202), () => json({ status: 'failed', error: 'Gemini 的 3 个模型都被限流（429）' }));
  await assert.rejects(run(failed.deps).promise, /3 个模型都被限流/);
  const denied = io(() => json({ error: '缺少 Key' }, 401), () => assert.fail('must not poll'));
  await assert.rejects(run(denied.deps).promise, /缺少 Key/);
});
