import test from 'node:test';
import assert from 'node:assert/strict';
import { describeUpstreamFailure, isLongLimit, nextPacificMidnight, parseDurationMs } from './upstreamErrors.ts';

/** Google 429 的错误体（字段与官方 API 一致） */
function google429(quotaId: string | null, opts: { retryDelay?: string; quotaValue?: string; message?: string } = {}) {
  return {
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: opts.message ?? 'You exceeded your current quota, please check your plan and billing details.',
      details: [
        ...(quotaId
          ? [
              {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId, quotaValue: opts.quotaValue ?? '10' }],
              },
            ]
          : []),
        ...(opts.retryDelay
          ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: opts.retryDelay }]
          : []),
      ],
    },
  };
}

/** generateContent 的 ApiError：完整 JSON 在 message 里 */
const asGenerateError = (body: unknown) => Object.assign(new Error(JSON.stringify(body)), { status: 429 });
/** interactions.create 的错误：message 只有一句话，细节在 error 里 */
const asInteractionError = (body: { error: { message: string } }) =>
  Object.assign(new Error(`429 ${body.error.message}`), { status: 429, error: body });

test('Gemini 429: quota dimension and retry delay are read from both SDK error shapes', () => {
  const minute = google429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', { retryDelay: '37s' });
  for (const err of [asGenerateError(minute), asInteractionError(minute)]) {
    assert.deepEqual(describeUpstreamFailure(err), {
      kind: 'rate_limited',
      status: 429,
      dimension: 'rpm',
      quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
      retryAfterMs: 37_000,
    });
  }
  // 迁移时的代码只看 message，翻译（Interactions）链路认不出每日配额
  const daily = google429('GenerateRequestsPerDayPerProjectPerModel-FreeTier', { retryDelay: '12s' });
  assert.equal(describeUpstreamFailure(asInteractionError(daily)).dimension, 'rpd');
  assert.equal(describeUpstreamFailure(asGenerateError(daily)).dimension, 'rpd');
  const tokens = google429('GenerateContentInputTokensPerModelPerMinute-FreeTier', { retryDelay: '5.5s' });
  assert.equal(describeUpstreamFailure(asGenerateError(tokens)).dimension, 'tpm');
  assert.equal(describeUpstreamFailure(asGenerateError(tokens)).retryAfterMs, 5500);
});

test('Gemini 429: zero quota, prepaid credit and unspecified limits are told apart', () => {
  const zero = google429('GenerateRequestsPerDayPerProjectPerModel-FreeTier', { quotaValue: '0' });
  assert.equal(describeUpstreamFailure(asGenerateError(zero)).dimension, 'no_quota');
  const credits = google429(null, { message: 'Your prepayment credits are depleted.' });
  assert.equal(describeUpstreamFailure(asGenerateError(credits)).dimension, 'spend');
  // 官方的通用文案里也有 “billing details”，不能误判成余额不足
  assert.equal(describeUpstreamFailure(asGenerateError(google429(null))).dimension, 'unknown');
  assert.equal(describeUpstreamFailure({ status: 429 }).dimension, 'unknown');
  assert.equal(isLongLimit('rpm'), false);
  assert.equal(isLongLimit('unknown'), false);
  assert.equal(isLongLimit('rpd'), true);
  assert.equal(isLongLimit('spend'), true);
});

test('Gemini spend: prepaid credit (402 since 2026-09), project cap and billing account cap are told apart', () => {
  // generateContent：HTTP 402，status 仍是 RESOURCE_EXHAUSTED
  const depleted = {
    error: {
      code: 402,
      status: 'RESOURCE_EXHAUSTED',
      message:
        'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.',
    },
  };
  const prepay = { kind: 'rate_limited', status: 402, dimension: 'spend', spendScope: 'prepay' };
  assert.deepEqual(describeUpstreamFailure(Object.assign(new Error(JSON.stringify(depleted)), { status: 402 })), prepay);
  // interactions（翻译）：code 是字符串，没有 status 字段
  const interaction = { error: { code: 'payment_required', message: 'Your Prepay credit balance is depleted.' } };
  assert.deepEqual(
    describeUpstreamFailure(Object.assign(new Error('402 Your Prepay credit balance is depleted.'), { status: 402, error: interaction })),
    prepay,
  );
  assert.equal(describeUpstreamFailure({ status: 402 }).spendScope, 'prepay');

  const cap = (message: string) => describeUpstreamFailure(asGenerateError(google429(null, { message })));
  const project = cap('Your project has exceeded its monthly spending cap. Please go to AI Studio at https://ai.studio/spend to manage it.');
  assert.deepEqual([project.status, project.dimension, project.spendScope], [429, 'spend', 'project_cap']);
  const account = cap(
    'Your billing account has exceeded its monthly spending cap. Please go to AI Studio at https://ai.studio/billing to manage your billing.',
  );
  assert.deepEqual([account.dimension, account.spendScope], ['spend', 'account_cap']);
  const vague = cap('Spending limit reached.');
  assert.deepEqual([vague.dimension, vague.spendScope], ['spend', undefined]);

  const daily = { status: 429, error: { error: { code: 'quota_exceeded', message: 'You have exceeded your quota.' } } };
  assert.equal(describeUpstreamFailure(daily).dimension, 'rpd');
});

test('Claude and OpenAI: rate limits, spend limits, overload and auth are classified', () => {
  const headers = new Headers({ 'retry-after': '21' });
  assert.deepEqual(
    describeUpstreamFailure(
      {
        status: 429,
        headers,
        error: { type: 'error', error: { type: 'rate_limit_error', message: 'would exceed 50 requests per minute' } },
      },
      'claude',
    ),
    { kind: 'rate_limited', status: 429, dimension: 'rpm', retryAfterMs: 21_000 },
  );
  const cap = {
    status: 429,
    error: { type: 'error', error: { type: 'rate_limit_error', message: 'x', details: { error_code: 'enforced_spend_limit_reached' } } },
  };
  assert.equal(describeUpstreamFailure(cap, 'claude').dimension, 'spend');
  const lowBalance = {
    status: 400,
    error: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the API.' } },
  };
  assert.equal(describeUpstreamFailure(lowBalance, 'claude').kind, 'rate_limited');
  assert.equal(describeUpstreamFailure({ status: 529 }, 'claude').kind, 'overloaded');

  const rpm = { status: 429, headers, error: { code: 'rate_limit_exceeded', message: 'Rate limit reached on requests per min (RPM)' } };
  assert.deepEqual(describeUpstreamFailure(rpm, 'openai'), {
    kind: 'rate_limited',
    status: 429,
    dimension: 'rpm',
    retryAfterMs: 21_000,
  });
  assert.equal(describeUpstreamFailure({ status: 429, error: { code: 'insufficient_quota' } }, 'openai').dimension, 'spend');
  assert.equal(describeUpstreamFailure({ status: 401 }, 'openai').kind, 'auth');
});

test('other failures: missing model, overload, invalid key, network, unparsable output', () => {
  assert.equal(describeUpstreamFailure({ status: 404 }).kind, 'unavailable');
  assert.equal(describeUpstreamFailure({ status: 503 }).kind, 'overloaded');
  assert.equal(describeUpstreamFailure({ message: '{"error":{"code":503,"status":"UNAVAILABLE"}}' }).kind, 'overloaded');
  assert.equal(describeUpstreamFailure({ status: 400, message: 'API key not valid.' }).kind, 'auth');
  assert.equal(describeUpstreamFailure(new TypeError('fetch failed')).kind, 'network');
  assert.equal(describeUpstreamFailure(new SyntaxError('Unexpected token')).kind, 'fatal');
  assert.equal(describeUpstreamFailure({ status: 400, message: 'bad request' }).kind, 'fatal');
});

test('parseDurationMs reads Google and OpenAI style durations', () => {
  assert.equal(parseDurationMs('37s'), 37_000);
  assert.equal(parseDurationMs('1m30s'), 90_000);
  assert.equal(parseDurationMs('250ms'), 250);
  assert.equal(parseDurationMs('soon'), undefined);
});

test('nextPacificMidnight is the next 00:00 in Los Angeles, also across DST changes', () => {
  const iso = (s: string) => new Date(nextPacificMidnight(Date.parse(s))).toISOString();
  assert.equal(iso('2026-12-23T12:00:00Z'), '2026-12-24T08:00:00.000Z');
  assert.equal(iso('2026-12-23T07:59:59Z'), '2026-12-23T08:00:00.000Z');
  assert.equal(iso('2026-07-01T12:00:00Z'), '2026-07-02T07:00:00.000Z');
  // 2026-03-08 只有 23 小时，2026-11-01 有 25 小时
  assert.equal(iso('2026-03-08T09:00:00Z'), '2026-03-09T07:00:00.000Z');
  assert.equal(iso('2026-11-01T08:00:00Z'), '2026-11-02T08:00:00.000Z');
});
