import test from 'node:test';
import assert from 'node:assert/strict';
import { hasBilingualTranslations, resolveBilingualDisplayMode } from './lyrics';
import {
  SONG_TITLE_TRANSLATION_MAX_LENGTH,
  formatTitleDisplayText,
  getEffectiveTitleTranslation,
  nextBilingualModeAfterEdit,
  normalizeTitleTranslation,
  resolveTitleDisplay,
  sanitizeTranslatedTitle,
} from './songTitle';

test('normalizeTitleTranslation: missing / blank / non-string become undefined (legacy data default)', () => {
  assert.equal(normalizeTitleTranslation(undefined), undefined);
  assert.equal(normalizeTitleTranslation(null), undefined);
  assert.equal(normalizeTitleTranslation(42), undefined);
  assert.equal(normalizeTitleTranslation('   '), undefined);
  assert.equal(normalizeTitleTranslation('  有话\n 直说  '), '有话 直说');
  assert.equal(
    normalizeTitleTranslation('长'.repeat(500))?.length,
    SONG_TITLE_TRANSLATION_MAX_LENGTH,
  );
});

test('sanitizeTranslatedTitle strips quotes, book-title marks and original-title echoes', () => {
  assert.equal(sanitizeTranslatedTitle('《有话直说》', 'Say It Straight'), '有话直说');
  assert.equal(sanitizeTranslatedTitle('“《有话直说》”', 'Say It Straight'), '有话直说');
  assert.equal(sanitizeTranslatedTitle('"有话直说"', 'Say It Straight'), '有话直说');
  assert.equal(sanitizeTranslatedTitle('Say It Straight / 有话直说', 'Say It Straight'), '有话直说');
  assert.equal(sanitizeTranslatedTitle('有话\n直说', 'Say It Straight'), '有话 直说');
  // 缺失 / 无效：返回空字符串，由调用方按「歌名没译出来」处理
  assert.equal(sanitizeTranslatedTitle('', 'Say It Straight'), '');
  assert.equal(sanitizeTranslatedTitle('   ', 'Say It Straight'), '');
  assert.equal(sanitizeTranslatedTitle(undefined, 'Say It Straight'), '');
  assert.equal(sanitizeTranslatedTitle({ text: '有话直说' }, 'Say It Straight'), '');
});

test('resolveTitleDisplay follows the bilingual display mode', () => {
  // 双语：原文为主、译文为副
  assert.deepEqual(resolveTitleDisplay('Say It Straight', '有话直说', 'bilingual'), {
    primary: 'Say It Straight',
    secondary: '有话直说',
  });
  assert.equal(
    formatTitleDisplayText(resolveTitleDisplay('Say It Straight', '有话直说', 'bilingual')),
    'Say It Straight / 有话直说',
  );
  // 仅原文 / 仅译文：只显示一种
  assert.deepEqual(resolveTitleDisplay('Say It Straight', '有话直说', 'original'), {
    primary: 'Say It Straight',
  });
  assert.deepEqual(resolveTitleDisplay('Say It Straight', '有话直说', 'translation'), {
    primary: '有话直说',
  });
});

test('resolveTitleDisplay falls back to the original title when there is no translation (no blank title)', () => {
  for (const mode of ['bilingual', 'original', 'translation'] as const) {
    for (const missing of [undefined, null, '', '   ']) {
      assert.deepEqual(resolveTitleDisplay('Say It Straight', missing, mode), {
        primary: 'Say It Straight',
      });
    }
  }
  // 译文与原文实质相同（例如中文歌译成中文）：不重复显示
  assert.deepEqual(resolveTitleDisplay('天亮之前', ' 天亮之前 ', 'bilingual'), { primary: '天亮之前' });
  assert.equal(getEffectiveTitleTranslation('Say It Straight', 'say it  straight'), undefined);
  assert.equal(getEffectiveTitleTranslation('Say It Straight', ' 有话直说 '), '有话直说');
});

test('a title translation alone enables bilingual modes; omitting it keeps the old behaviour', () => {
  const noLineTranslations = [{ isBlank: false, isDirective: false }];
  // 旧调用方式（不传歌名译文）：与改动前一致
  assert.equal(hasBilingualTranslations(noLineTranslations), false);
  assert.equal(resolveBilingualDisplayMode('bilingual', noLineTranslations), 'original');
  assert.equal(resolveBilingualDisplayMode('translation', noLineTranslations, undefined), 'original');
  assert.equal(resolveBilingualDisplayMode('translation', noLineTranslations, ''), 'original');
  // 只有歌名有译文
  assert.equal(hasBilingualTranslations(noLineTranslations, '有话直说'), true);
  assert.equal(resolveBilingualDisplayMode('translation', noLineTranslations, '有话直说'), 'translation');
  assert.equal(resolveBilingualDisplayMode(undefined, noLineTranslations, '有话直说'), 'bilingual');
});

test('nextBilingualModeAfterEdit: first translation switches to bilingual, clearing all returns to original', () => {
  assert.equal(nextBilingualModeAfterEdit('original', false, true), 'bilingual');
  assert.equal(nextBilingualModeAfterEdit(undefined, false, true), 'bilingual');
  // 已经有译文时保持用户选择
  assert.equal(nextBilingualModeAfterEdit('original', true, true), 'original');
  assert.equal(nextBilingualModeAfterEdit('translation', true, true), 'translation');
  assert.equal(nextBilingualModeAfterEdit('translation', true, false), 'original');
});
