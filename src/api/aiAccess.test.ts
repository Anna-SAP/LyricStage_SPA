import test from 'node:test';
import assert from 'node:assert/strict';

/** 最小的浏览器环境：只有存储与事件 */
function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
    map,
  };
}
const localStorage = fakeStorage();
const sessionStorage = fakeStorage();
Object.assign(globalThis, { window: Object.assign(new EventTarget(), { localStorage, sessionStorage }) });
// 迁移以来就在浏览器里的旧格式：只有 Gemini Key 与邀请码
localStorage.setItem('lyricstage.aiAccess.v1', JSON.stringify({ geminiApiKey: 'old-gemini', accessCode: '' }));

const { getAiAccessHeaders, hasUsableAiAccess, loadAiAccess, saveAiAccess } = await import('./aiAccess.ts');
type Config = Parameters<typeof hasUsableAiAccess>[0];
const config = (accessMode: 'byok' | 'invite') =>
  ({ accessMode, byokEnabled: accessMode === 'byok', inviteEnabled: accessMode === 'invite', aiDisabled: false }) as Config;

test('previously saved keys keep working and default to Gemini for translation', () => {
  assert.deepEqual(loadAiAccess(), {
    geminiApiKey: 'old-gemini',
    accessCode: '',
    claudeApiKey: '',
    openaiApiKey: '',
    translateEngine: 'gemini',
    remember: true,
  });
});

test('Claude and OpenAI keys are only sent with translation requests', () => {
  saveAiAccess({
    geminiApiKey: ' g ',
    accessCode: '',
    claudeApiKey: ' c ',
    openaiApiKey: 'o',
    translateEngine: 'claude',
    remember: false,
  });
  assert.deepEqual(getAiAccessHeaders('/api/align/start'), { 'X-Gemini-Api-Key': 'g' });
  assert.deepEqual(getAiAccessHeaders('/api/translate-lyrics'), {
    'X-Gemini-Api-Key': 'g',
    'X-Anthropic-Api-Key': 'c',
    'X-OpenAI-Api-Key': 'o',
    'X-Translate-Engine': 'claude',
  });
  assert.equal(localStorage.map.size, 0, 'not remembered: only this tab keeps them');
  assert.equal(sessionStorage.map.size, 1);
});

test('a Claude key alone unlocks translation but not alignment, and only where own keys are allowed', () => {
  saveAiAccess({
    geminiApiKey: '',
    accessCode: '',
    claudeApiKey: 'c',
    openaiApiKey: '',
    translateEngine: 'claude',
    remember: true,
  });
  assert.equal(hasUsableAiAccess(config('byok')), false);
  assert.equal(hasUsableAiAccess(config('byok'), 'translate'), true);
  assert.equal(hasUsableAiAccess(config('invite'), 'translate'), false);
});
