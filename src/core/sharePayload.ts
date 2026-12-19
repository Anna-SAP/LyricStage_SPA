import type { LyricVideoProject } from '../types/lyricVideo';
import { normalizeLyricPosition } from './lyricPosition.ts';
import { resolveBilingualDisplayMode } from './lyrics.ts';
import { getEffectiveTitleTranslation, normalizeTitleTranslation } from './songTitle.ts';

/**
 * 提交给 `POST /api/shares` 的数据。这里是字段白名单：项目里的字段不写进来就不会进分享；
 * 服务端写 meta.json 时还有一份白名单（server.ts）。新增要随分享保存的字段时两处都要加，
 * 漏掉任何一处都会被静默丢弃（见 server/server.integration.test.ts 的往返测试）。
 */
export function buildSharePayload(
  project: LyricVideoProject,
  audio: { serverAudioId?: string; mimeType: string },
) {
  const titleTranslation = normalizeTitleTranslation(project.titleTranslation);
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
    bilingualDisplayMode: resolveBilingualDisplayMode(
      project.bilingualDisplayMode,
      project.lines,
      getEffectiveTitleTranslation(project.title, titleTranslation),
    ),
    customBackground: project.customBackground || { type: 'theme' as const },
    serverAudioId: audio.serverAudioId,
    mimeType: audio.mimeType,
  };
}
