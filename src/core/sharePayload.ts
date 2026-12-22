import type { CustomBackground, LyricVideoProject } from '../types/lyricVideo';
import { sanitizeVideoBackgroundForShare } from './backgroundVideo.ts';
import { readLyricColor } from './lyricColor.ts';
import { normalizeLyricPosition } from './lyricPosition.ts';
import { resolveBilingualDisplayMode } from './lyrics.ts';
import { getEffectiveTitleTranslation, normalizeTitleTranslation } from './songTitle.ts';
import { readTitleCardControls } from './titleCard.ts';

/**
 * 提交给 `POST /api/shares` 的数据。这里是字段白名单：项目里的字段不写进来就不会进分享；
 * 服务端写 meta.json 时还有一份白名单（server.ts）。新增要随分享保存的字段时两处都要加，
 * 漏掉任何一处都会被静默丢弃（见 server/server.integration.test.ts 的往返测试）。
 */
export function buildSharePayload(
  project: LyricVideoProject,
  audio: { serverAudioId?: string; mimeType: string },
  /**
   * 视频背景各条视频已上传到服务端的临时文件 id（只有视频背景需要），顺序与播放列表一致。
   * 只有一条时也可以用 `serverVideoId`（旧写法）。
   */
  video?: { serverVideoIds?: readonly string[]; serverVideoId?: string },
) {
  const titleTranslation = normalizeTitleTranslation(project.titleTranslation);
  // 视频背景：只带白名单里的设置（列表形式），会话句柄不进分享；视频文件由服务端按 serverVideoIds 逐条另存
  const sharedBackground: CustomBackground =
    project.customBackground?.type === 'video'
      ? sanitizeVideoBackgroundForShare(project.customBackground) ?? { type: 'theme' }
      : project.customBackground || { type: 'theme' };
  const serverVideoIds = video?.serverVideoIds?.length
    ? [...video.serverVideoIds]
    : video?.serverVideoId
      ? [video.serverVideoId]
      : [];
  return {
    title: project.title,
    titleTranslation: titleTranslation ?? '',
    artist: project.artist,
    rawLyrics: project.rawLyrics,
    lyricsSource: project.lyricsSource || 'user',
    duration: project.duration,
    lines: project.lines,
    analysis: project.analysis,
    timingOffset: project.timingOffset,
    lyricPosition: normalizeLyricPosition(project.lyricPosition),
    // 歌词颜色（色板 id）：只在用户选过时才带上
    ...readLyricColor(project),
    bilingualDisplayMode: resolveBilingualDisplayMode(
      project.bilingualDisplayMode,
      project.lines,
      getEffectiveTitleTranslation(project.title, titleTranslation),
    ),
    customBackground: sharedBackground,
    // 情绪标签（手动编辑 / 显隐）与中央歌名卡（显隐 / 位置）。moodLabel 只在用户改过时才带上
    ...readTitleCardControls(project),
    serverAudioId: audio.serverAudioId,
    mimeType: audio.mimeType,
    ...(sharedBackground.type === 'video' && serverVideoIds.length > 0 ? { serverVideoIds } : {}),
  };
}
