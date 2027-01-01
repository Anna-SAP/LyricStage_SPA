/**
 * 各个假 Gemini（集成测试、端到端测试）共用：认出一次性的 generateContent 与流式的 streamGenerateContent，
 * 并把同一份回答按对应的方式发回去。流式时按 SSE 把文本切成几块，块与块之间可以停一下。
 */
import type { ServerResponse } from 'node:http';

export function matchGenerateUrl(url: string | undefined): { model: string; stream: boolean } | null {
  const match = (url ?? '').match(/models\/([^:/?]+):(stream)?[gG]enerateContent/);
  return match ? { model: match[1], stream: Boolean(match[2]) } : null;
}

interface GenerateBody {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  usageMetadata?: unknown;
}

export interface StreamOptions {
  /** 把回答切成几块（默认 1） */
  pieces?: number;
  /** 每一块之前等多久 */
  pieceDelayMs?: number;
  /** 发完第几块之后出错：`body` = 流里出现一条错误（如 503），不给 = 连接直接断开 */
  failAfter?: { piece: number; body?: unknown };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 发回一次回答。出错的回答（非 2xx）在两种接口下都是普通的 JSON。 */
export async function sendGenerateReply(
  res: ServerResponse,
  reply: { status: number; body: unknown; headers?: Record<string, string> },
  stream: boolean,
  options: StreamOptions = {},
): Promise<void> {
  if (!stream || reply.status < 200 || reply.status >= 300) {
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers });
    res.end(JSON.stringify(reply.body));
    return;
  }
  const body = reply.body as GenerateBody;
  const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
  const count = Math.max(1, Math.min(options.pieces ?? 1, text.length || 1));
  const size = Math.ceil(text.length / count) || 1;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', ...reply.headers });
  for (let i = 0; i < count; i += 1) {
    if (options.pieceDelayMs) await sleep(options.pieceDelayMs);
    if (options.failAfter?.piece === i) {
      if (options.failAfter.body === undefined) res.destroy();
      else res.end(`data: ${JSON.stringify(options.failAfter.body)}\r\n\r\n`);
      return;
    }
    const last = i === count - 1;
    const event = {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: text.slice(i * size, last ? undefined : (i + 1) * size) }] },
          ...(last ? { finishReason: 'STOP' } : {}),
        },
      ],
      ...(last && body.usageMetadata ? { usageMetadata: body.usageMetadata } : {}),
    };
    res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
  }
  res.end();
}
