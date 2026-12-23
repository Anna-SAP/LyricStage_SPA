/**
 * 翻译用的 Claude / OpenAI 引擎（BYOK）。只做一件事：给定系统提示、输入与 JSON Schema，返回模型输出的 JSON 文本。
 *
 * - Key 由调用方随单次请求传入，这里不缓存客户端、不落盘、不打日志；SDK 自己的日志也关掉（logLevel: 'off'）。
 * - SDK 自带的重试一律关掉（maxRetries: 0）：重试与换引擎由 modelPool.ts 统一决定，
 *   否则一次翻译会在背后悄悄放大成多次请求，反而把每分钟配额打爆。
 * - SDK 用到时才加载：绝大多数访客只用 Gemini，不必让每次冷启动都多加载两个包。
 */

/** 单次请求的上限；要短于反向代理对无数据连接的 60 秒超时 */
const REQUEST_TIMEOUT_MS = 50_000;
const MAX_OUTPUT_TOKENS = 16_000;

export interface EngineTranslateRequest {
  apiKey: string;
  baseUrl: string;
  model: string;
  systemInstruction: string;
  input: string;
  /** 与 Gemini 共用的 JSON Schema；这里会补上两家严格模式要求的 additionalProperties: false */
  schema: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface EngineTranslateResult {
  text: string;
  usage: { total_tokens: number };
}

/**
 * 引擎正常应答但没有给出可用译文（拒答、被截断等）。消息可直接给用户看。
 * 故意不带 HTTP status：带上 5xx 会被模型池当成「服务繁忙」而重发同一个请求，白付一次费用。
 */
export class EngineOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineOutputError';
  }
}

/** 两家的严格 JSON 输出都要求每个对象写明 additionalProperties: false */
export function toStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...schema };
  if (out.properties && typeof out.properties === 'object') {
    out.properties = Object.fromEntries(
      Object.entries(out.properties as Record<string, Record<string, unknown>>).map(([k, v]) => [k, toStrictSchema(v)]),
    );
    out.additionalProperties = false;
  }
  if (out.items && typeof out.items === 'object') {
    out.items = toStrictSchema(out.items as Record<string, unknown>);
  }
  return out;
}

export async function translateWithClaude(req: EngineTranslateRequest): Promise<EngineTranslateResult> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const client = new Anthropic({
    apiKey: req.apiKey,
    authToken: null,
    baseURL: req.baseUrl,
    maxRetries: 0,
    timeout: REQUEST_TIMEOUT_MS,
    logLevel: 'off',
  });
  const message = await client.beta.messages.create(
    {
      model: req.model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: req.systemInstruction,
      messages: [{ role: 'user', content: req.input }],
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: toStrictSchema(req.schema) },
      },
      // 模型因安全策略拒答时，由 Anthropic 在同一次请求里换用它的默认替补模型
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    },
    { signal: req.signal },
  );
  if (message.stop_reason === 'refusal') {
    throw new EngineOutputError('Claude 拒绝翻译这一批歌词，可在「AI 访问」换用其他翻译引擎后重试。');
  }
  if (message.stop_reason === 'max_tokens') {
    throw new EngineOutputError('Claude 的输出过长被截断，请重试。');
  }
  if (message.stop_reason !== 'end_turn') {
    throw new EngineOutputError('Claude 没有返回完整的译文，请重试。');
  }
  const text = message.content.filter((block) => block.type === 'text').at(-1)?.text ?? '';
  const usage = message.usage;
  return {
    text,
    usage: { total_tokens: (usage?.input_tokens ?? 0) + (usage?.output_tokens ?? 0) },
  };
}

export async function translateWithOpenAi(req: EngineTranslateRequest): Promise<EngineTranslateResult> {
  const { default: OpenAI } = await import('openai');
  const client = new OpenAI({
    apiKey: req.apiKey,
    organization: null,
    project: null,
    baseURL: req.baseUrl,
    maxRetries: 0,
    timeout: REQUEST_TIMEOUT_MS,
    logLevel: 'off',
  });
  const response = await client.responses.create(
    {
      model: req.model,
      instructions: req.systemInstruction,
      input: req.input,
      reasoning: { effort: 'low' },
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false,
      text: {
        format: {
          type: 'json_schema',
          name: 'lyric_translation',
          strict: true,
          schema: toStrictSchema(req.schema),
        },
      },
    },
    { signal: req.signal },
  );
  const parts = response.output.flatMap((item) => (item.type === 'message' ? item.content : []));
  if (parts.some((part) => part.type === 'refusal')) {
    throw new EngineOutputError('OpenAI 拒绝翻译这一批歌词，可在「AI 访问」换用其他翻译引擎后重试。');
  }
  if (response.status !== 'completed') {
    throw new EngineOutputError(
      response.incomplete_details?.reason === 'max_output_tokens'
        ? 'OpenAI 的输出过长被截断，请重试。'
        : 'OpenAI 没有返回完整的译文，请重试。',
    );
  }
  return {
    text: parts.map((part) => (part.type === 'output_text' ? part.text : '')).join(''),
    usage: { total_tokens: response.usage?.total_tokens ?? 0 },
  };
}
