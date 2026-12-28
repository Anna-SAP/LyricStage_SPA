import test from 'node:test';
import assert from 'node:assert/strict';
import type { SavedAlignment, TimingEdits } from '../core/savedAlignment';
import { readSavedAlignment } from '../core/savedAlignment';
import { buildIndexedLyricsPromptPayload, parseLyrics } from '../core/lyrics';
import type { AlignmentStore } from '../storage/alignmentStore';
import type { AlignmentApiResponse } from '../types/lyricVideo';
import { alignWithReuse, findSavedAlignment } from './alignWithReuse';

const LYRICS = '趁面还没坨 我想问你\n几件小事情';
const audio = (seed: number, name = 'a.mp3') => new File([new Uint8Array([1, 2, 3, seed])], name);

/** 与 IndexedDB 一样：存进去的是副本，读出来要校验 */
function memoryStore(writable = true) {
  const rows = new Map<string, unknown>();
  const store: AlignmentStore = {
    get: async (key) => readSavedAlignment(structuredClone(rows.get(key)), key),
    put: async (record) => {
      if (writable) rows.set(record.key, structuredClone(record));
      return writable;
    },
    saveTimingEdits: async (key, savedAt, edits: TimingEdits | null) => {
      const record = rows.get(key) as SavedAlignment | undefined;
      if (record?.savedAt !== savedAt) return false;
      rows.set(key, { ...record, timingEdits: edits ?? undefined });
      return true;
    },
  };
  return { store, rows };
}

function model(raw = LYRICS, over: Partial<AlignmentApiResponse> = {}) {
  let calls = 0;
  return {
    calls: () => calls,
    run: async () => {
      calls += 1;
      const lines = buildIndexedLyricsPromptPayload(parseLyrics(raw)).map((line, i) => ({
        lineIndex: line.lineIndex,
        start: calls * 10 + i * 2,
        end: calls * 10 + i * 2 + 1,
        energyLevel: 0.5,
        tokens: [],
      }));
      const analysis = { directionId: 'velvet_cinema', moodLabelZh: `第${calls}次` } as AlignmentApiResponse['analysis'];
      return { result: { analysis, lines, ...over }, switchNotice: calls === 1 ? '已自动改用 gemini-helium。' : null };
    },
  };
}

test('the second run of the same song and lyrics never calls the model', async () => {
  const { store } = memoryStore();
  const m = model();
  const first = await alignWithReuse({ store, audio: audio(1), userLines: parseLyrics(LYRICS), runModel: m.run, now: () => 7 });
  assert.deepEqual([first.reused, first.saved?.savedAt, first.switchNotice], [false, 7, '已自动改用 gemini-helium。']);

  // 重新打开网页：新的 File 对象、改了文件名、换行符也变了
  const again = await alignWithReuse({
    store,
    audio: audio(1, '改过名字.mp3'),
    userLines: parseLyrics(LYRICS.replace('\n', '\r\n')),
    runModel: () => assert.fail('must not call the model'),
  });
  assert.equal(again.reused, true);
  assert.equal(m.calls(), 1);
  assert.deepEqual(again.result.lines, first.result.lines);
  assert.deepEqual(again.result.analysis, first.result.analysis);
  assert.equal(again.switchNotice, null, 'nothing was switched this time');
  assert.ok(await findSavedAlignment(store, audio(1), parseLyrics(LYRICS)));
});

test('a different audio file or different lyrics are aligned again, and both are kept', async () => {
  const { store, rows } = memoryStore();
  const m = model();
  const run = (seed: number, raw: string) =>
    alignWithReuse({ store, audio: audio(seed), userLines: parseLyrics(raw), runModel: m.run });
  await run(1, LYRICS);
  assert.equal((await run(2, LYRICS)).reused, false);
  assert.equal((await run(1, LYRICS.replace('几件', '两件'))).reused, false);
  assert.equal(m.calls(), 3);
  assert.equal(rows.size, 3);
  assert.equal((await run(1, LYRICS)).reused, true);
  assert.equal(m.calls(), 3);
});

test('without lyrics the recognised lyrics are saved too, so nothing is transcribed again', async () => {
  const { store } = memoryStore();
  const m = model(LYRICS, { recognizedRawLyrics: LYRICS, lyricsSource: 'auto' });
  await alignWithReuse({ store, audio: audio(1), userLines: null, runModel: m.run });
  const again = await alignWithReuse({ store, audio: audio(1), userLines: null, runModel: m.run });
  assert.equal(m.calls(), 1);
  assert.equal(again.result.recognizedRawLyrics, LYRICS);
  assert.equal(again.parsedLines.length, 2);
  assert.equal(await findSavedAlignment(store, audio(1), parseLyrics(LYRICS)), null, 'given lyrics are a separate entry');
});

test('asking for a fresh alignment replaces the saved one; a failed one leaves it alone', async () => {
  const { store } = memoryStore();
  const m = model();
  const params = { store, audio: audio(1), userLines: parseLyrics(LYRICS) };
  const first = await alignWithReuse({ ...params, runModel: m.run, now: () => 1 });
  await store.saveTimingEdits(first.saved!.key, 1, { offset: 0.5, lines: [] });

  const failing = async () => Promise.reject(new Error('3 个模型都被限流'));
  await assert.rejects(alignWithReuse({ ...params, forceFresh: true, runModel: failing }), /限流/);
  const kept = await alignWithReuse({ ...params, runModel: failing });
  assert.equal(kept.saved?.timingEdits?.offset, 0.5);

  await alignWithReuse({ ...params, forceFresh: true, runModel: m.run, now: () => 2 });
  const latest = await alignWithReuse({ ...params, runModel: failing });
  assert.equal(latest.result.analysis.moodLabelZh, '第2次');
  assert.equal(latest.saved?.timingEdits, undefined, 'edits belonged to the old timeline');
  assert.equal(await store.saveTimingEdits(first.saved!.key, 1, { offset: 9, lines: [] }), false, 'late write from another tab');
});

test('failed, incomplete and unsaveable results do not get in the way', async () => {
  const { store, rows } = memoryStore();
  const params = { store, audio: audio(1), userLines: parseLyrics(LYRICS) };
  await assert.rejects(alignWithReuse({ ...params, runModel: async () => Promise.reject(new Error('boom')) }), /boom/);
  assert.equal(rows.size, 0);

  const partial = await alignWithReuse({ ...params, runModel: model(LYRICS, { lines: [] }).run });
  assert.match(partial.unsavedNotice ?? '', /没有保存/);
  assert.equal(rows.size, 0);

  const full = await alignWithReuse({ ...params, store: memoryStore(false).store, runModel: model().run });
  assert.equal(full.saved, null);
  assert.equal(full.result.lines.length, 2);
  assert.match(full.unsavedNotice ?? '', /没能保存/);

  // 存储里的记录坏了：重新对齐，并用好的替换它
  const m = model();
  await alignWithReuse({ ...params, runModel: m.run });
  const [key] = [...rows.keys()];
  rows.set(key, { key, version: 1, savedAt: 1, result: { lines: 'broken' } });
  assert.equal((await alignWithReuse({ ...params, runModel: m.run })).reused, false);
  assert.equal((await alignWithReuse({ ...params, runModel: m.run })).reused, true);
  assert.equal(m.calls(), 2);
});
