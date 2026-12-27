import {
  AI_ENGINE_LABELS,
  describeLimitDimension,
  type AiAttemptInfo,
  type AiAttemptOutcome,
  type AiEngineId,
  type AiFeature,
  type AiLimitDimension,
  type AiRunInfo,
} from '../src/core/aiRun.ts';
import { AppError, formatRetryAfter } from './accessControl.ts';
import {
  describeUpstreamFailure,
  isLongLimit,
  nextPacificMidnight,
  type GeminiSpendScope,
  type UpstreamFailure,
  type UpstreamFailureKind,
} from './upstreamErrors.ts';

/**
 * 模型池容错：一串按优先级排好的候选（同一家的几个模型，翻译时还可以接上别家的引擎），
 * 遇到限流就换下一个，全部被限时按指数退避等待后重试，仍然不行才报错。
 *
 * - 429：该模型进入冷却（供应商给了等待时间就用它；没给则按连续次数翻倍），冷却期内任何请求都直接跳过它，
 *   立刻改用下一个候选——不同模型的配额是分开算的，没有必要先等。
 * - 每日配额：冷却 10 分钟（沿用迁移前的「Hydrogen 每日配额冷却」），本次运行不再尝试。
 * - 余额 / 消费上限：同一把 Key 的全部模型共用，一个模型报了就整家跳过，不再拿其余模型去试；
 *   只冷却 1 分钟，充值或调高上限之后很快就能再用。
 * - 503 等服务繁忙：沿用迁移前的重试序列（overloadPlan），走完仍不行再试池里还没试过的模型。
 * - 冷却按 Key 指纹 + 引擎 + 模型分桶（余额 / 消费上限按 Key 指纹 + 引擎），只在内存里。
 */

export interface PoolCandidate {
  engine: AiEngineId;
  model: string;
  /** Key 的不可逆指纹，冷却按它分桶 */
  fingerprint: string;
}

const LONG_COOLDOWN_MS = 10 * 60_000;
/** 余额 / 消费上限要人去处理，处理完就该能用：冷却只用来挡住连点，不能让人充了值还被挡 10 分钟 */
const SPEND_COOLDOWN_MS = 60_000;
const MAX_SHORT_COOLDOWN_MS = 60 * 60_000;
/** 供应商没给等待时间时，连续限流的冷却上限：每分钟限额的窗口就是一分钟 */
const MAX_BACKOFF_MS = 60_000;
/** 超过这么久没再被限流，就从头开始计数 */
const STRIKE_MEMORY_MS = 5 * 60_000;

export interface CooldownState {
  /** 在这之前不要再请求 */
  until: number;
  /** 预计恢复的时刻；null = 不会自己恢复（余额、层级没有配额、模型不存在） */
  recoverAt: number | null;
  /** recoverAt 是供应商给的，还是我们按一分钟窗口估的 */
  estimated: boolean;
  dimension?: AiLimitDimension;
  spendScope?: GeminiSpendScope;
  outcome: 'rate_limited' | 'unavailable';
  strikes: number;
  at: number;
}

export class CooldownRegistry {
  private readonly entries = new Map<string, CooldownState>();

  constructor(
    private readonly baseMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  private key(c: PoolCandidate) {
    return `${c.fingerprint}|${c.engine}|${c.model}`;
  }

  /** 余额 / 消费上限记在整把 Key 上，不分模型 */
  private keyWide(c: PoolCandidate) {
    return `${c.fingerprint}|${c.engine}|*`;
  }

  /** 仍在冷却时返回冷却信息 */
  active(c: PoolCandidate): CooldownState | null {
    for (const key of [this.keyWide(c), this.key(c)]) {
      const entry = this.entries.get(key);
      if (entry && entry.until > this.now()) return entry;
    }
    return null;
  }

  strike(c: PoolCandidate, failure: UpstreamFailure): CooldownState {
    const now = this.now();
    const isSpend = failure.kind === 'rate_limited' && failure.dimension === 'spend';
    const key = isSpend ? this.keyWide(c) : this.key(c);
    const prev = this.entries.get(key);
    const strikes = prev && now - prev.until < STRIKE_MEMORY_MS ? prev.strikes + 1 : 1;
    let state: CooldownState;
    if (failure.kind === 'unavailable') {
      state = { until: now + LONG_COOLDOWN_MS, recoverAt: null, estimated: false, outcome: 'unavailable', strikes, at: now };
    } else if (isSpend) {
      state = {
        until: now + SPEND_COOLDOWN_MS,
        recoverAt: null,
        estimated: false,
        dimension: 'spend',
        ...(failure.spendScope ? { spendScope: failure.spendScope } : {}),
        outcome: 'rate_limited',
        strikes,
        at: now,
      };
    } else if (isLongLimit(failure.dimension)) {
      const daily = failure.dimension === 'rpd' || failure.dimension === 'tpd';
      state = {
        until: now + LONG_COOLDOWN_MS,
        // Gemini 的每日配额按太平洋时间重置；别家的每日限额以它给的等待时间为准
        recoverAt: !daily
          ? null
          : c.engine === 'gemini'
            ? nextPacificMidnight(now)
            : failure.retryAfterMs
              ? now + failure.retryAfterMs
              : null,
        estimated: false,
        dimension: failure.dimension,
        outcome: 'rate_limited',
        strikes,
        at: now,
      };
    } else {
      const hinted = failure.retryAfterMs;
      const wait = hinted
        ? Math.min(MAX_SHORT_COOLDOWN_MS, Math.max(1000, hinted))
        : Math.min(MAX_BACKOFF_MS, this.baseMs * 2 ** (strikes - 1));
      state = {
        until: now + wait,
        recoverAt: now + wait,
        estimated: !hinted,
        dimension: failure.dimension ?? 'unknown',
        outcome: 'rate_limited',
        strikes,
        at: now,
      };
    }
    this.entries.set(key, state);
    this.prune(now);
    return state;
  }

  clear(c: PoolCandidate) {
    this.entries.delete(this.key(c));
    this.entries.delete(this.keyWide(c));
  }

  private prune(now: number) {
    if (this.entries.size < 2000) return;
    for (const [k, v] of this.entries) {
      if (now - v.until >= STRIKE_MEMORY_MS) this.entries.delete(k);
    }
  }
}

/** 某个候选这次没用上的原因，全部失败时用来写错误文案 */
export interface CandidateFailure {
  engine: AiEngineId;
  model: string;
  kind: UpstreamFailureKind;
  dimension?: AiLimitDimension;
  spendScope?: GeminiSpendScope;
  recoverAt: number | null;
  estimated: boolean;
}

export class PoolExhaustedError extends Error {
  constructor(
    readonly failures: CandidateFailure[],
    readonly attempts: AiAttemptInfo[],
    readonly lastError: unknown,
  ) {
    super('all candidates exhausted');
    this.name = 'PoolExhaustedError';
  }

  /** 只是服务繁忙 / 连接失败时，沿用原来的错误文案（见 server.ts 的 formatFriendlyAiError） */
  get isPlainOverload(): boolean {
    return (
      this.lastError !== null && this.failures.every((f) => f.kind === 'overloaded' || f.kind === 'network')
    );
  }
}

export type PoolEvent<C> =
  | { type: 'attempt'; candidate: C; attempt: number }
  | { type: 'switch'; from: C; to: C; dimension?: AiLimitDimension; kind: UpstreamFailureKind }
  | { type: 'overload_retry'; candidate: C; attempt: number; delayMs: number }
  | { type: 'wait'; waitMs: number; until: number; round: number; maxRounds: number };

export interface PoolRunOptions<C extends PoolCandidate, T> {
  feature: AiFeature;
  /** 按优先级排列；第一个是「本来应该用的」 */
  candidates: C[];
  cooldowns: CooldownRegistry;
  call: (candidate: C, attempt: number) => Promise<T>;
  /** 服务繁忙（503 等）时的重试序列；缺省 = 不重试，直接试下一个 */
  overloadPlan?: (engine: AiEngineId) => Array<{ model: string; delayMs: number }>;
  /** 连接失败也按服务繁忙处理（音频对齐不开：请求可能已经在计费） */
  retryNetworkErrors?: boolean;
  /** 其他错误（输出无法解析等）也换下一个模型，而不是直接失败（听写沿用迁移前的行为） */
  advanceOnAnyError?: boolean;
  /** 全部被限时，最多退避重试几轮、累计最多等多久 */
  maxRounds?: number;
  maxWaitMs?: number;
  /** 每一轮至少等多久：base × 2^轮次 */
  backoffBaseMs: number;
  onEvent?: (event: PoolEvent<C>) => void;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const OUTCOME_BY_KIND: Readonly<Record<UpstreamFailureKind, AiAttemptOutcome>> = {
  rate_limited: 'rate_limited',
  overloaded: 'overloaded',
  network: 'network',
  unavailable: 'unavailable',
  auth: 'auth',
  blocked: 'blocked',
  fatal: 'error',
};

export async function runModelPool<C extends PoolCandidate, T>(
  options: PoolRunOptions<C, T>,
): Promise<{ value: T; run: AiRunInfo }> {
  const {
    feature,
    candidates,
    cooldowns,
    call,
    overloadPlan,
    maxRounds = 3,
    maxWaitMs = 0,
    backoffBaseMs,
    onEvent,
    signal,
    now = Date.now,
    sleep = abortableSleep,
    random = Math.random,
  } = options;
  if (candidates.length === 0) throw new Error('model pool is empty');

  const attempts: AiAttemptInfo[] = [];
  const failures = new Map<C, CandidateFailure>();
  /** 本次运行不再尝试（每日配额、余额、模型不存在、Key 无效……） */
  const excluded = new Set<C>();
  /** 本轮已经放弃的繁忙模型；等待一轮之后可以再试 */
  const overloaded = new Set<C>();
  const overloadStep = new Map<AiEngineId, number>();
  const skippedNoted = new Set<C>();
  const tried = new Set<C>();
  let lastError: unknown = null;
  let previous: { candidate: C; failure: UpstreamFailure } | null = null;
  let planned: { candidate: C; delayMs: number } | null = null;
  let rounds = 0;
  let waited = 0;
  let attemptNo = 0;

  const usable = (c: C) => !excluded.has(c) && !cooldowns.active(c);

  const nextInOverloadPlan = (engine: AiEngineId): { candidate: C; delayMs: number } | null => {
    const plan = overloadPlan?.(engine) ?? [];
    for (let i = overloadStep.get(engine) ?? 0; i < plan.length; i += 1) {
      const candidate = candidates.find((c) => c.engine === engine && c.model === plan[i].model);
      if (candidate && usable(candidate)) {
        overloadStep.set(engine, i + 1);
        return { candidate, delayMs: plan[i].delayMs };
      }
    }
    overloadStep.set(engine, plan.length);
    return null;
  };

  for (;;) {
    signal?.throwIfAborted();

    if (!planned) {
      for (const c of candidates) {
        const cooling = cooldowns.active(c);
        if (cooling && !tried.has(c) && !skippedNoted.has(c)) {
          // 之前的请求已经让它进入冷却：这次直接跳过，不发请求
          skippedNoted.add(c);
          attempts.push({ engine: c.engine, model: c.model, outcome: 'skipped', dimension: cooling.dimension });
          failures.set(c, {
            engine: c.engine,
            model: c.model,
            kind: cooling.outcome,
            dimension: cooling.dimension,
            ...(cooling.spendScope ? { spendScope: cooling.spendScope } : {}),
            recoverAt: cooling.recoverAt,
            estimated: cooling.estimated,
          });
          if (cooling.outcome === 'unavailable' || isLongLimit(cooling.dimension)) excluded.add(c);
        }
        if (!cooling && !excluded.has(c) && !overloaded.has(c)) {
          planned = { candidate: c, delayMs: 0 };
          break;
        }
      }
    }

    if (!planned) {
      const cooling = candidates.filter((c) => !excluded.has(c)).map((c) => cooldowns.active(c)).filter((s) => s !== null);
      if (cooling.length === 0 || rounds >= maxRounds) break;
      const earliest = Math.min(...cooling.map((s) => s.until));
      const floor = backoffBaseMs * 2 ** rounds;
      const waitMs = Math.ceil(Math.max(earliest - now(), floor) * (1 + random() * 0.1)) + 50;
      if (waited + waitMs > maxWaitMs) break;
      rounds += 1;
      waited += waitMs;
      onEvent?.({ type: 'wait', waitMs, until: now() + waitMs, round: rounds, maxRounds });
      await sleep(waitMs, signal);
      overloaded.clear();
      overloadStep.clear();
      previous = null;
      continue;
    }

    const { candidate, delayMs } = planned;
    planned = null;
    attemptNo += 1;
    if (delayMs > 0) {
      onEvent?.({ type: 'overload_retry', candidate, attempt: attemptNo, delayMs });
      await sleep(delayMs, signal);
      signal?.throwIfAborted();
    } else if (previous && previous.candidate !== candidate) {
      onEvent?.({
        type: 'switch',
        from: previous.candidate,
        to: candidate,
        kind: previous.failure.kind,
        dimension: previous.failure.dimension,
      });
    } else {
      onEvent?.({ type: 'attempt', candidate, attempt: attemptNo });
    }

    const started = now();
    tried.add(candidate);
    try {
      const value = await call(candidate, attemptNo);
      cooldowns.clear(candidate);
      attempts.push({ engine: candidate.engine, model: candidate.model, outcome: 'ok', ms: now() - started });
      const first = candidates[0];
      return {
        value,
        run: {
          feature,
          engine: candidate.engine,
          model: candidate.model,
          requestedEngine: first.engine,
          requestedModel: first.model,
          switched: candidate !== first,
          attempts,
        },
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      let failure: UpstreamFailure;
      if (err instanceof AppError) {
        // 本站自己的额度保护（所有者 Key 每日熔断）：不是上游的问题。还有别的引擎就换，没有就原样报错
        if (!candidates.some((c) => c.engine !== candidate.engine && usable(c))) throw err;
        failure = { kind: 'blocked', status: err.status };
      } else {
        failure = describeUpstreamFailure(err, candidate.engine, now());
        if (failure.kind === 'network' && !options.retryNetworkErrors) failure = { ...failure, kind: 'fatal' };
      }
      lastError = err;
      attempts.push({
        engine: candidate.engine,
        model: candidate.model,
        outcome: OUTCOME_BY_KIND[failure.kind],
        ...(failure.dimension ? { dimension: failure.dimension } : {}),
        ms: now() - started,
      });

      let recoverAt: number | null = null;
      let estimated = false;
      switch (failure.kind) {
        case 'rate_limited':
        case 'unavailable': {
          const state = cooldowns.strike(candidate, failure);
          recoverAt = state.recoverAt;
          estimated = state.estimated;
          if (failure.kind === 'unavailable' || isLongLimit(failure.dimension)) excluded.add(candidate);
          if (failure.dimension === 'spend') {
            // 整把 Key 都用不了：本次已经因每分钟限额在冷却的同家模型也不必再等它恢复
            for (const c of candidates) {
              if (c.engine !== candidate.engine || c.fingerprint !== candidate.fingerprint) continue;
              excluded.add(c);
              const earlier = failures.get(c);
              if (earlier?.kind === 'rate_limited') {
                failures.set(c, {
                  ...earlier,
                  dimension: 'spend',
                  spendScope: failure.spendScope,
                  recoverAt: null,
                  estimated: false,
                });
              }
            }
          }
          break;
        }
        case 'overloaded':
        case 'network':
          planned = nextInOverloadPlan(candidate.engine);
          overloaded.add(candidate);
          break;
        case 'auth':
        case 'blocked':
          // 首选引擎的 Key 有问题要让用户知道；备用引擎的 Key 有问题就跳过它
          if (failure.kind === 'auth' && candidate.engine === candidates[0].engine) throw err;
          for (const c of candidates) if (c.engine === candidate.engine) excluded.add(c);
          break;
        default:
          if (!options.advanceOnAnyError) throw err;
          excluded.add(candidate);
      }
      failures.set(candidate, {
        engine: candidate.engine,
        model: candidate.model,
        kind: failure.kind,
        dimension: failure.dimension,
        ...(failure.spendScope ? { spendScope: failure.spendScope } : {}),
        recoverAt,
        estimated,
      });
      previous = { candidate, failure };
    }
  }

  throw new PoolExhaustedError(
    candidates.map((c) => failures.get(c)).filter((f): f is CandidateFailure => f !== undefined),
    attempts,
    lastError,
  );
}

// ---------------------------------------------------------------------------
// 全部被限时的错误文案：哪家哪个模型被限、预计多久恢复、建议怎么做
// ---------------------------------------------------------------------------

export interface LimitedMessageContext {
  feature: AiFeature;
  /** Gemini 用的是访客自己的 Key 还是站点所有者的 Key */
  geminiKeyKind: 'owner' | 'byok' | null;
  /** 访客能不能自带 Key */
  byokAllowed: boolean;
  /** 翻译还可以填、但还没填 Key 的引擎 */
  unusedEngines?: AiEngineId[];
}

function formatLongDuration(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}

function describeRecovery(f: CandidateFailure, now: number): string {
  if (f.kind === 'rate_limited') {
    if (f.dimension === 'spend') return '需充值或调高消费上限';
    if (f.dimension === 'no_quota') return '需为该 Key 所在项目开启计费';
    if (f.recoverAt === null) return '恢复时间以供应商控制台为准';
    if (f.engine === 'gemini' && isLongLimit(f.dimension)) {
      return `约 ${formatLongDuration(f.recoverAt - now)}后（太平洋时间 0 点）恢复`;
    }
    if (f.estimated) return '通常 1 分钟内恢复';
    const ms = Math.max(0, f.recoverAt - now);
    return ms < 1000 ? '现在应已恢复' : `约 ${ms > 3600_000 ? formatLongDuration(ms) : formatRetryAfter(ms / 1000)}后恢复`;
  }
  return '';
}

const GEMINI_SPEND_REASONS: Readonly<Record<GeminiSpendScope | 'unspecified', string>> = {
  prepay: '所属结算账号的预付余额已用尽',
  project_cap: '所在项目已达到自己设的每月消费上限',
  account_cap: '所属结算账号已达到本月的消费上限',
  unspecified: '的余额或消费上限已用尽',
};

/** 访客自己的 Key 遇到余额 / 消费上限时该去哪里处理、换哪种 Key 才有用（官方文档：余额与层级上限按结算账号算） */
const GEMINI_SPEND_ADVICE: Readonly<Record<GeminiSpendScope | 'unspecified', string[]>> = {
  prepay: [
    '到 Google AI Studio 的账单页（aistudio.google.com/billing）给这把 Key 所属的结算账号充值，到账后等几分钟再试',
    '在右上角「AI 访问」换用另一个结算账号下的 Gemini Key（同一结算账号的项目共用余额，换项目没有用）',
  ],
  project_cap: [
    '到 Google AI Studio 的消费页（aistudio.google.com/spend）调高这个项目的每月上限，等几分钟再试',
    '在右上角「AI 访问」换用另一个 Google Cloud 项目下、已开启计费的 Gemini Key',
  ],
  account_cap: [
    '到 Google AI Studio 的账单页（aistudio.google.com/billing）查看并申请提高上限，不提高则下个月 1 日恢复',
    '在右上角「AI 访问」换用另一个结算账号下的 Gemini Key（同一结算账号的项目共用上限，换项目没有用）',
  ],
  unspecified: [
    '到 Google AI Studio 查看余额（aistudio.google.com/billing）与消费上限（aistudio.google.com/spend），处理后等几分钟再试',
    '在右上角「AI 访问」换用另一个结算账号下的 Gemini Key',
  ],
};

type GeminiKeyContext = Pick<LimitedMessageContext, 'geminiKeyKind' | 'byokAllowed'>;

/** 「哪把 Key、为什么用不了」与「该怎么办」；上传音频这类不经过模型池的请求也用它 */
export function describeGeminiSpend(
  scope: GeminiSpendScope | undefined,
  ctx: GeminiKeyContext,
): { reason: string; advice: string[] } {
  const which = scope ?? 'unspecified';
  if (ctx.geminiKeyKind === 'owner') {
    return { reason: `本站的 Gemini Key ${GEMINI_SPEND_REASONS[which]}`, advice: [ownerKeyAdvice(ctx)] };
  }
  return {
    reason: `你在「AI 访问」里填的 Gemini Key ${GEMINI_SPEND_REASONS[which]}`,
    advice: [...GEMINI_SPEND_ADVICE[which]],
  };
}

function ownerKeyAdvice(ctx: GeminiKeyContext): string {
  return ctx.byokAllowed ? '在右上角「AI 访问」改用你自己的 Gemini Key' : '联系站点管理员';
}

function describeFailureReason(f: CandidateFailure): string {
  switch (f.kind) {
    case 'rate_limited':
      return describeLimitDimension(f.dimension);
    case 'overloaded':
      return '服务高峰（503），稍后可重试';
    case 'network':
      return '连接失败';
    case 'unavailable':
      return '模型不存在或已下线';
    case 'auth':
      return 'Key 无效或没有权限';
    case 'blocked':
      return '本站的额度保护已触发';
    default:
      return '调用失败';
  }
}

export function buildLimitedError(
  err: PoolExhaustedError,
  ctx: LimitedMessageContext,
  now: number = Date.now(),
): AppError {
  const engines = [...new Set(err.failures.map((f) => f.engine))];
  const multiEngine = engines.length > 1;
  // 同一家里原因与恢复时间都一样的模型合并成一条，不逐个重复
  const groups = new Map<string, { engine: AiEngineId; models: string[]; text: string }>();
  for (const f of err.failures) {
    const recovery = describeRecovery(f, now);
    const text = `${describeFailureReason(f)}${recovery ? `，${recovery}` : ''}`;
    const key = `${f.engine} ${text}`;
    const group = groups.get(key);
    if (group) group.models.push(f.model);
    else groups.set(key, { engine: f.engine, models: [f.model], text });
  }
  const items = [...groups.values()].map(
    ({ engine, models, text }) => `${multiEngine ? `${AI_ENGINE_LABELS[engine]} ` : ''}${models.join('、')} ${text}`,
  );
  const who = engines.map((e) => AI_ENGINE_LABELS[e]).join('、');
  const limited = err.failures.filter((f) => f.kind === 'rate_limited').length;
  const count = err.failures.length;
  const state =
    limited === count ? '被限流（429）' : limited > 0 ? '暂时不可用（含 429 限流）' : '暂时不可用';
  const spent = err.failures.filter((f) => f.engine === 'gemini' && f.dimension === 'spend');
  const spend = spent.length > 0 ? describeGeminiSpend(spent[0].spendScope, ctx) : null;
  /** 只用了 Gemini，而且全部卡在余额 / 消费上限：不是请求太频繁，单独写清楚是哪把 Key、去哪里处理 */
  const onlySpent = spend !== null && spent.length === count;
  const head = multiEngine
    ? `已填 Key 的引擎（${who}）都${state}`
    : count > 1
      ? `${who} 的 ${count} 个模型都${state}`
      : `${who} ${state}`;

  // 只有会自己恢复的才值得等
  const soonest = err.failures
    .filter((f) => f.kind === 'rate_limited' && f.recoverAt !== null)
    .reduce<number | null>((min, f) => (min === null || f.recoverAt! < min ? f.recoverAt : min), null);
  const anyOverloaded = err.failures.some((f) => f.kind === 'overloaded' || f.kind === 'network');
  const waitSec = soonest === null ? null : Math.max(1, Math.ceil((soonest - now) / 1000));
  const estimatedSoon = err.failures.some((f) => f.estimated && f.recoverAt === soonest);

  const advice: string[] = [];
  if (anyOverloaded || estimatedSoon) advice.push('等 1 分钟左右再试');
  else if (waitSec !== null && waitSec <= 3600) advice.push(`等 ${formatRetryAfter(waitSec)}再试`);
  if (err.failures.some((f) => f.kind === 'unavailable')) advice.push('联系站点管理员检查模型配置');
  if (spend) {
    advice.push(...spend.advice);
  } else if (err.failures.some((f) => f.engine === 'gemini' && f.kind === 'rate_limited')) {
    if (ctx.geminiKeyKind === 'owner') {
      advice.push(ownerKeyAdvice(ctx));
    } else {
      advice.push(
        '在右上角「AI 访问」换用另一个 Google Cloud 项目下、已开启计费的 Gemini Key（同一项目的 Key 共用配额，只换 Key 没有用）',
      );
    }
  }
  for (const engine of ['claude', 'openai'] as const) {
    if (err.failures.some((f) => f.engine === engine && f.kind === 'rate_limited')) {
      advice.push(`检查 ${AI_ENGINE_LABELS[engine]} 账号的余额与速率上限`);
    }
  }
  if (ctx.feature === 'translate' && ctx.byokAllowed && ctx.unusedEngines && ctx.unusedEngines.length > 0) {
    advice.push(
      `在「AI 访问」填写 ${ctx.unusedEngines.map((e) => AI_ENGINE_LABELS[e]).join(' 或 ')} 的 Key，被限流时会自动切换过去`,
    );
  }
  const tail = ctx.feature === 'translate' ? '' : '对齐与听写要听音频，只能用 Gemini，填写其他引擎的 Key 不起作用。';

  return new AppError(
    limited > 0 ? 429 : 503,
    limited > 0 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_UNAVAILABLE',
    `${
      onlySpent
        ? `Google 拒绝了这次请求：${spend.reason}${count > 1 ? `，${count} 个模型都用不了，换模型没有用` : ''}`
        : `${head}：${items.join('；')}`
    }。建议：${advice.join('；或')}。${tail}`,
    waitSec ?? undefined,
  );
}
