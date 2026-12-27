/**
 * 安全日志：只记录功能、模型、成功/兜底/失败类别、用量类别、耗时与 token 数。
 * 绝不记录 API Key、邀请码、歌词全文、音频内容或模型原始输出。
 * 输出为单行 JSON（含 severity 字段），fly logs 与大多数日志平台可直接按字段过滤。
 */

import { describeUpstreamFailure, isLongLimit } from './upstreamErrors.ts';

export type LogSeverity = 'INFO' | 'WARNING' | 'ERROR';

export type LogValue = string | number | boolean | null | undefined;

const GOOGLE_API_KEY_PATTERN = /AIza[0-9A-Za-z_-]{20,}/g;
/** Claude（sk-ant-…）与 OpenAI（sk-…、sk-proj-…）的 Key */
const SK_API_KEY_PATTERN = /\bsk-[0-9A-Za-z_-]{16,}/g;
const BEARER_PATTERN = /(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KEY_PARAM_PATTERN = /([?&](?:key|api_key|apikey)=)[^&\s"']+/gi;

/** 把文本中可能的密钥替换掉。extraSecrets 用于替换本次请求实际使用的 Key / 邀请码。 */
export function redactSecrets(text: string, extraSecrets: Array<string | undefined | null> = []): string {
  let out = String(text ?? '');
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out
    .replace(GOOGLE_API_KEY_PATTERN, '[REDACTED_KEY]')
    .replace(SK_API_KEY_PATTERN, '[REDACTED_KEY]')
    .replace(BEARER_PATTERN, '$1[REDACTED]')
    .replace(KEY_PARAM_PATTERN, '$1[REDACTED]');
}

/**
 * 把错误归类为不含内容的类别。不直接记录 error.message：
 * 例如 JSON.parse 的报错会带上模型输出片段（即歌词）。
 */
export function classifyError(err: unknown): string {
  const e = err as { status?: number; name?: string; code?: string; message?: string };
  if (e?.code && typeof e.code === 'string' && /^[A-Z_]+$/.test(e.code)) return e.code.toLowerCase();
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return 'timeout';
  if (err instanceof SyntaxError) return 'json_parse';
  const status = typeof e?.status === 'number' ? e.status : undefined;
  const msg = String(e?.message || '');
  if (status === 402 || status === 429 || msg.includes('RESOURCE_EXHAUSTED')) {
    const { dimension } = describeUpstreamFailure(err);
    // 余额 / 消费上限不是每日配额，也可能是 402：单独一类
    if (dimension === 'spend') return 'spend_exhausted';
    return isLongLimit(dimension) ? 'http_429_daily' : 'http_429';
  }
  if (status === 503 || msg.includes('UNAVAILABLE')) return 'http_503';
  if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED')) return 'auth';
  if (typeof status === 'number') return `http_${status}`;
  if (msg.includes('fetch failed') || msg.includes('ECONN') || msg.includes('ENOTFOUND')) return 'network';
  return 'other';
}

type LogSink = (line: string) => void;
let sink: LogSink = (line) => process.stdout.write(`${line}\n`);

/** 测试用：替换输出目标，返回恢复函数。 */
export function setLogSink(next: LogSink): () => void {
  const prev = sink;
  sink = next;
  return () => {
    sink = prev;
  };
}

export function logEvent(
  event: string,
  fields: Record<string, LogValue> = {},
  severity: LogSeverity = 'INFO',
): void {
  const payload: Record<string, LogValue> = { severity, event, ts: new Date().toISOString() };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    payload[k] = typeof v === 'string' ? redactSecrets(v).slice(0, 200) : v;
  }
  try {
    sink(JSON.stringify(payload));
  } catch {
    // 日志失败不影响业务
  }
}
