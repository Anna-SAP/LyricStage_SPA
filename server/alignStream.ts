/**
 * 流式对齐：边收模型的回答边数“已经返回了多少句”，得到对齐这一步的真实进度。
 *
 * 模型按句子的顺序输出 JSON（每句一个带 `lineIndex` 的对象），所以已经出现的 `lineIndex` 个数就是进度。
 * 第一句出现之前（模型还在听音频、思考）没有可量的进度，这时报 null，界面保持不确定态。
 * 只看结构，不解析、不记录内容；最后拼出的完整文本与非流式调用的 `response.text` 相同。
 */

/** 流里的一块，只取用得到的字段（@google/genai 的 GenerateContentResponse 满足它） */
export interface AlignStreamChunk {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  usageMetadata?: { totalTokenCount?: number };
}

/** 与非流式响应里用到的部分同形：`text` 给解析，`usageMetadata` 给用量记账 */
export interface AlignStreamResult {
  text: string;
  usageMetadata?: { totalTokenCount?: number };
}

/** 没做完之前进度不到 1：最后一句可能还没写完，歌曲分析也可能排在句子后面 */
export const ALIGN_STREAM_PROGRESS_CAP = 0.99;

const LINE_MARKER = /"lineIndex"/g;

/** 还没写完的 JSON 里已经开始输出的句子数 */
export function countStartedLines(partialJson: string): number {
  return partialJson.match(LINE_MARKER)?.length ?? 0;
}

/**
 * 对齐这一步的进度（0–0.99）；一句都还没出现时是 null。
 * 正在写的那一句不算完成，所以是（已开始 − 1）/ 总句数。
 */
export function estimateAlignFraction(partialJson: string, totalLines: number): number | null {
  const started = countStartedLines(partialJson);
  if (started === 0 || !(totalLines > 0)) return null;
  return Math.min(ALIGN_STREAM_PROGRESS_CAP, (started - 1) / totalLines);
}

function chunkText(chunk: AlignStreamChunk): string {
  let text = '';
  for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
    // 思考过程不是回答的一部分（与 response.text 的取法一致）
    if (typeof part.text === 'string' && !part.thought) text += part.text;
  }
  return text;
}

/**
 * 把流读完，拼出完整回答；每当进度变大就通知一次（只增不减）。
 * 流中途出错会原样抛出，由模型池按原有规则换模型 / 重试。
 */
export async function collectAlignStream(
  stream: AsyncIterable<AlignStreamChunk>,
  totalLines: number,
  onProgress: (fraction: number) => void,
): Promise<AlignStreamResult> {
  let text = '';
  let usageMetadata: AlignStreamResult['usageMetadata'];
  let reported = -1;
  for await (const chunk of stream) {
    if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
    const piece = chunkText(chunk);
    if (!piece) continue;
    text += piece;
    const fraction = estimateAlignFraction(text, totalLines);
    if (fraction !== null && fraction > reported) {
      reported = fraction;
      onProgress(fraction);
    }
  }
  return { text, usageMetadata };
}
