import { AI_RUN_HEADER, decodeAiRunHeader, isAiEngineId, type AiEngineId } from '../core/aiRun';
import { recordAiRun } from './aiRunLog';

/**
 * 浏览器端的 AI 访问凭证（迁移后新增，用于 API 额度保护）。
 *
 * - 访客自带的 API Key（BYOK：Gemini，以及只用于翻译的 Claude / OpenAI）或邀请码只保存在本浏览器：
 *   默认 sessionStorage（关闭标签页即清除），勾选“在此浏览器记住”时存 localStorage。
 * - 只在调用 AI 接口（对齐、翻译）时随请求头发给本站服务器，服务器转发给对应的供应商后即丢弃，不落盘、不写日志。
 *   Claude / OpenAI 的 Key 只随翻译请求发送：对齐与听写用不到，就不发。
 * - 不会出现在构建产物中，也不会发给除本站以外的任何地址。
 */

export interface AiAccessState {
  geminiApiKey: string;
  accessCode: string;
  claudeApiKey: string;
  openaiApiKey: string;
  /** 翻译首选引擎；它被限流时自动切到其他已填 Key 的引擎 */
  translateEngine: AiEngineId;
  remember: boolean;
}

export type AiCapability = 'align' | 'translate';

const TRANSLATE_ENDPOINT = '/api/translate-lyrics';

export interface PublicServerConfig {
  accessMode: 'byok' | 'invite' | 'hybrid';
  byokEnabled: boolean;
  inviteEnabled: boolean;
  aiDisabled: boolean;
  /** 浏览器解不了 / 超过分享上限的背景视频能否交给服务器转码（旧服务端没有该字段） */
  videoTranscode?: boolean;
  /** 背景视频能否从链接导入（旧服务端没有该字段） */
  videoUrlImport?: boolean;
  /** 各引擎实际会用的模型，按尝试顺序（旧服务端没有该字段） */
  aiModels?: Partial<Record<AiEngineId, string[]>>;
  limits: {
    maxAudioMb: number;
    maxAudioMinutes: number;
    shareMaxMb: number;
    shareMaxBytes: number;
    maxVideoUploadMb?: number;
    maxVideoUploadBytes?: number;
    shareVideoMaxMb?: number;
    shareVideoMaxBytes?: number;
    /** 一个分享最多带几条背景视频（合计体积上限是 shareVideoMaxBytes） */
    shareVideoMaxCount?: number;
    videoUrlMaxMinutes?: number;
    aiPerIpPerHour: number;
    aiPerCodePerDay: number;
  };
}

const STORAGE_KEY = 'lyricstage.aiAccess.v1';
export const ACCESS_REQUIRED_EVENT = 'lyricstage:ai-access-required';
export const ACCESS_CHANGED_EVENT = 'lyricstage:ai-access-changed';

/** 服务端返回这些错误码时自动打开「AI 访问」窗口 */
const ACCESS_ERROR_CODES = new Set([
  'AI_ACCESS_REQUIRED',
  'INVALID_ACCESS_CODE',
  'BYOK_KEY_MALFORMED',
  'BYOK_KEY_INVALID',
  'CODE_DAILY_LIMIT',
  'AI_BUDGET_EXHAUSTED',
]);

const EMPTY: AiAccessState = {
  geminiApiKey: '',
  accessCode: '',
  claudeApiKey: '',
  openaiApiKey: '',
  translateEngine: 'gemini',
  remember: false,
};

function safeStorage(kind: 'local' | 'session'): Storage | null {
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

let memoryState: AiAccessState | null = null;

export function loadAiAccess(): AiAccessState {
  if (memoryState) return memoryState;
  for (const kind of ['session', 'local'] as const) {
    const raw = safeStorage(kind)?.getItem(STORAGE_KEY);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Partial<AiAccessState>;
      const text = (value: unknown) => (typeof value === 'string' ? value : '');
      memoryState = {
        geminiApiKey: text(parsed.geminiApiKey),
        accessCode: text(parsed.accessCode),
        claudeApiKey: text(parsed.claudeApiKey),
        openaiApiKey: text(parsed.openaiApiKey),
        translateEngine: isAiEngineId(parsed.translateEngine) ? parsed.translateEngine : 'gemini',
        remember: kind === 'local',
      };
      return memoryState;
    } catch {
      // ignore broken storage
    }
  }
  memoryState = { ...EMPTY };
  return memoryState;
}

export function saveAiAccess(next: AiAccessState) {
  const cleaned: AiAccessState = {
    geminiApiKey: next.geminiApiKey.trim(),
    accessCode: next.accessCode.trim(),
    claudeApiKey: next.claudeApiKey.trim(),
    openaiApiKey: next.openaiApiKey.trim(),
    translateEngine: next.translateEngine,
    remember: next.remember,
  };
  memoryState = cleaned;
  const { remember: _remember, ...stored } = cleaned;
  const payload = JSON.stringify(stored);
  const hasAny = Boolean(cleaned.geminiApiKey || cleaned.accessCode || cleaned.claudeApiKey || cleaned.openaiApiKey);
  safeStorage('local')?.removeItem(STORAGE_KEY);
  safeStorage('session')?.removeItem(STORAGE_KEY);
  if (hasAny) {
    safeStorage(cleaned.remember ? 'local' : 'session')?.setItem(STORAGE_KEY, payload);
  }
  window.dispatchEvent(new CustomEvent(ACCESS_CHANGED_EVENT));
}

export function clearAiAccess() {
  saveAiAccess({ ...EMPTY });
}

let configPromise: Promise<PublicServerConfig | null> | null = null;
let configCache: PublicServerConfig | null = null;

export function fetchServerConfig(): Promise<PublicServerConfig | null> {
  if (!configPromise) {
    configPromise = fetch('/api/config')
      .then((r) => (r.ok ? (r.json() as Promise<PublicServerConfig>) : null))
      .then((cfg) => {
        configCache = cfg;
        return cfg;
      })
      .catch(() => {
        configPromise = null;
        return null;
      });
  }
  return configPromise;
}

export function getCachedServerConfig(): PublicServerConfig | null {
  return configCache;
}

/**
 * 当前凭证在服务器的访问模式下是否可用（未知配置时不拦截，交给服务器判断）。
 * 对齐 / 听写要听音频，只认 Gemini（自带 Key 或邀请码）；翻译填了任意一家的 Key 都行。
 */
export function hasUsableAiAccess(
  cfg: PublicServerConfig | null,
  capability: AiCapability = 'align',
  state = loadAiAccess(),
): boolean {
  if (!cfg) return true;
  if (cfg.aiDisabled) return true; // 交给服务器返回明确的熔断提示
  if (cfg.byokEnabled && state.geminiApiKey) return true;
  if (cfg.inviteEnabled && state.accessCode) return true;
  if (capability === 'translate' && cfg.byokEnabled && (state.claudeApiKey || state.openaiApiKey)) return true;
  return false;
}

export function getAiAccessHeaders(endpoint: string): Record<string, string> {
  const state = loadAiAccess();
  const cfg = configCache;
  const headers: Record<string, string> = {};
  if (state.geminiApiKey && (!cfg || cfg.byokEnabled)) headers['X-Gemini-Api-Key'] = state.geminiApiKey;
  if (state.accessCode && (!cfg || cfg.inviteEnabled)) headers['X-Access-Code'] = state.accessCode;
  if (endpoint === TRANSLATE_ENDPOINT && (!cfg || cfg.byokEnabled)) {
    if (state.claudeApiKey) headers['X-Anthropic-Api-Key'] = state.claudeApiKey;
    if (state.openaiApiKey) headers['X-OpenAI-Api-Key'] = state.openaiApiKey;
    headers['X-Translate-Engine'] = state.translateEngine;
  }
  return headers;
}

export function requestAiAccess(reason?: string) {
  window.dispatchEvent(new CustomEvent(ACCESS_REQUIRED_EVENT, { detail: { reason } }));
}

/**
 * 调用 AI 接口专用的 fetch：自动附带凭证请求头；遇到需要凭证/凭证无效/额度用尽的错误时，
 * 打开「AI 访问」窗口。只用于本站 /api 下的 AI 接口。
 */
export async function aiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!input.startsWith('/api/')) {
    throw new Error('aiFetch 只能用于本站 /api 接口');
  }
  const headers = new Headers(init.headers || {});
  for (const [k, v] of Object.entries(getAiAccessHeaders(input))) headers.set(k, v);
  const res = await fetch(input, { ...init, headers });
  const run = decodeAiRunHeader(res.headers.get(AI_RUN_HEADER));
  if (run) recordAiRun(run);
  if (!res.ok && (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 429 || res.status === 503)) {
    try {
      const data = (await res.clone().json()) as { code?: string; error?: string };
      if (data?.code && ACCESS_ERROR_CODES.has(data.code)) {
        requestAiAccess(data.error);
      }
    } catch {
      // non-JSON: ignore
    }
  }
  return res;
}
