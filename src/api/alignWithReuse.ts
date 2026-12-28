import {
  createSavedAlignment,
  describeLyricsIdentity,
  restoreAlignmentResult,
  type SavedAlignment,
} from '../core/savedAlignment.ts';
import { parseLyrics } from '../core/lyrics.ts';
import type { AlignmentStore } from '../storage/alignmentStore.ts';
import type { AlignmentApiResponse, ParsedLine } from '../types/lyricVideo';
import type { AlignmentOutcome } from './alignApi.ts';

/**
 * 对齐的入口：同一段音频 + 同一份歌词以前对齐过，就直接用保存的结果，不碰模型；否则调用模型，成功后保存。
 * 判定规则见 `src/core/savedAlignment.ts`，存储见 `src/storage/alignmentStore.ts`。
 */

const audioHashes = new WeakMap<Blob, Promise<string>>();

async function sha256Hex(data: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function hashAudio(blob: Blob): Promise<string> {
  let hash = audioHashes.get(blob);
  if (!hash) {
    hash = blob.arrayBuffer().then(sha256Hex);
    audioHashes.set(blob, hash);
    hash.catch(() => audioHashes.delete(blob));
  }
  return hash;
}

/**
 * 这首歌 + 这份歌词的存储键；`userLines` 为 null 表示没有提供歌词（自动听写）。
 * 算不出来（非 HTTPS 页面没有 crypto.subtle、文件读不了、歌词没有可演唱的句子）时返回 null：照常对齐，只是不保存。
 */
export async function buildAlignmentKey(audio: Blob, userLines: ParsedLine[] | null): Promise<string | null> {
  const identity = describeLyricsIdentity(userLines);
  if (identity === null) return null;
  try {
    const [audioHash, lyricsHash] = await Promise.all([
      hashAudio(audio),
      sha256Hex(new TextEncoder().encode(identity)),
    ]);
    return `${audioHash}:${lyricsHash}`;
  } catch {
    return null;
  }
}

export async function findSavedAlignment(
  store: AlignmentStore,
  audio: Blob,
  userLines: ParsedLine[] | null,
): Promise<SavedAlignment | null> {
  const key = await buildAlignmentKey(audio, userLines);
  return key ? store.get(key) : null;
}

export interface ReusableAlignment {
  /** 与模型刚返回时相同的形式，行号对应 `parsedLines` */
  result: AlignmentApiResponse;
  parsedLines: ParsedLine[];
  /** 用的是保存的结果（没有调用模型） */
  reused: boolean;
  /** 现在存储里对应的记录；没能保存时为 null */
  saved: SavedAlignment | null;
  switchNotice: string | null;
  /** 这次的结果没能保存时给用户看的说明 */
  unsavedNotice: string | null;
}

export async function alignWithReuse(params: {
  store: AlignmentStore;
  audio: Blob;
  /** null = 没有提供歌词，由模型听写 */
  userLines: ParsedLine[] | null;
  /** 用户要求重新对齐：不看保存的结果；成功后替换它，失败时它还在 */
  forceFresh?: boolean;
  /** 真正调用模型。只有这里会消耗 tokens */
  runModel: () => Promise<AlignmentOutcome>;
  now?: () => number;
}): Promise<ReusableAlignment> {
  const { store, audio, userLines, forceFresh = false, runModel, now = Date.now } = params;
  const linesFor = (result: AlignmentApiResponse) => userLines ?? parseLyrics(result.recognizedRawLyrics || '');

  const key = await buildAlignmentKey(audio, userLines);
  const saved = key && !forceFresh ? await store.get(key) : null;
  if (saved) {
    const parsedLines = linesFor(saved.result);
    const result = restoreAlignmentResult(parsedLines, saved);
    // 听写的歌词缺失等损坏情况下还原不出时间轴：当作没有保存过
    if (result.lines.length > 0) {
      return { result, parsedLines, reused: true, saved, switchNotice: null, unsavedNotice: null };
    }
  }

  const { result, switchNotice } = await runModel();
  const parsedLines = linesFor(result);
  const record = key ? createSavedAlignment(key, parsedLines, result, now()) : null;
  const stored = record ? await store.put(record) : false;
  let unsavedNotice: string | null = null;
  if (key && !record) {
    unsavedNotice = '这次对齐只得到了少数句子的时间，没有保存。';
  } else if (!stored) {
    unsavedNotice = '这次的对齐结果没能保存在这个浏览器里（可能是无痕窗口或磁盘空间不足），请先别关闭网页。';
  }
  return { result, parsedLines, reused: false, saved: stored ? record : null, switchNotice, unsavedNotice };
}
