import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MODELS, loadConfig, parseAccessCodes, parseAccessMode, publicConfig } from './config.ts';

test('loadConfig defaults to the safest access mode (byok) and the original Gemini model split', () => {
  const cfg = loadConfig({}, '/app');
  assert.equal(cfg.accessMode, 'byok');
  assert.deepEqual(cfg.models, {
    primary: 'gemini-4-hydrogen',
    fallback: 'gemini-3.5-flash-lite',
    transcribe: 'gemini-3.5-transcribe',
  });
  assert.deepEqual({ ...DEFAULT_MODELS }, cfg.models);
  assert.equal(cfg.geminiApiKey, '');
  assert.equal(cfg.dataDir, '/app/.data');
  assert.equal(cfg.sharesDir, '/app/.data/shares');
  assert.equal(cfg.tempDir, '/app/.data/temp');
  assert.equal(cfg.stateDir, '/app/.data/state');
  assert.equal(cfg.staticDir, '/app/dist');
  assert.equal(cfg.limits.aiDisabled, false);
  assert.equal(cfg.limits.maxAudioBytes, 30 * 1024 * 1024);
  assert.equal(cfg.limits.maxAudioSeconds, 600);
  assert.equal(cfg.limits.shareMaxBytes, 24 * 1024 * 1024);
  assert.ok(cfg.limits.jsonBodyLimitBytes < 32 * 1024 * 1024, 'default request body limit stays below 32 MiB');
  assert.equal(cfg.trustProxy, false);
});

test('model names can be overridden by env without changing defaults elsewhere', () => {
  const cfg = loadConfig({
    GEMINI_MODEL_PRIMARY: 'custom-primary',
    GEMINI_MODEL_FALLBACK: ' custom-fallback ',
  });
  assert.equal(cfg.models.primary, 'custom-primary');
  assert.equal(cfg.models.fallback, 'custom-fallback');
  assert.equal(cfg.models.transcribe, 'gemini-3.5-transcribe');
});

test('model pool, translation engines and retry limits: defaults and overrides', () => {
  const cfg = loadConfig({});
  assert.deepEqual(cfg.geminiSecondaryModels, ['gemini-helium']);
  assert.equal(cfg.translateEngines.claudeModel, 'claude-opus-5-6');
  assert.equal(cfg.translateEngines.openaiModel, 'gpt-6.2-sol');
  assert.deepEqual(cfg.aiRetry, { backoffBaseMs: 8000, maxWaitMs: 150_000 });
  assert.deepEqual((publicConfig(cfg) as { aiModels: unknown }).aiModels, {
    gemini: ['gemini-4-hydrogen', 'gemini-helium', 'gemini-3.5-flash-lite'],
    claude: ['claude-opus-5-6'],
    openai: ['gpt-6.2-sol'],
  });

  const custom = loadConfig({
    GEMINI_MODEL_SECONDARY: ' model-a, model-b ,model-a, gemini-4-hydrogen,gemini-3.5-flash-lite',
    CLAUDE_MODEL_TRANSLATE: 'claude-x',
    OPENAI_MODEL_TRANSLATE: 'gpt-x',
    AI_RETRY_MAX_WAIT_SECONDS: '0',
  });
  assert.deepEqual(custom.geminiSecondaryModels, ['model-a', 'model-b'], 'duplicates of the pool are dropped');
  assert.equal(custom.translateEngines.claudeModel, 'claude-x');
  assert.equal(custom.translateEngines.openaiModel, 'gpt-x');
  assert.equal(custom.aiRetry.maxWaitMs, 0);
  assert.deepEqual(loadConfig({ GEMINI_MODEL_SECONDARY: 'none' }).geminiSecondaryModels, []);
});

test('placeholder values from the AI Studio .env.example are treated as unset', () => {
  const cfg = loadConfig({ GEMINI_API_KEY: 'MY_GEMINI_API_KEY', APP_URL: 'MY_APP_URL' });
  assert.equal(cfg.geminiApiKey, '');
  assert.equal(cfg.appUrl, null);
  const cfg2 = loadConfig({ APP_URL: 'https://demo.example.com/' });
  assert.equal(cfg2.appUrl, 'https://demo.example.com');
});

test('invalid ACCESS_MODE falls back to byok with a warning', () => {
  const warnings: string[] = [];
  assert.equal(parseAccessMode('open', warnings), 'byok');
  assert.equal(warnings.length, 1);
  assert.equal(parseAccessMode('HYBRID'), 'hybrid');
  assert.equal(parseAccessMode('invite'), 'invite');
  assert.equal(parseAccessMode(undefined), 'byok');
});

test('parseAccessCodes supports labels, bare codes, dedupe and drops too-short codes', () => {
  const codes = parseAccessCodes('alice:secret-a, bob:secret-b,\nsecret-c, alice2:secret-a, x:12');
  assert.deepEqual(codes, [
    { label: 'alice', code: 'secret-a' },
    { label: 'bob', code: 'secret-b' },
    { label: 'code3', code: 'secret-c' },
  ]);
  assert.deepEqual(parseAccessCodes(''), []);
});

test('invite/hybrid without codes or owner key produce warnings and keep invite disabled', () => {
  const cfg = loadConfig({ ACCESS_MODE: 'invite' });
  assert.ok(cfg.warnings.some((w) => w.includes('ACCESS_CODES')));
  assert.ok(cfg.warnings.some((w) => w.includes('GEMINI_API_KEY')));
  assert.equal(publicConfig(cfg).inviteEnabled, false);
  assert.equal(publicConfig(cfg).byokEnabled, false);
});

test('publicConfig never exposes secrets', () => {
  const cfg = loadConfig({
    ACCESS_MODE: 'hybrid',
    ACCESS_CODES: 'alice:super-secret-code',
    GEMINI_API_KEY: 'AIzaSyD-owner-key-should-never-leak-123456',
  });
  const pub = publicConfig(cfg);
  const text = JSON.stringify(pub);
  assert.equal(pub.inviteEnabled, true);
  assert.equal(pub.byokEnabled, true);
  assert.ok(!text.includes('super-secret-code'));
  assert.ok(!text.includes('AIza'));
  assert.ok(!text.includes('alice'));
});

test('numeric limits are clamped and bad numbers fall back to defaults', () => {
  const cfg = loadConfig({ SHARE_MAX_MB: '999', MAX_AUDIO_MB: 'abc', AI_DISABLED: 'true', TRUST_PROXY: '1' });
  assert.equal(cfg.limits.shareMaxBytes, 30 * 1024 * 1024);
  assert.equal(cfg.limits.maxAudioBytes, 30 * 1024 * 1024);
  assert.ok(cfg.warnings.some((w) => w.includes('MAX_AUDIO_MB')));
  assert.equal(cfg.limits.aiDisabled, true);
  assert.equal(cfg.trustProxy, 1);
});

test('video background limits: defaults, env overrides and what the browser is told', () => {
  const cfg = loadConfig({}, '/app');
  assert.equal(cfg.limits.maxVideoUploadBytes, 100 * 1024 * 1024);
  assert.equal(cfg.limits.shareVideoMaxBytes, 30 * 1024 * 1024);
  assert.equal(cfg.limits.videoTranscodeEnabled, true);
  // 转码只有在开关打开且服务器确实装了 ffmpeg 时才对前端宣称可用
  assert.equal(publicConfig(cfg).videoTranscode, false);
  assert.equal(publicConfig(cfg, { ffmpeg: true }).videoTranscode, true);
  assert.equal(publicConfig(cfg, { ffmpeg: true }).limits.shareVideoMaxBytes, 30 * 1024 * 1024);
  assert.equal(publicConfig(cfg).limits.maxVideoUploadMb, 100);

  const custom = loadConfig({ MAX_VIDEO_UPLOAD_MB: '50', SHARE_VIDEO_MAX_MB: '12', VIDEO_TRANSCODE_ENABLED: 'false' });
  assert.equal(custom.limits.maxVideoUploadBytes, 50 * 1024 * 1024);
  assert.equal(custom.limits.shareVideoMaxBytes, 12 * 1024 * 1024);
  assert.equal(publicConfig(custom, { ffmpeg: true }).videoTranscode, false);

  // 播放列表条数上限：默认 8，可调但不超过 20（硬上限），也不会小于 1；浏览器读到同一个数
  assert.equal(cfg.limits.shareVideoMaxCount, 8);
  assert.equal(publicConfig(cfg).limits.shareVideoMaxCount, 8);
  assert.equal(loadConfig({ SHARE_VIDEO_MAX_COUNT: '3' }).limits.shareVideoMaxCount, 3);
  assert.equal(loadConfig({ SHARE_VIDEO_MAX_COUNT: '500' }).limits.shareVideoMaxCount, 20);
  assert.equal(loadConfig({ SHARE_VIDEO_MAX_COUNT: '0' }).limits.shareVideoMaxCount, 1);
  assert.equal(loadConfig({ SHARE_VIDEO_MAX_COUNT: '2.6' }).limits.shareVideoMaxCount, 3);
  assert.equal(loadConfig({ SHARE_VIDEO_MAX_COUNT: 'many' }).limits.shareVideoMaxCount, 8);
});

test('video URL import: defaults, env overrides, and the proxy setting never leaks', () => {
  const cfg = loadConfig({}, '/app');
  assert.equal(cfg.limits.videoUrlImportEnabled, true);
  assert.equal(cfg.limits.videoUrlImportsPerIpPerHour, 6);
  assert.equal(cfg.limits.videoUrlMaxSeconds, 15 * 60);
  assert.equal(cfg.limits.videoUrlImportTimeoutSec, 300);
  assert.equal(cfg.limits.videoUrlDailyBudgetBytes, 500 * 1024 * 1024);
  assert.equal(cfg.limits.videoUrlAllowPrivateHosts, false);
  assert.equal(cfg.ytdlpPath, '/usr/local/bin/yt-dlp');
  assert.equal(cfg.videoUrlProxy, null);
  // 只有开关打开且服务器确实装了 yt-dlp 时才对前端宣称可用
  assert.equal(publicConfig(cfg).videoUrlImport, false);
  assert.equal(publicConfig(cfg, { ytdlp: true }).videoUrlImport, true);
  assert.equal(publicConfig(cfg, { ytdlp: true }).limits.videoUrlMaxMinutes, 15);

  const custom = loadConfig({
    NODE_ENV: 'production',
    VIDEO_URL_IMPORT_ENABLED: 'false',
    VIDEO_URL_MAX_MINUTES: '5',
    VIDEO_URL_IMPORT_DAILY_MB: '0',
    VIDEO_URL_IMPORT_PER_IP_PER_HOUR: '2',
    VIDEO_URL_PROXY: 'http://proxy-user:proxy-pass@proxy.example:8080',
    VIDEO_URL_ALLOW_PRIVATE_HOSTS: 'true',
    YTDLP_PATH: '/opt/yt-dlp',
  });
  assert.equal(publicConfig(custom, { ytdlp: true }).videoUrlImport, false);
  assert.equal(custom.limits.videoUrlMaxSeconds, 300);
  assert.equal(custom.limits.videoUrlDailyBudgetBytes, 0);
  assert.equal(custom.limits.videoUrlImportsPerIpPerHour, 2);
  assert.equal(custom.ytdlpPath, '/opt/yt-dlp');
  assert.equal(custom.videoUrlProxy, 'http://proxy-user:proxy-pass@proxy.example:8080');
  // 生产环境放开内网地址必须有醒目的警告
  assert.ok(custom.warnings.some((w) => w.includes('VIDEO_URL_ALLOW_PRIVATE_HOSTS')));
  // 代理地址（可能带账号密码）不进前端配置，也不进警告
  const exposed = JSON.stringify(publicConfig(custom, { ytdlp: true })) + custom.warnings.join('\n');
  assert.equal(exposed.includes('proxy-pass'), false);
  assert.equal(exposed.includes('proxy.example'), false);

  // 写错的代理地址：忽略并警告，不回显取值
  const bad = loadConfig({ VIDEO_URL_PROXY: 'socks5://u:secretpw@1.2.3.4:1080' });
  assert.equal(bad.videoUrlProxy, null);
  assert.ok(bad.warnings.some((w) => w.includes('VIDEO_URL_PROXY')));
  assert.equal(bad.warnings.join('\n').includes('secretpw'), false);
});
