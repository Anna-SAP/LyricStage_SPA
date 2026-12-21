import { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Film,
  Image as ImageIcon,
  Palette,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  clampCarouselInterval,
  DEFAULT_CAROUSEL_INTERVAL_SEC,
  MAX_CAROUSEL_INTERVAL_SEC,
  MIN_CAROUSEL_INTERVAL_SEC,
  normalizeBackgroundImages,
} from '../core/backgroundCarousel';
import { resolveImageFraming, updateBackgroundImageFraming } from '../core/backgroundFraming';
import {
  computeScrollTopToReveal,
  imageNavDirectionForKey,
  stepImageIndex,
  targetOwnsArrowKeys,
} from '../core/backgroundImageNav';
import type { BackgroundImageItem, CustomBackground } from '../types/lyricVideo';
import { releaseBackgroundVideo } from '../video/backgroundVideoStore';
import { BackgroundFramingEditor, FIT_MODE_OPTIONS } from './BackgroundFramingEditor';
import { BackgroundVideoPanel } from './BackgroundVideoPanel';

type BackgroundTab = CustomBackground['type'];

interface BackgroundDrawerProps {
  open: boolean;
  customBackground: CustomBackground;
  sunoCoverDataUrl?: string | null;
  /** 歌曲时长（秒）：视频背景面板用来说明视频会循环还是被截断 */
  songDuration?: number;
  onChange: (next: CustomBackground) => void;
  onClose: () => void;
  /** 视频背景的封面选择用：让预览回到开头并暂停 */
  onShowVideoCover?: () => void;
}

const SOLID_PRESETS = [
  { color: '#09090B', label: '极夜炭黑' },
  { color: '#0F172A', label: '深海群青' },
  { color: '#2A0D14', label: '暗夜酒红' },
  { color: '#0B1F17', label: '墨绿松林' },
  { color: '#F3EFE6', label: '暖白宣纸' },
  { color: '#FFFFFF', label: '纯白画布' },
];

/**
 * 图片多于这个数时，缩略图列表限高并在自己内部滚动：底部切图后选中的缩略图能在列表里滚出来，
 * 不需要带动整页。不超过时列表与原来一样整段铺开。
 */
const THUMBNAIL_SCROLL_THRESHOLD = 12;

function createImageItemId(): string {
  return `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function generateTransitionSeed(): number {
  return Math.floor(Math.random() * 1_000_000) + 1;
}

async function readImageFileAsSafeDataUrl(file: File): Promise<string> {
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片格式不支持'));
    el.src = rawDataUrl;
  });

  const maxDim = 1280;
  if (img.naturalWidth <= maxDim && img.naturalHeight <= maxDim && rawDataUrl.length < 700_000) {
    return rawDataUrl;
  }

  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return rawDataUrl;
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.82);
}

export function BackgroundDrawer({
  open,
  customBackground,
  sunoCoverDataUrl,
  songDuration,
  onChange,
  onClose,
  onShowVideoCover,
}: BackgroundDrawerProps) {
  const [activeTab, setActiveTab] = useState<BackgroundTab>(customBackground.type);
  const [lastSolidColor, setLastSolidColor] = useState(
    customBackground.type === 'solid' ? customBackground.color : '#09090B',
  );
  const [imageError, setImageError] = useState<string | null>(null);
  const [isProcessingImages, setIsProcessingImages] = useState(false);
  // 清空图片 / 移除视频后背景回到 theme，但面板要留在原来那一页
  const keepTabOnEmptyRef = useRef(false);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const imageListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (keepTabOnEmptyRef.current && customBackground.type === 'theme') {
      keepTabOnEmptyRef.current = false;
      return;
    }
    setActiveTab(customBackground.type);
    if (customBackground.type === 'solid') {
      setLastSolidColor(customBackground.color);
    }
  }, [customBackground]);

  const currentImages = normalizeBackgroundImages(customBackground);
  const selectedIndex = Math.max(
    0,
    currentImages.findIndex((item) => item.id === selectedImageId),
  );
  const selectedImage = currentImages[selectedIndex] ?? null;
  const selectedId = selectedImage?.id ?? null;
  const canNavigateImages =
    open && activeTab === 'image' && customBackground.type === 'image' && currentImages.length > 1;

  // 键盘监听只注册一次，读最新的列表与选中位置
  const navStateRef = useRef<{ ids: string[]; index: number }>({ ids: [], index: 0 });
  useEffect(() => {
    navStateRef.current = { ids: currentImages.map((item) => item.id), index: selectedIndex };
  });

  // 键盘 ← / → 切换要调构图的图片。输入框、滑杆、焦点圆点等自己要用方向键的控件不劫持。
  useEffect(() => {
    if (!canNavigateImages) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const direction = imageNavDirectionForKey(e.key);
      if (!direction) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('[data-arrow-keys="own"]')) return;
      if (
        targetOwnsArrowKeys(
          target && {
            tagName: target.tagName,
            inputType: target.getAttribute('type'),
            role: target.getAttribute('role'),
            isContentEditable: target instanceof HTMLElement && target.isContentEditable,
          },
        )
      ) {
        return;
      }
      // 导出 / AI 访问等弹窗打开时，方向键属于弹窗
      if (document.querySelector('[aria-modal="true"]')) return;
      const { ids, index } = navStateRef.current;
      const next = stepImageIndex(index, ids.length, direction);
      // 到头不循环，但也不让浏览器拿这次按键去做别的
      e.preventDefault();
      if (next !== null) setSelectedImageId(ids[next]);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canNavigateImages]);

  // 选中项变化后，让对应缩略图在列表自己的滚动区里露出来；只动列表的 scrollTop，整页不滚。
  useEffect(() => {
    const list = imageListRef.current;
    if (!list || !selectedId || list.scrollHeight <= list.clientHeight + 1) return;
    const thumb = Array.from(list.children).find(
      (el): el is HTMLElement => el instanceof HTMLElement && el.dataset.bgThumbId === selectedId,
    );
    if (!thumb) return;
    const listRect = list.getBoundingClientRect();
    const thumbRect = thumb.getBoundingClientRect();
    const nextScrollTop = computeScrollTopToReveal({
      scrollTop: list.scrollTop,
      viewHeight: list.clientHeight,
      itemTop: thumbRect.top - listRect.top - list.clientTop + list.scrollTop,
      itemHeight: thumbRect.height,
      margin: 8,
    });
    if (Math.abs(nextScrollTop - list.scrollTop) > 0.5) list.scrollTop = nextScrollTop;
  }, [selectedId, open, activeTab]);

  if (!open) return null;

  const currentScrim = customBackground.type === 'image' ? customBackground.scrimOpacity : 0.48;
  const currentBlur = customBackground.type === 'image' ? customBackground.blurPx : 0;
  const currentInterval =
    customBackground.type === 'image'
      ? clampCarouselInterval(customBackground.intervalSec)
      : DEFAULT_CAROUSEL_INTERVAL_SEC;
  const currentSeed =
    customBackground.type === 'image' && typeof customBackground.transitionSeed === 'number'
      ? customBackground.transitionSeed
      : undefined;

  // 从视频背景切到别的背景类型：视频文件不再使用，释放掉（与切走图片背景后图片不保留一致）
  const releaseCurrentVideo = () => {
    if (customBackground.type === 'video' && customBackground.videoId) {
      const previousId = customBackground.videoId;
      window.setTimeout(() => releaseBackgroundVideo(previousId), 2000);
    }
  };

  const commitImageList = (nextImages: BackgroundImageItem[]) => {
    if (nextImages.length === 0) {
      keepTabOnEmptyRef.current = true;
      setActiveTab('image');
      onChange({ type: 'theme' });
      return;
    }
    setActiveTab('image');
    releaseCurrentVideo();
    onChange({
      type: 'image',
      imageDataUrl: nextImages[0].dataUrl,
      fileName: nextImages[0].fileName,
      images: nextImages,
      intervalSec: currentInterval,
      transitionSeed: currentSeed ?? generateTransitionSeed(),
      scrimOpacity: currentScrim,
      blurPx: currentBlur,
    });
  };

  const handleSelectTab = (tab: BackgroundTab) => {
    setImageError(null);
    keepTabOnEmptyRef.current = false;
    setActiveTab(tab);
    if (tab === 'video') {
      // 还没选视频时只切到这一页，背景保持不变；选好文件后才替换
      return;
    }
    if (tab === 'theme') {
      releaseCurrentVideo();
      onChange({ type: 'theme' });
    } else if (tab === 'solid') {
      releaseCurrentVideo();
      onChange({ type: 'solid', color: lastSolidColor });
    } else if (tab === 'image') {
      if (customBackground.type === 'image') {
        onChange(customBackground);
      } else if (sunoCoverDataUrl) {
        commitImageList([
          {
            id: createImageItemId(),
            dataUrl: sunoCoverDataUrl,
            fileName: 'Suno 作品封面',
          },
        ]);
      }
    }
  };

  const handleUploadImages = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    setImageError(null);
    setIsProcessingImages(true);
    try {
      const added: BackgroundImageItem[] = [];
      let failedCount = 0;
      for (const file of files) {
        try {
          const dataUrl = await readImageFileAsSafeDataUrl(file);
          added.push({
            id: createImageItemId(),
            dataUrl,
            fileName: file.name,
          });
        } catch {
          failedCount += 1;
        }
      }

      if (added.length > 0) {
        commitImageList([...currentImages, ...added]);
      }
      if (failedCount > 0) {
        setImageError(
          added.length > 0
            ? `有 ${failedCount} 张图片格式不支持，已跳过；其余图片已加入轮播。`
            : '无法解析该图片文件，请上传 PNG、JPG 或 WebP 格式图片。',
        );
      }
    } finally {
      setIsProcessingImages(false);
    }
  };

  const handleAddSunoCover = () => {
    if (!sunoCoverDataUrl) return;
    if (currentImages.some((item) => item.dataUrl === sunoCoverDataUrl)) {
      return;
    }
    commitImageList([
      ...currentImages,
      {
        id: createImageItemId(),
        dataUrl: sunoCoverDataUrl,
        fileName: 'Suno 作品封面',
      },
    ]);
  };

  const handleRemoveImage = (id: string) => {
    setImageError(null);
    commitImageList(currentImages.filter((item) => item.id !== id));
  };

  const handleMoveImage = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= currentImages.length) return;
    const copy = [...currentImages];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    commitImageList(copy);
  };

  return (
    <aside
      aria-label="视频背景设置面板"
      className="mt-6 rounded-xl border border-white/10 bg-[#111114] p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
        <div>
          <h2 className="font-display text-base font-semibold text-[#F4F2ED]">
            更换视频背景
          </h2>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            实时预览并同步生效于分享链接与导出的视频文件
          </p>
        </div>

        <button
          type="button"
          aria-label="关闭背景设置面板"
          onClick={onClose}
          className="rounded-lg border border-white/10 p-2 text-[#A1A1AA] hover:bg-white/5 hover:text-white cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Mode Tabs */}
      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => handleSelectTab('theme')}
          className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'theme'
              ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
              : 'border-white/10 bg-[#0A0A0C] text-[#A1A1AA] hover:text-[#F4F2ED]'
          }`}
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>情绪动态默认</span>
        </button>

        <button
          type="button"
          onClick={() => handleSelectTab('solid')}
          className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'solid'
              ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
              : 'border-white/10 bg-[#0A0A0C] text-[#A1A1AA] hover:text-[#F4F2ED]'
          }`}
        >
          <Palette className="h-3.5 w-3.5" />
          <span>纯色背景</span>
        </button>

        <button
          type="button"
          onClick={() => handleSelectTab('image')}
          className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'image'
              ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
              : 'border-white/10 bg-[#0A0A0C] text-[#A1A1AA] hover:text-[#F4F2ED]'
          }`}
        >
          <ImageIcon className="h-3.5 w-3.5" />
          <span>上传图片</span>
        </button>

        <button
          type="button"
          onClick={() => handleSelectTab('video')}
          className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
            activeTab === 'video'
              ? 'border-[#E04F33] bg-[#E04F33]/15 text-[#F4F2ED]'
              : 'border-white/10 bg-[#0A0A0C] text-[#A1A1AA] hover:text-[#F4F2ED]'
          }`}
        >
          <Film className="h-3.5 w-3.5" />
          <span>上传视频</span>
        </button>
      </div>

      {/* Mode Content */}
      {activeTab === 'theme' && (
        <p className="mt-4 text-xs leading-relaxed text-[#A1A1AA]">
          当前使用根据歌词情绪自动匹配的流体光晕与动态氛围背景。你也可以随时切换为纯色画布，或上传自定义图片、视频作为背景。
        </p>
      )}

      {activeTab === 'solid' && (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            {SOLID_PRESETS.map((preset) => {
              const selected =
                customBackground.type === 'solid' &&
                customBackground.color.toUpperCase() === preset.color.toUpperCase();
              return (
                <button
                  key={preset.color}
                  type="button"
                  onClick={() => {
                    setLastSolidColor(preset.color);
                    onChange({ type: 'solid', color: preset.color });
                  }}
                  className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs transition-colors cursor-pointer ${
                    selected
                      ? 'border-[#E04F33] bg-white/5 text-[#F4F2ED]'
                      : 'border-white/10 bg-[#0A0A0C] text-[#A1A1AA] hover:border-white/25 hover:text-[#F4F2ED]'
                  }`}
                >
                  <span
                    className="h-4 w-4 rounded-sm border border-white/20 shrink-0"
                    style={{ backgroundColor: preset.color }}
                  />
                  <span>{preset.label}</span>
                </button>
              );
            })}

            <label className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-1.5 text-xs text-[#D4D4D8] cursor-pointer hover:border-white/25">
              <span>自定义色值</span>
              <input
                type="color"
                aria-label="自定义背景颜色"
                value={customBackground.type === 'solid' ? customBackground.color : lastSolidColor}
                onChange={(e) => {
                  const val = e.target.value;
                  setLastSolidColor(val);
                  onChange({ type: 'solid', color: val });
                }}
                className="h-5 w-7 cursor-pointer border-0 bg-transparent p-0"
              />
              <span className="font-mono uppercase text-[#A1A1AA]">
                {customBackground.type === 'solid' ? customBackground.color : lastSolidColor}
              </span>
            </label>
          </div>
          <p className="text-xs text-[#71717A]">
            选择浅色纯底时，歌词与进度声波会自动切换为深炭黑色调以保证清晰可读。
          </p>
        </div>
      )}

      {activeTab === 'image' && (
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <input
              id="bg-image-upload-input"
              type="file"
              accept="image/png,image/jpeg,image/webp,image/*"
              multiple
              className="sr-only"
              onChange={(e) => {
                handleUploadImages(e.target.files);
                e.target.value = '';
              }}
            />
            <label
              htmlFor="bg-image-upload-input"
              className="inline-flex items-center gap-2 rounded-lg bg-[#E04F33] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#C94329] cursor-pointer"
            >
              {currentImages.length > 0 ? (
                <Plus className="h-3.5 w-3.5" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              <span>
                {isProcessingImages
                  ? '正在处理图片...'
                  : currentImages.length > 0
                    ? '添加背景图片（可多选）'
                    : '选择本地图片（支持多选）'}
              </span>
            </label>

            {sunoCoverDataUrl &&
              !currentImages.some((item) => item.dataUrl === sunoCoverDataUrl) && (
                <button
                  type="button"
                  onClick={handleAddSunoCover}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-[#0A0A0C] px-3.5 py-2 text-xs font-medium text-[#F4F2ED] hover:bg-white/5 cursor-pointer"
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                  <span>{currentImages.length > 0 ? '加入 Suno 封面图' : '使用 Suno 封面图'}</span>
                </button>
              )}

            {currentImages.length === 1 && (
              <span className="text-xs text-[#A1A1AA] truncate max-w-sm">
                当前图片：{currentImages[0].fileName || '自定义图片'} · 继续添加图片可开启轮播
              </span>
            )}

            {currentImages.length > 1 && (
              <>
                <span className="text-xs text-[#A1A1AA]">
                  已上传 <span className="font-mono text-[#F4F2ED]">{currentImages.length}</span> 张图片，将按顺序轮播并随机选用转场效果
                </span>
                <button
                  type="button"
                  onClick={() => commitImageList([])}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0A0A0C] px-3 py-1.5 text-xs text-[#A1A1AA] transition-colors hover:border-red-400/40 hover:text-red-300 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>清空全部</span>
                </button>
              </>
            )}
          </div>

          {imageError && <p className="text-xs text-red-300">{imageError}</p>}

          {currentImages.length > 0 && (
            <div
              ref={imageListRef}
              data-testid="bg-image-list"
              className={`grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 ${
                currentImages.length > THUMBNAIL_SCROLL_THRESHOLD
                  ? 'max-h-[min(30rem,60vh)] overflow-y-auto overscroll-auto pr-1'
                  : ''
              }`}
            >
              {currentImages.map((item, idx) => {
                const labelName = item.fileName || `图片 ${idx + 1}`;
                const isSelected = idx === selectedIndex;
                const itemFraming = resolveImageFraming(item);
                return (
                  <div
                    key={item.id}
                    data-bg-thumb-id={item.id}
                    data-selected={isSelected ? 'true' : undefined}
                    className={`group overflow-hidden rounded-lg border bg-[#0A0A0C] ${
                      isSelected ? 'border-[#E04F33]' : 'border-white/10'
                    }`}
                  >
                    <div className="relative aspect-video w-full overflow-hidden bg-black/40">
                      <img
                        src={item.dataUrl}
                        alt={labelName}
                        className={`h-full w-full ${itemFraming.fit === 'cover' ? 'object-cover' : 'object-contain'}`}
                        style={
                          itemFraming.fit === 'cover'
                            ? { objectPosition: `${itemFraming.focalX * 100}% ${itemFraming.focalY * 100}%` }
                            : undefined
                        }
                      />
                      <button
                        type="button"
                        aria-label={`调整构图 ${labelName}`}
                        aria-pressed={isSelected}
                        onClick={() => setSelectedImageId(item.id)}
                        className="absolute inset-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#E04F33]"
                      />
                      <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-[#F4F2ED]">
                        #{idx + 1}
                      </span>
                      {itemFraming.fit !== 'cover' && (
                        <span className="pointer-events-none absolute bottom-1.5 left-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-[#F4F2ED]">
                          {FIT_MODE_OPTIONS.find((o) => o.id === itemFraming.fit)?.label}
                        </span>
                      )}
                      <button
                        type="button"
                        aria-label={`移除背景图片 ${labelName}`}
                        onClick={() => handleRemoveImage(item.id)}
                        className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md bg-black/75 text-[#D4D4D8] transition-colors hover:bg-[#E04F33] hover:text-white cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-1.5 px-2.5 py-2">
                      <span
                        title={labelName}
                        className="truncate text-[11px] text-[#D4D4D8]"
                      >
                        {labelName}
                      </span>
                      {currentImages.length > 1 && (
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={idx === 0}
                            aria-label={`前移背景图片 ${labelName}`}
                            onClick={() => handleMoveImage(idx, -1)}
                            className="rounded p-0.5 text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-30 cursor-pointer disabled:cursor-default"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === currentImages.length - 1}
                            aria-label={`后移背景图片 ${labelName}`}
                            onClick={() => handleMoveImage(idx, 1)}
                            className="rounded p-0.5 text-[#A1A1AA] hover:bg-white/10 hover:text-white disabled:opacity-30 cursor-pointer disabled:cursor-default"
                          >
                            <ChevronRight className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {customBackground.type === 'image' && selectedImage && (
            <BackgroundFramingEditor
              item={selectedImage}
              index={selectedIndex}
              imageCount={currentImages.length}
              scrimOpacity={customBackground.scrimOpacity}
              blurPx={customBackground.blurPx}
              onCommit={(patch) =>
                onChange(updateBackgroundImageFraming(customBackground, [selectedImage.id], patch))
              }
              onApplyFitToAll={(fit) =>
                onChange(updateBackgroundImageFraming(customBackground, 'all', { fit }))
              }
              onNavigate={(nextIndex) => {
                const next = currentImages[nextIndex];
                if (next) setSelectedImageId(next.id);
              }}
            />
          )}

          {customBackground.type === 'image' && currentImages.length > 0 && (
            <div
              className={`grid grid-cols-1 gap-4 rounded-lg border border-white/10 bg-[#0A0A0C] p-4 ${
                currentImages.length > 1 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
              }`}
            >
              {currentImages.length > 1 && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <label htmlFor="bg-interval-range" className="text-[#D4D4D8]">
                      轮播切换间隔
                    </label>
                    <span className="font-mono text-[#A1A1AA] tabular-nums">
                      {currentInterval} 秒
                    </span>
                  </div>
                  <input
                    id="bg-interval-range"
                    type="range"
                    min={MIN_CAROUSEL_INTERVAL_SEC}
                    max={MAX_CAROUSEL_INTERVAL_SEC}
                    step={0.5}
                    value={currentInterval}
                    onChange={(e) =>
                      onChange({
                        ...customBackground,
                        intervalSec: clampCarouselInterval(Number(e.target.value)),
                      })
                    }
                    className="w-full accent-[#E04F33] cursor-pointer"
                  />
                </div>
              )}

              <div>
                <div className="mb-1.5 flex items-center justify-between text-xs">
                  <label htmlFor="bg-scrim-range" className="text-[#D4D4D8]">
                    背景压暗遮罩（提升歌词对比度）
                  </label>
                  <span className="font-mono text-[#A1A1AA] tabular-nums">
                    {Math.round(customBackground.scrimOpacity * 100)}%
                  </span>
                </div>
                <input
                  id="bg-scrim-range"
                  type="range"
                  min={0}
                  max={0.85}
                  step={0.05}
                  value={customBackground.scrimOpacity}
                  onChange={(e) =>
                    onChange({ ...customBackground, scrimOpacity: Number(e.target.value) })
                  }
                  className="w-full accent-[#E04F33] cursor-pointer"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between text-xs">
                  <label htmlFor="bg-blur-range" className="text-[#D4D4D8]">
                    背景景深虚化
                  </label>
                  <span className="font-mono text-[#A1A1AA] tabular-nums">
                    {customBackground.blurPx}px
                  </span>
                </div>
                <input
                  id="bg-blur-range"
                  type="range"
                  min={0}
                  max={16}
                  step={1}
                  value={customBackground.blurPx}
                  onChange={(e) =>
                    onChange({ ...customBackground, blurPx: Number(e.target.value) })
                  }
                  className="w-full accent-[#E04F33] cursor-pointer"
                />
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === 'video' && (
        <BackgroundVideoPanel
          customBackground={customBackground}
          songDuration={songDuration}
          onShowCoverInPreview={onShowVideoCover}
          onChange={(next) => {
            setActiveTab('video');
            onChange(next);
          }}
          onRemove={() => {
            keepTabOnEmptyRef.current = true;
            setActiveTab('video');
            onChange({ type: 'theme' });
          }}
        />
      )}
    </aside>
  );
}
