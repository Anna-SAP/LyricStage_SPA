import { useEffect, useRef } from 'react';
import { imageNavDirectionForKey, stepImageIndex, targetOwnsArrowKeys } from '../core/backgroundImageNav';

/**
 * 键盘 ← / → 切换“当前在调哪一项”（视频背景播放列表用；规则与背景图的切换完全相同，
 * 判断都在 core/backgroundImageNav.ts）：到头不循环；焦点在输入框、滑杆、焦点圆点等自己要用
 * 方向键的控件上时不劫持；有弹窗打开时方向键属于弹窗。只换选中项，不改任何数据。
 */
export function useArrowKeyItemNav(
  enabled: boolean,
  ids: readonly string[],
  index: number,
  onSelect: (id: string) => void,
): void {
  // 监听只注册一次，读最新的列表与选中位置
  const stateRef = useRef({ ids, index, onSelect });
  useEffect(() => {
    stateRef.current = { ids, index, onSelect };
  });

  useEffect(() => {
    if (!enabled) return;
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
      if (document.querySelector('[aria-modal="true"]')) return;
      const { ids: currentIds, index: currentIndex, onSelect: select } = stateRef.current;
      const next = stepImageIndex(currentIndex, currentIds.length, direction);
      // 到头不循环，但也不让浏览器拿这次按键去做别的
      e.preventDefault();
      if (next !== null) select(currentIds[next]);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}
