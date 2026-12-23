/**
 * 「这次 AI 调用实际用了哪家哪个模型、有没有降级 / 切换」的共用类型与文案（前后端共用）。
 *
 * 服务端把 AiRunInfo 附在对齐结果（`aiRuns`）与翻译响应头（`X-AI-Run`）里，前端据此在界面提示、在控制台与「AI 访问」窗口里列出，
 * 方便排查 429。只含引擎、模型、结果类别与耗时：不含 Key、歌词或模型输出。
 */

export type AiEngineId = 'gemini' | 'claude' | 'openai';

export const AI_ENGINE_IDS: readonly AiEngineId[] = ['gemini', 'claude', 'openai'];

export const AI_ENGINE_LABELS: Readonly<Record<AiEngineId, string>> = {
  gemini: 'Gemini',
  claude: 'Claude',
  openai: 'OpenAI',
};

export function isAiEngineId(value: unknown): value is AiEngineId {
  return typeof value === 'string' && (AI_ENGINE_IDS as readonly string[]).includes(value);
}

/** 限流的具体维度（能从供应商的错误里认出来时） */
export type AiLimitDimension =
  | 'rpm' // 每分钟请求数
  | 'tpm' // 每分钟 token 数
  | 'rpd' // 每日请求数
  | 'tpd' // 每日 token 数
  | 'no_quota' // 该 Key 的层级没有这个模型的配额（limit: 0）
  | 'spend' // 余额 / 消费上限
  | 'unknown'; // 供应商没有说明

export type AiAttemptOutcome =
  | 'ok'
  | 'rate_limited'
  | 'overloaded'
  | 'unavailable' // 模型不存在 / 已下线
  | 'network'
  | 'auth'
  | 'blocked' // 本站自己的额度保护拦下了，没有发请求
  | 'error'
  | 'skipped'; // 冷却中，没有发请求

export interface AiAttemptInfo {
  engine: AiEngineId;
  model: string;
  outcome: AiAttemptOutcome;
  dimension?: AiLimitDimension;
  ms?: number;
}

export type AiFeature = 'align' | 'transcribe' | 'translate';

export const AI_FEATURE_LABELS: Readonly<Record<AiFeature, string>> = {
  align: '对齐',
  transcribe: '听写',
  translate: '翻译',
};

export interface AiRunInfo {
  feature: AiFeature;
  /** 实际产出结果的引擎与模型 */
  engine: AiEngineId;
  model: string;
  /** 本来应该用的（排在第一位的）引擎与模型 */
  requestedEngine: AiEngineId;
  requestedModel: string;
  /** 实际用的不是第一位：发生过模型降级或引擎切换 */
  switched: boolean;
  attempts: AiAttemptInfo[];
}

const DIMENSION_LABELS: Readonly<Record<AiLimitDimension, string>> = {
  rpm: '每分钟请求数超限',
  tpm: '每分钟 token 数超限',
  rpd: '今日请求配额已用尽',
  tpd: '今日 token 配额已用尽',
  no_quota: '该 Key 的层级没有这个模型的配额',
  spend: '余额或消费上限已用尽',
  unknown: '请求频率受限',
};

export function describeLimitDimension(dimension: AiLimitDimension | undefined): string {
  return DIMENSION_LABELS[dimension ?? 'unknown'];
}

/** 单个模型没用上的原因，用于「A（原因）→ B」这类说明 */
export function describeAttemptReason(attempt: AiAttemptInfo): string {
  switch (attempt.outcome) {
    case 'rate_limited':
      return `被限流：${describeLimitDimension(attempt.dimension)}`;
    case 'skipped':
      return attempt.dimension ? `冷却中：${describeLimitDimension(attempt.dimension)}` : '冷却中';
    case 'overloaded':
      return '服务高峰';
    case 'unavailable':
      return '模型不可用';
    case 'network':
      return '连接失败';
    case 'auth':
      return 'Key 无效';
    case 'blocked':
      return '本站额度保护已触发';
    case 'ok':
      return '成功';
    default:
      return '调用失败';
  }
}

function modelLabel(engine: AiEngineId, model: string, withEngine: boolean): string {
  return withEngine ? `${AI_ENGINE_LABELS[engine]}（${model}）` : model;
}

/**
 * 发生过降级 / 切换时给用户看的一句话；没有发生时返回 null（不打扰）。
 * 例：「对齐：gemini-4-hydrogen 被限流（每分钟请求数超限），已自动改用 gemini-helium。」
 */
export function describeAiSwitch(run: AiRunInfo): string | null {
  if (!run.switched) return null;
  const crossEngine = run.engine !== run.requestedEngine;
  const first = run.attempts.find(
    (a) => a.engine === run.requestedEngine && a.model === run.requestedModel && a.outcome !== 'ok',
  );
  const reason = first ? `（${describeAttemptReason(first)}）` : '';
  const from = crossEngine ? AI_ENGINE_LABELS[run.requestedEngine] : run.requestedModel;
  const to = modelLabel(run.engine, run.model, crossEngine);
  return `${AI_FEATURE_LABELS[run.feature]}：${from} 暂时不可用${reason}，已自动${
    crossEngine ? '切换到' : '改用'
  } ${to}。`;
}

/** 控制台与「AI 访问」窗口里的完整一行，如「翻译 · Gemini gemini-helium · gemini-4-hydrogen 被限流 → gemini-helium 成功」 */
export function describeAiRun(run: AiRunInfo): string {
  const head = `${AI_FEATURE_LABELS[run.feature]} · ${AI_ENGINE_LABELS[run.engine]} ${run.model}`;
  if (run.attempts.length <= 1) return head;
  const trail = run.attempts.map((a) => `${a.model} ${describeAttemptReason(a)}`).join(' → ');
  return `${head} · ${trail}`;
}

/** 解析服务端返回的 AiRunInfo（旧服务端没有该字段；字段不合法时忽略，不影响主流程） */
export function readAiRunInfo(value: unknown): AiRunInfo | null {
  const v = value as Partial<AiRunInfo> | null | undefined;
  if (!v || typeof v !== 'object') return null;
  if (!isAiEngineId(v.engine) || typeof v.model !== 'string') return null;
  if (v.feature !== 'align' && v.feature !== 'transcribe' && v.feature !== 'translate') return null;
  return {
    feature: v.feature,
    engine: v.engine,
    model: v.model,
    requestedEngine: isAiEngineId(v.requestedEngine) ? v.requestedEngine : v.engine,
    requestedModel: typeof v.requestedModel === 'string' ? v.requestedModel : v.model,
    switched: v.switched === true,
    attempts: Array.isArray(v.attempts)
      ? v.attempts.filter(
          (a): a is AiAttemptInfo =>
            Boolean(a) && isAiEngineId(a.engine) && typeof a.model === 'string' && typeof a.outcome === 'string',
        )
      : [],
  };
}

/** 翻译接口用响应头带回 AiRunInfo，响应体不变（旧客户端按固定字段读取） */
export const AI_RUN_HEADER = 'X-AI-Run';

export function encodeAiRunHeader(run: AiRunInfo): string {
  return encodeURIComponent(JSON.stringify(run));
}

export function decodeAiRunHeader(raw: string | null | undefined): AiRunInfo | null {
  if (!raw) return null;
  try {
    return readAiRunInfo(JSON.parse(decodeURIComponent(raw)));
  } catch {
    return null;
  }
}
