import { getVisibleLyricLineText, parseLyrics } from './lyrics.ts';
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

export async function runBatchedLyricTranslation(params: {
  lines: LineLike[];
  targetLanguage: TranslationTargetLanguage;
  overwriteExisting: boolean;
  initialCachedTranslations?: Map<number, string>;
  signal?: AbortSignal;
  onProgress?: (progress: BatchTranslateProgress) => void;
  onBatchComplete?: (accumulated: Map<number, string>) => void;
  fetchBatch?: (payload: {
    targetLanguage: TranslationTargetLanguage;
    fullLyricsContext: string;
    lines: TranslatableLineTarget[];
    knownTranslations: KnownTranslationPair[];
  }, signal?: AbortSignal) => Promise<{
    detectedSourceLanguage?: string;
    translations: Array<{ lineIndex: number; translation: string }>;
  }>;
}): Promise<{
  translations: Map<number, string>;
  detectedSourceLanguage: string;
  totalTargets: number;
}> {
  const {
    lines,
    targetLanguage,
    overwriteExisting,
    initialCachedTranslations,
    signal,
    onProgress,
    onBatchComplete,
    fetchBatch = defaultFetchTranslateBatch,
  } = params;

  const plan = planTranslationBatches(lines, { overwriteExisting });
  const accumulated = new Map<number, string>(initialCachedTranslations);

  if (plan.targets.length === 0) {
    return {
      translations: accumulated,
      detectedSourceLanguage: '',
      totalTargets: 0,
    };
  }

  // Merge any initialCachedTranslations into knownPairs so retries skip already-done lines
  const runningKnown: KnownTranslationPair[] = [...plan.knownTranslations];
  const runningKnownKeys = new Set(
    runningKnown.map((p) => normalizeComparableLyricKey(p.originalText)),
  );

  // Filter batches dynamically when retrying after partial progress
  const remainingTargets = plan.targets.filter((t) => !accumulated.has(t.lineIndex));
  const batchesToRun: TranslatableLineTarget[][] = [];
  for (let i = 0; i < remainingTargets.length; i += DEFAULT_TRANSLATION_BATCH_SIZE) {
    batchesToRun.push(remainingTargets.slice(i, i + DEFAULT_TRANSLATION_BATCH_SIZE));
  }

  // Seed runningKnown with any already cached lines
  for (const target of plan.targets) {
    const cached = accumulated.get(target.lineIndex);
    if (cached) {
      const k = normalizeComparableLyricKey(target.originalText);
      if (!runningKnownKeys.has(k)) {
        runningKnownKeys.add(k);
        runningKnown.push({ originalText: target.originalText, translation: cached });
      }
    }
  }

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
      totalLines: plan.targets.length,
    });

    const resp = await fetchBatch(
      {
        targetLanguage,
        fullLyricsContext: plan.fullLyricsContext,
        lines: batch,
        knownTranslations: runningKnown,
      },
      signal,
    );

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

    onBatchComplete?.(new Map(accumulated));
  }

  return {
    translations: accumulated,
    detectedSourceLanguage,
    totalTargets: plan.targets.length,
  };
}

type TranslateBatchFetchImpl = (input: string, init: RequestInit) => Promise<Response>;

/**
 * 生成调用 /api/translate-lyrics 的批量请求函数。fetchImpl 可注入（前端用它附带「AI 访问」凭证），
 * 本模块保持前后端共用、不依赖浏览器全局状态。
 */
export function createFetchTranslateBatch(fetchImpl: TranslateBatchFetchImpl) {
  return (
    payload: {
      targetLanguage: TranslationTargetLanguage;
      fullLyricsContext: string;
      lines: TranslatableLineTarget[];
      knownTranslations: KnownTranslationPair[];
    },
    signal?: AbortSignal,
  ) => fetchTranslateBatchWith(fetchImpl, payload, signal);
}

async function defaultFetchTranslateBatch(
  payload: {
    targetLanguage: TranslationTargetLanguage;
    fullLyricsContext: string;
    lines: TranslatableLineTarget[];
    knownTranslations: KnownTranslationPair[];
  },
  signal?: AbortSignal,
) {
  return fetchTranslateBatchWith((input, init) => fetch(input, init), payload, signal);
}

async function fetchTranslateBatchWith(
  fetchImpl: TranslateBatchFetchImpl,
  payload: {
    targetLanguage: TranslationTargetLanguage;
    fullLyricsContext: string;
    lines: TranslatableLineTarget[];
    knownTranslations: KnownTranslationPair[];
  },
  signal?: AbortSignal,
) {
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
    error?: string;
  } = {};
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`翻译服务返回了非 JSON 响应（HTTP ${res.status}），请稍后重试。`);
  }
  if (!res.ok) {
    throw new Error(parsed?.error || `翻译请求失败（HTTP ${res.status}），请重试。`);
  }
  return {
    detectedSourceLanguage: parsed.detectedSourceLanguage,
    translations: parsed.translations || [],
  };
}
