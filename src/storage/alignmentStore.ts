import { readSavedAlignment, type SavedAlignment, type TimingEdits } from '../core/savedAlignment.ts';

/**
 * 对齐结果的浏览器本地存储（IndexedDB）。只存对齐结果与时间轴微调，不存音频、Key、邀请码，也不上传服务器。
 * 关闭网页、重启电脑后仍在；换浏览器、换设备、无痕窗口或清除网站数据后没有。
 *
 * 存储不可用（无痕模式、磁盘满、数据库损坏）时一律退回“没有保存过”，绝不能挡住正常对齐。
 * 不自动删除任何已保存的结果：一首歌只有几十 KB。
 */
export interface AlignmentStore {
  get(key: string): Promise<SavedAlignment | null>;
  /** 保存（同一首歌的旧结果被替换）；返回是否真的写进去了 */
  put(record: SavedAlignment): Promise<boolean>;
  /** 更新时间轴微调（null = 清除）；结果已经不是 savedAt 那一次的就不写 */
  saveTimingEdits(key: string, savedAt: number, edits: TimingEdits | null): Promise<boolean>;
}

const DB_NAME = 'lyricstage';
const DB_VERSION = 1;
const STORE = 'alignments';
/** 数据库打不开也不报错的情况（浏览器 bug、被别的标签页卡住）下最多等这么久 */
const TIMEOUT_MS = 4000;

type IdbFactory = Pick<IDBFactory, 'open'>;

export function createAlignmentStore(getFactory: () => IdbFactory | undefined): AlignmentStore {
  let opening: Promise<IDBDatabase> | null = null;

  const open = (): Promise<IDBDatabase> => {
    if (opening) return opening;
    const attempt = new Promise<IDBDatabase>((resolve, reject) => {
      const factory = getFactory();
      if (!factory) throw new Error('IndexedDB unavailable');
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE, { keyPath: 'key' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // 别的标签页要升级 / 浏览器回收连接：放手，下次用时重新打开
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        db.onclose = () => {
          opening = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    });
    opening = attempt;
    return attempt;
  };

  /** 等事务真正提交才算数：磁盘满是在提交时才报错的 */
  const transact = async <T>(
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore, done: (value: T) => void) => void,
    fallback: T,
  ): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const run = open().then(
        (db) =>
          new Promise<T>((resolve, reject) => {
            // strict：写进磁盘才算完成，不只是交给系统缓存（紧接着断电也还在）
            const tx = db.transaction(STORE, mode, { durability: mode === 'readwrite' ? 'strict' : 'default' });
            let value = fallback;
            tx.oncomplete = () => resolve(value);
            tx.onabort = () => reject(tx.error);
            work(tx.objectStore(STORE), (next) => {
              value = next;
            });
          }),
      );
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('IndexedDB timeout')), TIMEOUT_MS);
      });
      return await Promise.race([run, timeout]);
    } catch (err) {
      opening = null; // 连接可能已经坏了：下次重新打开
      console.warn('[LyricStage] 对齐结果的本地存储不可用：', (err as Error)?.name || 'Error');
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    get: (key) =>
      transact<SavedAlignment | null>(
        'readonly',
        (store, done) => {
          const request = store.get(key);
          request.onsuccess = () => done(readSavedAlignment(request.result, key));
        },
        null,
      ),
    put: (record) =>
      transact<boolean>(
        'readwrite',
        (store, done) => {
          store.put(record);
          done(true);
        },
        false,
      ),
    saveTimingEdits: (key, savedAt, edits) =>
      transact<boolean>(
        'readwrite',
        (store, done) => {
          const request = store.get(key);
          request.onsuccess = () => {
            const record = readSavedAlignment(request.result, key);
            if (!record || record.savedAt !== savedAt) return;
            const { timingEdits: _previous, ...rest } = record;
            store.put(edits ? { ...rest, timingEdits: edits } : rest);
            done(true);
          };
        },
        false,
      ),
  };
}

export const alignmentStore = createAlignmentStore(() => {
  try {
    return window.indexedDB;
  } catch {
    return undefined; // 浏览器禁止访问存储时，读这个属性本身就会抛错
  }
});

/**
 * 请浏览器别在磁盘紧张时自动清掉本站数据。Chrome / Safari 自行决定、不弹窗；Firefox 会弹权限询问，
 * 为这点数据打断用户不值得，所以跳过（Firefox 默认也只在磁盘紧张时才清）。
 */
export async function keepStorageIfQuiet(): Promise<void> {
  try {
    if (/firefox/i.test(navigator.userAgent) || (await navigator.storage.persisted())) return;
    await navigator.storage.persist();
  } catch {
    // 不支持就算了：数据照样在，只是磁盘紧张时可能被浏览器清掉
  }
}
