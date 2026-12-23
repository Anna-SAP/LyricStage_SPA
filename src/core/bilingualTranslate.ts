import { getVisibleLyricLineText, parseLyrics } from './lyrics.ts';
import {
  SONG_TITLE_SOURCE_MAX_LENGTH,
  getEffectiveTitleTranslation,
  sanitizeTranslatedTitle,
} from './songTitle.ts';
import type { AlignedLine, ParsedLine } from '../types/lyricVideo';

export type TranslationTargetLanguage = 'zh-Hans' | 'zh-Hant' | 'en' | 'ja' | 'ko';

export const TRANSLATION_LANGUAGES: ReadonlyArray<{
  id: TranslationTargetLanguage;
  label: string;
  promptName: string;
}> = [
  { id: 'zh-Hans', label: '简体中文', promptName: 'Simplified Chinese (简体中文)' },
  { id: 'zh-Hant', label: '繁体中文', promptName: 'Traditional Chinese (繁體中文)' },
  { id: 'en', label: 'English', promptName: 'English' },
  { id: 'ja', label: '日本語', promptName: 'Japanese (日本語)' },
  { id: 'ko', label: '한국어', promptName: 'Korean (한국어)' },
];

export const DEFAULT_TRANSLATION_BATCH_SIZE = 20;

export interface TranslatableLineTarget {
  lineIndex: number;
  originalText: string;
  sectionHint?: string;
}

export interface KnownTranslationPair {
  originalText: string;
  translation: string;
}

/** 歌名作为翻译对象：原文 + 现有译文（可空）。 */
export interface TitleTranslationInput {
  originalText: string;
  existingTranslation?: string;
}

export interface TitleTranslationPlan {
  /** 清洗后的歌名原文；为空表示没有歌名可译 */
  originalText: string;
  /** 这次是否需要请求歌名译文 */
  needsTranslation: boolean;
  /** 已有且保留的歌名译文（作为术语 / 一致性参考发给模型） */
  keptTranslation?: string;
}

/**
 * 歌名的翻译计划，规则与歌词行一致：已有译文不覆盖。
 * 只有 `force`（用户主动点「重译歌名」）才会替换现有译文；批量翻译（含「重新翻译全部」）不传 force。
 */
export function planTitleTranslation(
  title: TitleTranslationInput | undefined | null,
  options?: { force?: boolean },
): TitleTranslationPlan {
  const originalText = (title?.originalText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SONG_TITLE_SOURCE_MAX_LENGTH);
  if (!originalText) {
    return { originalText: '', needsTranslation: false };
  }
  const existing = (title?.existingTranslation || '').replace(/\s+/g, ' ').trim();
  if (existing && !options?.force) {
    return { originalText, needsTranslation: false, keptTranslation: existing };
  }
  return { originalText, needsTranslation: true };
}

export interface TranslationBatchPlan {
  totalTranslatableCount: number;
  existingTranslationCount: number;
  targets: TranslatableLineTarget[];
  batches: TranslatableLineTarget[][];
  knownTranslations: KnownTranslationPair[];
  fullLyricsContext: string;
}

type LineLike = {
  lineIndex: number;
  rawText?: string;
  originalText?: string;
  translation?: string;
  lineBreak?: string;
  isBlank: boolean;
  isDirective: boolean;
  sectionHint?: string;
  tokens: Array<{ raw: string; isSpeakable: boolean; isDirectiveToken?: boolean }>;
};

export function getLineOriginalText(line: LineLike): string {
  if (typeof line.originalText === 'string' && line.originalText.length > 0) {
    return line.originalText;
  }
  const fromTokens = getVisibleLyricLineText(line.tokens);
  if (fromTokens.length > 0) {
    return fromTokens;
  }
  return line.rawText || '';
}

export function normalizeComparableLyricKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function planTranslationBatches(
  lines: LineLike[],
  options?: {
    overwriteExisting?: boolean;
    batchSize?: number;
  },
): TranslationBatchPlan {
  const overwriteExisting = Boolean(options?.overwriteExisting);
  const batchSize = Math.max(1, Math.min(40, options?.batchSize ?? DEFAULT_TRANSLATION_BATCH_SIZE));

  const contextLines: string[] = [];
  const targets: TranslatableLineTarget[] = [];
  const knownTranslations: KnownTranslationPair[] = [];
  const knownKeySet = new Set<string>();

  let totalTranslatableCount = 0;
  let existingTranslationCount = 0;

  for (const line of lines) {
    if (line.isBlank) {
      contextLines.push('');
      continue;
    }
    if (line.isDirective) {
      contextLines.push(line.rawText || line.sectionHint || '');
      continue;
    }

    const orig = getLineOriginalText(line);
    if (!orig.trim()) {
      contextLines.push('');
      continue;
    }

    contextLines.push(orig);
    totalTranslatableCount += 1;

    const existingTrans = line.translation?.trim() || '';
    const hasExisting = existingTrans.length > 0;
    if (hasExisting) {
      existingTranslationCount += 1;
    }

    if (hasExisting && !overwriteExisting) {
      const normKey = normalizeComparableLyricKey(orig);
      if (!knownKeySet.has(normKey)) {
        knownKeySet.add(normKey);
        knownTranslations.push({ originalText: orig, translation: existingTrans });
      }
      continue;
    }

    targets.push({
      lineIndex: line.lineIndex,
      originalText: orig,
      sectionHint: line.sectionHint,
    });
  }

  const batches: TranslatableLineTarget[][] = [];
  for (let i = 0; i < targets.length; i += batchSize) {
    batches.push(targets.slice(i, i + batchSize));
  }

  return {
    totalTranslatableCount,
    existingTranslationCount,
    targets,
    batches,
    knownTranslations,
    fullLyricsContext: contextLines.join('\n').trim(),
  };
}

/**
 * Cleans a single translated lyric line returned by an LLM:
 * - Collapses newlines into spaces so 1 original line stays 1 translation line
 * - Strips accidental wrapping quote pairs ("...", “...”, '...')
 * - Strips accidental "original / " prefix echo if the model repeated the separator
 */
export function sanitizeTranslatedLine(rawTranslation: string, originalText?: string): string {
  let text = String(rawTranslation || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';

  if (originalText) {
    const trimmedOrig = originalText.trim();
    const slashEcho = `${trimmedOrig} / `;
    if (text.startsWith(slashEcho)) {
      text = text.slice(slashEcho.length).trim();
    } else if (text.startsWith(`${trimmedOrig}/`)) {
      text = text.slice(trimmedOrig.length + 1).trim();
    }
  }

  // Strip wrapping quotes only when both ends are matching quote marks
  const quotePairs: Array<[string, string]> = [
    ['"', '"'],
    ['“', '”'],
    ["'", "'"],
    ['‘', '’'],
    ['「', '」'],
    ['『', '』'],
  ];
  for (const [openQ, closeQ] of quotePairs) {
    if (text.length >= 2 && text.startsWith(openQ) && text.endsWith(closeQ)) {
      const inner = text.slice(openQ.length, text.length - closeQ.length).trim();
      if (inner.length > 0 && !inner.includes(openQ) && !inner.includes(closeQ)) {
        text = inner;
      }
    }
  }

  return text;
}

/**
 * Enforces strict consistency across identical original lines (e.g., repeated chorus lines)
 * using previously known translations first, then the canonical translation produced in this batch.
 */
export function enforceRepeatedLineConsistency(
  targets: TranslatableLineTarget[],
  rawMap: Map<number, string>,
  knownTranslations: KnownTranslationPair[],
): Map<number, string> {
  const canonicalByKey = new Map<string, string>();
  for (const pair of knownTranslations) {
    const key = normalizeComparableLyricKey(pair.originalText);
    const cleaned = sanitizeTranslatedLine(pair.translation, pair.originalText);
    if (key && cleaned && !canonicalByKey.has(key)) {
      canonicalByKey.set(key, cleaned);
    }
  }

  const result = new Map<number, string>();
  for (const target of targets) {
    const key = normalizeComparableLyricKey(target.originalText);
    const existingCanonical = canonicalByKey.get(key);
    const candidate = sanitizeTranslatedLine(rawMap.get(target.lineIndex) || '', target.originalText);

    if (existingCanonical) {
      result.set(target.lineIndex, existingCanonical);
    } else if (candidate) {
      canonicalByKey.set(key, candidate);
      result.set(target.lineIndex, candidate);
    }
  }
  return result;
}

export function applyTranslationsToRawLyrics(
  rawLyrics: string,
  translationByLineIndex: ReadonlyMap<number, string>,
  overwriteExisting: boolean,
): string {
  const parsed: ParsedLine[] = parseLyrics(rawLyrics);
  return parsed
    .map((line) => {
      if (line.isBlank || line.isDirective) {
        return line.rawText + line.lineBreak;
      }
      const orig = getLineOriginalText(line);
      if (!orig.trim()) {
        return line.rawText + line.lineBreak;
      }

      const existing = line.translation?.trim() || '';
      const incoming = sanitizeTranslatedLine(translationByLineIndex.get(line.lineIndex) || '', orig);
      const finalTranslation = overwriteExisting
        ? incoming || existing
        : existing || incoming;

      const textOut = finalTranslation ? `${orig} / ${finalTranslation}` : orig;
      return textOut + line.lineBreak;
    })
    .join('');
}

export function applyTranslationsToAlignedLines(
  lines: AlignedLine[],
  translationByLineIndex: ReadonlyMap<number, string>,
  overwriteExisting: boolean,
): AlignedLine[] {
  return lines.map((line) => {
    if (line.isBlank || line.isDirective) {
      return line;
    }
    const orig = getLineOriginalText(line);
    if (!orig.trim()) {
      return line;
    }
    const existing = line.translation?.trim() || '';
    const incoming = sanitizeTranslatedLine(translationByLineIndex.get(line.lineIndex) || '', orig);
    const finalTranslation = overwriteExisting
      ? incoming || existing
      : existing || incoming;

    return {
      ...line,
      originalText: line.originalText ?? orig,
      translation: finalTranslation || undefined,
    };
  });
}

export function formatBilingualTxtExport(lines: LineLike[]): string {
  return lines
    .map((line) => {
      const lb = line.lineBreak ?? '\n';
      if (line.isBlank) {
        return '' + lb;
      }
      if (line.isDirective) {
        return (line.rawText || line.sectionHint || '') + lb;
      }
      const orig = getLineOriginalText(line);
      if (!orig.trim()) {
        return (line.rawText || '') + lb;
      }
      const trans = line.translation?.trim() || '';
      const row = trans ? `${orig} / ${trans}` : orig;
      return row + lb;
    })
    .join('')
    .replace(/\n$/, '');
}

/** 下载的双语 TXT 首行歌名标注：`[歌名：原文 / 译文]`（无译文时只有原文）。 */
const TXT_TITLE_HEADER_RE = /^\s*\[歌名[:：][^\]\r\n]*\]\s*$/;

export function isBilingualTxtTitleHeader(rawText: string | undefined | null): boolean {
  return typeof rawText === 'string' && TXT_TITLE_HEADER_RE.test(rawText);
}

/**
 * 首行歌名标注。写成整行方括号标注，是为了让这份 TXT 再次上传时被歌词解析器当作标注行过滤掉，
 * 不会被当成一句要演唱、要对齐的歌词。没有歌名时返回空串。
 */
export function formatBilingualTxtTitleHeader(
  title: string | undefined | null,
  titleTranslation?: string | null,
): string {
  const clean = (value: string) => value.replace(/\s+/g, ' ').replace(/\]/g, '］').trim();
  const original = clean(typeof title === 'string' ? title : '');
  if (!original) return '';
  const translation = clean(getEffectiveTitleTranslation(original, titleTranslation) ?? '');
  return translation ? `[歌名：${original} / ${translation}]` : `[歌名：${original}]`;
}

/**
 * 「下载双语歌词 TXT」的文件内容：首行歌名（双语），空一行，然后是 `formatBilingualTxtExport` 的歌词正文。
 * 歌词里已有的首行歌名标注（之前导出后又上传回来的）会被替换，不会重复出现。
 * 只用于下载；项目里的 `rawLyrics` 仍用 `formatBilingualTxtExport`，不带歌名行。
 */
export function formatBilingualTxtDownload(
  lines: LineLike[],
  title: string | undefined | null,
  titleTranslation?: string | null,
): string {
  const header = formatBilingualTxtTitleHeader(title, titleTranslation);
  if (!header) {
    return formatBilingualTxtExport(lines);
  }
  let bodyLines = lines;
  const firstContent = lines.findIndex((line) => !line.isBlank);
  if (firstContent >= 0 && lines[firstContent].isDirective && isBilingualTxtTitleHeader(lines[firstContent].rawText)) {
    let next = firstContent + 1;
    while (next < lines.length && lines[next].isBlank) next += 1;
    bodyLines = lines.slice(next);
  }
  const lineBreak = lines.find((line) => line.lineBreak)?.lineBreak ?? '\n';
  const body = formatBilingualTxtExport(bodyLines);
  return body ? `${header}${lineBreak}${lineBreak}${body}` : header;
}

export function buildBilingualTxtFileName(titleOrFileName?: string): string {
  const base = (titleOrFileName || '')
    .replace(/\.txt$/i, '')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim();
  return `${base || 'lyrics'}-双语歌词.txt`;
}

export interface BatchTranslateProgress {
  currentBatch: number;
  totalBatches: number;
  completedLines: number;
  totalLines: number;
}

export interface TranslateBatchPayload {
  targetLanguage: TranslationTargetLanguage;
  fullLyricsContext: string;
  lines: TranslatableLineTarget[];
  knownTranslations: KnownTranslationPair[];
  /** 歌名原文：作为全曲语境发给模型；旧客户端不带该字段 */
  songTitle?: string;
  /** 为 true 时请求模型一并翻译歌名，响应里带 titleTranslation */
  translateTitle?: boolean;
}

export interface TranslateBatchResponse {
  detectedSourceLanguage?: string;
  translations: Array<{ lineIndex: number; translation: string }>;
  /** 仅当请求了歌名翻译时存在；空字符串表示这次没有得到可用的歌名译文 */
  titleTranslation?: string;
}

export type TranslateBatchFetcher = (
  payload: TranslateBatchPayload,
  signal?: AbortSignal,
) => Promise<TranslateBatchResponse>;

export interface BatchedTranslationResult {
  translations: Map<number, string>;
  detectedSourceLanguage: string;
  totalTargets: number;
  /** 这次（或之前缓存的）新歌名译文；没有请求或失败时为 undefined */
  titleTranslation?: string;
  /** 这次运行是否需要翻译歌名 */
  titleRequested: boolean;
  /** 请求了歌名翻译但没有得到可用译文（歌词行不受影响，可单独重试） */
  titleFailed: boolean;
}

export async function runBatchedLyricTranslation(params: {
  lines: LineLike[];
  targetLanguage: TranslationTargetLanguage;
  overwriteExisting: boolean;
  initialCachedTranslations?: Map<number, string>;
  /** 歌名：与歌词行一起翻译（已有译文不覆盖） */
  title?: TitleTranslationInput | null;
  /** 用户主动点「重译歌名」：替换现有歌名译文 */
  forceTitle?: boolean;
  /** 只翻译歌名，不翻译歌词行（歌词行与已有译文仍作为语境发给模型） */
  titleOnly?: boolean;
  /** 上一次失败运行中已经拿到的歌名译文，重试时不再重复请求 */
  initialCachedTitleTranslation?: string;
  signal?: AbortSignal;
  onProgress?: (progress: BatchTranslateProgress) => void;
  onBatchComplete?: (accumulated: Map<number, string>) => void;
  onTitleComplete?: (titleTranslation: string) => void;
  fetchBatch?: TranslateBatchFetcher;
}): Promise<BatchedTranslationResult> {
  const {
    lines,
    targetLanguage,
    overwriteExisting,
    initialCachedTranslations,
    title,
    forceTitle,
    titleOnly,
    initialCachedTitleTranslation,
    signal,
    onProgress,
    onBatchComplete,
    onTitleComplete,
    fetchBatch = defaultFetchTranslateBatch,
  } = params;

  // 只译歌名时，歌词行全部当作「已有 / 不动」，只取语境与已有译文
  const plan = planTranslationBatches(lines, {
    overwriteExisting: titleOnly ? false : overwriteExisting,
  });
  const lineTargets = titleOnly ? [] : plan.targets;
  const accumulated = new Map<number, string>(initialCachedTranslations);

  const titlePlan = planTitleTranslation(title, { force: forceTitle });
  const cachedTitle = titlePlan.needsTranslation
    ? sanitizeTranslatedTitle(initialCachedTitleTranslation, titlePlan.originalText)
    : '';
  let titleTranslation: string | undefined = cachedTitle || undefined;
  let titlePending = titlePlan.needsTranslation && !cachedTitle;
  let titleFailed = false;

  if (lineTargets.length === 0 && !titlePending) {
    return {
      translations: accumulated,
      detectedSourceLanguage: '',
      totalTargets: 0,
      titleTranslation,
      titleRequested: titlePlan.needsTranslation,
      titleFailed: false,
    };
  }

  // Merge any initialCachedTranslations into knownPairs so retries skip already-done lines
  const runningKnown: KnownTranslationPair[] = [...plan.knownTranslations];
  const runningKnownKeys = new Set(
    runningKnown.map((p) => normalizeComparableLyricKey(p.originalText)),
  );

  // Filter batches dynamically when retrying after partial progress
  const remainingTargets = lineTargets.filter((t) => !accumulated.has(t.lineIndex));
  const batchesToRun: TranslatableLineTarget[][] = [];
  for (let i = 0; i < remainingTargets.length; i += DEFAULT_TRANSLATION_BATCH_SIZE) {
    batchesToRun.push(remainingTargets.slice(i, i + DEFAULT_TRANSLATION_BATCH_SIZE));
  }
  // 歌词行都已完成、只剩歌名要译：单独发一批（不含歌词行）
  if (batchesToRun.length === 0 && titlePending) {
    batchesToRun.push([]);
  }

  // Seed runningKnown with any already cached lines
  for (const target of lineTargets) {
    const cached = accumulated.get(target.lineIndex);
    if (cached) {
      const k = normalizeComparableLyricKey(target.originalText);
      if (!runningKnownKeys.has(k)) {
        runningKnownKeys.add(k);
        runningKnown.push({ originalText: target.originalText, translation: cached });
      }
    }
  }

  // 歌名的已有 / 已缓存译文只作为术语参考，不参与「重复歌词行强制一致」
  const titleReference = (): KnownTranslationPair[] => {
    const kept = titlePlan.keptTranslation || titleTranslation;
    return titlePlan.originalText && kept
      ? [{ originalText: titlePlan.originalText, translation: kept }]
      : [];
  };

  const totalBatches = Math.max(1, batchesToRun.length);
  let detectedSourceLanguage = '';

  for (let bIdx = 0; bIdx < batchesToRun.length; bIdx += 1) {
    if (signal?.aborted) {
      throw new DOMException('Translation cancelled', 'AbortError');
    }

    const batch = batchesToRun[bIdx];
    onProgress?.({
      currentBatch: bIdx + 1,
      totalBatches,
      completedLines: accumulated.size,
      totalLines: lineTargets.length,
    });

    // 歌名随第一批一起翻译（带全曲语境）
    const requestTitleNow = titlePending;
    const payload: TranslateBatchPayload = {
      targetLanguage,
      fullLyricsContext: plan.fullLyricsContext,
      lines: batch,
      knownTranslations: [...titleReference(), ...runningKnown],
    };
    if (titlePlan.originalText) {
      payload.songTitle = titlePlan.originalText;
    }
    if (requestTitleNow) {
      payload.translateTitle = true;
    }

    const resp = await fetchBatch(payload, signal);

    if (resp.detectedSourceLanguage && !detectedSourceLanguage) {
      detectedSourceLanguage = resp.detectedSourceLanguage;
    }

    const rawBatchMap = new Map<number, string>();
    for (const item of resp.translations || []) {
      if (typeof item?.lineIndex === 'number' && typeof item?.translation === 'string') {
        rawBatchMap.set(item.lineIndex, item.translation);
      }
    }

    const normalizedBatch = enforceRepeatedLineConsistency(batch, rawBatchMap, runningKnown);
    for (const target of batch) {
      const translated = normalizedBatch.get(target.lineIndex);
      if (!translated) {
        throw new Error(`第 ${bIdx + 1}/${totalBatches} 批翻译结果缺少第 ${target.lineIndex + 1} 行译文，请重试。`);
      }
      accumulated.set(target.lineIndex, translated);
      const normKey = normalizeComparableLyricKey(target.originalText);
      if (!runningKnownKeys.has(normKey)) {
        runningKnownKeys.add(normKey);
        runningKnown.push({ originalText: target.originalText, translation: translated });
      }
    }

    // 歌名译文与本批歌词行一起校验；缺失 / 无效不影响歌词行，只标记为可重试
    if (requestTitleNow) {
      titlePending = false;
      const cleanedTitle = sanitizeTranslatedTitle(resp.titleTranslation, titlePlan.originalText);
      if (cleanedTitle) {
        titleTranslation = cleanedTitle;
        onTitleComplete?.(cleanedTitle);
      } else {
        titleFailed = true;
      }
    }

    onBatchComplete?.(new Map(accumulated));
  }

  return {
    translations: accumulated,
    detectedSourceLanguage,
    totalTargets: lineTargets.length,
    titleTranslation,
    titleRequested: titlePlan.needsTranslation,
    titleFailed,
  };
}

/** 翻译接口返回的错误：带上错误码与「多久后恢复」，调用方据此决定要不要等一会儿自动重试 */
export class TranslateRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSec?: number;
  constructor(message: string, info: { status: number; code?: string; retryAfterSec?: number }) {
    super(message);
    this.name = 'TranslateRequestError';
    this.status = info.status;
    this.code = info.code;
    this.retryAfterSec = info.retryAfterSec;
  }
}

type TranslateBatchFetchImpl = (input: string, init: RequestInit) => Promise<Response>;

/**
 * 生成调用 /api/translate-lyrics 的批量请求函数。fetchImpl 可注入（前端用它附带「AI 访问」凭证），
 * 本模块保持前后端共用、不依赖浏览器全局状态。
 */
export function createFetchTranslateBatch(fetchImpl: TranslateBatchFetchImpl): TranslateBatchFetcher {
  return (payload, signal) => fetchTranslateBatchWith(fetchImpl, payload, signal);
}

async function defaultFetchTranslateBatch(payload: TranslateBatchPayload, signal?: AbortSignal) {
  return fetchTranslateBatchWith((input, init) => fetch(input, init), payload, signal);
}

async function fetchTranslateBatchWith(
  fetchImpl: TranslateBatchFetchImpl,
  payload: TranslateBatchPayload,
  signal?: AbortSignal,
): Promise<TranslateBatchResponse> {
  const res = await fetchImpl('/api/translate-lyrics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  let parsed: {
    detectedSourceLanguage?: string;
    translations?: Array<{ lineIndex: number; translation: string }>;
    titleTranslation?: string;
    error?: string;
    code?: string;
    retryAfterSec?: number;
  } = {};
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`翻译服务返回了非 JSON 响应（HTTP ${res.status}），请稍后重试。`);
  }
  if (!res.ok) {
    throw new TranslateRequestError(parsed?.error || `翻译请求失败（HTTP ${res.status}），请重试。`, {
      status: res.status,
      code: parsed?.code,
      retryAfterSec: parsed?.retryAfterSec,
    });
  }
  return {
    detectedSourceLanguage: parsed.detectedSourceLanguage,
    translations: parsed.translations || [],
    titleTranslation:
      typeof parsed.titleTranslation === 'string' ? parsed.titleTranslation : undefined,
  };
}
