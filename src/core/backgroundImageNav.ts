/**
 * 背景面板里「前一张 / 后一张」切换构图对象的纯计算：边界、键盘映射、缩略图列表内部滚动。
 * 只决定“当前在调哪一张”，不读写任何背景数据；不引用浏览器全局对象。
 */

export type ImageNavDirection = -1 | 1;

export interface ImageNavState {
  /** 从 1 开始的序号，用于显示「#3 / 54」 */
  position: number;
  count: number;
  canPrev: boolean;
  canNext: boolean;
}

export function getImageNavState(index: number, count: number): ImageNavState {
  const total = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (total === 0) return { position: 0, count: 0, canPrev: false, canNext: false };
  const i = Math.max(0, Math.min(total - 1, Number.isFinite(index) ? Math.floor(index) : 0));
  return { position: i + 1, count: total, canPrev: i > 0, canNext: i < total - 1 };
}

/** 往前 / 往后一张；到头不循环，返回 null 表示不动。 */
export function stepImageIndex(index: number, count: number, direction: ImageNavDirection): number | null {
  const state = getImageNavState(index, count);
  if (direction < 0) return state.canPrev ? state.position - 2 : null;
  return state.canNext ? state.position : null;
}

export function imageNavDirectionForKey(key: string): ImageNavDirection | null {
  if (key === 'ArrowLeft') return -1;
  if (key === 'ArrowRight') return 1;
  return null;
}

export interface ArrowKeyTargetInfo {
  tagName?: string | null;
  inputType?: string | null;
  role?: string | null;
  isContentEditable?: boolean;
}

/** 方向键对这些 input 没有意义，焦点在上面时仍然可以切图 */
const ARROW_INERT_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'checkbox', 'file', 'image', 'color', 'hidden']);
const ARROW_KEY_ROLES = new Set(['slider', 'spinbutton', 'textbox', 'searchbox', 'combobox', 'listbox', 'scrollbar']);

/**
 * 焦点所在的控件自己要用左右方向键（输入框移动光标、滑杆调数值、下拉框换选项、播放器快进）。
 * 这种情况下不切图。
 */
export function targetOwnsArrowKeys(target: ArrowKeyTargetInfo | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const role = (target.role || '').toLowerCase();
  if (ARROW_KEY_ROLES.has(role)) return true;
  const tag = (target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'AUDIO' || tag === 'VIDEO') return true;
  if (tag === 'INPUT') return !ARROW_INERT_INPUT_TYPES.has((target.inputType || 'text').toLowerCase());
  return false;
}

/**
 * 让列表里的某一项完整露出来所需的 scrollTop。只用于缩略图列表自己的滚动容器，
 * 不会带动整页滚动；已经完整可见时原样返回。itemTop 是该项顶边到列表内容顶边的距离。
 */
export function computeScrollTopToReveal(params: {
  scrollTop: number;
  viewHeight: number;
  itemTop: number;
  itemHeight: number;
  margin?: number;
}): number {
  const { scrollTop, viewHeight, itemTop, itemHeight } = params;
  const margin = Math.max(0, Math.min(params.margin ?? 0, Math.max(0, (viewHeight - itemHeight) / 2)));
  const top = itemTop - margin;
  const bottom = itemTop + itemHeight + margin;
  if (top < scrollTop) return Math.max(0, top);
  if (bottom > scrollTop + viewHeight) return Math.max(0, bottom - viewHeight);
  return scrollTop;
}
