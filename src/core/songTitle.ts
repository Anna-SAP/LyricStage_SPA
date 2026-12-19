import type { BilingualDisplayMode } from '../types/lyricVideo';

/** 歌名译文长度上限（字符数）。超出部分截断，避免把整段文字塞进标题位。 */
export const SONG_TITLE_TRANSLATION_MAX_LENGTH = 120;

/** 发给翻译接口的歌名长度上限（字符数）。 */
export const SONG_TITLE_SOURCE_MAX_LENGTH = 200;

const WRAPPING_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ['“', '”'],
  ["'", "'"],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['〈', '〉'],
];

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** 比较两个标题是否实质相同（忽略大小写与空白差异）。 */
function isSameTitleText(a: string, b: string): boolean {
  return collapseWhitespace(a).toLowerCase() === collapseWhitespace(b).toLowerCase();
}

/**
 * 规范化歌名译文：非字符串 / 空白返回 undefined；折叠空白并截断到上限。
 * 分享数据读写、项目状态都走这里，旧数据没有该字段时得到 undefined（按仅原文显示）。
 */
export function normalizeTitleTranslation(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const collapsed = collapseWhitespace(value);
  if (!collapsed) return undefined;
  return collapsed.slice(0, SONG_TITLE_TRANSLATION_MAX_LENGTH).trim() || undefined;
}

/**
 * 清洗模型返回的歌名译文：单行、去掉成对的引号 / 书名号、去掉「原文 / 」回显。
 * 返回空字符串表示这次没有得到可用的歌名译文（缺失或无效）。
 */
export function sanitizeTranslatedTitle(rawTranslation: unknown, originalTitle?: string): string {
  if (typeof rawTranslation !== 'string') return '';
  let text = collapseWhitespace(rawTranslation);
  if (!text) return '';

  const original = originalTitle ? collapseWhitespace(originalTitle) : '';
  if (original) {
    for (const echo of [`${original} / `, `${original}/`]) {
      if (text.startsWith(echo)) {
        text = text.slice(echo.length).trim();
        break;
      }
    }
  }

  // 反复剥掉成对包裹的引号 / 书名号（例如 “《有话直说》”）
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const [open, close] of WRAPPING_PAIRS) {
      if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
        const inner = text.slice(open.length, text.length - close.length).trim();
        if (inner.length > 0 && !inner.includes(open) && !inner.includes(close)) {
          text = inner;
          stripped = true;
        }
      }
    }
  }

  // 只剩标点 / 引号（没有任何文字或数字）不算有效歌名
  if (!/[\p{L}\p{N}]/u.test(text)) return '';

  return normalizeTitleTranslation(text) ?? '';
}

/**
 * 实际生效的歌名译文：没有译文、或译文与原文实质相同（避免同一行字出现两遍）时返回 undefined。
 * 判断「项目里有没有译文」「标题怎么显示」都以它为准。
 */
export function getEffectiveTitleTranslation(
  title: string | undefined,
  titleTranslation: unknown,
): string | undefined {
  const normalized = normalizeTitleTranslation(titleTranslation);
  if (!normalized) return undefined;
  return isSameTitleText(normalized, title || '') ? undefined : normalized;
}

export interface TitleDisplay {
  /** 主标题（大字） */
  primary: string;
  /** 副标题（小一号，仅双语模式且有译文时存在） */
  secondary?: string;
}

/**
 * 标题在三种显示模式下的内容，预览 / 分享 / 导出共用：
 * - 双语：原文为主，译文为副
 * - 仅原文：只显示原文
 * - 仅译文：只显示译文；没有译文时回退原文，不留空白
 */
export function resolveTitleDisplay(
  title: string,
  titleTranslation: unknown,
  displayMode: BilingualDisplayMode,
): TitleDisplay {
  const translation = getEffectiveTitleTranslation(title, titleTranslation);
  if (!translation) {
    return { primary: title };
  }
  if (displayMode === 'translation') {
    return { primary: translation };
  }
  if (displayMode === 'bilingual') {
    return { primary: title, secondary: translation };
  }
  return { primary: title };
}

/** 标题的无障碍 / 文本表达：双语时为「原文 / 译文」。 */
export function formatTitleDisplayText(display: TitleDisplay): string {
  return display.secondary ? `${display.primary} / ${display.secondary}` : display.primary;
}

/**
 * 手动增删译文（歌词行或歌名）后的显示模式：
 * 第一次出现译文时自动切到双语；译文全部清空时回到仅原文；其余保持用户当前选择。
 */
export function nextBilingualModeAfterEdit(
  currentMode: BilingualDisplayMode | undefined,
  hadTranslations: boolean,
  hasTranslations: boolean,
): BilingualDisplayMode | undefined {
  if (!hasTranslations) return 'original';
  if (!hadTranslations && (!currentMode || currentMode === 'original')) return 'bilingual';
  return currentMode;
}
