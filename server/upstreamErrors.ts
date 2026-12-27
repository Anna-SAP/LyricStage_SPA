import type { AiEngineId, AiLimitDimension } from '../src/core/aiRun.ts';

/**
 * 把三家供应商（Gemini / Claude / OpenAI）的错误归成统一的类别，并尽量认出是哪一项限额、多久恢复。
 *
 * Gemini 的两种 SDK 错误形状不一样，都要认：
 * - `models.generateContent` 的 ApiError：完整 JSON 在 `message` 字符串里；
 * - `interactions.create` 的错误：`message` 只剩一句话，配额细节（quotaId、retryDelay）在 `error` / `body` 里。
 *   迁移时的代码只看 `message`，所以翻译链路从来认不出每日配额。
 */

export type UpstreamFailureKind =
  | 'rate_limited' // 429（余额用尽时是 402）：换池内下一个模型 / 下一个引擎
  | 'overloaded' // 503 / 529 / 500：稍等重试
  | 'network' // 连接失败 / 超时
  | 'unavailable' // 模型不存在或已下线：换下一个
  | 'auth' // Key 无效或没有权限
  | 'blocked' // 没有发出请求：本站自己的额度保护（所有者 Key 每日熔断等）
  | 'fatal'; // 其余（请求本身有问题、输出无法解析等）：不重试

/**
 * Gemini 的余额 / 消费上限具体是哪一种（该去哪里处理、换哪种 Key 才有用都不同）：
 * - prepay：结算账号的预付余额用尽。同一结算账号下所有项目的 Key 同时停用。
 *   Google 从 2026-09-18 起用 HTTP 402 返回它（之前是 429），`status` 仍是 RESOURCE_EXHAUSTED。
 * - project_cap：项目自己设的每月消费上限（429）。
 * - account_cap：结算账号所在层级的每月消费上限（429）。
 */
export type GeminiSpendScope = 'prepay' | 'project_cap' | 'account_cap';

export interface UpstreamFailure {
  kind: UpstreamFailureKind;
  status?: number;
  dimension?: AiLimitDimension;
  /** 只在 Gemini 的 dimension 为 spend、且能从错误里认出是哪一种时才有 */
  spendScope?: GeminiSpendScope;
  /** 供应商给出的等待时间（RetryInfo / Retry-After） */
  retryAfterMs?: number;
  /** Google 的 quotaId，如 GenerateRequestsPerMinutePerProjectPerModel-FreeTier；只用于日志 */
  quotaId?: string;
}

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : null;
}

function tryParseObject(text: unknown): AnyRecord | null {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    return asRecord(JSON.parse(text.slice(start)));
  } catch {
    return null;
  }
}

/** 从 SDK 错误对象里取出供应商返回的错误体（去掉外层的 `error` 包裹） */
function errorBody(err: unknown): AnyRecord | null {
  const e = asRecord(err) ?? {};
  for (const candidate of [asRecord(e.error), asRecord(e.body), tryParseObject(e.body), tryParseObject((err as Error)?.message)]) {
    if (!candidate) continue;
    return asRecord(candidate.error) ?? candidate;
  }
  return null;
}

function readHeader(err: unknown, name: string): string | undefined {
  const headers = (err as { headers?: unknown })?.headers;
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const raw = (headers as AnyRecord)[name];
  return typeof raw === 'string' ? raw : undefined;
}

/** "37s" / "37.4s" / "1m30s" / "250ms" → 毫秒 */
export function parseDurationMs(text: unknown): number | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!/^(\d+(\.\d+)?(ms|h|m|s))+$/.test(trimmed)) return undefined;
  let total = 0;
  for (const [, value, unit] of trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    total += Number(value) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit as 'ms' | 's' | 'm' | 'h'];
  }
  return Math.round(total);
}

function headerRetryAfterMs(err: unknown, now: number): number | undefined {
  const ms = Number(readHeader(err, 'retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  const raw = readHeader(err, 'retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds > 0 ? Math.round(seconds * 1000) : undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) && at > now ? at - now : undefined;
}

function safeQuotaId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.:/-]{1,120}$/.test(value) ? value : undefined;
}

function googleQuotaDimension(quotaId: string): AiLimitDimension {
  const perDay = /PerDay/i.test(quotaId);
  if (/token/i.test(quotaId)) return perDay ? 'tpd' : 'tpm';
  if (/request/i.test(quotaId)) return perDay ? 'rpd' : 'rpm';
  return perDay ? 'rpd' : 'unknown';
}

/** 数字越大越“难恢复”：同一个 429 里列了多项时，以最难恢复的那项为准 */
const DIMENSION_RANK: Readonly<Record<AiLimitDimension, number>> = {
  unknown: 0,
  rpm: 1,
  tpm: 1,
  tpd: 2,
  rpd: 2,
  spend: 3,
  no_quota: 4,
};

const PREPAY_PATTERN = /prepay|credit balance|credits? (are|is|have been) (depleted|exhausted)/i;
const SPEND_CAP_PATTERN = /spend(ing)?[ -](limit|cap)/i;

/** Gemini 用 402 / `payment_required`（Interactions 接口的 code）报告预付余额用尽 */
function isGeminiPaymentRequired(status: number | undefined, body: AnyRecord | null): boolean {
  return status === 402 || body?.code === 'payment_required';
}

function geminiSpendScope(message: string): GeminiSpendScope | undefined {
  if (PREPAY_PATTERN.test(message)) return 'prepay';
  // “Your project / Your billing account has exceeded its monthly spending cap.”
  const owner = message.match(/\b(project|billing account)\b[^.]*?\bspend(?:ing)?[ -](?:limit|cap)/i)?.[1];
  if (!owner) return undefined;
  return /project/i.test(owner) ? 'project_cap' : 'account_cap';
}

function describeGoogle429(err: unknown, body: AnyRecord | null, now: number): Omit<UpstreamFailure, 'kind' | 'status'> {
  const message = String(body?.message ?? (err as Error)?.message ?? '');
  const details = Array.isArray(body?.details) ? (body.details as unknown[]).map(asRecord) : [];

  let dimension: AiLimitDimension = 'unknown';
  let spendScope: GeminiSpendScope | undefined;
  let quotaId: string | undefined;
  for (const detail of details) {
    const violations = Array.isArray(detail?.violations) ? (detail.violations as unknown[]).map(asRecord) : [];
    for (const violation of violations) {
      const id = safeQuotaId(violation?.quotaId);
      if (!id) continue;
      const candidate = String(violation?.quotaValue ?? '') === '0' ? 'no_quota' : googleQuotaDimension(id);
      if (!quotaId || DIMENSION_RANK[candidate] > DIMENSION_RANK[dimension]) {
        dimension = candidate;
        quotaId = id;
      }
    }
  }
  if (!quotaId) {
    if (/\blimit: 0\b/.test(message)) dimension = 'no_quota';
    else if (PREPAY_PATTERN.test(message) || SPEND_CAP_PATTERN.test(message)) {
      dimension = 'spend';
      spendScope = geminiSpendScope(message);
    } else if (/PerDay|per day/i.test(message) || body?.code === 'quota_exceeded') dimension = 'rpd';
    else if (/tokens? per minute/i.test(message)) dimension = 'tpm';
    else if (/requests? per minute|PerMinute/i.test(message)) dimension = 'rpm';
  }

  const retryInfo = details.find((d) => parseDurationMs(d?.retryDelay) !== undefined);
  const inMessage = message.match(/retry in (\d+(?:\.\d+)?m?s)/i)?.[1];
  const retryAfterMs =
    parseDurationMs(retryInfo?.retryDelay) ?? parseDurationMs(inMessage) ?? headerRetryAfterMs(err, now);
  return { dimension, ...(spendScope ? { spendScope } : {}), quotaId, retryAfterMs };
}

function openAiDimension(body: AnyRecord | null): AiLimitDimension {
  const code = `${body?.code ?? ''} ${body?.type ?? ''}`;
  if (/insufficient_quota|credit_balance_exhausted|spend_limit_exceeded|usage_limit_exceeded|billing/.test(code)) {
    return 'spend';
  }
  const message = String(body?.message ?? '');
  if (/\(RPD\)|requests per day/i.test(message)) return 'rpd';
  if (/\(TPD\)|tokens per day/i.test(message)) return 'tpd';
  if (/\(TPM\)|tokens per min/i.test(message)) return 'tpm';
  if (/\(RPM\)|requests per min/i.test(message)) return 'rpm';
  return 'unknown';
}

function claudeDimension(body: AnyRecord | null): AiLimitDimension {
  if (asRecord(body?.details)?.error_code === 'enforced_spend_limit_reached') return 'spend';
  const message = String(body?.message ?? '');
  if (/API usage limits/i.test(message)) return 'spend';
  if (/tokens per minute/i.test(message)) return 'tpm';
  if (/requests per minute/i.test(message)) return 'rpm';
  return 'unknown';
}

/** Claude 用 400 / 402 报告余额不足与自设的消费上限，归到限流的 spend 一类（换引擎或充值，重试没用） */
function isClaudeSpendError(status: number | undefined, body: AnyRecord | null): boolean {
  const message = String(body?.message ?? '');
  return (
    status === 402 ||
    body?.type === 'billing_error' ||
    (status === 400 && /credit balance is too low|You have reached your specified (workspace )?API usage limits/i.test(message))
  );
}

export function describeUpstreamFailure(
  err: unknown,
  engine: AiEngineId = 'gemini',
  now: number = Date.now(),
): UpstreamFailure {
  const e = (err ?? {}) as { status?: number; name?: string; message?: string };
  const body = errorBody(err);
  const message = String(e.message ?? '');
  const codeInBody = typeof body?.code === 'number' ? body.code : undefined;
  const status = typeof e.status === 'number' ? e.status : codeInBody;

  if (engine === 'claude' && isClaudeSpendError(status, body)) {
    return { kind: 'rate_limited', status, dimension: 'spend' };
  }
  if (engine === 'gemini' && isGeminiPaymentRequired(status, body)) {
    return { kind: 'rate_limited', status: 402, dimension: 'spend', spendScope: 'prepay' };
  }
  if (status === 429 || body?.status === 'RESOURCE_EXHAUSTED' || message.includes('RESOURCE_EXHAUSTED')) {
    if (engine === 'gemini') return { kind: 'rate_limited', status: 429, ...describeGoogle429(err, body, now) };
    return {
      kind: 'rate_limited',
      status: 429,
      dimension: engine === 'openai' ? openAiDimension(body) : claudeDimension(body),
      retryAfterMs: headerRetryAfterMs(err, now),
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    message.includes('PERMISSION_DENIED') ||
    message.includes('API_KEY_INVALID') ||
    message.includes('API key not valid')
  ) {
    return { kind: 'auth', status };
  }
  if (status === 404) return { kind: 'unavailable', status };
  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return { kind: 'overloaded', status };
  }
  if (message.includes('UNAVAILABLE') || message.includes('high demand')) return { kind: 'overloaded', status };
  if (status === undefined) {
    const name = String(e.name ?? '');
    if (
      /^API(Connection|ConnectionTimeout|Timeout)Error$|^ConnectionError$|^TimeoutError$/.test(name) ||
      /^API(Connection|ConnectionTimeout)Error$/.test((err as object)?.constructor?.name ?? '') ||
      /fetch failed|ECONN|ENOTFOUND|Connection error|timed out/i.test(message)
    ) {
      return { kind: 'network' };
    }
  }
  return { kind: 'fatal', status };
}

/** 每日配额 / 余额一类：等几十秒没有意义，本次运行里不再试它 */
export function isLongLimit(dimension: AiLimitDimension | undefined): boolean {
  return dimension !== undefined && DIMENSION_RANK[dimension] >= 2;
}

/** Gemini 的每日配额在太平洋时间 0 点重置（官方文档）；返回下一次重置的时刻 */
export function nextPacificMidnight(now: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hourCycle: 'h23',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const elapsed = (get('hour') * 3600 + get('minute') * 60 + get('second')) * 1000 + (now % 1000);
  const candidate = now + 24 * 3600_000 - elapsed;
  // 夏令时切换日一天是 23 / 25 小时：校正到真正的 0 点
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric' }).format(
      new Date(candidate),
    ),
  );
  if (hour === 1) return candidate - 3600_000;
  if (hour === 23) return candidate + 3600_000;
  return candidate;
}
