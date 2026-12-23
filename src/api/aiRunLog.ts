import { describeAiRun, type AiRunInfo } from '../core/aiRun';

/**
 * 最近几次 AI 调用实际用了哪家哪个模型、有没有降级 / 切换：写进浏览器控制台，并在「AI 访问」窗口里列出。
 * 只在内存里，刷新即清空；不含 Key、歌词或模型输出，也不进项目与分享数据。
 */

export interface AiRunLogEntry {
  id: number;
  at: number;
  run: AiRunInfo;
}

const MAX_ENTRIES = 12;
let entries: readonly AiRunLogEntry[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

export function recordAiRun(run: AiRunInfo) {
  entries = [{ id: nextId, at: Date.now(), run }, ...entries].slice(0, MAX_ENTRIES);
  nextId += 1;
  const line = `[LyricStage AI] ${describeAiRun(run)}`;
  if (run.switched) console.warn(line);
  else console.info(line);
  for (const listener of listeners) listener();
}

export function getAiRunLog(): readonly AiRunLogEntry[] {
  return entries;
}

export function subscribeAiRunLog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
