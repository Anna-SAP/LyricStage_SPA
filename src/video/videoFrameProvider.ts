/**
 * 导出时按时间取视频背景帧。
 *
 * 首选用 WebCodecs 顺序解码（mediabunny 负责拆容器）：离线导出逐帧取画面时不需要反复 seek，
 * 速度远快于 <video>。容器或编码不支持时退回 <video> 逐帧 seek（慢，但浏览器能播的都能导出）。
 */
import { ALL_FORMATS, BlobSource, CanvasSink, Input, type InputVideoTrack, type WrappedCanvas } from 'mediabunny';
import { getDecodeLongSide } from '../core/sourceCrop';
import type { SourceCropRect } from '../types/lyricVideo';

export interface BackgroundVideoFrameProvider {
  readonly kind: 'decoder' | 'seek';
  /** 取 videoTime（秒，已映射到视频自己的时间轴）应显示的那一帧；暂时取不到时返回 null */
  getFrame(videoTime: number): Promise<CanvasImageSource | null>;
  dispose(): void;
}

/** 要的时间比上一次往后跳了这么多秒，就从新位置解码，不把中间的画面全解一遍（只导出歌曲中间一段时会遇到） */
const DECODE_SKIP_AHEAD_SEC = 2;

class DecoderFrameProvider implements BackgroundVideoFrameProvider {
  readonly kind = 'decoder' as const;
  private iterator: AsyncGenerator<WrappedCanvas, void, unknown> | null = null;
  private current: WrappedCanvas | null = null;
  private pending: WrappedCanvas | null = null;
  private lastTime = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly input: Input,
    private readonly sink: CanvasSink,
  ) {}

  private async restart(videoTime: number) {
    await this.iterator?.return?.(undefined).catch(() => {});
    this.iterator = this.sink.canvases(Math.max(0, videoTime));
    this.current = null;
    this.pending = null;
  }

  async getFrame(videoTime: number): Promise<CanvasImageSource | null> {
    // 时间往回走（视频循环回到开头）或往后跳了一大段时，从新位置重新开始顺序解码
    if (
      !this.iterator ||
      videoTime < this.lastTime - 1e-3 ||
      videoTime > this.lastTime + DECODE_SKIP_AHEAD_SEC
    ) {
      await this.restart(videoTime);
    }
    this.lastTime = videoTime;
    const iterator = this.iterator!;
    for (;;) {
      if (!this.pending) {
        const step = await iterator.next();
        if (step.done) break;
        this.pending = step.value;
      }
      if (this.pending.timestamp <= videoTime + 1e-4) {
        this.current = this.pending;
        this.pending = null;
      } else {
        break;
      }
    }
    // 视频第一帧的时间戳可能略大于 0：开头先用它，不留黑帧
    return (this.current ?? this.pending)?.canvas ?? null;
  }

  dispose() {
    void this.iterator?.return?.(undefined).catch(() => {});
    this.iterator = null;
    this.current = null;
    this.pending = null;
    this.input.dispose();
  }
}

class SeekFrameProvider implements BackgroundVideoFrameProvider {
  readonly kind = 'seek' as const;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly url: string,
  ) {}

  async getFrame(videoTime: number): Promise<CanvasImageSource | null> {
    const video = this.video;
    const target = Math.max(0, Math.min(videoTime, Math.max(0, (video.duration || 0) - 0.01)));
    if (Math.abs(video.currentTime - target) > 1e-3) {
      await new Promise<void>((resolve) => {
        const done = () => {
          window.clearTimeout(timer);
          video.removeEventListener('seeked', done);
          video.removeEventListener('error', done);
          resolve();
        };
        const timer = window.setTimeout(done, 5000);
        video.addEventListener('seeked', done);
        video.addEventListener('error', done);
        video.currentTime = target;
      });
    }
    return video.readyState >= 2 ? video : null;
  }

  dispose() {
    this.video.removeAttribute('src');
    this.video.load();
    URL.revokeObjectURL(this.url);
  }
}

/**
 * 让解码出的帧与 <video>（预览 / 分享页）颜色一致。
 *
 * 没有色彩标记的视频，<video> 会按分辨率猜矩阵（Chromium：高度 < 720 按 BT.601，否则 BT.709），
 * 而 WebCodecs 解码一律按 BT.709——不处理的话，这类标清视频导出后的颜色会与预览略有出入
 * （纯红 254,0,0 会变成 255,24,0）。这里给解码配置补上与 <video> 相同的假设；
 * 有色彩标记或高清的视频两边本来就一致，不改动。
 */
async function matchVideoElementColorSpace(track: InputVideoTrack): Promise<void> {
  const colorSpace = await track.getColorSpace();
  if (colorSpace.matrix || colorSpace.primaries || colorSpace.transfer) return;
  if ((await track.getCodedHeight()) >= 720) return;
  const getDecoderConfig = track.getDecoderConfig.bind(track);
  // CanvasSink 建解码器时调用的就是 track.getDecoderConfig()；配置里的 colorSpace 优先于码流里的（未标记）值
  track.getDecoderConfig = async () => {
    const config = await getDecoderConfig();
    if (!config) return config;
    return {
      ...config,
      colorSpace: { matrix: 'smpte170m', primaries: 'smpte170m', transfer: 'smpte170m', fullRange: false },
    };
  };
}

/** 导出画面的长边，以及这一条视频的画面裁切（只影响解码尺寸，取景仍由渲染器做） */
interface FrameProviderOptions {
  maxLongSide: number;
  crop?: SourceCropRect | null;
}

async function createDecoderProvider(blob: Blob, options: FrameProviderOptions): Promise<DecoderFrameProvider> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('no video track');
    if (!(await track.canDecode())) throw new Error('codec not decodable');
    await matchVideoElementColorSpace(track);
    const displayWidth = await track.getDisplayWidth();
    const displayHeight = await track.getDisplayHeight();
    // 解码出来的帧不需要比导出画面更大：缩到（保留区域的）长边不超过 maxLongSide，省内存也更快
    const maxLongSide = Math.max(64, Math.round(options.maxLongSide));
    const decodeLongSide = getDecodeLongSide(displayWidth, displayHeight, options.crop, maxLongSide);
    const scale = Math.min(1, decodeLongSide / Math.max(displayWidth, displayHeight));
    const sink = new CanvasSink(track, {
      width: Math.max(2, Math.round(displayWidth * scale)),
      height: Math.max(2, Math.round(displayHeight * scale)),
      fit: 'fill',
      // 同时最多握着“当前帧”和“下一帧”两张画布，留一张余量
      poolSize: 3,
    });
    const provider = new DecoderFrameProvider(input, sink);
    // 真的解一帧出来，确认这条路走得通，否则交给调用方退回 seek
    const first = await provider.getFrame(0);
    if (!first) throw new Error('no frame decoded');
    return provider;
  } catch (err) {
    input.dispose();
    throw err;
  }
}

async function createSeekProvider(blob: Blob): Promise<SeekFrameProvider> {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  await new Promise<void>((resolve, reject) => {
    const ok = () => {
      cleanup();
      resolve();
    };
    const fail = () => {
      cleanup();
      reject(new Error('浏览器无法解码背景视频，导出失败。请在「更换背景」中重新上传视频后重试。'));
    };
    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', ok);
      video.removeEventListener('error', fail);
    };
    const timer = window.setTimeout(fail, 20_000);
    video.addEventListener('loadeddata', ok);
    video.addEventListener('error', fail);
  }).catch((err) => {
    URL.revokeObjectURL(url);
    throw err;
  });
  return new SeekFrameProvider(video, url);
}

export async function createBackgroundVideoFrameProvider(
  blob: Blob,
  options: FrameProviderOptions,
): Promise<BackgroundVideoFrameProvider> {
  try {
    return await createDecoderProvider(blob, options);
  } catch {
    return createSeekProvider(blob);
  }
}

/**
 * 导出时按“第几条、第几秒”取播放列表的帧。
 *
 * 多条视频不全部常驻解码：同一时刻最多只有两个解码器——当前这一条，和提前建好的下一条
 * （硬切时不用现建，导出不卡在切换点）。离开某一条就立刻释放它；整表循环回来时重新建。
 */
export interface PlaylistFrameSource {
  /**
   * 取第 index 条在 videoTime（它自己的时间轴，秒）应显示的那一帧。nextIndex 是接着要播的那一条
   * （用来预建解码器；没有下一条时传 null）。某一条两种取帧方式都失败时抛错。
   */
  getFrame(index: number, videoTime: number, nextIndex: number | null): Promise<CanvasImageSource | null>;
  dispose(): void;
}

export function createPlaylistFrameSource(
  blobs: readonly Blob[],
  /** crops：各条视频的画面裁切，下标 = 列表里的序号 */
  options: { maxLongSide: number; crops?: ReadonlyArray<SourceCropRect | null> },
): PlaylistFrameSource {
  let current: { index: number; provider: BackgroundVideoFrameProvider } | null = null;
  let upcoming: { index: number; promise: Promise<BackgroundVideoFrameProvider> } | null = null;
  let disposed = false;

  const open = (index: number): Promise<BackgroundVideoFrameProvider> => {
    const blob = blobs[index];
    if (!blob) return Promise.reject(new Error('背景视频已失效，请在「更换背景」中重新上传视频。'));
    return createBackgroundVideoFrameProvider(blob, {
      maxLongSide: options.maxLongSide,
      crop: options.crops?.[index],
    });
  };
  const discardUpcoming = () => {
    const pending = upcoming;
    upcoming = null;
    pending?.promise.then((provider) => provider.dispose()).catch(() => {});
  };
  const preload = (index: number | null) => {
    if (index === null || index === current?.index || !blobs[index]) {
      if (upcoming && upcoming.index !== index) discardUpcoming();
      return;
    }
    if (upcoming?.index === index) return;
    discardUpcoming();
    const promise = open(index);
    // 预建失败先不报：真正轮到这一条时再试一次，那时失败才算导出失败
    promise.catch(() => {});
    upcoming = { index, promise };
  };

  return {
    async getFrame(index, videoTime, nextIndex) {
      if (disposed) return null;
      if (!current || current.index !== index) {
        const previous = current;
        current = null;
        previous?.provider.dispose();
        let provider: BackgroundVideoFrameProvider;
        if (upcoming?.index === index) {
          const pending = upcoming;
          upcoming = null;
          provider = await pending.promise.catch(() => open(index));
        } else {
          provider = await open(index);
        }
        if (disposed) {
          provider.dispose();
          return null;
        }
        current = { index, provider };
      }
      preload(nextIndex);
      return current.provider.getFrame(videoTime);
    },
    dispose() {
      disposed = true;
      current?.provider.dispose();
      current = null;
      discardUpcoming();
    },
  };
}
