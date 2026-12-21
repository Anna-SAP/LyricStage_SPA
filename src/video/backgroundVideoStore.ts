/**
 * 视频背景文件的会话内登记表。
 *
 * 视频文件太大，不能像背景图那样以 dataUrl 放进项目数据；项目里只存一个 `videoId`，
 * 真正的文件（本地上传的 Blob，或分享页的服务端地址）登记在这里，刷新页面即失效
 * （与项目本身只存在于内存一致，不使用 IndexedDB）。
 */

export interface BackgroundVideoEntry {
  id: string;
  /** 可直接交给 <video> 的地址：本地文件是 blob: URL，分享页是 /api/shares/<id>/video */
  url: string;
  /** 本地文件；分享页的条目在导出时才按需下载 */
  blob?: Blob;
  /** 已上传到服务端的临时文件 id（生成分享链接时复用，过期后清掉重传） */
  serverVideoId?: string;
}

const entries = new Map<string, BackgroundVideoEntry & { ownsUrl: boolean; pending?: Promise<Blob> }>();

function createId(): string {
  return `vid_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function registerBackgroundVideoBlob(blob: Blob, serverVideoId?: string): string {
  const id = createId();
  entries.set(id, { id, url: URL.createObjectURL(blob), blob, serverVideoId, ownsUrl: true });
  return id;
}

/** 登记一个服务端地址（分享页）。 */
export function registerBackgroundVideoUrl(url: string): string {
  const id = createId();
  entries.set(id, { id, url, ownsUrl: false });
  return id;
}

export function getBackgroundVideo(id?: string | null): BackgroundVideoEntry | null {
  if (!id) return null;
  return entries.get(id) ?? null;
}

export function setBackgroundVideoServerId(id: string, serverVideoId: string | undefined): void {
  const entry = entries.get(id);
  if (entry) entry.serverVideoId = serverVideoId;
}

/** 取视频文件本体：本地条目直接返回，分享页条目下载一次后缓存。 */
export async function loadBackgroundVideoBlob(id?: string | null): Promise<Blob> {
  const entry = id ? entries.get(id) : undefined;
  if (!entry) throw new Error('背景视频已失效，请在「更换背景」中重新上传视频。');
  if (entry.blob) return entry.blob;
  if (!entry.pending) {
    entry.pending = fetch(entry.url)
      .then((res) => {
        if (!res.ok) throw new Error(`背景视频下载失败（HTTP ${res.status}），请稍后重试。`);
        return res.blob();
      })
      .then((blob) => {
        entry.blob = blob;
        return blob;
      })
      .finally(() => {
        entry.pending = undefined;
      });
  }
  return entry.pending;
}

/** 不再使用的条目：释放 blob: URL 与文件引用。 */
export function releaseBackgroundVideo(id?: string | null): void {
  if (!id) return;
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  if (entry.ownsUrl) {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // ignore
    }
  }
}
