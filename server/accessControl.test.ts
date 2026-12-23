import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.ts';
import {
  AppError,
  UsageLedger,
  WindowRateLimiter,
  matchAccessCode,
  peekAiCredential,
  resolveAiAccess,
  resolveTranslateAccess,
  type AccessGuards,
} from './accessControl.ts';

const OWNER_KEY = 'AIzaSyOWNER-key-0000000000000000000000';
const VISITOR_KEY = 'AIzaSyVISITOR-key-111111111111111111111-FAKE';

function guardsFor(cfg: ReturnType<typeof loadConfig>, stateDir: string | null = null): AccessGuards {
  return {
    ipLimiter: new WindowRateLimiter(cfg.limits.aiPerIpPerHour, 3600_000),
    ledger: new UsageLedger(stateDir),
  };
}

function expectAppError(fn: () => unknown, status: number, code: string) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof AppError, 'expected AppError');
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    assert.match(err.message, /[\u4e00-\u9fa5]/, 'message must be Chinese');
    return true;
  });
}

test('default (byok) never hands out the owner key, even if it is configured', () => {
  const cfg = loadConfig({ GEMINI_API_KEY: OWNER_KEY, ACCESS_CODES: 'alice:alice-code' });
  const guards = guardsFor(cfg);
  expectAppError(() => resolveAiAccess({ config: cfg, guards, headers: {}, ip: '1.1.1.1' }), 401, 'AI_ACCESS_REQUIRED');
  // 默认 byok 模式下邀请码不生效
  expectAppError(
    () => resolveAiAccess({ config: cfg, guards, headers: { 'x-access-code': 'alice-code' }, ip: '1.1.1.1' }),
    401,
    'AI_ACCESS_REQUIRED',
  );
  const cred = resolveAiAccess({ config: cfg, guards, headers: { 'x-gemini-api-key': VISITOR_KEY }, ip: '1.1.1.1' });
  assert.deepEqual(cred, { kind: 'byok', apiKey: VISITOR_KEY });
});

test('byok rejects malformed keys with a clear error', () => {
  const cfg = loadConfig({});
  expectAppError(
    () => resolveAiAccess({ config: cfg, guards: guardsFor(cfg), headers: { 'x-gemini-api-key': 'short' }, ip: 'x' }),
    400,
    'BYOK_KEY_MALFORMED',
  );
});

test('invite mode: missing / wrong / valid code', () => {
  const cfg = loadConfig({ ACCESS_MODE: 'invite', GEMINI_API_KEY: OWNER_KEY, ACCESS_CODES: 'alice:alice-code' });
  const guards = guardsFor(cfg);
  expectAppError(() => resolveAiAccess({ config: cfg, guards, headers: {}, ip: 'a' }), 401, 'AI_ACCESS_REQUIRED');
  expectAppError(
    () => resolveAiAccess({ config: cfg, guards, headers: { 'x-access-code': 'nope-code' }, ip: 'a' }),
    403,
    'INVALID_ACCESS_CODE',
  );
  // invite 模式忽略访客 Key，不会把请求当成 BYOK
  expectAppError(
    () => resolveAiAccess({ config: cfg, guards, headers: { 'x-gemini-api-key': VISITOR_KEY }, ip: 'a' }),
    401,
    'AI_ACCESS_REQUIRED',
  );
  const cred = resolveAiAccess({ config: cfg, guards, headers: { 'x-access-code': 'alice-code' }, ip: 'a' });
  assert.deepEqual(cred, { kind: 'owner', apiKey: OWNER_KEY, codeLabel: 'alice' });
});

test('invite mode without owner key or without codes never authorizes', () => {
  const noKey = loadConfig({ ACCESS_MODE: 'invite', ACCESS_CODES: 'alice:alice-code' });
  expectAppError(
    () => resolveAiAccess({ config: noKey, guards: guardsFor(noKey), headers: { 'x-access-code': 'alice-code' }, ip: 'a' }),
    401,
    'AI_ACCESS_REQUIRED',
  );
  const noCodes = loadConfig({ ACCESS_MODE: 'invite', GEMINI_API_KEY: OWNER_KEY });
  expectAppError(
    () => resolveAiAccess({ config: noCodes, guards: guardsFor(noCodes), headers: { 'x-access-code': 'whatever' }, ip: 'a' }),
    401,
    'AI_ACCESS_REQUIRED',
  );
});

test('hybrid mode prefers the visitor key and falls back to invite code', () => {
  const cfg = loadConfig({ ACCESS_MODE: 'hybrid', GEMINI_API_KEY: OWNER_KEY, ACCESS_CODES: 'bob:bob-code' });
  const guards = guardsFor(cfg);
  assert.equal(
    resolveAiAccess({
      config: cfg,
      guards,
      headers: { 'x-gemini-api-key': VISITOR_KEY, 'x-access-code': 'bob-code' },
      ip: 'h',
    }).kind,
    'byok',
  );
  assert.equal(resolveAiAccess({ config: cfg, guards, headers: { 'x-access-code': 'bob-code' }, ip: 'h' }).kind, 'owner');
  assert.equal(guards.ledger.codeCount('bob'), 1, 'only the owner-key request counts against the code');
});

test('per-IP hourly limit returns 429 with Retry-After seconds', () => {
  const cfg = loadConfig({ AI_RATE_LIMIT_PER_IP_PER_HOUR: '2' });
  const guards = guardsFor(cfg);
  const call = () =>
    resolveAiAccess({ config: cfg, guards, headers: { 'x-gemini-api-key': VISITOR_KEY }, ip: '9.9.9.9' });
  call();
  call();
  assert.throws(call, (err: unknown) => {
    assert.ok(err instanceof AppError);
    assert.equal(err.status, 429);
    assert.equal(err.code, 'RATE_LIMITED');
    assert.ok((err.retryAfterSec ?? 0) > 0);
    return true;
  });
  // 其他 IP 不受影响
  resolveAiAccess({ config: cfg, guards, headers: { 'x-gemini-api-key': VISITOR_KEY }, ip: '8.8.8.8' });
});

test('per-code daily limit stops the owner key for that code only', () => {
  const cfg = loadConfig({
    ACCESS_MODE: 'invite',
    GEMINI_API_KEY: OWNER_KEY,
    ACCESS_CODES: 'alice:alice-code,bob:bob-code',
    AI_DAILY_LIMIT_PER_CODE: '2',
  });
  const guards = guardsFor(cfg);
  const as = (code: string, ip: string) =>
    resolveAiAccess({ config: cfg, guards, headers: { 'x-access-code': code }, ip });
  as('alice-code', '1');
  as('alice-code', '2');
  expectAppError(() => as('alice-code', '3'), 429, 'CODE_DAILY_LIMIT');
  assert.equal(as('bob-code', '4').kind, 'owner');
});

test('daily owner budget breaker (calls and tokens) and the AI_DISABLED kill switch', () => {
  const cfg = loadConfig({
    ACCESS_MODE: 'hybrid',
    GEMINI_API_KEY: OWNER_KEY,
    ACCESS_CODES: 'alice:alice-code',
    AI_DAILY_BUDGET_CALLS: '3',
  });
  const guards = guardsFor(cfg);
  guards.ledger.recordModelCall('owner', 100);
  guards.ledger.recordModelCall('owner', 100);
  guards.ledger.recordModelCall('byok', 999999); // 访客 Key 的用量不计入所有者熔断
  assert.equal(guards.ledger.ownerBudgetExhausted(cfg.limits), false);
  guards.ledger.recordModelCall('owner', 100);
  assert.equal(guards.ledger.ownerBudgetExhausted(cfg.limits), true);
  expectAppError(
    () => resolveAiAccess({ config: cfg, guards, headers: { 'x-access-code': 'alice-code' }, ip: 'b' }),
    503,
    'AI_BUDGET_EXHAUSTED',
  );
  // 熔断只针对所有者 Key，访客自带 Key 仍可用
  assert.equal(
    resolveAiAccess({ config: cfg, guards, headers: { 'x-gemini-api-key': VISITOR_KEY }, ip: 'b' }).kind,
    'byok',
  );

  const tokenCfg = loadConfig({ AI_DAILY_BUDGET_CALLS: '0', AI_DAILY_BUDGET_TOKENS: '500' });
  const ledger = new UsageLedger(null);
  ledger.recordModelCall('owner', 499);
  assert.equal(ledger.ownerBudgetExhausted(tokenCfg.limits), false);
  ledger.recordModelCall('owner', 1);
  assert.equal(ledger.ownerBudgetExhausted(tokenCfg.limits), true);

  const off = loadConfig({ AI_DISABLED: 'true' });
  expectAppError(
    () => resolveAiAccess({ config: off, guards: guardsFor(off), headers: { 'x-gemini-api-key': VISITOR_KEY }, ip: 'c' }),
    503,
    'AI_DISABLED',
  );
});

test('usage ledger persists across restarts and resets on a new UTC day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
  let now = Date.parse('2026-12-18T10:00:00Z');
  const clock = () => now;
  const a = new UsageLedger(dir, clock);
  a.recordModelCall('owner', 42);
  a.recordCodeRequest('alice');
  a.flush();
  const b = new UsageLedger(dir, clock);
  assert.equal(b.snapshot().ownerCalls, 1);
  assert.equal(b.snapshot().ownerTokens, 42);
  assert.equal(b.codeCount('alice'), 1);
  now = Date.parse('2026-12-19T00:00:01Z');
  assert.equal(b.snapshot().ownerCalls, 0);
  assert.equal(b.codeCount('alice'), 0);
  assert.ok(fs.existsSync(path.join(dir, 'usage-2026-12-18.json')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('matchAccessCode is exact', () => {
  const codes = [{ label: 'a', code: 'abcd-1234' }];
  assert.equal(matchAccessCode(codes, 'abcd-1234')?.label, 'a');
  assert.equal(matchAccessCode(codes, 'abcd-12345'), null);
  assert.equal(matchAccessCode(codes, ''), null);
});

test('WindowRateLimiter resets after the window', () => {
  const limiter = new WindowRateLimiter(1, 1000);
  assert.equal(limiter.hit('k', 1, 0).allowed, true);
  assert.equal(limiter.hit('k', 1, 500).allowed, false);
  assert.equal(limiter.hit('k', 1, 1000).allowed, true);
});

const CLAUDE_KEY = 'sk-ant-FAKE-claude-key-0000000000';
const OPENAI_KEY = 'sk-proj-FAKE-openai-key-0000000000';

test('translate access: the chosen engine goes first, other engines with a key follow', () => {
  const cfg = loadConfig({});
  const resolve = (headers: Record<string, string>) =>
    resolveTranslateAccess({ config: cfg, guards: guardsFor(cfg), headers, ip: '1.1.1.1' });
  const all = {
    'x-gemini-api-key': VISITOR_KEY,
    'x-anthropic-api-key': CLAUDE_KEY,
    'x-openai-api-key': OPENAI_KEY,
  };
  assert.deepEqual(resolve(all).engines, ['gemini', 'claude', 'openai'], 'Gemini by default');
  assert.deepEqual(resolve({ ...all, 'x-translate-engine': 'openai' }).engines, ['openai', 'gemini', 'claude']);
  assert.deepEqual(resolve({ ...all, 'x-translate-engine': 'nonsense' }).engines, ['gemini', 'claude', 'openai']);
  assert.deepEqual(resolve({ 'x-openai-api-key': OPENAI_KEY, 'x-translate-engine': 'claude' }).engines, ['openai']);
  expectAppError(() => resolve({}), 401, 'AI_ACCESS_REQUIRED');
  expectAppError(() => resolve({ 'x-openai-api-key': CLAUDE_KEY }), 400, 'BYOK_KEY_MALFORMED');
  expectAppError(() => resolve({ 'x-anthropic-api-key': OPENAI_KEY }), 400, 'BYOK_KEY_MALFORMED');
});

test('translate access: an invite code is only charged when Gemini is really used, and only once per request', () => {
  const cfg = loadConfig({
    ACCESS_MODE: 'hybrid',
    ACCESS_CODES: 'alice:alice-code',
    GEMINI_API_KEY: OWNER_KEY,
    AI_DAILY_LIMIT_PER_CODE: '1',
  });
  const guards = guardsFor(cfg);
  const headers = { 'x-access-code': 'alice-code', 'x-anthropic-api-key': CLAUDE_KEY };
  const resolve = () => resolveTranslateAccess({ config: cfg, guards, headers, ip: '1.1.1.1' });
  const access = resolve();
  assert.deepEqual(access.engines, ['gemini', 'claude']);
  assert.equal(guards.ledger.codeCount('alice'), 0);
  access.consumeGemini();
  access.consumeGemini();
  assert.equal(guards.ledger.codeCount('alice'), 1);
  expectAppError(() => resolve().consumeGemini(), 429, 'CODE_DAILY_LIMIT');
});

test('translate access: visitor engine keys are ignored in invite mode, blocked by the kill switch and rate limited', () => {
  const invite = loadConfig({ ACCESS_MODE: 'invite', ACCESS_CODES: 'alice:alice-code', GEMINI_API_KEY: OWNER_KEY });
  const headers = { 'x-anthropic-api-key': CLAUDE_KEY };
  const call = (config: ReturnType<typeof loadConfig>, guards = guardsFor(config)) =>
    resolveTranslateAccess({ config, guards, headers, ip: '1.1.1.1' });
  expectAppError(() => call(invite), 401, 'AI_ACCESS_REQUIRED');
  expectAppError(() => call(loadConfig({ AI_DISABLED: 'true' })), 503, 'AI_DISABLED');
  const limitedCfg = loadConfig({ AI_RATE_LIMIT_PER_IP_PER_HOUR: '1' });
  const guards = guardsFor(limitedCfg);
  call(limitedCfg, guards);
  expectAppError(() => call(limitedCfg, guards), 429, 'RATE_LIMITED');
});

test('peekAiCredential identifies the caller without counting usage', () => {
  const cfg = loadConfig({ AI_RATE_LIMIT_PER_IP_PER_HOUR: '1' });
  assert.deepEqual(peekAiCredential(cfg, { 'x-gemini-api-key': VISITOR_KEY }), { kind: 'byok', apiKey: VISITOR_KEY });
  assert.equal(peekAiCredential(cfg, {}), null);
  assert.equal(peekAiCredential(cfg, { 'x-gemini-api-key': 'bad key' }), null);
});
