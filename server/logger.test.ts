import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyError, logEvent, redactSecrets, setLogSink } from './logger.ts';

test('redactSecrets removes Google API keys, explicit secrets, bearer tokens and ?key= params', () => {
  const key = 'AIzaSyA1234567890abcdefghijklmnopqrstuv-FAKE';
  const text = `failed with ${key} url=https://x/y?key=${key}&a=1 Authorization: Bearer abcdefghijkl my-invite-code`;
  const out = redactSecrets(text, ['my-invite-code']);
  assert.ok(!out.includes(key));
  assert.ok(!out.includes('abcdefghijkl'));
  assert.ok(!out.includes('my-invite-code'));
});

test('redactSecrets removes Claude and OpenAI keys', () => {
  for (const key of ['sk-ant-api03-FAKEfakeFAKEfake_0000-AA', 'sk-proj-FAKEfakeFAKEfake0000']) {
    assert.ok(!redactSecrets(`401 invalid x-api-key: ${key}.`).includes(key.slice(0, 14)));
  }
  assert.equal(redactSecrets('task-list and risk-free'), 'task-list and risk-free');
});

test('classifyError reports categories only, never message content', () => {
  let parseErr: unknown;
  try {
    JSON.parse('{"lyric":"A blue rim, chipped where you used to drink"');
  } catch (err) {
    parseErr = err;
  }
  assert.equal(classifyError(parseErr), 'json_parse');
  assert.equal(classifyError({ status: 429, message: 'RESOURCE_EXHAUSTED PerDay' }), 'http_429_daily');
  assert.equal(classifyError({ status: 402, message: 'Your prepayment credits are depleted.' }), 'spend_exhausted');
  assert.equal(classifyError({ status: 429, message: 'RESOURCE_EXHAUSTED' }), 'http_429');
  assert.equal(classifyError({ status: 503 }), 'http_503');
  assert.equal(classifyError({ message: 'API_KEY_INVALID' }), 'auth');
  assert.equal(classifyError({ name: 'TimeoutError' }), 'timeout');
  assert.equal(classifyError({ code: 'AI_DISABLED' }), 'ai_disabled');
});

test('logEvent writes one JSON line and redacts secret-looking strings', () => {
  const lines: string[] = [];
  const restore = setLogSink((line) => lines.push(line));
  try {
    logEvent('ai_call', { feature: 'align', model: 'gemini-4-hydrogen', note: 'key AIzaSyA1234567890abcdefghijklmnopqrstuv-FAKE' });
  } finally {
    restore();
  }
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.event, 'ai_call');
  assert.equal(parsed.severity, 'INFO');
  assert.equal(parsed.model, 'gemini-4-hydrogen');
  assert.ok(!lines[0].includes('AIzaSy'));
});
