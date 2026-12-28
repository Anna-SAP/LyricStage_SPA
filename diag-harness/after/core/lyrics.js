const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const LATIN_WORD_RE = /[A-Za-z0-9\u00C0-\u024F'’-]/;
const BILINGUAL_SEPARATOR = ' / ';
// Matches lines that consist purely of square-bracketed production/structure annotations,
// e.g. "[Intro - wordless hum]", "[Verse 1 - intimate female vocal]", "[Break - ...]", "【副歌】"
const DIRECTIVE_LINE_RE = /^\s*(?:\[[^\]\r\n]*\]|【[^】\r\n]*】)+\s*$/;
// Matches inline bracketed stage/production cues inside a lyric line
const INLINE_BRACKET_RE = /\[[^\]\r\n]*\]|【[^】\r\n]*】/g;
export function isDirectiveOnlyLine(rawText) {
    return DIRECTIVE_LINE_RE.test(rawText);
}
/**
 * Splits a single non-directive lyric line by the first `' / '` separator into
 * `originalText` and optional `translation`. Any additional `' / '` separators
 * remain part of `translation`. Lines without `' / '` return `translation: undefined`.
 */
export function splitBilingualLyricLine(rawText) {
    const sepIdx = rawText.indexOf(BILINGUAL_SEPARATOR);
    if (sepIdx <= 0) {
        return { originalText: rawText };
    }
    const originalText = rawText.slice(0, sepIdx);
    if (originalText.trim().length === 0) {
        return { originalText: rawText };
    }
    const rawTranslation = rawText.slice(sepIdx + BILINGUAL_SEPARATOR.length).trim();
    return {
        originalText,
        translation: rawTranslation.length > 0 ? rawTranslation : undefined,
    };
}
/**
 * 项目里是否有可显示的译文：任意一行歌词有译文，或歌名有译文。
 * `titleTranslation` 可省略（旧调用方 / 旧数据），省略时只看歌词行。
 */
export function hasBilingualTranslations(lines, titleTranslation) {
    if (typeof titleTranslation === 'string' && titleTranslation.trim().length > 0) {
        return true;
    }
    return lines.some((l) => !l.isBlank && !l.isDirective && Boolean(l.translation && l.translation.trim().length > 0));
}
export function resolveBilingualDisplayMode(requestedMode, lines, titleTranslation) {
    if (!hasBilingualTranslations(lines, titleTranslation)) {
        return 'original';
    }
    if (requestedMode === 'bilingual' ||
        requestedMode === 'original' ||
        requestedMode === 'translation') {
        return requestedMode;
    }
    return 'bilingual';
}
/**
 * Parses raw user lyrics text into lines and word/character tokens while:
 * 1. Identifying bracketed production/structure annotations (`[...]`, `【...】`) as `isDirective: true`
 *    so they are NEVER displayed as lyrics or timed as sung words (while forwarding them as `sectionHint`).
 * 2. Preserving 100% of original characters, spacing, punctuation, and line breaks for all sung lyrics.
 *
 * Invariant: reconstructLyrics(parseLyrics(raw)) === raw
 */
export function parseLyrics(rawLyrics) {
    if (rawLyrics.length === 0) {
        return [];
    }
    const lines = [];
    let cursor = 0;
    let lineIndex = 0;
    let currentSectionHint;
    while (cursor <= rawLyrics.length) {
        const lfIdx = rawLyrics.indexOf('\n', cursor);
        let rawText = '';
        let lineBreak = '';
        if (lfIdx === -1) {
            rawText = rawLyrics.slice(cursor);
            lineBreak = '';
            cursor = rawLyrics.length + 1;
        }
        else if (lfIdx > 0 && rawLyrics[lfIdx - 1] === '\r') {
            rawText = rawLyrics.slice(cursor, lfIdx - 1);
            lineBreak = '\r\n';
            cursor = lfIdx + 1;
        }
        else {
            rawText = rawLyrics.slice(cursor, lfIdx);
            lineBreak = '\n';
            cursor = lfIdx + 1;
        }
        if (lfIdx === -1 && rawText === '' && lines.length > 0 && rawLyrics.endsWith('\n')) {
            break;
        }
        const directiveOnly = isDirectiveOnlyLine(rawText);
        if (directiveOnly) {
            currentSectionHint = rawText.trim();
            lines.push({
                lineIndex,
                rawText,
                lineBreak,
                isBlank: false,
                isDirective: true,
                sectionHint: currentSectionHint,
                tokens: rawText
                    ? [
                        {
                            tokenIndex: 0,
                            raw: rawText,
                            leadingText: '',
                            sungText: '',
                            trailingText: rawText,
                            isSpeakable: false,
                            isDirectiveToken: true,
                        },
                    ]
                    : [],
            });
            lineIndex += 1;
            if (cursor === rawLyrics.length && rawLyrics.endsWith('\n')) {
                break;
            }
            continue;
        }
        const { originalText, translation } = splitBilingualLyricLine(rawText);
        const tokens = tokenizeLine(originalText);
        const isBlank = tokens.every((t) => !t.isSpeakable) && originalText.trim().length === 0;
        lines.push({
            lineIndex,
            rawText,
            originalText,
            translation,
            lineBreak,
            isBlank,
            isDirective: false,
            sectionHint: currentSectionHint,
            tokens,
        });
        lineIndex += 1;
        if (cursor === rawLyrics.length && rawLyrics.endsWith('\n')) {
            break;
        }
    }
    return lines;
}
function tokenizeSpeakableSegment(segment, startTokenIndex) {
    if (segment.length === 0)
        return [];
    const chars = Array.from(segment);
    const tokens = [];
    let i = 0;
    let pendingLeading = '';
    while (i < chars.length) {
        const ch = chars[i];
        if (CJK_CHAR_RE.test(ch)) {
            const sungText = ch;
            i += 1;
            let trailingText = '';
            while (i < chars.length && !CJK_CHAR_RE.test(chars[i]) && !LATIN_WORD_RE.test(chars[i])) {
                trailingText += chars[i];
                i += 1;
            }
            const raw = pendingLeading + sungText + trailingText;
            tokens.push({
                tokenIndex: startTokenIndex + tokens.length,
                raw,
                leadingText: pendingLeading,
                sungText,
                trailingText,
                isSpeakable: true,
            });
            pendingLeading = '';
        }
        else if (LATIN_WORD_RE.test(ch)) {
            let sungText = ch;
            i += 1;
            while (i < chars.length && LATIN_WORD_RE.test(chars[i])) {
                sungText += chars[i];
                i += 1;
            }
            let trailingText = '';
            while (i < chars.length && !CJK_CHAR_RE.test(chars[i]) && !LATIN_WORD_RE.test(chars[i])) {
                trailingText += chars[i];
                i += 1;
            }
            const raw = pendingLeading + sungText + trailingText;
            tokens.push({
                tokenIndex: startTokenIndex + tokens.length,
                raw,
                leadingText: pendingLeading,
                sungText,
                trailingText,
                isSpeakable: true,
            });
            pendingLeading = '';
        }
        else {
            pendingLeading += ch;
            i += 1;
        }
    }
    if (pendingLeading.length > 0) {
        if (tokens.length > 0) {
            const last = tokens[tokens.length - 1];
            last.trailingText += pendingLeading;
            last.raw += pendingLeading;
        }
        else {
            tokens.push({
                tokenIndex: startTokenIndex,
                raw: pendingLeading,
                leadingText: '',
                sungText: '',
                trailingText: pendingLeading,
                isSpeakable: false,
            });
        }
    }
    return tokens;
}
/**
 * Tokenizes a single lyric line into exact verbatim segments, while marking any
 * inline `[...]` or `【...】` annotations with `isDirectiveToken: true, isSpeakable: false`
 * so they are never sung or rendered on the video canvas.
 *
 * Invariant: tokens.map(t => t.raw).join('') === rawText
 */
export function tokenizeLine(rawText) {
    if (rawText.length === 0) {
        return [];
    }
    const tokens = [];
    let lastIndex = 0;
    INLINE_BRACKET_RE.lastIndex = 0;
    let match;
    while ((match = INLINE_BRACKET_RE.exec(rawText)) !== null) {
        if (match.index > lastIndex) {
            const before = rawText.slice(lastIndex, match.index);
            const segTokens = tokenizeSpeakableSegment(before, tokens.length);
            tokens.push(...segTokens);
        }
        // Consume any single trailing space right after an inline directive so leading lyric spacing stays clean
        let directiveRaw = match[0];
        let afterEnd = match.index + match[0].length;
        if (rawText[afterEnd] === ' ') {
            directiveRaw += ' ';
            afterEnd += 1;
        }
        tokens.push({
            tokenIndex: tokens.length,
            raw: directiveRaw,
            leadingText: '',
            sungText: '',
            trailingText: directiveRaw,
            isSpeakable: false,
            isDirectiveToken: true,
        });
        lastIndex = afterEnd;
    }
    if (lastIndex < rawText.length) {
        const rest = rawText.slice(lastIndex);
        const segTokens = tokenizeSpeakableSegment(rest, tokens.length);
        tokens.push(...segTokens);
    }
    return tokens;
}
/**
 * Returns the clean renderable lyric string for a line (excluding any inline `[...]` directive tokens),
 * preserving every single character, space, parenthesis, and punctuation of actual lyrics.
 */
export function getVisibleLyricLineText(tokens) {
    return tokens
        .filter((t) => !t.isDirectiveToken)
        .map((t) => t.raw)
        .join('');
}
/**
 * Reconstructs the exact raw string from parsed lines.
 * Used in tests and assertions to guarantee 0 character mutations.
 */
export function reconstructLyrics(lines) {
    return lines.map((line) => line.rawText + line.lineBreak).join('');
}
/**
 * Formats parsed lines as an indexed JSON-ready structure for Gemini forced alignment.
 * Excludes blank lines and bracketed `[...]` directive lines, while attaching `sectionHint`
 * so the model understands musical breaks, intros, choruses, and vocal cues.
 */
export function buildIndexedLyricsPromptPayload(lines) {
    return lines
        .filter((l) => !l.isBlank && !l.isDirective && l.tokens.some((t) => t.isSpeakable))
        .map((line) => ({
        lineIndex: line.lineIndex,
        sectionHint: line.sectionHint || undefined,
        text: getVisibleLyricLineText(line.tokens),
        tokens: line.tokens
            .filter((t) => t.isSpeakable && !t.isDirectiveToken)
            .map((t) => ({
            tokenIndex: t.tokenIndex,
            token: t.sungText,
        })),
    }));
}
export function countSpeakableUnits(lines) {
    return lines.reduce((acc, line) => line.isDirective
        ? acc
        : acc + line.tokens.filter((t) => t.isSpeakable && !t.isDirectiveToken).length, 0);
}
export function countDirectiveLines(lines) {
    return lines.filter((l) => l.isDirective).length;
}
const NO_LYRICS_SENTINEL_RE = /\[\[NO_LYRICS\]\]/i;
const TIMESTAMP_PREFIX_RE = /^(?:\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]|\(\d{1,2}:\d{2}(?:[.:]\d{1,3})?\)|\d{1,2}:\d{2}(?:[.:]\d{1,3})?)\s*/g;
const BULLET_PREFIX_RE = /^(?:[-*•]+|\d+[.)、])\s+/;
const SPEAKER_PREFIX_RE = /^(?:singer|vocals?|chorus|verse|主唱|合唱|男声|女声)\s*[:：]\s*/i;
const NON_VOCAL_PARENS_RE = /^\s*(?:\([^)]*(?:music|instrumental|applause|laughter|silence|hum|伴奏|纯音乐|间奏|前奏|尾奏)[^)]*\)|（[^）]*(?:纯音乐|伴奏|间奏|前奏|尾奏|无人声)[^）]*）)\s*$/i;
function splitLongTranscribedLine(line) {
    const cjkCount = (line.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g) || []).length;
    const shouldSplit = cjkCount > 18 || line.length > 56;
    if (!shouldSplit)
        return [line];
    const parts = line
        .split(/(?<=[，。；？！,.;?!])\s*/)
        .map((p) => p.trim())
        .filter(Boolean);
    if (parts.length <= 1)
        return [line];
    // Merge overly tiny fragments (<= 3 chars) with their neighbor for natural singing phrasing
    const merged = [];
    for (const part of parts) {
        if (merged.length > 0 && part.length <= 3) {
            merged[merged.length - 1] = `${merged[merged.length - 1]}${part}`;
        }
        else {
            merged.push(part);
        }
    }
    return merged;
}
/**
 * Normalizes raw ASR lyric transcription output into clean newline-separated lyric lines
 * suitable for `parseLyrics` and forced alignment. Returns '' if no sung lyrics exist.
 */
export function formatRecognizedLyricsText(rawTranscript) {
    if (!rawTranscript || NO_LYRICS_SENTINEL_RE.test(rawTranscript)) {
        return '';
    }
    // Strip markdown code fences if present
    const cleaned = rawTranscript
        .replace(/^```[a-zA-Z]*\r?\n?/gm, '')
        .replace(/```$/gm, '')
        .trim();
    if (!cleaned || NO_LYRICS_SENTINEL_RE.test(cleaned)) {
        return '';
    }
    const outLines = [];
    for (const rawLine of cleaned.split(/\r?\n/)) {
        let line = rawLine.trim();
        if (!line)
            continue;
        // Remove leading timestamps, bullets, or speaker labels
        line = line.replace(TIMESTAMP_PREFIX_RE, '').trim();
        line = line.replace(BULLET_PREFIX_RE, '').trim();
        line = line.replace(SPEAKER_PREFIX_RE, '').trim();
        if (!line)
            continue;
        if (isDirectiveOnlyLine(line) || NON_VOCAL_PARENS_RE.test(line)) {
            continue;
        }
        // Strip any stray inline bracketed tags like [Chorus]
        line = line.replace(INLINE_BRACKET_RE, '').trim();
        if (!line)
            continue;
        for (const seg of splitLongTranscribedLine(line)) {
            if (seg)
                outLines.push(seg);
        }
    }
    return outLines.join('\n');
}
