/**
 * 分享体积估算（前后端共用）：多图轮播的图片以 dataUrl 形式存进 meta.json，是分享体积的主要来源。
 * 服务端用它给出“超出上限”的明确提示；前端在提交前用同样的口径预检。
 */

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export interface SharePayloadEstimate {
  metaBytes: number;
  imageCount: number;
  imageBytes: number;
}

type BackgroundLike = {
  type?: unknown;
  imageDataUrl?: unknown;
  images?: unknown;
} | null | undefined;

function collectImageDataUrls(customBackground: BackgroundLike): string[] {
  if (!customBackground || customBackground.type !== 'image') return [];
  const urls: string[] = [];
  if (Array.isArray(customBackground.images)) {
    for (const item of customBackground.images) {
      const url = (item as { dataUrl?: unknown })?.dataUrl;
      if (typeof url === 'string' && url.length > 0) urls.push(url);
    }
  }
  const legacy = customBackground.imageDataUrl;
  if (typeof legacy === 'string' && legacy.length > 0 && !urls.includes(legacy)) {
    urls.push(legacy);
  }
  return urls;
}

export function estimateSharePayload(
  metaJson: string,
  customBackground: BackgroundLike,
): SharePayloadEstimate {
  const urls = collectImageDataUrls(customBackground);
  let imageBytes = 0;
  for (const url of urls) imageBytes += url.length;
  return {
    metaBytes: utf8ByteLength(metaJson),
    imageCount: urls.length,
    imageBytes,
  };
}
