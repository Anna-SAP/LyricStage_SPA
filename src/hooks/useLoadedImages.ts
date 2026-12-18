import { useEffect, useRef, useState } from 'react';

/**
 * 把一组 dataUrl 解码成可直接交给 Canvas 的图片，顺序与输入一致；未加载完或解码失败的位置为 null。
 * 同一个组件内按 URL 缓存，列表变化时不会重复解码。
 */
export function useLoadedImages(urls: readonly string[]): Array<HTMLImageElement | null> {
  const cacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const key = urls.join('||');
  const [images, setImages] = useState<Array<HTMLImageElement | null>>(() =>
    urls.map((url) => cacheRef.current.get(url) ?? null),
  );

  useEffect(() => {
    const list = key ? key.split('||') : [];
    let cancelled = false;
    const sync = () => {
      if (cancelled) return;
      setImages(list.map((url) => cacheRef.current.get(url) ?? null));
    };
    sync();
    list.forEach((url) => {
      if (cacheRef.current.has(url)) return;
      const img = new Image();
      img.onload = () => {
        cacheRef.current.set(url, img);
        sync();
      };
      img.onerror = sync;
      img.src = url;
    });
    return () => {
      cancelled = true;
    };
  }, [key]);

  return images;
}
