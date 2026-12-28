const MAX_MICRO_SHRINK_OVERFLOW_RATIO = 1.12;
const MIN_MICRO_SHRINK_SCALE = 0.85;
const MIN_LAST_ROW_WIDTH_RATIO = 0.35;
const CLAUSE_END_PUNCT_RE = /[,.;:?!—–…，。、；：？！]\s*$/;
// Words that tightly bind to the following word and should avoid sitting stranded at line end
const DANGLING_NEXT_BINDING_WORDS = new Set([
    'a',
    'an',
    'the',
    'my',
    'your',
    'his',
    'her',
    'its',
    'our',
    'their',
    'this',
    'that',
    'these',
    'those',
    'to',
    'of',
    'in',
    'on',
    'at',
    'by',
    'for',
    'from',
    'with',
    'into',
    'onto',
    'upon',
    'past',
    'near',
    'over',
    'under',
    'through',
    'against',
    'beside',
    'around',
]);
const CONJUNCTION_BREAK_WORDS = new Set(['and', 'or', 'but', 'nor', 'yet', 'so']);
const CJK_TRAILING_PARTICLES = new Set(['的', '了', '着', '过', '在', '把', '被', '让', '向', '往']);
function measureTokenMetrics(tokens, fontSize, measureText) {
    return tokens.map((token) => {
        const leadingWidth = token.leadingText ? measureText(token.leadingText, fontSize) : 0;
        const sungWidth = token.sungText ? measureText(token.sungText, fontSize) : 0;
        const fullWidth = measureText(token.raw, fontSize);
        const trimmedRaw = token.raw.replace(/[ \t]+$/, '');
        const trailingSpaceWidth = trimmedRaw.length < token.raw.length
            ? Math.max(0, fullWidth - measureText(trimmedRaw, fontSize))
            : 0;
        return {
            token,
            fullWidth,
            leadingWidth,
            sungWidth,
            trailingSpaceWidth,
        };
    });
}
function getSliceVisibleWidth(metrics, start, end) {
    let sum = 0;
    for (let k = start; k <= end; k += 1) {
        sum += metrics[k].fullWidth;
    }
    return Math.max(0, sum - metrics[end].trailingSpaceWidth);
}
function getBreakQualityAdjustment(token) {
    // Strong preference to break right after clause/sentence punctuation
    if (CLAUSE_END_PUNCT_RE.test(token.raw)) {
        return -0.38;
    }
    const sung = token.sungText.trim();
    const lower = sung.toLowerCase();
    // Avoid stranding articles, possessives, prepositions, or infinitive 'to' at row end
    if (DANGLING_NEXT_BINDING_WORDS.has(lower)) {
        return 0.34;
    }
    if (CONJUNCTION_BREAK_WORDS.has(lower)) {
        return 0.14;
    }
    if (CJK_TRAILING_PARTICLES.has(sung)) {
        return 0.12;
    }
    return 0;
}
function buildWrappedLine(metrics, start, end) {
    const slice = metrics.slice(start, end + 1);
    return {
        tokens: slice.map((m) => m.token),
        totalWidth: getSliceVisibleWidth(metrics, start, end),
        tokenMetrics: slice,
    };
}
/**
 * Global optimal dynamic-programming line breaker.
 * Minimizes raggedness against the ideal balanced row width while enforcing:
 * - Hard rule: no 1-word (1-token) orphan on the final row when total tokens > 2
 * - Strong constraint: final row width >= 35% of maxWidth when feasible
 * - Break quality: prefer breaking after punctuation and phrase boundaries,
 *   avoiding stranded articles/prepositions at row ends.
 */
export function layoutTokensIntoRowsBalanced(tokens, maxWidth, fontSize, measureText) {
    if (tokens.length === 0)
        return [];
    const metrics = measureTokenMetrics(tokens, fontSize, measureText);
    const n = metrics.length;
    const safeMaxW = Math.max(24, maxWidth);
    const singleRowWidth = getSliceVisibleWidth(metrics, 0, n - 1);
    if (singleRowWidth <= safeMaxW || n <= 1) {
        return [buildWrappedLine(metrics, 0, n - 1)];
    }
    // Prefix sums of fullWidth for O(1) slice width lookups
    const prefixFull = new Float64Array(n + 1);
    for (let i = 0; i < n; i += 1) {
        prefixFull[i + 1] = prefixFull[i] + metrics[i].fullWidth;
    }
    const rowWidth = (i, j) => Math.max(0, prefixFull[j + 1] - prefixFull[i] - metrics[j].trailingSpaceWidth);
    // Determine greedy minimum row count as baseline target for balanced ideal width
    let minGreedyRows = 1;
    let curStart = 0;
    for (let i = 0; i < n; i += 1) {
        if (i > curStart && rowWidth(curStart, i) > safeMaxW) {
            minGreedyRows += 1;
            curStart = i;
        }
    }
    const solveForTargetRows = (targetRowCount, allowFallbackViolations) => {
        const idealW = Math.min(safeMaxW, singleRowWidth / Math.max(1, targetRowCount));
        const dp = new Float64Array(n + 1).fill(Infinity);
        const nextIdx = new Int32Array(n + 1).fill(-1);
        dp[n] = 0;
        for (let i = n - 1; i >= 0; i -= 1) {
            for (let j = i; j < n; j += 1) {
                const w = rowWidth(i, j);
                if (w > safeMaxW && j > i) {
                    break;
                }
                const isLastRow = j === n - 1;
                const rowTokenCount = j - i + 1;
                let penalty = 0;
                if (isLastRow && n > 2 && rowTokenCount === 1) {
                    if (!allowFallbackViolations)
                        continue;
                    penalty += 1_000_000;
                }
                if (isLastRow && n > 2 && w < safeMaxW * MIN_LAST_ROW_WIDTH_RATIO) {
                    penalty += allowFallbackViolations ? 10_000 : 5_000;
                }
                const diffRatio = (w - idealW) / safeMaxW;
                const overflowPenalty = w > safeMaxW ? 100_000 : 0;
                const lineCountCost = 0.72;
                const raggedCost = diffRatio * diffRatio * 2.4;
                const breakAdj = isLastRow ? 0 : getBreakQualityAdjustment(metrics[j].token);
                const stepCost = Math.max(0.05, lineCountCost + raggedCost + breakAdj) + penalty + overflowPenalty;
                const candidate = stepCost + dp[j + 1];
                if (candidate < dp[i]) {
                    dp[i] = candidate;
                    nextIdx[i] = j + 1;
                }
            }
        }
        if (!Number.isFinite(dp[0]))
            return null;
        const breaks = [];
        let cursor = 0;
        while (cursor < n && nextIdx[cursor] > cursor) {
            breaks.push(nextIdx[cursor]);
            cursor = nextIdx[cursor];
        }
        if (cursor < n)
            return null;
        return { cost: dp[0], breaks };
    };
    // Try strict non-orphan solution at minGreedyRows and minGreedyRows + 1, else fallback
    const candidates = [
        solveForTargetRows(minGreedyRows, false),
        solveForTargetRows(minGreedyRows + 1, false),
    ].filter((c) => c !== null);
    let best = candidates.length > 0
        ? candidates.reduce((a, b) => (a.cost <= b.cost ? a : b))
        : solveForTargetRows(minGreedyRows, true);
    if (!best) {
        // Ultimate single-token fallback if individual token widths exceed maxWidth
        return metrics.map((_, idx) => buildWrappedLine(metrics, idx, idx));
    }
    const rows = [];
    let start = 0;
    for (const endExclusive of best.breaks) {
        rows.push(buildWrappedLine(metrics, start, endExclusive - 1));
        start = endExclusive;
    }
    return rows;
}
/**
 * Computes optimal font size (with up to 15% micro-shrink when single-line overflow <= 12%)
 * and balanced visual rows for a lyric line block.
 */
export function layoutLyricBlock(params) {
    const { tokens, maxWidth, baseFontSize, lineHeightMultiplier, measureText } = params;
    const safeMaxW = Math.max(24, maxWidth);
    const safeBaseSize = Math.max(8, Math.round(baseFontSize));
    if (tokens.length === 0) {
        const rowHeight = safeBaseSize * lineHeightMultiplier;
        return {
            fontSize: safeBaseSize,
            fontScaleFactor: 1,
            rows: [],
            rowHeight,
            totalHeight: 0,
        };
    }
    const baseMetrics = measureTokenMetrics(tokens, safeBaseSize, measureText);
    const singleWidth = getSliceVisibleWidth(baseMetrics, 0, baseMetrics.length - 1);
    if (singleWidth <= safeMaxW) {
        const rowHeight = safeBaseSize * lineHeightMultiplier;
        return {
            fontSize: safeBaseSize,
            fontScaleFactor: 1,
            rows: [buildWrappedLine(baseMetrics, 0, baseMetrics.length - 1)],
            rowHeight,
            totalHeight: rowHeight,
        };
    }
    // Micro-shrink first when single line overflows maxWidth by <= 12%
    if (singleWidth <= safeMaxW * MAX_MICRO_SHRINK_OVERFLOW_RATIO) {
        const minFontSize = Math.max(8, Math.round(safeBaseSize * MIN_MICRO_SHRINK_SCALE));
        const idealScaled = Math.floor(safeBaseSize * (safeMaxW / singleWidth) * 0.995);
        let candidateSize = Math.max(minFontSize, Math.min(safeBaseSize, idealScaled));
        while (candidateSize >= minFontSize) {
            const shrunkMetrics = measureTokenMetrics(tokens, candidateSize, measureText);
            const shrunkWidth = getSliceVisibleWidth(shrunkMetrics, 0, shrunkMetrics.length - 1);
            if (shrunkWidth <= safeMaxW) {
                const rowHeight = candidateSize * lineHeightMultiplier;
                return {
                    fontSize: candidateSize,
                    fontScaleFactor: candidateSize / safeBaseSize,
                    rows: [buildWrappedLine(shrunkMetrics, 0, shrunkMetrics.length - 1)],
                    rowHeight,
                    totalHeight: rowHeight,
                };
            }
            candidateSize -= 1;
        }
    }
    // Balanced multi-row DP layout at nominal baseFontSize
    const rows = layoutTokensIntoRowsBalanced(tokens, safeMaxW, safeBaseSize, measureText);
    const rowHeight = safeBaseSize * lineHeightMultiplier;
    return {
        fontSize: safeBaseSize,
        fontScaleFactor: 1,
        rows,
        rowHeight,
        totalHeight: rows.length * rowHeight,
    };
}
