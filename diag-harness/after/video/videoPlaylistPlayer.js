/**
 * 视频背景播放列表的实时播放器（预览、分享页、实时录制导出共用）。
 *
 * 只开两个 <video>：一个播当前这一条，一个预载下一条并停在开头；到了切换点预载好的那个直接转正
 * （硬切，不重新加载），腾出来的槽再去预载再下一条。列表有多少条都只有这两个解码器在工作。
 * 歌曲音频是唯一的时钟：每次 `sync(歌曲时间)` 由 `mapSongTimeToVideoPlaylist` 算出该播第几条第几秒，
 * 所以播放、暂停、拖动到任意时刻走的是同一条路。画面本身不直接显示，只作为 Canvas 的图像来源
 * （`frames()` 交给 `renderLyricVideoFrame` 的 `backgroundVideoFrames`）。
 */
import { getLoopedTimeDrift, getVideoSeekLead, mapSongTimeToVideoTime, planVideoFollow, updateVideoSeekCost, VIDEO_RESYNC_THRESHOLD_SEC, } from '../core/backgroundVideo.js';
import { getNextVideoPlaylistIndex, mapSongTimeToVideoPlaylist, planVideoPlaylistSlots, } from '../core/backgroundVideoPlaylist.js';
/** seek 期间顶着的那一帧的长边上限（像素），与导出分辨率 1280×720 / 720×1280 对应 */
const STILL_LONG_SIDE = 1280;
/** 不显示，但留在文档里（部分浏览器只给文档里的 <video> 解码画面） */
const HIDDEN_STYLE = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
export class VideoPlaylistPlayer {
    options;
    slots;
    items = [];
    durations = [];
    muted = false;
    activeSlot = 0;
    activeIndex = -1;
    standbyIndex = -1;
    frameList = [];
    disposed = false;
    listeners = [];
    constructor(options = {}) {
        this.options = options;
        this.slots = [this.createSlot(0), this.createSlot(1)];
    }
    createSlot(index) {
        const el = document.createElement('video');
        el.muted = true;
        el.playsInline = true;
        el.preload = 'auto';
        el.tabIndex = -1;
        el.setAttribute('aria-hidden', 'true');
        el.dataset.testid = 'background-video-source';
        el.dataset.slot = String(index);
        el.style.cssText = HIDDEN_STYLE;
        const slot = {
            el,
            key: null,
            forcedMute: false,
            failed: false,
            seekStartedAt: null,
            seekCost: 0,
            holding: false,
            still: null,
            stillValid: false,
        };
        const onReady = () => {
            if (!this.disposed)
                this.options.onFrameReady?.();
        };
        const onError = () => {
            if (slot.key !== null)
                slot.failed = true;
        };
        const onSeeked = () => {
            if (slot.seekStartedAt !== null && !el.seeking) {
                slot.seekCost = updateVideoSeekCost(slot.seekCost, (this.now() - slot.seekStartedAt) / 1000);
                slot.seekStartedAt = null;
            }
            onReady();
        };
        el.addEventListener('loadeddata', onReady);
        el.addEventListener('seeked', onSeeked);
        el.addEventListener('error', onError);
        this.listeners.push(() => {
            el.removeEventListener('loadeddata', onReady);
            el.removeEventListener('seeked', onSeeked);
            el.removeEventListener('error', onError);
        });
        this.options.host?.appendChild(el);
        return slot;
    }
    now() {
        return performance.now();
    }
    /** 把 <video> 正显示的那一帧存下来，seek 期间代替它出画面。取不到时保留上一次的。 */
    keepStill(slot) {
        const { el } = slot;
        if (el.readyState < 2 || !(el.videoWidth > 0) || !(el.videoHeight > 0))
            return;
        try {
            const canvas = slot.still ?? document.createElement('canvas');
            const scale = Math.min(1, STILL_LONG_SIDE / Math.max(el.videoWidth, el.videoHeight));
            const width = Math.max(2, Math.round(el.videoWidth * scale));
            const height = Math.max(2, Math.round(el.videoHeight * scale));
            if (canvas.width !== width)
                canvas.width = width;
            if (canvas.height !== height)
                canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx)
                return;
            ctx.drawImage(el, 0, 0, width, height);
            slot.still = canvas;
            slot.stillValid = true;
        }
        catch {
            // 取不到就算了：seek 期间退回首帧小图
        }
    }
    seek(slot, time) {
        this.keepStill(slot);
        try {
            slot.el.currentTime = time;
            slot.seekStartedAt = this.now();
            slot.holding = false;
        }
        catch {
            // 还不能 seek：下一帧再试
        }
    }
    /**
     * 列表（顺序、文件、时长、音量）变了就调用，随后调用一次 `sync`。没变的槽不会重新加载；
     * 只改了音量时不打断正在播的画面。
     */
    setItems(items) {
        const sameTimeline = items.length === this.items.length &&
            items.every((item, i) => item.key === this.items[i].key && item.url === this.items[i].url && item.duration === this.items[i].duration);
        this.items = items.map((item) => ({ ...item }));
        if (sameTimeline) {
            this.applyVolume();
            return;
        }
        this.durations = this.items.map((item) => item.duration);
        this.frameList = this.items.map(() => null);
        this.activeIndex = -1;
        this.standbyIndex = -1;
        // 文件换了地址（同一个 key 不会，但保险起见）：让槽按新列表重新对账
        for (const slot of this.slots) {
            if (slot.key !== null && !this.items.some((item) => item.key === slot.key))
                this.load(slot, null);
        }
    }
    /** 播放器的静音按钮（实时录制导出时原音已提前混进音轨，这里恒为静音） */
    setMuted(muted) {
        this.muted = muted;
        this.applyVolume();
    }
    load(slot, key) {
        slot.key = key;
        slot.forcedMute = false;
        slot.failed = false;
        slot.seekStartedAt = null;
        slot.seekCost = 0;
        slot.holding = false;
        slot.stillValid = false;
        const url = key === null ? null : (this.items.find((item) => item.key === key)?.url ?? null);
        const el = slot.el;
        try {
            el.pause();
        }
        catch {
            // ignore
        }
        el.loop = false;
        el.playbackRate = 1;
        if (url) {
            el.dataset.videoKey = key ?? '';
            el.src = url;
        }
        else {
            delete el.dataset.videoKey;
            el.removeAttribute('src');
            el.load();
        }
    }
    applyVolume() {
        const active = this.slots[this.activeSlot];
        const gain = this.items[this.activeIndex]?.gain ?? 0;
        active.el.volume = Math.max(0, Math.min(1, gain));
        active.el.muted = this.muted || gain <= 0 || active.forcedMute;
        const standby = this.slots[this.activeSlot === 0 ? 1 : 0];
        standby.el.muted = true;
    }
    /** 起播。有声播放被浏览器拦下时改为静音播放：画面不能停，原音在下一次点击播放时恢复。 */
    play(slot) {
        const el = slot.el;
        const attempt = el.play();
        if (!attempt)
            return;
        attempt.catch(() => {
            if (this.disposed || el.muted)
                return;
            slot.forcedMute = true;
            el.muted = true;
            el.play().catch(() => { });
        });
    }
    /**
     * 让画面对上歌曲时间。
     * - playing：歌曲在播 → 当前这一条跟着播；否则停在该显示的那一帧上。
     * - force：停着时精确对到那一帧（拖进度条 / 暂停）。歌曲在播时怎么追由 `planVideoFollow` 决定，与 force 无关。
     * - userGesture：这次调用来自用户的点击（播放按钮）：之前被浏览器临时静音的原音在这里恢复。
     */
    sync(songTime, mode) {
        if (this.disposed)
            return;
        const pos = mapSongTimeToVideoPlaylist(songTime, this.durations);
        if (!pos) {
            for (const slot of this.slots)
                if (slot.key !== null)
                    this.load(slot, null);
            this.activeIndex = -1;
            this.standbyIndex = -1;
            return;
        }
        const nextIndex = getNextVideoPlaylistIndex(pos.index, this.durations);
        const plan = planVideoPlaylistSlots([this.slots[0].key, this.slots[1].key], this.items[pos.index]?.key ?? null, nextIndex === null ? null : (this.items[nextIndex]?.key ?? null));
        for (const i of [0, 1]) {
            if (this.slots[i].key !== plan.keys[i])
                this.load(this.slots[i], plan.keys[i]);
        }
        const switched = this.activeSlot !== plan.active || this.activeIndex !== pos.index;
        this.activeSlot = plan.active;
        this.activeIndex = pos.index;
        const active = this.slots[plan.active];
        const standby = this.slots[plan.active === 0 ? 1 : 0];
        this.standbyIndex = standby.key !== null && nextIndex !== null ? nextIndex : -1;
        if (mode.userGesture)
            active.forcedMute = false;
        // 预载的那一条：静音、暂停、停在开头，等着转正
        const idle = standby.el;
        if (!idle.paused)
            idle.pause();
        idle.loop = false;
        if (idle.playbackRate !== 1)
            idle.playbackRate = 1;
        if (standby.key !== null && idle.readyState >= 1 && !idle.seeking && idle.currentTime > 0.05) {
            try {
                idle.currentTime = 0;
            }
            catch {
                // 还不能 seek：下一次再试
            }
        }
        const el = active.el;
        // 列表里只有这一条能播：让浏览器自己循环（无缝回到开头），与单条视频时完全相同
        const single = nextIndex === null;
        if (el.loop !== single)
            el.loop = single;
        this.applyVolume();
        if (active.key === null)
            return;
        const force = Boolean(mode.force) || switched;
        if (el.currentSrc && el.readyState >= 1 && !el.seeking) {
            const elementDuration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
            let expected;
            let drift;
            /** 歌曲再走 lead 秒时该显示的位置 */
            let ahead;
            if (single) {
                // 循环点以浏览器实际读到的时长为准（<video loop> 就是在那里回到开头的），读不到时用项目里记录的时长
                const loopLength = elementDuration || this.durations[pos.index] || 0;
                if (loopLength <= 0)
                    return;
                expected = mapSongTimeToVideoTime(songTime, loopLength);
                drift = getLoopedTimeDrift(el.currentTime, expected, loopLength);
                ahead = (lead) => mapSongTimeToVideoTime(songTime + lead, loopLength);
            }
            else {
                // 多条：时间线用项目里记录的各条时长（三处一致）；这一条实际略短时停在它的最后一帧上等切换
                const last = elementDuration ? Math.max(0, elementDuration - 0.02) : Number.POSITIVE_INFINITY;
                expected = Math.min(pos.videoTime, last);
                drift = el.currentTime - expected;
                ahead = (lead) => Math.min(pos.videoTime + lead, last);
            }
            let rate = 1;
            if (!mode.playing) {
                // 停着：精确停在该显示的那一帧上
                active.holding = false;
                if (Math.abs(el.currentTime - expected) > (force ? 0.04 : VIDEO_RESYNC_THRESHOLD_SEC))
                    this.seek(active, expected);
            }
            else {
                const action = planVideoFollow(drift, active.seekCost, active.holding);
                active.holding = action.type === 'hold';
                if (action.type === 'seek')
                    this.seek(active, ahead(getVideoSeekLead(active.seekCost)));
                else if (action.type === 'play')
                    rate = action.rate;
            }
            if (Math.abs(el.playbackRate - rate) > 0.004)
                el.playbackRate = rate;
        }
        if (mode.playing && !active.holding) {
            // 已经播到这一条的结尾（多条时不循环）：停在最后一帧，不要从头再来
            if (el.paused && !(el.ended && !single))
                this.play(active);
        }
        else if (!el.paused) {
            el.pause();
        }
    }
    /** 停下所有槽（歌曲暂停 / 录制结束）。 */
    pause() {
        for (const slot of this.slots) {
            try {
                slot.el.pause();
            }
            catch {
                // ignore
            }
        }
    }
    /**
     * 各条此刻的画面，下标 = 列表里的序号：只有当前这一条和预载的下一条有值，其余为 null。
     * 返回的是同一个数组（逐帧调用不产生垃圾），不要改它。
     */
    frames() {
        const list = this.frameList;
        for (let i = 0; i < list.length; i += 1)
            list[i] = null;
        const active = this.slots[this.activeSlot];
        const standby = this.slots[this.activeSlot === 0 ? 1 : 0];
        if (this.standbyIndex >= 0 && this.standbyIndex < list.length && standby.key !== null) {
            list[this.standbyIndex] = standby.el;
        }
        if (this.activeIndex >= 0 && this.activeIndex < list.length && active.key !== null) {
            // seek 期间 <video> 没有可画的帧：继续显示 seek 之前的那一帧，不闪回首帧小图
            const drawable = active.el.readyState >= 2 && active.el.videoWidth > 0;
            list[this.activeIndex] = !drawable && active.stillValid && active.still ? active.still : active.el;
        }
        return list;
    }
    /** 当前这一条的 <video>（没有可播的文件时为 null）。 */
    activeElement() {
        const active = this.slots[this.activeSlot];
        return active.key !== null ? active.el : null;
    }
    /**
     * 等当前这一条解出画面（实时录制开始前用）。文件失效 / 浏览器解不了 / 超时都算失败。
     */
    whenActiveReady(timeoutMs) {
        return new Promise((resolve, reject) => {
            const startedAt = Date.now();
            const check = () => {
                if (this.disposed)
                    return reject(new Error('disposed'));
                const active = this.slots[this.activeSlot];
                if (active.key !== null && active.el.readyState >= 2 && active.el.videoWidth > 0)
                    return resolve();
                if (active.key === null || active.failed || Date.now() - startedAt > timeoutMs) {
                    return reject(new Error('background video not ready'));
                }
                window.setTimeout(check, 50);
            };
            check();
        });
    }
    dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        for (const off of this.listeners)
            off();
        for (const slot of this.slots) {
            const el = slot.el;
            try {
                el.pause();
            }
            catch {
                // ignore
            }
            el.removeAttribute('src');
            el.load();
            el.remove();
            slot.key = null;
            slot.still = null;
            slot.stillValid = false;
        }
        this.items = [];
        this.durations = [];
        this.frameList = [];
    }
}
