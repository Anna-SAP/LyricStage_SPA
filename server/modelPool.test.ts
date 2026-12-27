import test from 'node:test';
import assert from 'node:assert/strict';
import type { AiEngineId } from '../src/core/aiRun.ts';
import { AppError } from './accessControl.ts';
import {
  CooldownRegistry,
  PoolExhaustedError,
  buildLimitedError,
  runModelPool,
  type PoolCandidate,
  type PoolEvent,
  type PoolRunOptions,
} from './modelPool.ts';

const gemini = (model: string): PoolCandidate => ({ engine: 'gemini', model, fingerprint: 'fp' });
const HYDROGEN = gemini('gemini-4-hydrogen');
const HELIUM = gemini('gemini-helium');
const LITE = gemini('gemini-3.5-flash-lite');
const CLAUDE: PoolCandidate = { engine: 'claude', model: 'claude-x', fingerprint: 'fp-c' };
const OPENAI: PoolCandidate = { engine: 'openai', model: 'gpt-x', fingerprint: 'fp-o' };
const POOL = [HYDROGEN, HELIUM, LITE];

function limited(quotaId: string | null, retryDelay?: string) {
  return Object.assign(new Error('429'), {
    status: 429,
    error: {
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'quota',
        details: [...(quotaId ? [{ violations: [{ quotaId }] }] : []), ...(retryDelay ? [{ retryDelay }] : [])],
      },
    },
  });
}
const RPM = 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier';
const RPD = 'GenerateRequestsPerDayPerProjectPerModel-FreeTier';
const overloaded = () => Object.assign(new Error('overloaded'), { status: 503 });

/** 假时钟：sleep 只推进时间，不真的等 */
function harness(startAt = Date.parse('2026-12-23T12:00:00Z')) {
  let clock = startAt;
  const sleeps: number[] = [];
  const events: PoolEvent<PoolCandidate>[] = [];
  const calls: string[] = [];
  const cooldowns = new CooldownRegistry(8000, () => clock);
  const run = (
    behavior: (model: string, nth: number) => unknown,
    options: Partial<PoolRunOptions<PoolCandidate, string>> = {},
  ) =>
    runModelPool<PoolCandidate, string>({
      feature: 'align',
      candidates: POOL,
      cooldowns,
      backoffBaseMs: 8000,
      maxWaitMs: 150_000,
      now: () => clock,
      random: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      onEvent: (e) => events.push(e),
      call: async (c) => {
        calls.push(c.model);
        const out = behavior(c.model, calls.filter((m) => m === c.model).length);
        if (out instanceof Error) throw out;
        return `ok:${c.model}`;
      },
      ...options,
    });
  return { run, sleeps, events, calls, cooldowns, advance: (ms: number) => (clock += ms), now: () => clock };
}

async function exhausted(promise: Promise<unknown>): Promise<PoolExhaustedError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof PoolExhaustedError, String(err));
    return err;
  }
  throw new Error('expected PoolExhaustedError');
}

test('429 downgrades in pool order without waiting: Hydrogen -> Helium -> Flash-Lite', async () => {
  const h = harness();
  const { value, run } = await h.run((m) => (m === LITE.model ? 'ok' : limited(RPM, '37s')));
  assert.equal(value, `ok:${LITE.model}`);
  assert.deepEqual(h.calls, [HYDROGEN.model, HELIUM.model, LITE.model]);
  assert.deepEqual(h.sleeps, []);
  assert.equal(run.switched, true);
  assert.equal(run.model, LITE.model);
  assert.equal(run.requestedModel, HYDROGEN.model);
  assert.deepEqual(run.attempts.map((a) => [a.model, a.outcome, a.dimension]), [
    [HYDROGEN.model, 'rate_limited', 'rpm'],
    [HELIUM.model, 'rate_limited', 'rpm'],
    [LITE.model, 'ok', undefined],
  ]);
});

test('a limited model is skipped while cooling down and used again afterwards', async () => {
  const h = harness();
  await h.run((m) => (m === HYDROGEN.model ? limited(RPM, '37s') : 'ok'));
  h.calls.length = 0;
  h.advance(30_000);
  const skipped = await h.run(() => 'ok');
  assert.deepEqual(h.calls, [HELIUM.model], 'no request is sent to the cooling model');
  assert.equal(skipped.run.switched, true);
  assert.deepEqual(skipped.run.attempts.map((a) => a.outcome), ['skipped', 'ok']);

  h.calls.length = 0;
  h.advance(8_000);
  const back = await h.run(() => 'ok');
  assert.deepEqual(h.calls, [HYDROGEN.model]);
  assert.equal(back.run.switched, false);
});

test('cooldowns are kept per key: another key is not affected', async () => {
  const h = harness();
  await h.run((m) => (m === HYDROGEN.model ? limited(RPM, '37s') : 'ok'));
  h.calls.length = 0;
  await h.run(() => 'ok', { candidates: POOL.map((c) => ({ ...c, fingerprint: 'other' })) });
  assert.deepEqual(h.calls, [HYDROGEN.model]);
});

test('daily quota: skipped for 10 minutes, never retried within the run', async () => {
  const h = harness();
  await h.run((m) => (m === HYDROGEN.model ? limited(RPD, '12s') : 'ok'));
  h.advance(9 * 60_000);
  h.calls.length = 0;
  await h.run(() => 'ok');
  assert.deepEqual(h.calls, [HELIUM.model]);
  h.advance(2 * 60_000);
  h.calls.length = 0;
  await h.run(() => 'ok');
  assert.deepEqual(h.calls, [HYDROGEN.model]);

  const all = harness();
  const err = await exhausted(all.run(() => limited(RPD)));
  assert.equal(all.calls.length, 3, 'each model once: waiting seconds cannot restore a daily quota');
  assert.deepEqual(all.sleeps, []);
  assert.ok(err.failures.every((f) => f.dimension === 'rpd'));
});

/** Gemini 预付余额用尽：HTTP 402 */
const depleted = () =>
  Object.assign(new Error('402'), {
    status: 402,
    error: { error: { code: 402, status: 'RESOURCE_EXHAUSTED', message: 'Your prepayment credits are depleted.' } },
  });

test('spend limit covers the whole key: one request, other models are not tried, back in use after a minute', async () => {
  const h = harness();
  const err = await exhausted(h.run(depleted));
  assert.deepEqual(h.calls, [HYDROGEN.model], 'the other models share the same balance');
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(err.failures.map((f) => [f.model, f.dimension, f.spendScope]), POOL.map((c) => [c.model, 'spend', 'prepay']));

  // 连点：冷却期内一次请求都不发
  h.calls.length = 0;
  await exhausted(h.run(() => 'ok'));
  assert.deepEqual(h.calls, []);
  // 充值之后：一分钟后就能用，不用等 10 分钟
  h.advance(61_000);
  const { run } = await h.run(() => 'ok');
  assert.equal(run.model, HYDROGEN.model);
  assert.equal(run.switched, false);
});

test('spend limit found on a later model: no waiting for the one that was only rate limited', async () => {
  const h = harness();
  const err = await exhausted(h.run((m) => (m === HYDROGEN.model ? limited(RPM, '37s') : depleted())));
  assert.deepEqual(h.calls, [HYDROGEN.model, HELIUM.model]);
  assert.deepEqual(h.sleeps, []);
  assert.ok(err.failures.length === 3 && err.failures.every((f) => f.dimension === 'spend'));
});

test('spend limit on Gemini switches to the next engine after a single request', async () => {
  const h = harness();
  const { run } = await h.run((m) => (m.startsWith('gemini') ? depleted() : 'ok'), { candidates: [...POOL, CLAUDE] });
  assert.deepEqual(h.calls, [HYDROGEN.model, CLAUDE.model]);
  assert.equal(run.engine, 'claude');
});

test('spend error text: whose key, which limit, where to fix it', async () => {
  const h = harness();
  const align = { feature: 'align', geminiKeyKind: 'byok', byokAllowed: true } as const;
  const prepay = buildLimitedError(await exhausted(h.run(depleted)), align, h.now());
  assert.equal(prepay.status, 429);
  assert.equal(prepay.code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(prepay.retryAfterSec, undefined, 'the browser must not count down and retry');
  assert.equal(
    prepay.message,
    'Google 拒绝了这次请求：你在「AI 访问」里填的 Gemini Key 所属结算账号的预付余额已用尽，3 个模型都用不了，换模型没有用。' +
      '建议：到 Google AI Studio 的账单页（aistudio.google.com/billing）给这把 Key 所属的结算账号充值，到账后等几分钟再试；' +
      '或在右上角「AI 访问」换用另一个结算账号下的 Gemini Key（同一结算账号的项目共用余额，换项目没有用）。' +
      '对齐与听写要听音频，只能用 Gemini，填写其他引擎的 Key 不起作用。',
  );

  const cap = harness();
  const capped = await exhausted(
    cap.run(() =>
      Object.assign(new Error('429'), {
        status: 429,
        error: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Your project has exceeded its monthly spending cap.' } },
      }),
    ),
  );
  assert.match(buildLimitedError(capped, align, cap.now()).message, /所在项目已达到自己设的每月消费上限.*aistudio\.google\.com\/spend/);
  const owner = buildLimitedError(capped, { feature: 'align', geminiKeyKind: 'owner', byokAllowed: false }, cap.now());
  assert.match(owner.message, /本站的 Gemini Key .*建议：联系站点管理员。/);
  assert.doesNotMatch(owner.message, /aistudio/);
});

test('all limited without a hint: exponential backoff, at least two retries with growing delays', async () => {
  const h = harness();
  await exhausted(h.run(() => limited(null)));
  assert.equal(h.sleeps.length, 3);
  assert.ok(h.sleeps[0] >= 8000 && h.sleeps[1] >= 2 * 8000 && h.sleeps[2] >= 4 * 8000, String(h.sleeps));
  assert.ok(h.sleeps[0] < h.sleeps[1] && h.sleeps[1] < h.sleeps[2]);
  assert.ok(h.sleeps.reduce((a, b) => a + b, 0) > 55_000, 'covers a one-minute quota window');
});

test('all limited with a hint: waits for the earliest recovery, then succeeds', async () => {
  const h = harness();
  const { run } = await h.run((m, nth) =>
    nth > 1 ? 'ok' : limited(RPM, m === HELIUM.model ? '20s' : '50s'),
  );
  assert.equal(h.sleeps.length, 1);
  assert.ok(h.sleeps[0] >= 20_000 && h.sleeps[0] < 23_000, String(h.sleeps));
  assert.equal(run.model, HELIUM.model, 'the model that recovers first is used');
  assert.deepEqual(h.events.filter((e) => e.type === 'wait').length, 1);
});

test('no waiting beyond the budget: fails right away and reports the recovery time', async () => {
  const h = harness();
  const err = await exhausted(h.run(() => limited(RPM, '37s'), { maxWaitMs: 30_000 }));
  assert.deepEqual(h.sleeps, []);
  assert.equal(err.failures[0].recoverAt! - h.now(), 37_000);
});

test('503 keeps the original retry order; untried pool models come last', async () => {
  const plan = () => [
    { model: LITE.model, delayMs: 1200 },
    { model: LITE.model, delayMs: 3000 },
    { model: HYDROGEN.model, delayMs: 4500 },
  ];
  const h = harness();
  const err = await exhausted(h.run(() => overloaded(), { overloadPlan: plan }));
  assert.deepEqual(h.calls, [HYDROGEN.model, LITE.model, LITE.model, HYDROGEN.model, HELIUM.model]);
  assert.deepEqual(h.sleeps, [1200, 3000, 4500]);
  assert.equal(err.isPlainOverload, true);

  const mixed = harness();
  await mixed.run((m) => (m === HYDROGEN.model ? limited(RPM, '37s') : m === HELIUM.model ? overloaded() : 'ok'), {
    overloadPlan: plan,
  });
  assert.deepEqual(mixed.calls, [HYDROGEN.model, HELIUM.model, LITE.model]);
});

test('a missing model is skipped like a limited one', async () => {
  const h = harness();
  const { run } = await h.run((m) => (m === HYDROGEN.model ? Object.assign(new Error('nope'), { status: 404 }) : 'ok'));
  assert.equal(run.model, HELIUM.model);
  assert.equal(run.attempts[0].outcome, 'unavailable');
});

test('fatal errors stop immediately and are not retried on other models', async () => {
  const h = harness();
  await assert.rejects(h.run(() => new SyntaxError('bad json')), SyntaxError);
  assert.deepEqual(h.calls, [HYDROGEN.model]);
});

test('engine switch: when every Gemini model is limited the next engine with a key takes over at once', async () => {
  const h = harness();
  const { run } = await h.run((m) => (m.startsWith('gemini') ? limited(RPM, '37s') : 'ok'), {
    feature: 'translate',
    candidates: [...POOL, CLAUDE, OPENAI],
  });
  assert.equal(run.engine, 'claude');
  assert.equal(run.requestedEngine, 'gemini');
  assert.deepEqual(h.sleeps, []);
  assert.deepEqual(h.calls, [HYDROGEN.model, HELIUM.model, LITE.model, CLAUDE.model]);
});

test('engine switch: an invalid key stops on the chosen engine but is skipped on a backup engine', async () => {
  const unauthorized = () => Object.assign(new Error('bad key'), { status: 401 });
  const chosen = harness();
  await assert.rejects(
    chosen.run((m) => (m === CLAUDE.model ? unauthorized() : 'ok'), { candidates: [CLAUDE, ...POOL] }),
    /bad key/,
  );
  assert.deepEqual(chosen.calls, [CLAUDE.model]);

  const backup = harness();
  const { run } = await backup.run(
    (m) => (m === CLAUDE.model ? unauthorized() : m === OPENAI.model ? 'ok' : limited(RPM, '37s')),
    { candidates: [...POOL, CLAUDE, OPENAI] },
  );
  assert.equal(run.engine, 'openai');
});

test("the site's own budget error is passed through, or switches engine when another key is available", async () => {
  const budget = () => new AppError(503, 'AI_BUDGET_EXHAUSTED', '额度已用尽');
  const h = harness();
  await assert.rejects(h.run(() => budget()), (err: unknown) => err instanceof AppError && err.code === 'AI_BUDGET_EXHAUSTED');
  assert.equal(h.calls.length, 1);
  const other = harness();
  const { run } = await other.run((m) => (m.startsWith('gemini') ? budget() : 'ok'), { candidates: [...POOL, CLAUDE] });
  assert.equal(run.engine, 'claude');
  assert.deepEqual(other.calls, [HYDROGEN.model, CLAUDE.model]);
});

test('cancelling stops the backoff wait', async () => {
  const controller = new AbortController();
  const h = harness();
  await assert.rejects(
    h.run(() => limited(RPM, '37s'), {
      signal: controller.signal,
      sleep: async (_ms, signal) => {
        controller.abort();
        signal?.throwIfAborted();
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(h.calls.length, 3);
});

test('error text names engine, model, limit, recovery time and what to do', async () => {
  const h = harness();
  const mixed = await exhausted(
    h.run((m) => limited(m === HYDROGEN.model ? RPD : RPM, '37s'), { maxWaitMs: 0 }),
  );
  const align = buildLimitedError(mixed, { feature: 'align', geminiKeyKind: 'byok', byokAllowed: true }, h.now());
  assert.equal(align.status, 429);
  assert.equal(align.code, 'UPSTREAM_RATE_LIMITED');
  assert.equal(align.retryAfterSec, 37);
  assert.equal(
    align.message,
    'Gemini 的 3 个模型都被限流（429）：' +
      'gemini-4-hydrogen 今日请求配额已用尽，约 20 小时后（太平洋时间 0 点）恢复；' +
      'gemini-helium、gemini-3.5-flash-lite 每分钟请求数超限，约 37 秒后恢复。' +
      '建议：等 37 秒再试；或在右上角「AI 访问」换用另一个 Google Cloud 项目下、已开启计费的 Gemini Key（同一项目的 Key 共用配额，只换 Key 没有用）。' +
      '对齐与听写要听音频，只能用 Gemini，填写其他引擎的 Key 不起作用。',
  );

  const translate = buildLimitedError(
    mixed,
    { feature: 'translate', geminiKeyKind: 'byok', byokAllowed: true, unusedEngines: ['claude', 'openai'] as AiEngineId[] },
    h.now(),
  );
  assert.match(translate.message, /填写 Claude 或 OpenAI 的 Key，被限流时会自动切换过去/);

  const engines = await exhausted(
    harness().run(
      (m) =>
        m.startsWith('gemini')
          ? limited(RPD)
          : m === CLAUDE.model
            ? Object.assign(new Error('x'), { status: 429, headers: new Headers({ 'retry-after': '90' }) })
            : Object.assign(new Error('x'), { status: 429, error: { code: 'insufficient_quota' } }),
      { candidates: [LITE, CLAUDE, OPENAI], maxWaitMs: 0 },
    ),
  );
  const all = buildLimitedError(engines, { feature: 'translate', geminiKeyKind: 'byok', byokAllowed: true, unusedEngines: [] }, h.now());
  assert.match(all.message, /^已填 Key 的引擎（Gemini、Claude、OpenAI）都被限流（429）/);
  assert.match(all.message, /Claude claude-x 请求频率受限，约 2 分钟后恢复/);
  assert.match(all.message, /OpenAI gpt-x 余额或消费上限已用尽，需充值或调高消费上限/);
});
