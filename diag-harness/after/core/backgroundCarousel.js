export const MIN_CAROUSEL_INTERVAL_SEC = 1;
export const MAX_CAROUSEL_INTERVAL_SEC = 5;
export const DEFAULT_CAROUSEL_INTERVAL_SEC = 3;
export const CAROUSEL_TRANSITION_TYPES = [
    'crossfade',
    'slide_left',
    'push_zoom',
    'center_split',
];
export function clampCarouselInterval(intervalSec) {
    if (typeof intervalSec !== 'number' || !Number.isFinite(intervalSec)) {
        return DEFAULT_CAROUSEL_INTERVAL_SEC;
    }
    const clamped = Math.max(MIN_CAROUSEL_INTERVAL_SEC, Math.min(MAX_CAROUSEL_INTERVAL_SEC, intervalSec));
    return Math.round(clamped * 10) / 10;
}
export function normalizeBackgroundImages(customBackground) {
    if (!customBackground || customBackground.type !== 'image') {
        return [];
    }
    if (Array.isArray(customBackground.images) && customBackground.images.length > 0) {
        const valid = customBackground.images.filter((item) => Boolean(item && typeof item.dataUrl === 'string' && item.dataUrl.length > 0));
        if (valid.length > 0)
            return valid;
    }
    if (typeof customBackground.imageDataUrl === 'string' && customBackground.imageDataUrl.length > 0) {
        return [
            {
                id: 'legacy-0',
                dataUrl: customBackground.imageDataUrl,
                fileName: customBackground.fileName,
            },
        ];
    }
    return [];
}
export function easeInOutCubic(t) {
    const x = Math.max(0, Math.min(1, t));
    return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}
function hashSeedAndCycle(seed, cycleIndex) {
    let h = (Math.trunc(seed) ^ Math.imul(cycleIndex + 1, 0x9e3779b1)) >>> 0;
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b) >>> 0;
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35) >>> 0;
    h ^= h >>> 16;
    return h >>> 0;
}
/**
 * Deterministically selects a transition type for the given cycle index and seed,
 * ensuring consecutive transitions never repeat the exact same effect.
 */
export function pickCarouselTransition(seed, cycleIndex) {
    const types = CAROUSEL_TRANSITION_TYPES;
    const count = types.length;
    const safeSeed = Number.isFinite(seed) ? Math.trunc(seed) : 1;
    const safeCycle = Math.max(0, Math.trunc(cycleIndex));
    let chosenIdx = hashSeedAndCycle(safeSeed, 0) % count;
    for (let i = 1; i <= safeCycle; i += 1) {
        const stepOffset = 1 + (hashSeedAndCycle(safeSeed, i) % (count - 1));
        chosenIdx = (chosenIdx + stepOffset) % count;
    }
    return types[chosenIdx];
}
export function getCarouselTransitionDuration(intervalSec) {
    const safeInterval = clampCarouselInterval(intervalSec);
    return Math.min(0.75, Math.max(0.38, safeInterval * 0.42));
}
export function getCarouselSlideState(params) {
    const count = Math.max(0, Math.trunc(params.imageCount));
    const seed = params.transitionSeed ?? 1;
    if (count <= 1) {
        return {
            currentIndex: 0,
            nextIndex: 0,
            isTransitioning: false,
            rawProgress: 0,
            easedProgress: 0,
            transitionType: 'crossfade',
            cycleIndex: 0,
        };
    }
    const interval = clampCarouselInterval(params.intervalSec);
    const transitionDuration = getCarouselTransitionDuration(interval);
    const safeTime = Math.max(0, Number.isFinite(params.currentTime) ? params.currentTime : 0);
    const cycleIndex = Math.floor(safeTime / interval);
    const localTime = safeTime - cycleIndex * interval;
    const currentIndex = cycleIndex % count;
    const nextIndex = (currentIndex + 1) % count;
    const transitionStart = interval - transitionDuration;
    const transitionType = pickCarouselTransition(seed, cycleIndex);
    if (localTime < transitionStart) {
        return {
            currentIndex,
            nextIndex,
            isTransitioning: false,
            rawProgress: 0,
            easedProgress: 0,
            transitionType,
            cycleIndex,
        };
    }
    const rawProgress = Math.max(0, Math.min(1, (localTime - transitionStart) / transitionDuration));
    return {
        currentIndex,
        nextIndex,
        isTransitioning: true,
        rawProgress,
        easedProgress: easeInOutCubic(rawProgress),
        transitionType,
        cycleIndex,
    };
}
