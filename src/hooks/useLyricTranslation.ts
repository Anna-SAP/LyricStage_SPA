import { useCallback, useRef, useState } from 'react';
import { aiFetch } from '../api/aiAccess';
import {
  createFetchTranslateBatch,
  planTranslationBatches,
  runBatchedLyricTranslation,
  type BatchTranslateProgress,
  type TranslationTargetLanguage,
} from '../core/bilingualTranslate';
import type { AlignedLine, ParsedLine } from '../types/lyricVideo';

type LineLike = ParsedLine | AlignedLine;

// 翻译请求附带「AI 访问」凭证（BYOK Key / 邀请码），并在需要凭证时自动打开「AI 访问」窗口
const fetchTranslateBatchWithAccess = createFetchTranslateBatch(aiFetch);

export interface LyricTranslationController<TSnapshot> {
  targetLanguage: TranslationTargetLanguage;
  setTargetLanguage: (lang: TranslationTargetLanguage) => void;
  isTranslating: boolean;
  progress: BatchTranslateProgress | null;
  error: string | null;
  canUndo: boolean;
  startTranslation: (params: {
    lines: LineLike[];
    overwriteExisting: boolean;
    captureSnapshot: () => TSnapshot;
    onApply: (translations: Map<number, string>, overwriteExisting: boolean) => void;
  }) => Promise<void>;
  retry: (params: {
    lines: LineLike[];
    captureSnapshot: () => TSnapshot;
    onApply: (translations: Map<number, string>, overwriteExisting: boolean) => void;
  }) => Promise<void>;
  cancel: () => void;
  undo: () => TSnapshot | null;
  clearError: () => void;
  resetHistory: () => void;
}

export function useLyricTranslation<TSnapshot>(): LyricTranslationController<TSnapshot> {
  const [targetLanguage, setTargetLanguage] = useState<TranslationTargetLanguage>('zh-Hans');
  const [isTranslating, setIsTranslating] = useState(false);
  const [progress, setProgress] = useState<BatchTranslateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<TSnapshot | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const partialCacheRef = useRef<Map<number, string>>(new Map());
  const lastOverwriteRef = useRef<boolean>(false);
  const pendingSnapshotRef = useRef<TSnapshot | null>(null);

  const execute = useCallback(
    async (params: {
      lines: LineLike[];
      overwriteExisting: boolean;
      captureSnapshot: () => TSnapshot;
      onApply: (translations: Map<number, string>, overwriteExisting: boolean) => void;
      isRetry?: boolean;
    }) => {
      const { lines, overwriteExisting, captureSnapshot, onApply, isRetry } = params;
      if (isTranslating) return;

      const plan = planTranslationBatches(lines, { overwriteExisting });
      if (plan.targets.length === 0) {
        setError('当前歌词均已有译文；如需重新生成，请点击「重新翻译全部」。');
        return;
      }

      if (!isRetry) {
        partialCacheRef.current = new Map();
        lastOverwriteRef.current = overwriteExisting;
        pendingSnapshotRef.current = captureSnapshot();
      } else if (!pendingSnapshotRef.current) {
        pendingSnapshotRef.current = captureSnapshot();
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setError(null);
      setIsTranslating(true);
      setProgress({
        currentBatch: 1,
        totalBatches: Math.max(1, plan.batches.length),
        completedLines: partialCacheRef.current.size,
        totalLines: plan.targets.length,
      });

      try {
        const result = await runBatchedLyricTranslation({
          lines,
          targetLanguage,
          overwriteExisting,
          initialCachedTranslations: partialCacheRef.current,
          signal: controller.signal,
          fetchBatch: fetchTranslateBatchWithAccess,
          onProgress: (nextProgress) => setProgress(nextProgress),
          onBatchComplete: (acc) => {
            partialCacheRef.current = new Map(acc);
          },
        });

        const snapshotToSave = pendingSnapshotRef.current;
        partialCacheRef.current = new Map();
        pendingSnapshotRef.current = null;
        if (snapshotToSave !== null) {
          setUndoSnapshot(snapshotToSave);
        }
        onApply(result.translations, overwriteExisting);
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === 'AbortError') {
          partialCacheRef.current = new Map();
          pendingSnapshotRef.current = null;
          return;
        }
        setError((err as Error)?.message || 'AI 翻译失败，请重试。');
      } finally {
        setIsTranslating(false);
        setProgress(null);
        abortRef.current = null;
      }
    },
    [isTranslating, targetLanguage],
  );

  const startTranslation = useCallback(
    async (params: {
      lines: LineLike[];
      overwriteExisting: boolean;
      captureSnapshot: () => TSnapshot;
      onApply: (translations: Map<number, string>, overwriteExisting: boolean) => void;
    }) => {
      await execute({ ...params, isRetry: false });
    },
    [execute],
  );

  const retry = useCallback(
    async (params: {
      lines: LineLike[];
      captureSnapshot: () => TSnapshot;
      onApply: (translations: Map<number, string>, overwriteExisting: boolean) => void;
    }) => {
      await execute({
        ...params,
        overwriteExisting: lastOverwriteRef.current,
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
    return restored;
  }, [undoSnapshot]);

  const clearError = useCallback(() => setError(null), []);

  const resetHistory = useCallback(() => {
    abortRef.current?.abort();
    partialCacheRef.current = new Map();
    pendingSnapshotRef.current = null;
    setUndoSnapshot(null);
    setError(null);
    setIsTranslating(false);
    setProgress(null);
  }, []);

  return {
    targetLanguage,
    setTargetLanguage,
    isTranslating,
    progress,
    error,
    canUndo: undoSnapshot !== null,
    startTranslation,
    retry,
    cancel,
    undo,
    clearError,
    resetHistory,
  };
}
