import { useCallback, useRef, useState } from 'react';
import { aiFetch } from '../api/aiAccess';
import { aiQueue, retryWhenLimited } from '../api/aiQueue';
import { AI_RUN_HEADER, decodeAiRunHeader, describeAiSwitch } from '../core/aiRun';
import {
  createFetchTranslateBatch,
  planTitleTranslation,
  planTranslationBatches,
  runBatchedLyricTranslation,
  type BatchTranslateProgress,
  type TitleTranslationInput,
  type TranslationTargetLanguage,
} from '../core/bilingualTranslate';
import type { AlignedLine, ParsedLine } from '../types/lyricVideo';

type LineLike = ParsedLine | AlignedLine;

/** 一次翻译运行除歌词行以外的结果 */
export interface TranslationApplyExtras {
  /** 新的歌名译文；undefined 表示这次没有新的歌名译文（保留原值） */
  titleTranslation?: string;
}

export type TranslationApplyHandler = (
  translations: Map<number, string>,
  overwriteExisting: boolean,
  extras: TranslationApplyExtras,
) => void;

/** 当前正在翻译的范围：歌词（可能连同歌名）或只译歌名 */
export type TranslationScope = 'lyrics' | 'title';

interface RunParams<TSnapshot> {
  lines: LineLike[];
  /** 歌名（可选）：批量翻译时一并翻译，已有译文不覆盖 */
  title?: TitleTranslationInput | null;
  captureSnapshot: () => TSnapshot;
  onApply: TranslationApplyHandler;
}

export interface LyricTranslationController<TSnapshot> {
  targetLanguage: TranslationTargetLanguage;
  setTargetLanguage: (lang: TranslationTargetLanguage) => void;
  isTranslating: boolean;
  translatingScope: TranslationScope | null;
  /** 最近一次运行的范围：「重试」要沿用它（只译歌名的重试不能去动歌词行） */
  lastRunScope: TranslationScope;
  progress: BatchTranslateProgress | null;
  error: string | null;
  /** 非阻断提示（例如歌词已译完但歌名没译出来、被限流后已自动换模型或换引擎） */
  notice: string | null;
  /** 翻译暂时停在哪儿：排队中，或被限流正在倒计时；正常进行时为 null */
  waitingText: string | null;
  canUndo: boolean;
  startTranslation: (params: RunParams<TSnapshot> & { overwriteExisting: boolean }) => Promise<void>;
  /** 单独重译歌名：用户主动触发，替换现有歌名译文；不动歌词行 */
  retranslateTitle: (params: RunParams<TSnapshot>) => Promise<void>;
  retry: (params: RunParams<TSnapshot>) => Promise<void>;
  cancel: () => void;
  undo: () => TSnapshot | null;
  clearError: () => void;
  clearNotice: () => void;
  resetHistory: () => void;
}

const TITLE_FAILED_NOTICE = '歌词已翻译完成，但歌名这次没有译出来。可点击歌名旁的「AI 翻译歌名」重试，或手动填写。';

export function useLyricTranslation<TSnapshot>(): LyricTranslationController<TSnapshot> {
  const [targetLanguage, setTargetLanguage] = useState<TranslationTargetLanguage>('zh-Hans');
  const [isTranslating, setIsTranslating] = useState(false);
  const [translatingScope, setTranslatingScope] = useState<TranslationScope | null>(null);
  const [lastRunScope, setLastRunScope] = useState<TranslationScope>('lyrics');
  const [progress, setProgress] = useState<BatchTranslateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [waitingText, setWaitingText] = useState<string | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<TSnapshot | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const partialCacheRef = useRef<Map<number, string>>(new Map());
  const partialTitleRef = useRef<string | undefined>(undefined);
  const lastRunRef = useRef<{ overwriteExisting: boolean; titleOnly: boolean }>({
    overwriteExisting: false,
    titleOnly: false,
  });
  const pendingSnapshotRef = useRef<TSnapshot | null>(null);

  const execute = useCallback(
    async (
      params: RunParams<TSnapshot> & {
        overwriteExisting: boolean;
        titleOnly: boolean;
        isRetry?: boolean;
      },
    ) => {
      const { lines, title, overwriteExisting, titleOnly, captureSnapshot, onApply, isRetry } = params;
      if (isTranslating) return;

      const plan = planTranslationBatches(lines, { overwriteExisting });
      const lineTargetCount = titleOnly ? 0 : plan.targets.length;
      const titlePlan = planTitleTranslation(title, { force: titleOnly });

      if (titleOnly && !titlePlan.originalText) {
        setError('请先填写歌曲标题，再翻译歌名。');
        return;
      }
      if (lineTargetCount === 0 && !titlePlan.needsTranslation) {
        setError(
          titlePlan.originalText
            ? '当前歌词与歌名均已有译文；如需重新生成，请点击「重新翻译全部」或歌名旁的「重译歌名」。'
            : '当前歌词均已有译文；如需重新生成，请点击「重新翻译全部」。',
        );
        return;
      }

      if (!isRetry) {
        partialCacheRef.current = new Map();
        partialTitleRef.current = undefined;
        lastRunRef.current = { overwriteExisting, titleOnly };
        setLastRunScope(titleOnly ? 'title' : 'lyrics');
        pendingSnapshotRef.current = captureSnapshot();
      } else if (!pendingSnapshotRef.current) {
        pendingSnapshotRef.current = captureSnapshot();
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setError(null);
      setNotice(null);
      setIsTranslating(true);
      setTranslatingScope(titleOnly ? 'title' : 'lyrics');
      setProgress(
        titleOnly
          ? null
          : {
              currentBatch: 1,
              totalBatches: Math.max(1, plan.batches.length),
              completedLines: partialCacheRef.current.size,
              totalLines: plan.targets.length,
            },
      );

      let switchNotice: string | null = null;
      // 附带「AI 访问」凭证；与对齐共用一个串行队列，同一时间只发一个 AI 请求
      const fetchBatch = createFetchTranslateBatch(async (input, init) => {
        const res = await aiQueue.run(
          () => {
            setWaitingText(null);
            return aiFetch(input, init);
          },
          { signal: controller.signal, onQueued: () => setWaitingText('排队中：等前一个 AI 请求完成…') },
        );
        const run = decodeAiRunHeader(res.headers.get(AI_RUN_HEADER));
        const switched = run && describeAiSwitch(run);
        if (switched) {
          switchNotice = switched;
          setNotice(switched);
        }
        return res;
      });

      try {
        const result = await runBatchedLyricTranslation({
          lines,
          targetLanguage,
          overwriteExisting,
          title,
          titleOnly,
          forceTitle: titleOnly,
          initialCachedTranslations: partialCacheRef.current,
          initialCachedTitleTranslation: partialTitleRef.current,
          signal: controller.signal,
          fetchBatch: (payload, signal) =>
            retryWhenLimited(() => fetchBatch(payload, signal), {
              signal,
              onWait: (left, retry, max) =>
                setWaitingText(left > 0 ? `模型都被限流，${left} 秒后自动重试（第 ${retry}/${max} 次）` : null),
            }),
          onProgress: (nextProgress) => {
            if (!titleOnly) setProgress(nextProgress);
          },
          onBatchComplete: (acc) => {
            partialCacheRef.current = new Map(acc);
          },
          onTitleComplete: (titleTranslation) => {
            partialTitleRef.current = titleTranslation;
          },
        });

        const snapshotToSave = pendingSnapshotRef.current;
        partialCacheRef.current = new Map();
        partialTitleRef.current = undefined;
        pendingSnapshotRef.current = null;

        if (titleOnly && !result.titleTranslation) {
          // 只译歌名却没有拿到译文：什么都不改，提示重试
          setError('歌名译文未能生成，请重试。');
          return;
        }

        if (snapshotToSave !== null) {
          setUndoSnapshot(snapshotToSave);
        }
        onApply(result.translations, overwriteExisting, {
          titleTranslation: result.titleTranslation,
        });
        if (result.titleFailed) {
          setNotice(switchNotice ? `${switchNotice}${TITLE_FAILED_NOTICE}` : TITLE_FAILED_NOTICE);
        }
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === 'AbortError') {
          partialCacheRef.current = new Map();
          partialTitleRef.current = undefined;
          pendingSnapshotRef.current = null;
          return;
        }
        setError((err as Error)?.message || 'AI 翻译失败，请重试。');
      } finally {
        setIsTranslating(false);
        setTranslatingScope(null);
        setProgress(null);
        setWaitingText(null);
        abortRef.current = null;
      }
    },
    [isTranslating, targetLanguage],
  );

  const startTranslation = useCallback(
    async (params: RunParams<TSnapshot> & { overwriteExisting: boolean }) => {
      await execute({ ...params, titleOnly: false, isRetry: false });
    },
    [execute],
  );

  const retranslateTitle = useCallback(
    async (params: RunParams<TSnapshot>) => {
      await execute({ ...params, overwriteExisting: false, titleOnly: true, isRetry: false });
    },
    [execute],
  );

  const retry = useCallback(
    async (params: RunParams<TSnapshot>) => {
      await execute({
        ...params,
        overwriteExisting: lastRunRef.current.overwriteExisting,
        titleOnly: lastRunRef.current.titleOnly,
        isRetry: true,
      });
    },
    [execute],
  );

  const cancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const undo = useCallback((): TSnapshot | null => {
    if (undoSnapshot === null) return null;
    const restored = undoSnapshot;
    setUndoSnapshot(null);
    setError(null);
    setNotice(null);
    return restored;
  }, [undoSnapshot]);

  const clearError = useCallback(() => setError(null), []);
  const clearNotice = useCallback(() => setNotice(null), []);

  const resetHistory = useCallback(() => {
    abortRef.current?.abort();
    partialCacheRef.current = new Map();
    partialTitleRef.current = undefined;
    pendingSnapshotRef.current = null;
    setUndoSnapshot(null);
    setError(null);
    setNotice(null);
    setIsTranslating(false);
    setTranslatingScope(null);
    setProgress(null);
  }, []);

  return {
    targetLanguage,
    setTargetLanguage,
    isTranslating,
    translatingScope,
    lastRunScope,
    progress,
    error,
    notice,
    waitingText,
    canUndo: undoSnapshot !== null,
    startTranslation,
    retranslateTitle,
    retry,
    cancel,
    undo,
    clearError,
    clearNotice,
    resetHistory,
  };
}
