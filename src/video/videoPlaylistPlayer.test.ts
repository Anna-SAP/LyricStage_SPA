/**
 * 播放列表播放器跟着歌曲走：用一个会“花时间 seek”的假 <video> 推演，重点是 seek 比对时阈值还慢的文件
 * （关键帧稀疏、没有索引的录屏 WebM）。以前这种文件会一直 seek、一帧也画不出来，预览停在首帧小图。
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { VideoPlaylistPlayer } from './videoPlaylistPlayer';

/** 假时钟（毫秒）：<video>、歌曲、播放器的计时都用它 */
let clock = 0;

class FakeVideo {
  muted = false;
  volume = 1;
  playsInline = false;
  preload = '';
  tabIndex = 0;
  loop = false;
  paused = true;
  seeking = false;
  readyState = 0;
  videoWidth = 1920;
  videoHeight = 1080;
  currentSrc = '';
  playbackRate = 1;
  dataset: Record<string, string> = {};
  style = { cssText: '' };
  /** 发起过的每一次 seek 的目标 */
  seeks: number[] = [];
  private time = 0;
  private seekEndsAt = 0;
  private listeners = new Map<string, Set<() => void>>();

  constructor(
    public duration: number,
    private readonly seekCostMs: number,
  ) {}

  get ended() {
    return !this.loop && this.time >= this.duration;
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(value: number) {
    this.time = Math.max(0, Math.min(this.duration, value));
    this.seeks.push(this.time);
    this.seeking = true;
    this.readyState = 1;
    this.seekEndsAt = clock + this.seekCostMs;
  }
  set src(value: string) {
    this.currentSrc = value;
    this.time = 0;
    this.seeking = false;
    this.readyState = 4;
  }
  advance(ms: number) {
    if (this.seeking) {
      if (clock < this.seekEndsAt) return;
      this.seeking = false;
      this.readyState = 4;
      this.emit('seeked');
      return;
    }
    if (this.paused || this.readyState < 2) return;
    this.time += (ms / 1000) * this.playbackRate;
    if (this.time >= this.duration) this.time = this.loop ? this.time % this.duration : this.duration;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {
    this.readyState = 0;
  }
  setAttribute() {}
  removeAttribute(name: string) {
    if (name === 'src') this.currentSrc = '';
  }
  remove() {}
  addEventListener(name: string, fn: () => void) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name)!.add(fn);
  }
  removeEventListener(name: string, fn: () => void) {
    this.listeners.get(name)?.delete(fn);
  }
  private emit(name: string) {
    this.listeners.get(name)?.forEach((fn) => fn());
  }
}

const FRAME_MS = 1000 / 60;

function setup(options: { seekCostMs: number; durations: number[] }) {
  clock = 0;
  const videos: FakeVideo[] = [];
  const realDocument = (globalThis as { document?: unknown }).document;
  const now = mock.method(performance, 'now', () => clock);
  (globalThis as { document?: unknown }).document = {
    createElement(tag: string) {
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => ({ drawImage() {} }) };
      const video = new FakeVideo(options.durations[0], options.seekCostMs);
      videos.push(video);
      return video;
    },
  };
  const player = new VideoPlaylistPlayer();
  player.setItems(options.durations.map((duration, i) => ({ key: `v${i}`, url: `blob:v${i}`, duration, gain: 0 })));
  const isLive = (source: unknown) => (source as FakeVideo).readyState >= 2;
  return {
    player,
    videos,
    active: () => player.activeElement() as unknown as FakeVideo,
    /** 歌曲从 from 秒播到 to 秒，逐帧对时；返回每一帧画面取到的来源与偏差 */
    playSong(from: number, to: number) {
      const frames: Array<{ song: number; index: number; live: boolean; drift: number }> = [];
      for (let song = from; song < to; song += FRAME_MS / 1000) {
        player.sync(song, { playing: true });
        const list = player.frames();
        const index = list.findIndex((source) => source === (player.activeElement() as unknown));
        frames.push({ song, index, live: index >= 0 && isLive(list[index]), drift: this.active().currentTime - song });
        clock += FRAME_MS;
        videos.forEach((video) => video.advance(FRAME_MS));
      }
      return frames;
    },
    dispose() {
      player.dispose();
      now.mock.restore();
      (globalThis as { document?: unknown }).document = realDocument;
    },
  };
}

test('a file whose seeks are slower than the resync threshold still plays along with the song', () => {
  for (const seekCostMs of [400, 1000, 2500, 5000]) {
    const stage = setup({ seekCostMs, durations: [245] });
    // 歌曲播到 24 秒时画面才从开头追：第一次 seek 要花 seekCostMs，期间歌曲照常往前走
    const frames = stage.playSong(24, 54);
    const label = `seek ${seekCostMs} ms`;
    assert.ok(stage.active().seeks.length <= 3, `${label}: ${stage.active().seeks.length} seeks`);
    const tail = frames.slice(-300);
    assert.ok(tail.every((f) => f.live), `${label}: the picture must be drawable`);
    assert.ok(
      tail.every((f) => Math.abs(f.drift) <= 0.3),
      `${label}: drift ${tail.at(-1)!.drift.toFixed(2)}`,
    );
    stage.dispose();
  }
});

test('a stall shorter than one seek is chased by playing faster, without freezing on a seek', () => {
  const stage = setup({ seekCostMs: 2500, durations: [245] });
  stage.playSong(24, 50);
  const video = stage.active();
  const seeksBefore = video.seeks.length;
  // 页面卡了 1.2 秒：歌曲照走，画面停着
  clock += 1200;
  const frames = stage.playSong(51.2, 62);
  assert.equal(video.seeks.length, seeksBefore);
  assert.ok(frames.every((f) => f.live));
  assert.ok(Math.abs(frames.at(-1)!.drift) <= 0.3);
  stage.dispose();
});

test('when the song starts later than the picture, the picture waits instead of seeking back', () => {
  const stage = setup({ seekCostMs: 2500, durations: [245] });
  const video = () => stage.active();
  // 点了播放：<video> 先走起来，歌曲 0.8 秒后才真正出声
  stage.player.sync(0, { playing: true, userGesture: true });
  for (let i = 0; i < 48; i += 1) {
    clock += FRAME_MS;
    video().advance(FRAME_MS);
  }
  const frames = stage.playSong(0, 6);
  assert.deepEqual(video().seeks, []);
  assert.ok(frames.every((f) => f.live));
  assert.ok(Math.abs(frames.at(-1)!.drift) <= 0.05);
  assert.equal(video().paused, false);
  stage.dispose();
});

test('while a seek is running the last picture stays on screen; without one the element itself is returned', () => {
  const stage = setup({ seekCostMs: 1000, durations: [245] });
  stage.playSong(0, 2);
  const video = stage.active();
  assert.equal(stage.player.frames()[0], video as unknown);
  stage.player.sync(100, { playing: true });
  assert.equal(video.seeking, true);
  assert.notEqual(stage.player.frames()[0], video as unknown);
  assert.equal((stage.player.frames()[0] as HTMLCanvasElement).width, 1280);
  stage.playSong(100, 104);
  assert.equal(stage.player.frames()[0], video as unknown);
  // 换了文件：旧画面不能留给新文件
  stage.player.setItems([{ key: 'other', url: 'blob:other', duration: 245, gain: 0 }]);
  stage.player.sync(0, { playing: false, force: true });
  stage.active().readyState = 0;
  assert.equal(stage.player.frames()[0], stage.active() as unknown);
  stage.dispose();
});

test('paused, the picture is put on the exact frame, however slow the seek is', () => {
  const stage = setup({ seekCostMs: 2500, durations: [60] });
  stage.playSong(10, 20);
  stage.player.sync(33.3, { playing: false, force: true });
  while (stage.active().seeking) {
    clock += FRAME_MS;
    stage.active().advance(FRAME_MS);
  }
  stage.player.sync(33.3, { playing: false, force: true });
  while (stage.active().seeking) {
    clock += FRAME_MS;
    stage.active().advance(FRAME_MS);
  }
  assert.ok(Math.abs(stage.active().currentTime - 33.3) < 1e-6);
  assert.equal(stage.active().paused, true);
  stage.dispose();
});

test('several clips still cut to the preloaded next one at the boundary and loop as a whole', () => {
  const stage = setup({ seekCostMs: 1000, durations: [8, 8] });
  const frames = stage.playSong(0, 30);
  const wrong = frames.filter((f) => f.index !== -1 && f.index !== Math.floor(f.song / 8) % 2);
  assert.deepEqual(wrong.slice(0, 3), []);
  // 预载的那一条已经停在开头：切换时不用 seek，画面不断
  assert.ok(frames.filter((f) => !f.live).length === 0);
  stage.dispose();
});
