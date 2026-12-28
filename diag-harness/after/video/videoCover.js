/**
 * 视频背景的封面帧：把 <video> 当前显示的那一帧截成 JPEG dataUrl。
 * 尺寸、质量阶梯与长度上限都在 src/core/backgroundVideo.ts。
 */
import { getVideoCoverSize, MAX_VIDEO_COVER_CHARS, VIDEO_COVER_CAPTURE_STEPS, } from '../core/backgroundVideo.js';
/** 截不到（视频还没解出画面、画布不可用）时返回 null。 */
export function captureVideoCoverFrame(video) {
    if (!(video.videoWidth > 0) || !(video.videoHeight > 0) || video.readyState < 2)
        return null;
    try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx)
            return null;
        for (const step of VIDEO_COVER_CAPTURE_STEPS) {
            const size = getVideoCoverSize(video.videoWidth, video.videoHeight, step.longSide);
            if (!size.width || !size.height)
                return null;
            canvas.width = size.width;
            canvas.height = size.height;
            ctx.drawImage(video, 0, 0, size.width, size.height);
            const dataUrl = canvas.toDataURL('image/jpeg', step.quality);
            if (dataUrl.startsWith('data:image/jpeg') && dataUrl.length <= MAX_VIDEO_COVER_CHARS)
                return dataUrl;
        }
        return null;
    }
    catch {
        return null;
    }
}
