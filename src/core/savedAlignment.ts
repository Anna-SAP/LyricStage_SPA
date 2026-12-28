import type {
  AlignedLine,
  AlignmentApiLine,
  AlignmentApiResponse,
  LyricVideoProject,
  ParsedLine,
} from '../types/lyricVideo';
import { readAiRunInfo } from './aiRun.ts';
import { retimeLine } from './alignment.ts';
import { isBilingualTxtTitleHeader } from './bilingualTranslate.ts';
import { buildIndexedLyricsPromptPayload, resolveBilingualDisplayMode } from './lyrics.ts';
import { getEffectiveTitleTranslation } from './songTitle.ts';

/**
 * 保存下来的对齐结果：怎样算“同一首歌 + 同一份歌词”、存什么、怎样还原。
 *
 * - 判定：音频文件内容的 SHA-256 + 发给模型的歌词内容（逐行演唱文字、逐字单元、段落标注）。
 *   文件名、换行符、空行、行首行尾与连续空格、译文、下载 TXT 首行的歌名标注都不影响判定；
 *   改了任何一句演唱文字、标点或段落标注就是另一份歌词。没给歌词（自动听写）是单独的一类。
 * - 存的是模型返回的结果（时间轴 + 情绪 / 视觉分析 + 听写出的歌词），不是处理后的项目：以后改进对齐的后处理，
 *   旧结果也能用上。行号、字号都换成“第几句演唱、第几个字”，所以多一个空行也对得上。
 * - 换模型、改提示词不让旧结果失效（重新对齐要花 tokens，由用户自己决定）；只有存储格式变了才升版本号。
 *
 * 这里只有纯逻辑；读写浏览器存储在 `src/storage/alignmentStore.ts`。
 */

/** 记录格式版本：读到不认识的版本当作没有保存过，不删除 */
export const SAVED_ALIGNMENT_VERSION = 1;

/** 有时间的演唱行少于这个比例，就当作残缺结果，不保存（否则会一直复用一份坏的） */
export const MIN_SAVED_LINE_COVERAGE = 0.5;

/** 用户在「微调时间轴」里改过的时间：整体偏移 + 改过的行 [第几句演唱, 开始, 结束] */
export interface TimingEdits {
  offset: number;
  lines: Array<[ordinal: number, start: number, end: number]>;
}

export interface SavedAlignment {
  key: string;
  version: typeof SAVED_ALIGNMENT_VERSION;
  /** 对齐完成的时刻；同时用来认出“还是不是那一次的结果” */
  savedAt: number;
  /** `lines` 的 lineIndex / tokenIndex 是演唱行、逐字单元的序号，不是歌词文件里的行号 */
  result: AlignmentApiResponse;
  timingEdits?: TimingEdits;
}

/** 参与对齐的歌词行，顺序即演唱顺序（与发给模型的完全一致） */
function sungLines(parsed: ParsedLine[]) {
  return buildIndexedLyricsPromptPayload(parsed);
}

const collapse = (text: string | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

/**
 * 歌词的身份：内容相同则字符串相同。`null` = 没有提供歌词（自动听写）；
 * 返回 null = 提供了歌词但没有一句可演唱的，这种结果没有时间轴可存。
 */
export function describeLyricsIdentity(parsed: ParsedLine[] | null): string | null {
  if (!parsed) return 'auto';
  const lines = sungLines(parsed);
  if (lines.length === 0) return null;
  return JSON.stringify(
    lines.map((line) => [
      isBilingualTxtTitleHeader(line.sectionHint) ? '' : collapse(line.sectionHint),
      collapse(line.text),
      line.tokens.map((token) => token.token),
    ]),
  );
}

/** 模型结果 → 存储用的序号形式；对不上任何演唱行的条目丢弃 */
function toOrdinalLines(parsed: ParsedLine[], lines: AlignmentApiLine[]): AlignmentApiLine[] {
  const byLineIndex = new Map(sungLines(parsed).map((line, ordinal) => [line.lineIndex, { line, ordinal }]));
  return lines.flatMap((item) => {
    const target = byLineIndex.get(item?.lineIndex);
    if (!target || !isTimeSpan(item)) return [];
    const tokenOrdinals = new Map(target.line.tokens.map((token, i) => [token.tokenIndex, i]));
    return [
      {
        lineIndex: target.ordinal,
        start: item.start,
        end: item.end,
        energyLevel: item.energyLevel,
        tokens: (Array.isArray(item.tokens) ? item.tokens : []).flatMap((token) => {
          const ordinal = tokenOrdinals.get(token?.tokenIndex);
          return ordinal === undefined || !isTimeSpan(token) ? [] : [{ ...token, tokenIndex: ordinal }];
        }),
      },
    ];
  });
}

/** 存储用的序号形式 → 当前这份歌词的行号 / 字号 */
function fromOrdinalLines(parsed: ParsedLine[], lines: AlignmentApiLine[]): AlignmentApiLine[] {
  const targets = sungLines(parsed);
  return lines.flatMap((item) => {
    const target = targets[item.lineIndex];
    if (!target) return [];
    return [
      {
        ...item,
        lineIndex: target.lineIndex,
        tokens: item.tokens?.flatMap((token) => {
          const ref = target.tokens[token.tokenIndex];
          return ref ? [{ ...token, tokenIndex: ref.tokenIndex }] : [];
        }),
      },
    ];
  });
}

function isTimeSpan(value: { start?: unknown; end?: unknown } | null | undefined): boolean {
  return Number.isFinite(value?.start) && Number.isFinite(value?.end);
}

/** 模型结果 → 要保存的记录；残缺（多数句子没有时间）时返回 null */
export function createSavedAlignment(
  key: string,
  parsed: ParsedLine[],
  result: AlignmentApiResponse,
  savedAt: number,
): SavedAlignment | null {
  const lines = toOrdinalLines(parsed, Array.isArray(result.lines) ? result.lines : []);
  const covered = new Set(lines.filter((line) => line.end > line.start).map((line) => line.lineIndex)).size;
  const total = sungLines(parsed).length;
  if (total === 0 || covered < total * MIN_SAVED_LINE_COVERAGE) return null;
  return { key, version: SAVED_ALIGNMENT_VERSION, savedAt, result: { ...result, lines } };
}

/** 校验从存储里读出来的东西；损坏、不认识的版本一律当作没有保存过 */
export function readSavedAlignment(value: unknown, key: string): SavedAlignment | null {
  const record = value as Partial<SavedAlignment> | null | undefined;
  if (!record || typeof record !== 'object') return null;
  if (record.key !== key || record.version !== SAVED_ALIGNMENT_VERSION) return null;
  if (!Number.isFinite(record.savedAt)) return null;
  const { result } = record;
  if (!result || typeof result !== 'object' || !Array.isArray(result.lines) || result.lines.length === 0) return null;
  if (!result.analysis || typeof result.analysis.directionId !== 'string') return null;
  const linesOk = result.lines.every(
    (line) =>
      Number.isInteger(line?.lineIndex) &&
      isTimeSpan(line) &&
      (line.tokens === undefined || (Array.isArray(line.tokens) && line.tokens.every((token) => isTimeSpan(token)))),
  );
  if (!linesOk) return null;
  const { timingEdits, ...rest } = record as SavedAlignment;
  const edits = readTimingEdits(timingEdits);
  return edits ? { ...rest, timingEdits: edits } : rest;
}

/** 把保存的结果还原成“好像模型刚返回的一样”，行号对应当前这份歌词 */
export function restoreAlignmentResult(parsed: ParsedLine[], saved: SavedAlignment): AlignmentApiResponse {
  return { ...saved.result, lines: fromOrdinalLines(parsed, saved.result.lines) };
}

// ---- 微调时间轴 ----

function readTimingEdits(value: unknown): TimingEdits | null {
  const edits = value as Partial<TimingEdits> | null | undefined;
  if (!edits || typeof edits !== 'object') return null;
  const offset = Number.isFinite(edits.offset) ? Number(edits.offset) : 0;
  const lines = (Array.isArray(edits.lines) ? edits.lines : []).filter(
    (item): item is [number, number, number] =>
      Array.isArray(item) &&
      Number.isInteger(item[0]) &&
      Number.isFinite(item[1]) &&
      Number.isFinite(item[2]) &&
      item[1] >= 0 &&
      item[2] > item[1],
  );
  return offset !== 0 || lines.length > 0 ? { offset, lines } : null;
}

const isSung = (line: AlignedLine) =>
  !line.isBlank && !line.isDirective && line.tokens.some((token) => token.isSpeakable);

/** 与自动对齐的时间轴相比，用户改了什么；没改过（或又改回去了）返回 null */
export function extractTimingEdits(
  baseLines: AlignedLine[],
  lines: AlignedLine[],
  offset: number,
): TimingEdits | null {
  const base = baseLines.filter(isSung);
  const edits: TimingEdits = { offset, lines: [] };
  lines.filter(isSung).forEach((line, ordinal) => {
    const before = base[ordinal];
    if (before && (before.start !== line.start || before.end !== line.end)) {
      edits.lines.push([ordinal, line.start, line.end]);
    }
  });
  return readTimingEdits(edits);
}

/** 把保存的微调放回自动对齐的时间轴上；逐字时间按比例跟着走，与手动微调时相同 */
export function applyTimingEdits(baseLines: AlignedLine[], edits: TimingEdits | null | undefined): AlignedLine[] {
  if (!edits || edits.lines.length === 0) return baseLines;
  const byOrdinal = new Map(edits.lines.map(([ordinal, start, end]) => [ordinal, { start, end }]));
  let ordinal = -1;
  return baseLines.map((line) => {
    if (!isSung(line)) return line;
    ordinal += 1;
    const edit = byOrdinal.get(ordinal);
    return edit ? retimeLine(line, edit.start, edit.end) : line;
  });
}

/** 只换时间，不动文字与译文：用于「恢复自动对齐」 */
export function restoreBaseTiming(project: LyricVideoProject, baseLines: AlignedLine[]): LyricVideoProject {
  return {
    ...project,
    timingOffset: 0,
    lines: project.lines.map((line, i) => {
      const base = baseLines[i];
      return base && base.lineIndex === line.lineIndex
        ? { ...line, start: base.start, end: base.end, tokens: base.tokens }
        : line;
    }),
  };
}

// ---- 重新对齐 ----

/**
 * 在播放页对同一首歌重新对齐：换上新的时间轴与分析，用户已经设好的背景、歌词位置、颜色、标题、译文等都保留。
 * 手动微调不保留——它是针对旧时间轴改的。
 */
export function mergeRealignedProject(previous: LyricVideoProject, next: LyricVideoProject): LyricVideoProject {
  const previousByIndex = new Map(previous.lines.map((line) => [line.lineIndex, line]));
  const lines = next.lines.map((line) => {
    const before = previousByIndex.get(line.lineIndex);
    return before && before.originalText === line.originalText ? { ...line, translation: before.translation } : line;
  });
  return {
    ...previous,
    analysis: next.analysis,
    duration: next.duration,
    lines,
    lyricsSource: next.lyricsSource,
    // 自动听写的歌词这次可能不同；用户给的歌词沿用（里面可能已经写进了译文）
    rawLyrics: next.lyricsSource === 'auto' ? next.rawLyrics : previous.rawLyrics,
    timingOffset: 0,
    bilingualDisplayMode: resolveBilingualDisplayMode(
      previous.bilingualDisplayMode,
      lines,
      getEffectiveTitleTranslation(previous.title, previous.titleTranslation),
    ),
    createdAt: next.createdAt,
  };
}

// ---- 界面文案 ----

export function formatSavedAt(savedAt: number): string {
  const date = new Date(savedAt);
  const two = (n: number) => String(n).padStart(2, '0');
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()} 年 `;
  return `${year}${date.getMonth() + 1} 月 ${date.getDate()} 日 ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** 这份结果当时由哪个模型对齐；降级过的写明，方便用户决定要不要重新对齐 */
export function describeSavedModel(saved: SavedAlignment): string {
  const run = (saved.result.aiRuns ?? []).map(readAiRunInfo).find((item) => item?.feature === 'align');
  if (!run) return '';
  return run.switched ? `由 ${run.model} 对齐，当时 ${run.requestedModel} 暂时不可用` : `由 ${run.model} 对齐`;
}
