import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AI_ENGINE_IDS, isAiEngineId, type AiEngineId } from '../src/core/aiRun.ts';
import type { AccessCodeEntry, ServerConfig } from './config.ts';

/**
 * API 额度保护：访问模式（BYOK / 邀请码 / 混合）、每 IP 与每邀请码限流、
 * 所有者 Key 每日调用/Token 熔断、总开关。所有拒绝都返回明确的中文错误与错误码。
 */

/** 带 HTTP 状态码、错误码与可直接展示给用户的中文消息的错误。 */
export class AppError extends Error {
  status: number;
  code: string;
  retryAfterSec?: number;
  constructor(status: number, code: string, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export function isAppError(err: unknown): err is AppError {
  return err instanceof AppError;
}

// ---------------------------------------------------------------------------
// 固定窗口计数限流（内存，按 key 分桶）
// ---------------------------------------------------------------------------

export interface RateDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export class WindowRateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** 计一次；超过上限时不计数并返回 allowed=false。 */
  hit(key: string, cost = 1, now = Date.now()): RateDecision {
    const bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      if (cost > this.limit) {
        return { allowed: false, remaining: this.limit, retryAfterSec: Math.ceil(this.windowMs / 1000) };
      }
      this.buckets.set(key, { windowStart: now, count: cost });
      this.prune(now);
      return { allowed: true, remaining: this.limit - cost, retryAfterSec: 0 };
    }
    if (bucket.count + cost > this.limit) {
      return {
        allowed: false,
        remaining: Math.max(0, this.limit - bucket.count),
        retryAfterSec: Math.max(1, Math.ceil((bucket.windowStart + this.windowMs - now) / 1000)),
      };
    }
    bucket.count += cost;
    return { allowed: true, remaining: this.limit - bucket.count, retryAfterSec: 0 };
  }

  private prune(now: number) {
    if (this.buckets.size < 5000) return;
    for (const [k, v] of this.buckets) {
      if (now - v.windowStart >= this.windowMs) this.buckets.delete(k);
    }
  }
}

export function formatRetryAfter(sec: number): string {
  if (sec <= 60) return `${Math.max(1, Math.ceil(sec))} 秒`;
  return `${Math.ceil(sec / 60)} 分钟`;
}

// ---------------------------------------------------------------------------
// 每日用量账本（UTC 日），持久化到 STATE_DIR，重启不清零
// ---------------------------------------------------------------------------

interface LedgerData {
  day: string;
  ownerCalls: number;
  ownerTokens: number;
  byokCalls: number;
  perCode: Record<string, number>;
}

export function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class UsageLedger {
  private data: LedgerData;
  private writeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly stateDir: string | null,
    private readonly now: () => number = Date.now,
  ) {
    this.data = this.load(utcDay(this.now()));
  }

  private filePath(day: string) {
    return this.stateDir ? path.join(this.stateDir, `usage-${day}.json`) : null;
  }

  private load(day: string): LedgerData {
    const empty: LedgerData = { day, ownerCalls: 0, ownerTokens: 0, byokCalls: 0, perCode: {} };
    const fp = this.filePath(day);
    if (!fp) return empty;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Partial<LedgerData>;
      if (parsed.day !== day) return empty;
      return {
        day,
        ownerCalls: Number(parsed.ownerCalls) || 0,
        ownerTokens: Number(parsed.ownerTokens) || 0,
        byokCalls: Number(parsed.byokCalls) || 0,
        perCode: typeof parsed.perCode === 'object' && parsed.perCode ? { ...parsed.perCode } : {},
      };
    } catch {
      return empty;
    }
  }

  private current(): LedgerData {
    const day = utcDay(this.now());
    if (this.data.day !== day) {
      this.flush();
      this.data = this.load(day);
    }
    return this.data;
  }

  private scheduleWrite() {
    if (!this.stateDir || this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.flush();
    }, 1000);
    this.writeTimer.unref?.();
  }

  flush() {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    const fp = this.filePath(this.data.day);
    if (!fp) return;
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(this.data));
    } catch {
      // 账本写入失败时内存计数仍然生效
    }
  }

  snapshot(): Readonly<LedgerData> {
    const d = this.current();
    return { ...d, perCode: { ...d.perCode } };
  }

  codeCount(label: string): number {
    return this.current().perCode[label] || 0;
  }

  recordCodeRequest(label: string) {
    const d = this.current();
    d.perCode[label] = (d.perCode[label] || 0) + 1;
    this.scheduleWrite();
  }

  recordModelCall(kind: 'owner' | 'byok', tokens = 0) {
    const d = this.current();
    if (kind === 'owner') {
      d.ownerCalls += 1;
      d.ownerTokens += Math.max(0, Math.round(tokens || 0));
    } else {
      d.byokCalls += 1;
    }
    this.scheduleWrite();
  }

  /** 所有者 Key 是否已触发每日熔断 */
  ownerBudgetExhausted(limits: { dailyBudgetCalls: number; dailyBudgetTokens: number }): boolean {
    const d = this.current();
    if (limits.dailyBudgetCalls > 0 && d.ownerCalls >= limits.dailyBudgetCalls) return true;
    if (limits.dailyBudgetTokens > 0 && d.ownerTokens >= limits.dailyBudgetTokens) return true;
    return false;
  }
}

// ---------------------------------------------------------------------------
// 访问凭证解析
// ---------------------------------------------------------------------------

export type AiCredential =
  | { kind: 'owner'; apiKey: string; codeLabel: string }
  | { kind: 'byok'; apiKey: string };

export const BYOK_HEADER = 'x-gemini-api-key';
export const ACCESS_CODE_HEADER = 'x-access-code';
/** 翻译的可选引擎：访客自带的 Claude / OpenAI Key，以及首选引擎。只有翻译接口读它们。 */
export const CLAUDE_KEY_HEADER = 'x-anthropic-api-key';
export const OPENAI_KEY_HEADER = 'x-openai-api-key';
export const TRANSLATE_ENGINE_HEADER = 'x-translate-engine';

const BYOK_KEY_PATTERN = /^[A-Za-z0-9_.-]{20,128}$/;
/** OpenAI 的项目 Key 比 Gemini 的长得多 */
const ENGINE_KEY_PATTERN = /^[A-Za-z0-9_.-]{20,300}$/;

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function matchAccessCode(codes: AccessCodeEntry[], provided: string): AccessCodeEntry | null {
  let matched: AccessCodeEntry | null = null;
  for (const entry of codes) {
    // 逐个比较且不提前退出，避免时序泄露
    if (safeEqual(entry.code, provided) && !matched) matched = entry;
  }
  return matched;
}

/** 仅用于内存中的冷却分桶，不可逆，不写日志。 */
export function keyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

export interface AccessGuards {
  ipLimiter: WindowRateLimiter;
  ledger: UsageLedger;
}

export function createAccessGuards(config: ServerConfig): AccessGuards {
  return {
    ipLimiter: new WindowRateLimiter(config.limits.aiPerIpPerHour, 3600_000),
    ledger: new UsageLedger(config.stateDir),
  };
}

function headerValue(headers: Record<string, unknown>, name: string): string {
  const v = headers[name];
  if (Array.isArray(v)) return String(v[0] ?? '').trim();
  return typeof v === 'string' ? v.trim() : '';
}

function accessRequiredMessage(config: ServerConfig, inviteUsable: boolean, translate = false): string {
  if (translate && isByokAllowed(config)) {
    return `AI 翻译需要${
      inviteUsable ? '邀请码，或' : ''
    }你自己的 API Key（Gemini、Claude、OpenAI 任填一家）：请点击右上角「AI 访问」填写后重试（Key 只保存在你的浏览器，随单次请求经服务器转发，不落盘、不记录）。`;
  }
  if (config.accessMode === 'byok' || !inviteUsable) {
    return '本站的 AI 功能需要使用你自己的 Gemini API Key：请点击右上角「AI 访问」填写后重试（Key 只保存在你的浏览器，随单次请求经服务器转发，不落盘、不记录）。';
  }
  if (config.accessMode === 'invite') {
    return '本站的 AI 功能需要邀请码：请点击右上角「AI 访问」填写邀请码后重试。';
  }
  return '本站的 AI 功能需要邀请码，或使用你自己的 Gemini API Key：请点击右上角「AI 访问」填写后重试。';
}

function assertAiEnabled(config: ServerConfig) {
  if (!config.limits.aiDisabled) return;
  throw new AppError(
    503,
    'AI_DISABLED',
    'AI 功能已被站点管理员暂时关闭（熔断开关已开启），歌词对齐与 AI 翻译暂不可用；示例作品、时间轴微调、分享与视频导出不受影响。',
  );
}

function isByokAllowed(config: ServerConfig): boolean {
  return config.accessMode === 'byok' || config.accessMode === 'hybrid';
}

function isInviteUsable(config: ServerConfig): boolean {
  return (
    (config.accessMode === 'invite' || config.accessMode === 'hybrid') &&
    config.accessCodes.length > 0 &&
    config.geminiApiKey.length > 0
  );
}

/** 这次请求能用哪个 Gemini 凭证；没有填时返回 null。只校验，不计入任何用量。 */
function identifyGeminiCredential(config: ServerConfig, headers: Record<string, unknown>): AiCredential | null {
  const byokKey = isByokAllowed(config) ? headerValue(headers, BYOK_HEADER) : '';
  const accessCode = headerValue(headers, ACCESS_CODE_HEADER);
  if (byokKey) {
    if (!BYOK_KEY_PATTERN.test(byokKey)) {
      throw new AppError(
        400,
        'BYOK_KEY_MALFORMED',
        '你填写的 Gemini API Key 格式不正确，请在右上角「AI 访问」中检查后重试。',
      );
    }
    return { kind: 'byok', apiKey: byokKey };
  }
  if (isInviteUsable(config) && accessCode) {
    const matched = matchAccessCode(config.accessCodes, accessCode);
    if (!matched) {
      throw new AppError(403, 'INVALID_ACCESS_CODE', '邀请码无效或已停用，请在右上角「AI 访问」中检查后重试。');
    }
    return { kind: 'owner', apiKey: config.geminiApiKey, codeLabel: matched.label };
  }
  return null;
}

function hitIpLimit(config: ServerConfig, guards: AccessGuards, ip: string) {
  const decision = guards.ipLimiter.hit(`ip:${ip}`);
  if (decision.allowed) return;
  throw new AppError(
    429,
    'RATE_LIMITED',
    `AI 请求过于频繁：每个网络地址每小时最多 ${config.limits.aiPerIpPerHour} 次 AI 请求，请 ${formatRetryAfter(
      decision.retryAfterSec,
    )}后再试。`,
    decision.retryAfterSec,
  );
}

/** 邀请码通道：消耗所有者 Key 之前检查每邀请码日限额与每日熔断，通过时计一次 */
function consumeOwnerQuota(config: ServerConfig, guards: AccessGuards, codeLabel: string) {
  const { limits } = config;
  const byokAllowed = isByokAllowed(config);
  if (guards.ledger.codeCount(codeLabel) >= limits.aiPerCodePerDay) {
    throw new AppError(
      429,
      'CODE_DAILY_LIMIT',
      `该邀请码今日 AI 请求次数已达上限（${limits.aiPerCodePerDay} 次，按 UTC 日计），请明天再试${
        byokAllowed ? '，或改用你自己的 Gemini API Key' : ''
      }。`,
    );
  }
  if (guards.ledger.ownerBudgetExhausted(limits)) {
    throw budgetExhaustedError(byokAllowed);
  }
  guards.ledger.recordCodeRequest(codeLabel);
}

/**
 * 只认出这次请求用的是谁的凭证，不计入限流与用量；没有凭证或不合法时返回 null。
 * 对齐任务去重用：重复提交同一个任务时直接返回进行中的那个，不再扣一次额度。
 */
export function peekAiCredential(config: ServerConfig, headers: Record<string, unknown>): AiCredential | null {
  if (config.limits.aiDisabled) return null;
  try {
    return identifyGeminiCredential(config, headers);
  } catch {
    return null;
  }
}

/**
 * 在调用任何 Gemini 接口之前执行：决定使用访客 Key 还是所有者 Key，
 * 并检查总开关、每 IP 限流、邀请码、每邀请码日限额与所有者 Key 每日熔断。
 * 通过时会计入 IP 与邀请码用量。
 */
export function resolveAiAccess(params: {
  config: ServerConfig;
  guards: AccessGuards;
  headers: Record<string, unknown>;
  ip: string;
}): AiCredential {
  const { config, guards, headers, ip } = params;
  assertAiEnabled(config);
  const credential = identifyGeminiCredential(config, headers);
  if (!credential) {
    throw new AppError(401, 'AI_ACCESS_REQUIRED', accessRequiredMessage(config, isInviteUsable(config)));
  }
  hitIpLimit(config, guards, ip);
  if (credential.kind === 'owner') consumeOwnerQuota(config, guards, credential.codeLabel);
  return credential;
}

export interface TranslateAccess {
  /** 按尝试顺序排列：首选引擎在前，其余已填 Key 的引擎在后 */
  engines: AiEngineId[];
  gemini: AiCredential | null;
  claudeKey: string;
  openaiKey: string;
  /**
   * 真正要向 Gemini 发请求之前调用（可重复调用，只扣一次）：邀请码通道在这里才检查并扣额度。
   * 首选 Claude / OpenAI 且没有切换时，不消耗邀请码次数。
   */
  consumeGemini: () => void;
}

function readEngineKey(headers: Record<string, unknown>, header: string, label: string, wrong: RegExp): string {
  const key = headerValue(headers, header);
  if (!key) return '';
  if (!ENGINE_KEY_PATTERN.test(key) || wrong.test(key)) {
    throw new AppError(
      400,
      'BYOK_KEY_MALFORMED',
      `你填写的 ${label} API Key 格式不正确，请在右上角「AI 访问」中检查后重试。`,
    );
  }
  return key;
}

/**
 * 翻译接口的访问检查：Gemini（自带 Key 或邀请码）、Claude、OpenAI（只能自带 Key）里至少要有一个可用。
 * Claude / OpenAI 与自带的 Gemini Key 同等对待：只在允许 BYOK 的访问模式下接受，不落盘、不写日志。
 */
export function resolveTranslateAccess(params: {
  config: ServerConfig;
  guards: AccessGuards;
  headers: Record<string, unknown>;
  ip: string;
}): TranslateAccess {
  const { config, guards, headers, ip } = params;
  assertAiEnabled(config);
  const byokAllowed = isByokAllowed(config);
  const claudeKey = byokAllowed ? readEngineKey(headers, CLAUDE_KEY_HEADER, 'Claude', /^AIza|^sk-(?!ant-)/) : '';
  const openaiKey = byokAllowed ? readEngineKey(headers, OPENAI_KEY_HEADER, 'OpenAI', /^AIza|^sk-ant-/) : '';
  const gemini = identifyGeminiCredential(config, headers);

  const available: Record<AiEngineId, boolean> = {
    gemini: gemini !== null,
    claude: claudeKey.length > 0,
    openai: openaiKey.length > 0,
  };
  const preferredRaw = headerValue(headers, TRANSLATE_ENGINE_HEADER).toLowerCase();
  const preferred: AiEngineId = isAiEngineId(preferredRaw) ? preferredRaw : 'gemini';
  const engines = [preferred, ...AI_ENGINE_IDS.filter((e) => e !== preferred)].filter((e) => available[e]);
  if (engines.length === 0) {
    throw new AppError(401, 'AI_ACCESS_REQUIRED', accessRequiredMessage(config, isInviteUsable(config), true));
  }

  hitIpLimit(config, guards, ip);
  let consumed = false;
  const consumeGemini = () => {
    if (consumed || gemini?.kind !== 'owner') return;
    consumeOwnerQuota(config, guards, gemini.codeLabel);
    consumed = true;
  };
  return { engines, gemini, claudeKey, openaiKey, consumeGemini };
}

export function budgetExhaustedError(byokAllowed: boolean): AppError {
  return new AppError(
    503,
    'AI_BUDGET_EXHAUSTED',
    `本站今日的 AI 调用总额度已用尽（每日熔断保护，UTC 0 点恢复），请明天再试${
      byokAllowed ? '，或改用你自己的 Gemini API Key' : ''
    }。`,
  );
}
