import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeAiRunHeader,
  describeAiRun,
  describeAiSwitch,
  encodeAiRunHeader,
  readAiRunInfo,
  type AiRunInfo,
} from './aiRun.ts';

const direct: AiRunInfo = {
  feature: 'align',
  engine: 'gemini',
  model: 'gemini-4-hydrogen',
  requestedEngine: 'gemini',
  requestedModel: 'gemini-4-hydrogen',
  switched: false,
  attempts: [{ engine: 'gemini', model: 'gemini-4-hydrogen', outcome: 'ok', ms: 900 }],
};
const downgraded: AiRunInfo = {
  ...direct,
  model: 'gemini-helium',
  switched: true,
  attempts: [
    { engine: 'gemini', model: 'gemini-4-hydrogen', outcome: 'rate_limited', dimension: 'rpm' },
    { engine: 'gemini', model: 'gemini-helium', outcome: 'ok' },
  ],
};
const crossEngine: AiRunInfo = {
  ...downgraded,
  feature: 'translate',
  engine: 'claude',
  model: 'claude-x',
  attempts: [
    { engine: 'gemini', model: 'gemini-4-hydrogen', outcome: 'skipped', dimension: 'rpd' },
    { engine: 'claude', model: 'claude-x', outcome: 'ok' },
  ],
};

test('a switch notice is only shown when a model or engine was actually replaced', () => {
  assert.equal(describeAiSwitch(direct), null);
  assert.equal(
    describeAiSwitch(downgraded),
    '对齐：gemini-4-hydrogen 暂时不可用（被限流：每分钟请求数超限），已自动改用 gemini-helium。',
  );
  assert.equal(
    describeAiSwitch(crossEngine),
    '翻译：Gemini 暂时不可用（冷却中：今日请求配额已用尽），已自动切换到 Claude（claude-x）。',
  );
});

test('the log line lists every attempt in order', () => {
  assert.equal(describeAiRun(direct), '对齐 · Gemini gemini-4-hydrogen');
  assert.equal(
    describeAiRun(downgraded),
    '对齐 · Gemini gemini-helium · gemini-4-hydrogen 被限流：每分钟请求数超限 → gemini-helium 成功',
  );
});

test('run info survives the response header and bad values are ignored', () => {
  assert.deepEqual(decodeAiRunHeader(encodeAiRunHeader(crossEngine)), crossEngine);
  assert.match(encodeAiRunHeader({ ...direct, model: '模型' }), /^[\x20-\x7e]+$/);
  assert.equal(decodeAiRunHeader(null), null);
  assert.equal(decodeAiRunHeader('%E0%A4%A'), null);
  assert.equal(readAiRunInfo({ feature: 'align', engine: 'other', model: 'x' }), null);
  assert.deepEqual(readAiRunInfo({ feature: 'align', engine: 'gemini', model: 'm' })?.attempts, []);
});
