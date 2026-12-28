const MIN_TOKEN_DURATION = 0.06;
const MIN_LINE_DURATION = 0.35;
function getTokenWeight(token) {
    if (!token.isSpeakable)
        return 0.15;
    // CJK single character = 1 beat unit; English word weighted by estimated syllable count
    const len = token.sungText.length;
    if (len <= 1)
        return 1.0;
    return Math.max(1.0, Math.min(3.5, Math.ceil(len / 3) * 0.85));
}
function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
}
/**
 * Interpolates timestamps across tokens within a line [lineStart, lineEnd],
 * preserving valid monotonic AI token anchors when present and filling any gaps proportionally.
 */
function alignLineTokens(parsedTokens, aiTokens, lineStart, lineEnd) {
    if (parsedTokens.length === 0)
        return [];
    const safeEnd = Math.max(lineStart + MIN_TOKEN_DURATION * parsedTokens.length, lineEnd);
    const aiMap = new Map();
    if (Array.isArray(aiTokens)) {
        for (const item of aiTokens) {
            if (typeof item.tokenIndex === 'number' &&
                typeof item.start === 'number' &&
                typeof item.end === 'number' &&
                Number.isFinite(item.start) &&
                Number.isFinite(item.end) &&
                item.end > item.start) {
                aiMap.set(item.tokenIndex, {
                    start: clamp(item.start, lineStart, safeEnd),
                    end: clamp(item.end, lineStart, safeEnd),
                });
            }
        }
    }
    // Extract monotonic valid anchors
    const anchored = new Map();
    let lastValidEnd = lineStart;
    for (let i = 0; i < parsedTokens.length; i += 1) {
        const t = parsedTokens[i];
        const candidate = aiMap.get(t.tokenIndex);
        if (candidate && candidate.start >= lastValidEnd - 0.08 && candidate.end > candidate.start + 0.02) {
            const start = Math.max(lastValidEnd, candidate.start);
            const end = Math.max(start + MIN_TOKEN_DURATION, Math.min(safeEnd, candidate.end));
            if (end <= safeEnd + 0.05) {
                anchored.set(i, { start, end: Math.min(end, safeEnd) });
                lastValidEnd = Math.min(end, safeEnd);
            }
        }
    }
    // If no valid token anchors at all, distribute purely by syllable weight across [lineStart, safeEnd]
    const result = new Array(parsedTokens.length);
    if (anchored.size === 0) {
        const weights = parsedTokens.map(getTokenWeight);
        const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
        let cursor = lineStart;
        const span = safeEnd - lineStart;
        for (let i = 0; i < parsedTokens.length; i += 1) {
            const slice = (weights[i] / totalWeight) * span;
            const start = cursor;
            const end = i === parsedTokens.length - 1 ? safeEnd : cursor + slice;
            result[i] = { start, end: Math.max(start + 0.02, end) };
            cursor = result[i].end;
        }
    }
    else {
        // Walk segments between anchored tokens and interpolate unanchored spans smoothly
        let prevAnchorIdx = -1;
        let prevAnchorEnd = lineStart;
        const sortedAnchorIndices = Array.from(anchored.keys()).sort((a, b) => a - b);
        for (const anchorIdx of sortedAnchorIndices) {
            const anchor = anchored.get(anchorIdx);
            result[anchorIdx] = anchor;
            if (anchorIdx > prevAnchorIdx + 1) {
                const gapStart = prevAnchorEnd;
                const gapEnd = Math.max(gapStart, anchor.start);
                const gapIndices = [];
                for (let k = prevAnchorIdx + 1; k < anchorIdx; k += 1) {
                    gapIndices.push(k);
                }
                const weights = gapIndices.map((idx) => getTokenWeight(parsedTokens[idx]));
                const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
                let cursor = gapStart;
                for (let j = 0; j < gapIndices.length; j += 1) {
                    const idx = gapIndices[j];
                    const slice = (weights[j] / totalWeight) * (gapEnd - gapStart);
                    const start = cursor;
                    const end = j === gapIndices.length - 1 ? gapEnd : cursor + slice;
                    result[idx] = { start, end: Math.max(start + 0.01, end) };
                    cursor = result[idx].end;
                }
            }
            prevAnchorIdx = anchorIdx;
            prevAnchorEnd = anchor.end;
        }
        // Trailing unanchored tokens after last anchor
        if (prevAnchorIdx < parsedTokens.length - 1) {
            const gapStart = prevAnchorEnd;
            const gapEnd = Math.max(gapStart + 0.05, safeEnd);
            const gapIndices = [];
            for (let k = prevAnchorIdx + 1; k < parsedTokens.length; k += 1) {
                gapIndices.push(k);
            }
            const weights = gapIndices.map((idx) => getTokenWeight(parsedTokens[idx]));
            const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
            let cursor = gapStart;
            for (let j = 0; j < gapIndices.length; j += 1) {
                const idx = gapIndices[j];
                const slice = (weights[j] / totalWeight) * (gapEnd - gapStart);
                const start = cursor;
                const end = j === gapIndices.length - 1 ? gapEnd : cursor + slice;
                result[idx] = { start, end: Math.max(start + 0.01, end) };
                cursor = result[idx].end;
            }
        }
    }
    return parsedTokens.map((token, idx) => ({
        ...token,
        start: Number(result[idx].start.toFixed(3)),
        end: Number(result[idx].end.toFixed(3)),
    }));
}
/**
 * Applies AI timestamp output onto the immutable parsed lyrics.
 * NEVER modifies, inserts, or deletes any character of parsedLines.
 * Guarantees monotonic, clamped, complete word-level timings.
 */
export function applyAlignmentResponse(parsedLines, aiLines, audioDuration) {
    const safeDuration = Math.max(1, audioDuration);
    const aiByIndex = new Map();
    for (const l of aiLines) {
        if (typeof l.lineIndex === 'number' &&
            typeof l.start === 'number' &&
            typeof l.end === 'number' &&
            Number.isFinite(l.start) &&
            Number.isFinite(l.end)) {
            aiByIndex.set(l.lineIndex, l);
        }
    }
    const speakableLineIndices = parsedLines
        .map((l, idx) => (!l.isBlank && !l.isDirective && l.tokens.some((t) => t.isSpeakable) ? idx : -1))
        .filter((idx) => idx !== -1);
    // Collect monotonic line anchors
    const lineBounds = new Map();
    let lastEnd = 0;
    for (const idx of speakableLineIndices) {
        const parsed = parsedLines[idx];
        const ai = aiByIndex.get(parsed.lineIndex);
        if (ai && ai.end > ai.start && ai.start >= lastEnd - 0.15) {
            const start = clamp(Math.max(lastEnd, ai.start), 0, safeDuration - 0.1);
            const end = clamp(Math.max(start + MIN_LINE_DURATION, ai.end), start + 0.1, safeDuration);
            const energyLevel = typeof ai.energyLevel === 'number' && Number.isFinite(ai.energyLevel)
                ? clamp(ai.energyLevel, 0.1, 1)
                : 0.55;
            lineBounds.set(idx, { start, end, energyLevel });
            lastEnd = end;
        }
    }
    // Interpolate any missing speakable lines
    if (speakableLineIndices.length > 0 && lineBounds.size < speakableLineIndices.length) {
        const anchoredPositions = speakableLineIndices.filter((idx) => lineBounds.has(idx));
        if (anchoredPositions.length === 0) {
            const introPad = Math.min(2.0, safeDuration * 0.05);
            const outroPad = Math.min(2.0, safeDuration * 0.05);
            const usableSpan = Math.max(1, safeDuration - introPad - outroPad);
            const weights = speakableLineIndices.map((idx) => Math.max(1, parsedLines[idx].tokens.filter((t) => t.isSpeakable).length));
            const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
            let cursor = introPad;
            for (let i = 0; i < speakableLineIndices.length; i += 1) {
                const idx = speakableLineIndices[i];
                const slice = (weights[i] / totalWeight) * usableSpan;
                const start = cursor;
                const end = cursor + slice * 0.92;
                lineBounds.set(idx, { start, end: Math.max(start + 0.25, end), energyLevel: 0.55 });
                cursor += slice;
            }
        }
        else {
            let prevPos = -1;
            let prevTime = Math.min(1.0, safeDuration * 0.02);
            for (const pos of speakableLineIndices) {
                if (lineBounds.has(pos)) {
                    if (prevPos !== -1) {
                        const unanchored = speakableLineIndices.filter((i) => i > prevPos && i < pos);
                        if (unanchored.length > 0) {
                            const targetStart = lineBounds.get(pos).start;
                            const span = Math.max(0.2 * unanchored.length, targetStart - prevTime);
                            const weights = unanchored.map((i) => Math.max(1, parsedLines[i].tokens.filter((t) => t.isSpeakable).length));
                            const totalW = weights.reduce((a, b) => a + b, 0) || 1;
                            let cursor = prevTime;
                            for (let j = 0; j < unanchored.length; j += 1) {
                                const uIdx = unanchored[j];
                                const slice = (weights[j] / totalW) * span;
                                lineBounds.set(uIdx, {
                                    start: cursor,
                                    end: Math.max(cursor + 0.2, cursor + slice * 0.9),
                                    energyLevel: 0.5,
                                });
                                cursor += slice;
                            }
                        }
                    }
                    else {
                        // Leading unanchored lines before first anchor
                        const leading = speakableLineIndices.filter((i) => i < pos);
                        if (leading.length > 0) {
                            const targetStart = lineBounds.get(pos).start;
                            const span = Math.max(0.2 * leading.length, targetStart - 0.3);
                            let cursor = Math.max(0, targetStart - span);
                            const step = span / leading.length;
                            for (const lIdx of leading) {
                                lineBounds.set(lIdx, {
                                    start: cursor,
                                    end: Math.max(cursor + 0.2, cursor + step * 0.9),
                                    energyLevel: 0.45,
                                });
                                cursor += step;
                            }
                        }
                    }
                    prevPos = pos;
                    prevTime = lineBounds.get(pos).end;
                }
            }
            // Trailing unanchored lines after last anchor
            const trailing = speakableLineIndices.filter((i) => i > prevPos);
            if (trailing.length > 0) {
                const span = Math.max(0.3 * trailing.length, safeDuration - prevTime - 0.5);
                const step = span / trailing.length;
                let cursor = prevTime + 0.1;
                for (const tIdx of trailing) {
                    const start = Math.min(cursor, safeDuration - 0.2);
                    const end = Math.min(safeDuration, start + step * 0.9);
                    lineBounds.set(tIdx, {
                        start,
                        end: Math.max(start + 0.15, end),
                        energyLevel: 0.5,
                    });
                    cursor += step;
                }
            }
        }
    }
    let runningTimestamp = 0;
    return parsedLines.map((parsed, idx) => {
        if (parsed.isBlank || parsed.isDirective || !lineBounds.has(idx)) {
            return {
                lineIndex: parsed.lineIndex,
                rawText: parsed.rawText,
                originalText: parsed.originalText,
                translation: parsed.translation,
                lineBreak: parsed.lineBreak,
                isBlank: parsed.isBlank,
                isDirective: parsed.isDirective,
                sectionHint: parsed.sectionHint,
                start: Number(runningTimestamp.toFixed(3)),
                end: Number(runningTimestamp.toFixed(3)),
                energyLevel: 0.2,
                tokens: parsed.tokens.map((t) => ({
                    ...t,
                    start: Number(runningTimestamp.toFixed(3)),
                    end: Number(runningTimestamp.toFixed(3)),
                })),
            };
        }
        const bounds = lineBounds.get(idx);
        const ai = aiByIndex.get(parsed.lineIndex);
        const start = Math.max(runningTimestamp, bounds.start);
        const end = Math.max(start + 0.25, Math.min(safeDuration, bounds.end));
        runningTimestamp = end;
        const alignedTokens = alignLineTokens(parsed.tokens, ai?.tokens, start, end);
        return {
            lineIndex: parsed.lineIndex,
            rawText: parsed.rawText,
            originalText: parsed.originalText,
            translation: parsed.translation,
            lineBreak: parsed.lineBreak,
            isBlank: false,
            isDirective: false,
            sectionHint: parsed.sectionHint,
            start: Number(start.toFixed(3)),
            end: Number(end.toFixed(3)),
            energyLevel: bounds.energyLevel,
            tokens: alignedTokens,
        };
    });
}
/**
 * Computes active line, active word/character token, and exact [0, 1] sweep progress
 * at a given playback timestamp (including user timingOffset).
 */
export function getActiveLyricState(lines, currentTime, timingOffset = 0) {
    const t = currentTime - timingOffset;
    const spokenLines = lines.filter((l) => !l.isBlank && !l.isDirective && l.tokens.some((tok) => tok.isSpeakable));
    if (spokenLines.length === 0) {
        return {
            activeLineIndex: null,
            prevLineIndex: null,
            nextLineIndex: null,
            activeTokenIndex: null,
            tokenProgress: 0,
            lineProgress: 0,
            isInstrumentalGap: true,
            gapProgress: 0,
            nextEntryIn: 0,
        };
    }
    // Before first vocal line
    if (t < spokenLines[0].start) {
        const gap = spokenLines[0].start - t;
        return {
            activeLineIndex: null,
            prevLineIndex: null,
            nextLineIndex: spokenLines[0].lineIndex,
            activeTokenIndex: null,
            tokenProgress: 0,
            lineProgress: 0,
            isInstrumentalGap: gap > 0.05,
            gapProgress: clamp(t / Math.max(0.1, spokenLines[0].start), 0, 1),
            nextEntryIn: Math.max(0, gap),
        };
    }
    for (let i = 0; i < spokenLines.length; i += 1) {
        const line = spokenLines[i];
        const nextLine = i + 1 < spokenLines.length ? spokenLines[i + 1] : null;
        const prevLine = i > 0 ? spokenLines[i - 1] : null;
        // Grace linger of 0.35s after line end unless next line already started
        const lingerEnd = nextLine ? Math.min(line.end + 0.35, nextLine.start) : line.end + 0.6;
        if (t >= line.start && t <= lingerEnd) {
            const lineSpan = Math.max(0.05, line.end - line.start);
            const lineProgress = clamp((t - line.start) / lineSpan, 0, 1);
            let activeTokenIndex = null;
            let tokenProgress = 0;
            for (let k = 0; k < line.tokens.length; k += 1) {
                const tok = line.tokens[k];
                if (!tok.isSpeakable)
                    continue;
                if (t >= tok.start && t <= tok.end) {
                    activeTokenIndex = tok.tokenIndex;
                    tokenProgress = clamp((t - tok.start) / Math.max(0.02, tok.end - tok.start), 0, 1);
                    break;
                }
                if (t > tok.end) {
                    activeTokenIndex = tok.tokenIndex;
                    tokenProgress = 1;
                }
            }
            return {
                activeLineIndex: line.lineIndex,
                prevLineIndex: prevLine ? prevLine.lineIndex : null,
                nextLineIndex: nextLine ? nextLine.lineIndex : null,
                activeTokenIndex,
                tokenProgress,
                lineProgress,
                isInstrumentalGap: false,
                gapProgress: 0,
                nextEntryIn: nextLine ? Math.max(0, nextLine.start - t) : 0,
            };
        }
        // Between this line and the next line
        if (nextLine && t > lingerEnd && t < nextLine.start) {
            const gapTotal = nextLine.start - line.end;
            const isLongGap = gapTotal > 3.5;
            return {
                activeLineIndex: isLongGap ? null : line.lineIndex,
                prevLineIndex: line.lineIndex,
                nextLineIndex: nextLine.lineIndex,
                activeTokenIndex: isLongGap ? null : line.tokens[line.tokens.length - 1]?.tokenIndex ?? null,
                tokenProgress: 1,
                lineProgress: 1,
                isInstrumentalGap: isLongGap,
                gapProgress: clamp((t - line.end) / Math.max(0.1, gapTotal), 0, 1),
                nextEntryIn: Math.max(0, nextLine.start - t),
            };
        }
    }
    // Outro after last line
    const lastLine = spokenLines[spokenLines.length - 1];
    return {
        activeLineIndex: null,
        prevLineIndex: lastLine.lineIndex,
        nextLineIndex: null,
        activeTokenIndex: null,
        tokenProgress: 1,
        lineProgress: 1,
        isInstrumentalGap: true,
        gapProgress: 1,
        nextEntryIn: 0,
    };
}
/**
 * Updates a single line's start/end timestamps while re-interpolating its tokens
 * proportionally and keeping lyric text 100% untouched.
 */
export function updateLineTiming(lines, lineIndex, newStart, newEnd, duration) {
    const safeStart = clamp(newStart, 0, Math.max(0, duration - 0.15));
    const safeEnd = clamp(Math.max(safeStart + 0.15, newEnd), safeStart + 0.15, duration);
    return lines.map((line) => {
        if (line.lineIndex !== lineIndex)
            return line;
        const oldSpan = Math.max(0.05, line.end - line.start);
        const newSpan = safeEnd - safeStart;
        const scaledTokens = line.tokens.map((tok) => {
            const relStart = (tok.start - line.start) / oldSpan;
            const relEnd = (tok.end - line.start) / oldSpan;
            return {
                ...tok,
                start: Number((safeStart + clamp(relStart, 0, 1) * newSpan).toFixed(3)),
                end: Number((safeStart + clamp(relEnd, 0, 1) * newSpan).toFixed(3)),
            };
        });
        return {
            ...line,
            start: Number(safeStart.toFixed(3)),
            end: Number(safeEnd.toFixed(3)),
            tokens: scaledTokens,
        };
    });
}
